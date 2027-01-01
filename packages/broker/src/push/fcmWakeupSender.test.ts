import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devicePushEndpointSchema,
  devicePushTokenPutRequestSchema,
  devicePushTokenPutResponseSchema,
  memberRecordSchema,
  type ChatStreamEvent,
  type HostAgentStreamEvent,
  type TaskRemoteStatus,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../log.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import {
  applyDevicePushEndpointDelete,
  applyDevicePushEndpointUpdate,
  listActiveDevicePushEndpoints,
  readDevicePushEndpoint,
} from '../workspace/devicePushEndpoint.js'
import { WorkspaceStore } from '../workspace/store.js'
import {
  FCM_PROXY_ENV_KEY,
  FCM_SERVICE_ACCOUNT_REL_PATH,
  FcmWakeupSender,
  buildFcmWakeupPayload,
  computeWorkspaceWakeHash,
  isHighPriorityBotEventForWakeup,
  isHighPriorityChatEventForWakeup,
  isHighPriorityTaskRemoteStatusForWakeup,
  resolveFcmProxyUrl,
  type FcmFetchLike,
} from './fcmWakeupSender.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-fcm-test-'))
  tempDirs.push(dir)
  return dir
}

function createCapturingLogger(): { logger: Logger; logs: string[] } {
  const logs: string[] = []
  return {
    logs,
    logger: {
      debug: msg => logs.push(`DEBUG: ${msg}`),
      info: msg => logs.push(`INFO: ${msg}`),
      warn: msg => logs.push(`WARN: ${msg}`),
      error: msg => logs.push(`ERROR: ${msg}`),
    },
  }
}

