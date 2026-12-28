import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  devicePushEndpointSchema,
  devicePushTokenPutRequestSchema,
  devicePushTokenPutResponseSchema,
  memberRecordSchema,
  type HostAgentStreamEvent,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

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
  FCM_SERVICE_ACCOUNT_REL_PATH,
  FcmWakeupSender,
  buildFcmWakeupPayload,
  computeWorkspaceWakeHash,
  isHighPriorityBotEventForWakeup,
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

    // 2. Within 15s cooldown -> skippedCooldown
    nowMs += 10_000
    const second = await sender.notifyHighPriorityAttention('43')
    expect(second.sent).toEqual([])
    expect(second.skippedCooldown).toEqual(['dev_sleeping'])
    expect(fcmRequests).toHaveLength(1)

    // 3. After 15s cooldown -> sent again, reusing cached OAuth2 access token
    nowMs += 6_000
    const third = await sender.notifyHighPriorityAttention('44')
    expect(third.sent).toEqual(['dev_sleeping'])
    expect(oauthCalls).toBe(1)
    expect(fcmRequests).toHaveLength(2)

    // 4. Verify zero secret leakage in logs
    const joinedLogs = logs.join('\n')
    expect(joinedLogs).not.toContain(secretFcmToken)
    expect(joinedLogs).not.toContain(fakeAccessToken)
    expect(joinedLogs).not.toContain(privateKeyPem.slice(0, 40))
    expect(joinedLogs).not.toContain(workspaceId)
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

    const payload = buildFcmWakeupPayload({
      token: 'tok',
      workspaceId: 'ws_cccccccccccccccccccccccccc',
      seq: '1',
      ts: '1700000000000',
    })
    expect(payload.message.data.ws).toHaveLength(16)
  })
})