function makeTestServiceAccount(root: string): {
  projectId: string
  privateKeyPem: string
  clientEmail: string
} {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const projectId = 'starhive-test-project'
  const clientEmail = 'fcm-test@example.invalid'
  const credPath = join(root, FCM_SERVICE_ACCOUNT_REL_PATH)
  mkdirSync(join(root, 'state', 'push'), { recursive: true })
  writeFileSync(
    credPath,
    JSON.stringify({
      project_id: projectId,
      client_email: clientEmail,
      private_key: privateKeyPem,
      token_uri: 'https://oauth2.googleapis.com/token',
    }),
    'utf8',
  )
  return { projectId, privateKeyPem, clientEmail }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('Phase 3: FCM zero-plaintext wakeup protocol, NS2 storage & sender', () => {
  it('validates pushEndpoint & push-token protocol schemas and rejects malformed tokens', () => {
    const ep = devicePushEndpointSchema.parse({
      kind: 'fcm',
      token: 'fcm_reg_token_abc123',
      updatedAt: '2026-12-28T10:00:00.000Z',
    })
    expect(ep.kind).toBe('fcm')

    expect(
      devicePushTokenPutRequestSchema.safeParse({ kind: 'fcm', token: 'valid-token_123:ABC' })
        .success,
    ).toBe(true)
    expect(
      devicePushTokenPutRequestSchema.safeParse({ kind: 'fcm', token: 'bad token with space' })
        .success,
    ).toBe(false)
    expect(
      devicePushTokenPutResponseSchema.safeParse({
        ok: true,
        kind: 'fcm',
        updatedAt: '2026-12-28T10:00:00.000Z',
      }).success,
    ).toBe(true)

    const baseMember = {
      workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      deviceId: 'dev_android_1',
      signPubKey: 'pub1',
      boxPubKey: 'box1',
      role: 'member' as const,
      label: 'Pixel',
      approvedAt: '2026-12-28T10:00:00.000Z',
      approvedBy: 'dev_root',
      hlc: { pt: 1, lc: 0, nodeId: 'dev_root' },
    }
    expect(memberRecordSchema.safeParse(baseMember).success).toBe(true)
    // NS1 memberRecordSchema 已移除 dead field pushEndpoint（推送端点统一走 NS2 通道）
    expect(memberRecordSchema.safeParse({ ...baseMember, pushEndpoint: ep }).success).toBe(false)
  })

  it('persists device push endpoints in NS2, excludes revoked devices, and deletes cleanly', () => {
    const rootId = generateDeviceIdentity()
    const mobileId = generateDeviceIdentity()
    const { store } = WorkspaceStore.initRoot({
      identity: rootId,
      label: 'Root',
      webPassphrase: 'test-passphrase-123',
    })
    store.approveDevice({
      deviceId: mobileId.deviceId,
      signPubKey: mobileId.sign.pubKey,
      boxPubKey: mobileId.box.pubKey,
      label: 'Android',
      role: 'member',
      deviceKind: 'client',
    })

    const { endpoint } = applyDevicePushEndpointUpdate(
      store,
      mobileId.deviceId,
      { kind: 'fcm', token: 'fcm_token_xyz' },
      '2026-12-28T10:00:00.000Z',
    )
    expect(endpoint.token).toBe('fcm_token_xyz')
    expect(readDevicePushEndpoint(store, mobileId.deviceId)?.token).toBe('fcm_token_xyz')
    expect(listActiveDevicePushEndpoints(store)).toHaveLength(1)

    applyDevicePushEndpointDelete(store, mobileId.deviceId)
    expect(readDevicePushEndpoint(store, mobileId.deviceId)).toBeUndefined()
    expect(listActiveDevicePushEndpoints(store)).toHaveLength(0)

    // Re-register then revoke -> revoked device must never be returned
    applyDevicePushEndpointUpdate(store, mobileId.deviceId, { kind: 'fcm', token: 'fcm_token_2' })
    store.revokeDevice({ deviceId: mobileId.deviceId, reason: 'lost' })
    expect(readDevicePushEndpoint(store, mobileId.deviceId)).toBeUndefined()
    expect(listActiveDevicePushEndpoints(store)).toHaveLength(0)
  })

  it('gracefully disables when fcm-service-account.json is missing with a single info log', async () => {
    const root = makeTempRoot()
    const { logger, logs } = createCapturingLogger()
    let fetchCalled = false
    const sender = new FcmWakeupSender({
      root,
      workspaceId: 'ws_aaaaaaaaaaaaaaaaaaaaaaaaaa',
      listEndpoints: () => [
        {
          deviceId: 'dev_mobile_1',
          endpoint: { kind: 'fcm', token: 'tok_1', updatedAt: '2026-12-28T10:00:00.000Z' },
        },
      ],
      isDeviceActiveOnUi: () => false,
      fetchImpl: async () => {
        fetchCalled = true
        return { ok: true, status: 200, text: async () => '{}' }
      },
      logger,
    })

    expect(sender.enabled).toBe(false)
    expect(logs).toHaveLength(1)
    expect(logs[0]).toContain('INFO:')
    expect(logs[0]).toContain('fcm-service-account.json')

    const res = await sender.notifyHighPriorityAttention()
    expect(res.disabled).toBe(true)
    expect(res.sent).toEqual([])
    expect(fetchCalled).toBe(false)
  })

  it('sends strictly zero-plaintext priority:high data-only wakeup, enforces 15s cooldown, skips active UI, and never leaks secrets', async () => {
    const root = makeTempRoot()
    const { projectId, privateKeyPem } = makeTestServiceAccount(root)
    const { logger, logs } = createCapturingLogger()
    const workspaceId = 'ws_bbbbbbbbbbbbbbbbbbbbbbbbbb'
    const secretFcmToken = 'fcm_secret_registration_token_99887766'
    const fakeAccessToken = 'ya29.fake_oauth_access_token_112233'
    let nowMs = 1_700_000_000_000
    const activeUiDevices = new Set<string>(['dev_active_ui'])
    const fcmRequests: Array<{ url: string; body: Record<string, unknown>; auth: string }> = []
    let oauthCalls = 0

    const fetchImpl: FcmFetchLike = async (url, init) => {
      if (url === 'https://oauth2.googleapis.com/token') {
        oauthCalls += 1
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ access_token: fakeAccessToken, expires_in: 3600 }),
        }
      }
      fcmRequests.push({
        url,
        body: JSON.parse(init.body) as Record<string, unknown>,
        auth: init.headers.Authorization ?? '',
      })
      return { ok: true, status: 200, text: async () => '{"name":"projects/x/messages/1"}' }
    }

    const sender = new FcmWakeupSender({
      root,
      workspaceId,
      listEndpoints: () => [
        {
          deviceId: 'dev_sleeping',
          endpoint: { kind: 'fcm', token: secretFcmToken, updatedAt: '2026-12-28T10:00:00.000Z' },
        },
        {
          deviceId: 'dev_active_ui',
          endpoint: { kind: 'fcm', token: 'fcm_other_token', updatedAt: '2026-12-28T10:00:00.000Z' },
        },
      ],
      isDeviceActiveOnUi: id => activeUiDevices.has(id),
      now: () => nowMs,
      fetchImpl,
      logger,
    })

    expect(sender.enabled).toBe(true)

    // 1. First wakeup: sleeping device sent, active UI device skipped
    const first = await sender.notifyHighPriorityAttention('42')
    expect(first.disabled).toBe(false)
    expect(first.sent).toEqual(['dev_sleeping'])
    expect(first.skippedActiveUi).toEqual(['dev_active_ui'])
    expect(oauthCalls).toBe(1)
    expect(fcmRequests).toHaveLength(1)
    expect(fcmRequests[0]?.url).toBe(
      `https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`,
    )
    expect(fcmRequests[0]?.auth).toBe(`Bearer ${fakeAccessToken}`)

    // Assert zero-plaintext payload contract
    const sentMsg = fcmRequests[0]?.body.message as Record<string, unknown>
    expect(sentMsg.notification).toBeUndefined()
    expect(sentMsg.android).toEqual({ priority: 'high', ttl: '60s' })
    expect(sentMsg.data).toEqual({
      t: 'wake',
      ws: computeWorkspaceWakeHash(workspaceId),
      seq: '42',
      ts: String(nowMs),
    })
    expect(Object.keys(sentMsg.data as Record<string, unknown>).sort()).toEqual([
      'seq',
      't',
      'ts',
      'ws',
    ])

    // 2. Within 15s cooldown -> skippedCooldown + scheduledTrailing
    nowMs += 10_000
    const second = await sender.notifyHighPriorityAttention('43')
    expect(second.sent).toEqual([])
    expect(second.skippedCooldown).toEqual(['dev_sleeping'])
    expect(second.scheduledTrailing).toEqual(['dev_sleeping'])
    expect(fcmRequests).toHaveLength(1)

    // 3. After 15s cooldown -> sent again, reusing cached OAuth2 access token
    nowMs += 6_000
    const third = await sender.notifyHighPriorityAttention('44')
    expect(third.sent).toEqual(['dev_sleeping'])
    expect(oauthCalls).toBe(1)
    expect(fcmRequests).toHaveLength(2)
    sender.close()

    // 4. Verify structured dispatch logs and zero secret leakage in logs
    const joinedLogs = logs.join('\n')
    expect(joinedLogs).toContain('FCM wakeup dispatch: sent=1[dev_sleeping]')
    expect(joinedLogs).not.toContain(secretFcmToken)
    expect(joinedLogs).not.toContain(fakeAccessToken)
    expect(joinedLogs).not.toContain(privateKeyPem.slice(0, 40))
    expect(joinedLogs).not.toContain(workspaceId)
  })

  it('coalesces events during cooldown and dispatches one trailing wakeup when cooldown expires', async () => {
    vi.useFakeTimers()
    try {
      const root = makeTempRoot()
      makeTestServiceAccount(root)
      let nowMs = 1_700_000_000_000
      let sendCount = 0
      const fetchImpl: FcmFetchLike = async url => {
        if (url === 'https://oauth2.googleapis.com/token') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ access_token: 'ya29.trailing', expires_in: 3600 }),
          }
        }
        sendCount += 1
        return { ok: true, status: 200, text: async () => '{"name":"ok"}' }
      }
      const sender = new FcmWakeupSender({
        root,
        workspaceId: 'ws_eeeeeeeeeeeeeeeeeeeeeeeeee',
        listEndpoints: () => [
          {
            deviceId: 'dev_trailing',
            endpoint: { kind: 'fcm', token: 'tok_trailing', updatedAt: '2026-12-31T00:00:00.000Z' },
          },
        ],
        isDeviceActiveOnUi: () => false,
        cooldownMs: 15_000,
        now: () => nowMs,
        fetchImpl,
      })

      await sender.notifyHighPriorityAttention('t1')
      expect(sendCount).toBe(1)

      // Burst 2 events inside cooldown -> only 1 trailing timer scheduled
      nowMs += 4_000
      const s2 = await sender.notifyHighPriorityAttention('t2')
      expect(s2.scheduledTrailing).toEqual(['dev_trailing'])
      nowMs += 2_000
      const s3 = await sender.notifyHighPriorityAttention('t3')
      expect(s3.skippedCooldown).toEqual(['dev_trailing'])
      expect(s3.scheduledTrailing).toEqual([])
      expect(sendCount).toBe(1)

      // Advance time past remaining 11_000ms -> trailing wakeup fires exactly once
      nowMs += 9_500
      await vi.advanceTimersByTimeAsync(11_500)
      expect(sendCount).toBe(2)
      sender.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('detects high-priority chat, mission and non-autofixing CI failure events for wakeup', () => {
    const approvalReq: ChatStreamEvent = {
      type: 'approval_req',
      requestId: 'req_1',
      kind: 'command',
      tool: 'bash',
      summary: 'Run deploy',
      choices: ['once', 'reject'],
    }
    const questionReq: ChatStreamEvent = {
      type: 'question_req',
      requestId: 'q_1',
      ownerRef: 'sess_1',
      questions: [
        {
          key: 'mode',
          question: 'Proceed?',
          multiSelect: false,
          allowOther: false,
          required: true,
          options: [{ value: 'yes', label: 'Yes' }],
        },
      ],
    }
    expect(isHighPriorityChatEventForWakeup(approvalReq)).toBe(true)
    expect(isHighPriorityChatEventForWakeup(questionReq)).toBe(true)
    expect(isHighPriorityChatEventForWakeup({ type: 'error', kind: 'engine', message: 'crash' })).toBe(true)
    expect(isHighPriorityChatEventForWakeup({ type: 'text_delta', text: 'hello' })).toBe(false)
    expect(
      isHighPriorityChatEventForWakeup({
        type: 'notice',
        level: 'warn',
        code: 'mission_paused',
        message: 'paused',
      }),
    ).toBe(true)

    const baseStatus: TaskRemoteStatus = {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'feat/x',
      baseBranch: 'master',
      ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-12-31T00:00:00.000Z',
    }
    expect(isHighPriorityTaskRemoteStatusForWakeup(baseStatus)).toBe(true)
    // Auto-fixing CI is suppressed
    expect(
      isHighPriorityTaskRemoteStatusForWakeup({
        ...baseStatus,
        delivery: {
          phase: 'fixing_ci',
          policy: {
            autoMerge: true,
            mergeMethod: 'squash',
            autoFixCi: true,
            autoResolveConflict: true,
            conflictStrategy: 'merge',
            maxCiFixRounds: 3,
            maxConflictRounds: 2,
          },
          ciFixRounds: 1,
          conflictRounds: 0,
          updatedAt: '2026-12-31T00:00:00.000Z',
        },
      }),
    ).toBe(false)
    // Delivery paused always wakes
    expect(
      isHighPriorityTaskRemoteStatusForWakeup({
        ...baseStatus,
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        delivery: {
          phase: 'paused',
          policy: {
            autoMerge: true,
            mergeMethod: 'squash',
            autoFixCi: true,
            autoResolveConflict: true,
            conflictStrategy: 'merge',
            maxCiFixRounds: 3,
            maxConflictRounds: 2,
          },
          ciFixRounds: 0,
          conflictRounds: 0,
          pausedReason: 'high risk conflict',
          updatedAt: '2026-12-31T00:00:00.000Z',
        },
      }),
    ).toBe(true)

    // Mission paused / failedStages in Bot state_board wakes
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'state_board',
        board: {
          generatedAt: '2026-12-31T00:00:00.000Z',
          scope: { kind: 'device' },
          activeTasks: [
            {
              chatId: 'm_1',
              projectPath: '/repo',
              title: 'Mission 1',
              engine: 'codex',
              turnState: 'idle',
              missionProgress: {
                phase: 'waiting_decision',
                autoAdvanceEnabled: true,
                doneMilestones: 0,
                totalMilestones: 0,
                activeChildCount: 0,
                totalStages: 3,
                doneStages: 1,
                runningStages: 0,
                failedStages: 0,
              },
              updatedAt: '2026-12-31T00:00:00.000Z',
            },
          ],
          pendingDecisions: [],
          enabledCronsCount: 0,
        },
      }),
    ).toBe(true)
  })

  it('detects high-priority bot state_board events accurately', () => {
    const highPriorityConfirm: HostAgentStreamEvent = {
      type: 'state_board',
      board: {
        generatedAt: '2026-12-28T10:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [
          {
            id: 'conf_1',
            state: 'pending',
            category: 'decision_needed',
            severity: 'high',
            taskRef: { deviceId: 'dev_1', chatId: 'chat_1', projectPath: '/repo', title: 'T1' },
            summary: 'done',
            createdAt: '2026-12-28T10:00:00.000Z',
            updatedAt: '2026-12-28T10:00:00.000Z',
          },
        ],
        enabledCronsCount: 0,
      },
    }
    const lowPriorityPlan: HostAgentStreamEvent = {
      type: 'state_board',
      board: {
        generatedAt: '2026-12-28T10:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [
          {
            id: 'conf_2',
            state: 'pending',
            category: 'plan_approval',
            severity: 'low',
            taskRef: { deviceId: 'dev_1', chatId: 'chat_2', projectPath: '/repo', title: 'T2' },
            summary: 'plan',
            createdAt: '2026-12-28T10:00:00.000Z',
            updatedAt: '2026-12-28T10:00:00.000Z',
          },
        ],
        enabledCronsCount: 0,
      },
    }
    expect(isHighPriorityBotEventForWakeup(highPriorityConfirm)).toBe(true)
    expect(isHighPriorityBotEventForWakeup(lowPriorityPlan)).toBe(false)
    expect(isHighPriorityBotEventForWakeup({ type: 'text_delta', delta: 'hi' })).toBe(false)

    // turn_end 唤醒过滤：仅非中止且携带有效非空 replyPreview 的回复完成事件触发唤醒
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'turn_end',
        replyPreview: { seq: 5, origin: 'user', text: '任务已经处理完毕，请查看结果' },
      }),
    ).toBe(true)
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'turn_end',
        replyPreview: { seq: 6, origin: 'event', text: '后台任务汇报已完成' },
      }),
    ).toBe(true)
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'turn_end',
        aborted: true,
        replyPreview: { seq: 7, origin: 'user', text: '被中止的回复不应唤醒' },
      }),
    ).toBe(false)
    expect(isHighPriorityBotEventForWakeup({ type: 'turn_end' })).toBe(false)
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'turn_end',
        replyPreview: { seq: 8, origin: 'user', text: '   \n\t  ' },
      }),
    ).toBe(false)
    expect(
      isHighPriorityBotEventForWakeup({
        type: 'turn_end',
        replyPreview: { seq: 0, origin: 'user', text: 'invalid seq' },
      }),
    ).toBe(false)

    const payload = buildFcmWakeupPayload({
      token: 'tok',
      workspaceId: 'ws_cccccccccccccccccccccccccc',
      seq: '1',
      ts: '1700000000000',
    })
    expect(payload.message.data.ws).toHaveLength(16)
  })

  it('prioritizes STARHIVE_FCM_PROXY, supports direct/fallback/malformed degradation, and redacts proxy credentials in logs', async () => {
    const fcmUrl = 'https://fcm.googleapis.com/v1/projects/p/messages:send'
    // 1. STARHIVE_FCM_PROXY 优先级高于 HTTPS_PROXY/HTTP_PROXY 且不受 NO_PROXY 影响
    expect(
      resolveFcmProxyUrl(fcmUrl, {
        [FCM_PROXY_ENV_KEY]: 'http://127.0.0.1:10808',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: '*',
      }),
    ).toBe('http://127.0.0.1:10808')

    // 2. 未配置专属变量时兼容 HTTPS_PROXY / NO_PROXY，无代理变量时直连（undefined）
    expect(resolveFcmProxyUrl(fcmUrl, {})).toBeUndefined()
    expect(
      resolveFcmProxyUrl(fcmUrl, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      }),
    ).toBe('http://127.0.0.1:7890')
    expect(
      resolveFcmProxyUrl(fcmUrl, {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'googleapis.com',
      }),
    ).toBeUndefined()

    // 3. 异常/不支持协议的 STARHIVE_FCM_PROXY 安全降级为直连（undefined），不回退污染也不抛异常
    expect(
      resolveFcmProxyUrl(fcmUrl, {
        [FCM_PROXY_ENV_KEY]: 'ftp://user:SecretBadPass@proxy.invalid:21',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      }),
    ).toBeUndefined()
    expect(
      resolveFcmProxyUrl(fcmUrl, {
        [FCM_PROXY_ENV_KEY]: 'not a valid url',
      }),
    ).toBeUndefined()

    // 4. 验证经 STARHIVE_FCM_PROXY（带认证凭据）实际通过 HTTP CONNECT 转发 OAuth2 与 FCM 请求，且日志严格脱敏
    const targetServer = createHttpServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(c as Buffer))
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ access_token: 'ya29.proxied_tok', expires_in: 3600 }))
      })
    })
    await new Promise<void>(r => targetServer.listen(0, '127.0.0.1', r))
    const targetPort = (targetServer.address() as { port: number }).port

    const forwardTargets: string[] = []
    const connectTargets: string[] = []
    const proxyAuthHeaders: string[] = []
    const proxyServer = createHttpServer((req, res) => {
      forwardTargets.push(req.url ?? '')
      if (typeof req.headers['proxy-authorization'] === 'string') {
        proxyAuthHeaders.push(req.headers['proxy-authorization'])
      }
      const targetUrl = new URL(req.url ?? '')
      const upstream = httpRequest(
        {
          hostname: targetUrl.hostname,
          port: Number(targetUrl.port || 80),
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: req.method,
          headers: { ...req.headers, host: targetUrl.host },
        },
        upRes => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers)
          upRes.pipe(res)
        },
      )
      upstream.on('error', () => {
        res.writeHead(502).end()
      })
      req.pipe(upstream)
    })
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectTargets.push(req.url ?? '')
      if (typeof req.headers['proxy-authorization'] === 'string') {
        proxyAuthHeaders.push(req.headers['proxy-authorization'])
      }
      const [host, portStr] = (req.url ?? '').split(':')
      if (host !== '127.0.0.1') {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        return
      }
      const upstream = netConnect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length > 0) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      upstream.on('error', () => clientSocket.destroy())
    })
    await new Promise<void>(r => proxyServer.listen(0, '127.0.0.1', r))
    const proxyPort = (proxyServer.address() as { port: number }).port

    try {
      const root = makeTempRoot()
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const credPath = join(root, FCM_SERVICE_ACCOUNT_REL_PATH)
      mkdirSync(join(root, 'state', 'push'), { recursive: true })
      writeFileSync(
        credPath,
        JSON.stringify({
          project_id: 'proxied-project',
          client_email: 'fcm-proxy@example.invalid',
          private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
          token_uri: `http://127.0.0.1:${targetPort}/token`,
        }),
        'utf8',
      )

      const proxySecret = 'FcmProxySuperSecret999'
      const { logger, logs } = createCapturingLogger()
      const sender = new FcmWakeupSender({
        root,
        workspaceId: 'ws_dddddddddddddddddddddddddd',
        listEndpoints: () => [
          {
            deviceId: 'dev_mobile_proxy',
            endpoint: { kind: 'fcm', token: 'tok_proxy_1', updatedAt: '2026-12-31T00:00:00.000Z' },
          },
        ],
        isDeviceActiveOnUi: () => false,
        proxyEnv: {
          [FCM_PROXY_ENV_KEY]: `http://proxyUser:${proxySecret}@127.0.0.1:${proxyPort}`,
        },
        logger,
      })

      await sender.notifyHighPriorityAttention('proxy-1')
      expect(forwardTargets).toContain(`http://127.0.0.1:${targetPort}/token`)
      expect(connectTargets).toContain('fcm.googleapis.com:443')
      expect(proxyAuthHeaders.length).toBeGreaterThanOrEqual(2)

      // 日志仅展示脱敏后的 host:port，绝不泄露代理凭据
      const joinedLogs = logs.join('\n')
      expect(joinedLogs).toContain(`STARHIVE_FCM_PROXY (http://127.0.0.1:${proxyPort})`)
      expect(joinedLogs).not.toContain(proxySecret)
      expect(joinedLogs).not.toContain('proxyUser')

      // 5. 非法 STARHIVE_FCM_PROXY 安全降级为直连且不泄露原始 URL 凭据
      const invalidSecret = 'InvalidProxySecret777'
      const invalidCap = createCapturingLogger()
      const directFallbackSender = new FcmWakeupSender({
        root,
        workspaceId: 'ws_dddddddddddddddddddddddddd',
        listEndpoints: () => [
          {
            deviceId: 'dev_mobile_direct',
            endpoint: { kind: 'fcm', token: 'tok_direct_1', updatedAt: '2026-12-31T00:00:00.000Z' },
          },
        ],
        isDeviceActiveOnUi: () => false,
        proxyEnv: {
          [FCM_PROXY_ENV_KEY]: `ftp://badUser:${invalidSecret}@proxy.invalid:21`,
        },
        logger: invalidCap.logger,
      })
      expect(directFallbackSender.enabled).toBe(true)
      const invalidLogs = invalidCap.logs.join('\n')
      expect(invalidLogs).toContain('ignoring invalid STARHIVE_FCM_PROXY')
      expect(invalidLogs).not.toContain(invalidSecret)
      expect(invalidLogs).not.toContain('badUser')
    } finally {
      await new Promise<void>(r => proxyServer.close(() => r()))
      await new Promise<void>(r => targetServer.close(() => r()))
    }
  })
})
