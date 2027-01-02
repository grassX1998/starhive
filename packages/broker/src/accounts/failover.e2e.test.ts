import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createConnection, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HOST_PROTO,
  type ChatStreamEvent,
  type SubscriptionAccountConfig,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import type { AgentRuntimeProvider, EngineRuntime } from '../chat/contracts.js'
import type { AgentHostLauncher } from '../chat/launcher.js'
import { readChatMeta } from '../chat/log.js'
import { createChatManager } from '../chat/manager.js'
import { chatSocketPath } from '../chat/socket-path.js'
import { decodeHostLines, encodeHostLine, isRecord, type HostToBrokerMessage } from '../chat/wire.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { MtlsPeerPool } from '../mesh/peerPool.js'
import { PeerServer } from '../mesh/peerServer.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import { createNoopPeerPoolCallbacks } from '../mesh/subtaskTransport.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { createTmuxManager } from '../tmux.js'
import { WorkspaceRuntime, ensureLocalDeviceIdentity } from '../workspace/runtime.js'
import { AccountService } from './service.js'
import { accountCodexAuthPath, prepareManagedAccountDirs } from './store.js'
import { sha256Hex } from './tokenCodec.js'

const CREATED_AT = '2027-01-02T00:00:00.000Z'
const BASE_NOW_MS = Date.parse('2027-01-02T14:00:00.000Z')

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeAccount(
  id: string,
  engine: 'agy' | 'codex',
  hostDeviceId: string,
  label: string,
): SubscriptionAccountConfig {
  return {
    id,
    engine,
    label,
    hostDeviceId,
    storageKind: 'managed',
    sharedTo: 'all',
    enabled: true,
    createdAt: CREATED_AT,
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('waitFor timed out')
    await new Promise(r => setTimeout(r, 15))
  }
}

interface FakeHostBehavior {
  onSend: (input: {
    chatId: string
    accountId: string | undefined
    text: string
    emit: (event: ChatStreamEvent) => void
  }) => void
}

/** 轻量内存 Fake AgentHost（走真实 Unix socket IPC），驱动 ChatManager 全链路故障转移 E2E。 */
function createFakeHostLauncher(root: string, behavior: FakeHostBehavior): {
  launcher: AgentHostLauncher
  startedAccounts: string[]
  closeAll: () => void
} {
  const active = new Map<string, { socket: Socket; seq: number; accountId?: string }>()
  const startedAccounts: string[] = []

  const stopOne = (chatId: string): void => {
    const entry = active.get(chatId)
    if (entry === undefined) return
    active.delete(chatId)
    entry.socket.destroy()
  }

  const launcher: AgentHostLauncher = {
    async ensure({ chatId }) {
      if (active.has(chatId)) return
      const socket = createConnection(chatSocketPath(root, chatId))
      const entry: { socket: Socket; seq: number; accountId?: string } = { socket, seq: 0 }
      active.set(chatId, entry)
      let buf: Buffer = Buffer.alloc(0)

      const send = (msg: HostToBrokerMessage): void => {
        if (socket.writable) socket.write(encodeHostLine(msg))
      }
      const emit = (event: ChatStreamEvent): void => {
        entry.seq += 1
        send({ t: 'event', seq: entry.seq, event })
      }

      socket.on('connect', () => {
        send({ t: 'hello', hostProto: HOST_PROTO, chatId, engine: 'codex', lastSeq: entry.seq, caps: [] })
      })
      socket.on('data', chunk => {
        buf = Buffer.concat([buf, chunk])
        const decoded = decodeHostLines(buf, msg => {
          if (!isRecord(msg) || typeof msg.t !== 'string') return
          if (msg.t === 'runtime' && isRecord(msg.runtime)) {
            entry.accountId = typeof msg.runtime.accountId === 'string' ? msg.runtime.accountId : undefined
            if (entry.accountId !== undefined) startedAccounts.push(entry.accountId)
            return
          }
          if (msg.t !== 'op' || typeof msg.id !== 'string') return
          const op = msg.op
          if (op === 'state') {
            send({
              t: 'res',
              id: msg.id,
              ok: true,
              body: { summary: { turnState: 'idle', pendingApprovals: 0 }, runningTools: 0 },
            })
            return
          }
          if (op === 'interrupt' || op === 'close') {
            send({ t: 'res', id: msg.id, ok: true, body: {} })
            return
          }
          if (op === 'appendEvent' && isRecord(msg.body) && isRecord(msg.body.event)) {
            entry.seq += 1
            emit(msg.body.event as ChatStreamEvent)
            send({ t: 'res', id: msg.id, ok: true, body: { seq: entry.seq } })
            return
          }
          if (op === 'send') {
            send({ t: 'res', id: msg.id, ok: true, body: {} })
            const body = isRecord(msg.body) ? msg.body : {}
            const text =
              typeof body.text === 'string'
                ? body.text
                : isRecord(body.input) && typeof body.input.text === 'string'
                  ? body.input.text
                  : ''
            queueMicrotask(() => {
              behavior.onSend({ chatId, accountId: entry.accountId, text, emit })
            })
            return
          }
          send({ t: 'res', id: msg.id, ok: true, body: {} })
        })
        buf = decoded.rest
      })
      socket.on('close', () => {
        if (active.get(chatId) === entry) active.delete(chatId)
      })
    },
    async stop(chatId) {
      stopOne(chatId)
    },
    async isAlive(chatId) {
      return active.has(chatId)
    },
  }

  return {
    launcher,
    startedAccounts,
    closeAll: () => {
      for (const id of [...active.keys()]) stopOne(id)
    },
  }
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('PR3 运行态 E2E：心跳 Quota 同步与 429/401 自动故障转移', () => {
  it('双 Broker mTLS：Host 单点采集 Quota 经 metrics.update 同步给 Borrower，且 429 后远端 forceQuotaRefresh <96% 提前解冻', async () => {
    let nowMs = BASE_NOW_MS
    const hostRoot = await mkdtemp(join(tmpdir(), 'starhive-pr3-host-'))
    const borrowerRoot = await mkdtemp(join(tmpdir(), 'starhive-pr3-borr-'))
    const accHost = makeAccount('acc_cdxhost01', 'codex', 'dev-host-pr3', '宿主主号')
    const accounts = [accHost]

    await prepareManagedAccountDirs(hostRoot, accHost.id, 'codex')
    await writeFile(
      accountCodexAuthPath(hostRoot, accHost.id),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: makeJwt({ exp: Math.floor((nowMs + 8 * 3600_000) / 1000) }),
          refresh_token: 'rt-host-only',
        },
      }),
      { mode: 0o600 },
    )

    const { runtime: hostWs } = WorkspaceRuntime.initRoot({
      root: hostRoot,
      label: 'host',
      deviceId: 'dev-host-pr3',
      webPassphrase: 'passphrase-pr3-e2e',
      logger: silentLogger,
    })
    const borrId = ensureLocalDeviceIdentity(borrowerRoot, 'dev-borr-pr3')
    await hostWs.approveDevice({
      deviceId: borrId.deviceId,
      label: 'borrower',
      signPubKey: borrId.sign.pubKey,
      boxPubKey: borrId.box.pubKey,
      role: 'member',
    })
    const borrWs = WorkspaceRuntime.importSnapshot({
      root: borrowerRoot,
      identity: borrId,
      snapshot: hostWs.store.getSnapshot(),
      logger: silentLogger,
    })

    let whamUsedPercent = 40
    let whamCalls = 0
    const hostService = new AccountService({
      root: hostRoot,
      home: hostRoot,
      selfDeviceId: hostWs.deviceId,
      getAccounts: () => accounts,
      resolveBinPath: () => null,
      getPeerTransport: () => null,
      quotaProberOverrides: {
        fetchCodexWham: async () => {
          whamCalls += 1
          return {
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              plan_type: 'plus',
              rate_limit: { primary_window: { used_percent: whamUsedPercent, limit_window_seconds: 18000 } },
            }),
          }
        },
      },
      now: () => nowMs,
      random: () => 0.5,
    })

    const hostDevRuntime = new DeviceRuntime({
      deviceId: hostWs.deviceId,
      home: hostRoot,
      brokerRoot: hostRoot,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: createTmuxManager({ socket: 'unused-pr3-1', logger: silentLogger }),
      git: createGitManager({ env: {}, home: hostRoot, logger: silentLogger }),
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
      workspace: hostWs,
      accountService: hostService,
    })

    const server = new PeerServer({
      runtime: hostDevRuntime,
      tls: hostWs.ensureTlsMaterial('127.0.0.1'),
      isRevoked: id => hostWs.isRevoked(id),
      classifyPeerCert: cert => hostWs.classifyPeerCert(cert),
      getSummary: () => ({
        deviceId: hostWs.deviceId,
        hostname: 'host',
        os: 'linux',
        arch: 'x64',
        version: '1.0.0',
        status: 'online',
        lastSeenAt: null,
        accounts: hostService.buildLocalAccountSnapshotsSync(),
      }),
      logger: silentLogger,
    })
    const { port } = await server.listen(['127.0.0.1'], 0)

    let borrPoolRef: MtlsPeerPool | null = null
    const borrowerService = new AccountService({
      root: borrowerRoot,
      home: borrowerRoot,
      selfDeviceId: borrWs.deviceId,
      getAccounts: () => accounts,
      resolveBinPath: () => null,
      getPeerTransport: () =>
        borrPoolRef === null
          ? null
          : {
              isOnline: id => borrPoolRef!.isOnline(id),
              ensureConnected: (id, t) => borrPoolRef!.ensureConnected(id, t),
              requestLend: (id, body, t) => borrPoolRef!.request(id, 'account.lend', body, t),
              requestStatus: (id, body, t) => borrPoolRef!.request(id, 'account.status', body, t),
            },
      now: () => nowMs,
      random: () => 0.5,
    })

    const callbacks = createNoopPeerPoolCallbacks()
    const pool = new MtlsPeerPool({
      selfDeviceId: borrWs.deviceId,
      getTls: () => borrWs.ensureTlsMaterial('127.0.0.1'),
      isRevoked: id => borrWs.isRevoked(id),
      verifyServerCert: (expected, cert) =>
        borrWs.verifyPeerCert(cert, expected)?.deviceId === expected,
      resolveEndpoint: () => ({ host: '127.0.0.1', port }),
      callbacks,
      logger: silentLogger,
    })
    borrPoolRef = pool
    pool.addEventListener({
      onDeviceChanged: summary => {
        if (summary.accounts !== undefined) {
          borrowerService.onPeerAccountSnapshots(summary.deviceId, summary.accounts)
        }
      },
    })
    pool.syncDirectory({
      ...borrWs.toPeerDirectoryDocument(),
      devices: [
        {
          deviceId: hostWs.deviceId,
          hostname: 'host',
          os: 'linux',
          arch: 'x64',
          version: '1.0.0',
          tailnetIp: '127.0.0.1',
          peerPort: port,
          caps: ['chat'],
          features: [],
          lastSeenAt: CREATED_AT,
          webEnabled: false,
        },
      ],
    })
    pool.setActive(true)
    expect(await pool.ensureConnected(hostWs.deviceId, 4_000)).toBe(true)

    cleanups.push(async () => {
      pool.close()
      await server.close()
      hostWs.close()
      borrWs.close()
      await rm(hostRoot, { recursive: true, force: true })
      await rm(borrowerRoot, { recursive: true, force: true })
    })

    // 1. Host 单点采集 Quota 并通过 metrics.update 心跳同步给 Borrower
    await hostService.quotaProber.refreshQuota(accHost, { force: true })
    expect(whamCalls).toBe(1)
    hostDevRuntime.fanoutMetrics(
      {
        cpuLoad: { load1: 0, load5: 0, load15: 0 },
        mem: { totalBytes: 100, usedBytes: 10 },
        disk: { totalBytes: 100, usedBytes: 10 },
        uptimeSec: 10,
      },
      true,
      hostService.buildLocalAccountSnapshotsSync(),
    )

    await waitFor(
      () => borrowerService.scheduler.buildEngineViews('codex', nowMs)[0]?.shortUsedMax === 40,
    )

    // 2. Borrower 命中 429 进入 5min 冷却并向 Host 发 account.status { forceQuotaRefresh: true }；
    //    Host 返回新 Quota 55% (<96%) -> Borrower 立即提前解冻！
    nowMs += 40_000
    whamUsedPercent = 55
    const decision = await borrowerService.handleTurnAccountFailure({
      engine: 'codex',
      accountId: accHost.id,
      failureKind: 'rate_limit',
      excludeAccountIds: [],
    })
    // 无备选账号返回 abort，但后台已触发 Host 单飞刷新
    expect(decision.action).toBe('abort')
    await waitFor(() => borrowerService.scheduler.getCooldownUntilMs(accHost.id, nowMs) === undefined)
    expect(whamCalls).toBe(2)
  })

  it('ChatManager 运行态 E2E：429 自动故障转移、有副作用保护、accountPinned 保护、预检切号与最多切 2 次限制', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-pr3-chat-'))
    const cwd = join(root, 'proj')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(cwd, { recursive: true })
    let nowMs = BASE_NOW_MS

    const accA = makeAccount('acc_cdxe2ea01', 'codex', 'dev-local', '主力号A')
    const accB = makeAccount('acc_cdxe2eb01', 'codex', 'dev-local', '备用号B')
    const accC = makeAccount('acc_cdxe2ec01', 'codex', 'dev-local', '备用号C')
    const accD = makeAccount('acc_cdxe2ed01', 'codex', 'dev-local', '备用号D')
    const accounts = [accA, accB, accC, accD]
    for (const acc of accounts) {
      await prepareManagedAccountDirs(root, acc.id, 'codex')
      await writeFile(
        accountCodexAuthPath(root, acc.id),
        JSON.stringify({ tokens: { access_token: makeJwt({ exp: Math.floor((nowMs + 8 * 3600_000) / 1000) }), refresh_token: 'rt' } }),
      )
    }

    const accountService = new AccountService({
      root,
      home: root,
      selfDeviceId: 'dev-local',
      getAccounts: () => accounts,
      resolveBinPath: () => null,
      getPeerTransport: () => null,
      quotaProberOverrides: {
        // 返回 98% 避免立刻解冻，方便断言冷却生效
        fetchCodexWham: async () => ({
          status: 200,
          headers: {},
          bodyText: JSON.stringify({
            rate_limit: { primary_window: { used_percent: 98, limit_window_seconds: 18000 } },
          }),
        }),
      },
      now: () => nowMs,
    })

    const emittedEvents: Array<{ chatId: string; event: ChatStreamEvent }> = []
    let scenario: 'failover_429' | 'side_effect_guard' | 'cap_two_switches' = 'failover_429'
    const deliveredTexts: Array<{ accountId: string | undefined; text: string }> = []

    const fake = createFakeHostLauncher(root, {
      onSend: ({ accountId, text, emit }) => {
        deliveredTexts.push({ accountId, text })
        if (scenario === 'failover_429') {
          if (accountId === accA.id) {
            emit({ type: 'error', kind: 'network', message: 'HTTP 429 Too Many Requests: rate limit exceeded' })
            return
          }
          emit({
            type: 'message',
            message: { role: 'assistant', text: `ok-by-${accountId}`, at: CREATED_AT, id: 'm-ok' },
          })
          return
        }
        if (scenario === 'side_effect_guard') {
          emit({ type: 'tool_call', id: 'tc1', name: 'bash', status: 'succeeded', summary: 'ran cmd' })
          emit({ type: 'error', kind: 'network', message: 'HTTP 429 Too Many Requests' })
          return
        }
        if (scenario === 'cap_two_switches') {
          emit({ type: 'error', kind: 'network', message: 'HTTP 429 Too Many Requests' })
        }
      },
    })

    const runtimeProvider: AgentRuntimeProvider = {
      async resolve(engine, pin) {
        if (engine !== 'codex') return { unavailable: { reason: 'no-config', message: 'only codex' } }
        const sel = await accountService.selectAccountForRuntime({
          engine: 'codex',
          ...(pin?.accountId !== undefined ? { preferredAccountId: pin.accountId } : {}),
          ...(pin?.accountPinned === true ? { accountPinned: true } : {}),
          ...(pin?.excludeAccountIds !== undefined ? { excludeAccountIds: pin.excludeAccountIds } : {}),
        })
        if (!sel.ok) return { unavailable: { reason: 'no-config', message: sel.reason } }
        const rt: EngineRuntime = {
          engine: 'codex',
          version: '1.0.0',
          binPath: '/usr/bin/codex',
          configDir: root,
          configRev: 1,
          env: {},
          authMode: 'subscription',
          accountId: sel.accountId,
          codexHomeDir: root,
        }
        return rt
      },
    }

    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher: fake.launcher,
      sink: {
        sendEvent: body => {
          emittedEvents.push({ chatId: body.chatId, event: body.event })
          return true
        },
      },
      preflightTurnAccount: input => accountService.preflightTurnAccount(input),
      handleTurnAccountFailure: input => accountService.handleTurnAccountFailure(input),
      now: () => new Date(nowMs),
      logger: silentLogger,
    })

    cleanups.push(async () => {
      await manager.stop()
      fake.closeAll()
      await rm(root, { recursive: true, force: true })
    })

    // 场景 1：零副作用 429 自动故障转移 accA -> accB，持久化 meta.accountId 并写入 notice
    const created1 = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd,
      accountId: accA.id,
    })) as { chatId: string }
    await manager.dispatch('chat.send', {
      chatId: created1.chatId,
      text: 'hello failover',
      clientMessageId: 'cm-1',
    })

    await waitFor(() =>
      emittedEvents.some(
        e => e.chatId === created1.chatId && e.event.type === 'message' && e.event.message.text === `ok-by-${accB.id}`,
      ),
    )
    const meta1 = await readChatMeta(root, created1.chatId)
    expect(meta1?.accountId).toBe(accB.id)
    expect(accountService.scheduler.getCooldownUntilMs(accA.id, nowMs)).toBeGreaterThan(nowMs)
    expect(
      emittedEvents.some(
        e =>
          e.chatId === created1.chatId &&
          e.event.type === 'notice' &&
          e.event.code === 'account_failover' &&
          e.event.message.includes('主力号A') &&
          e.event.message.includes('备用号B'),
      ),
    ).toBe(true)

    // 场景 2：accountPinned=true 的会话在原账号冷却时绝不自动切号，明确报错拦截
    const createdPinned = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd,
      accountId: accA.id,
      accountPinned: true,
    })) as { chatId: string }
    await expect(
      manager.dispatch('chat.send', { chatId: createdPinned.chatId, text: 'pinned test' }),
    ).rejects.toThrow(/锁定账号|不可用/)

    // 场景 3：产生 tool_call 副作用后遇到 429，绝不自动切号重派
    scenario = 'side_effect_guard'
    const beforeDeliveries = deliveredTexts.length
    const createdSideEffect = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd,
      accountId: accB.id,
    })) as { chatId: string }
    await manager.dispatch('chat.send', { chatId: createdSideEffect.chatId, text: 'run bash' })
    await waitFor(() =>
      emittedEvents.some(e => e.chatId === createdSideEffect.chatId && e.event.type === 'error'),
    )
    await new Promise(r => setTimeout(r, 80))
    expect(deliveredTexts.length).toBe(beforeDeliveries + 1)
    expect((await readChatMeta(root, createdSideEffect.chatId))?.accountId).toBe(accB.id)

    // 场景 4：每回合最多切换 2 次上限（连续 429：accB -> accC -> accD，不再无限循环）
    scenario = 'cap_two_switches'
    nowMs += 10 * 60_000 // 清除之前冷却
    const startCount = deliveredTexts.length
    const createdCap = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd,
      accountId: accA.id,
    })) as { chatId: string }
    await manager.dispatch('chat.send', { chatId: createdCap.chatId, text: 'all 429' })
    await waitFor(() => deliveredTexts.length >= startCount + 3)
    await new Promise(r => setTimeout(r, 80))
    // 1 次首派 + 最多 2 次自动故障转移 = 共 3 次派发
    expect(deliveredTexts.length - startCount).toBe(3)

    // 场景 5：回合前预检（原账号被冷却 -> 下轮 chat.send 前自动切号并写 account_switched 提示）
    scenario = 'failover_429'
    nowMs += 10 * 60_000
    const createdPre = (await manager.dispatch('chat.create', {
      engine: 'codex',
      cwd,
      accountId: accA.id,
    })) as { chatId: string }
    accountService.scheduler.markRateLimited(accA.id, '429', nowMs)
    await manager.dispatch('chat.send', { chatId: createdPre.chatId, text: 'preflight switch' })
    await waitFor(() =>
      emittedEvents.some(
        e => e.chatId === createdPre.chatId && e.event.type === 'notice' && e.event.code === 'account_switched',
      ),
    )
    expect((await readChatMeta(root, createdPre.chatId))?.accountId).not.toBe(accA.id)
  })

  it('401 故障先携 rejectedTokenHash 重借一次，失败再标 expired 自动切换同引擎账号', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-pr3-401-'))
    let nowMs = BASE_NOW_MS
    const accBorrowed = makeAccount('acc_cdxbor001', 'codex', 'dev-host-remote', '远端号1')
    const accBackup = makeAccount('acc_cdxloc002', 'codex', 'dev-local', '本机备号2')
    await prepareManagedAccountDirs(root, accBackup.id, 'codex')
    await writeFile(
      accountCodexAuthPath(root, accBackup.id),
      JSON.stringify({ tokens: { access_token: makeJwt({ exp: Math.floor((nowMs + 8 * 3600_000) / 1000) }), refresh_token: 'rt' } }),
    )

    const oldToken = makeJwt({ exp: Math.floor((nowMs + 8 * 3600_000) / 1000), gen: 1 })
    const newToken = makeJwt({ exp: Math.floor((nowMs + 10 * 3600_000) / 1000), gen: 2 })
    const rejectedHashes: Array<string | undefined> = []
    let lendCall = 0

    const service = new AccountService({
      root,
      home: root,
      selfDeviceId: 'dev-local',
      getAccounts: () => [accBorrowed, accBackup],
      resolveBinPath: () => null,
      getPeerTransport: () => ({
        isOnline: () => true,
        requestLend: async (_hostId, body) => {
          lendCall += 1
          rejectedHashes.push(body.rejectedTokenHash)
          if (lendCall === 1) {
            return { engine: 'codex', tokens: { access_token: oldToken }, expiresAtMs: nowMs + 8 * 3600_000, waitedMs: 0 }
          }
          if (lendCall === 2) {
            return { engine: 'codex', tokens: { access_token: newToken }, expiresAtMs: nowMs + 10 * 3600_000, waitedMs: 0 }
          }
          throw new Error('HOST_AUTH_EXPIRED')
        },
      }),
      now: () => nowMs,
    })

    cleanups.push(async () => {
      await rm(root, { recursive: true, force: true })
    })

    // 先借入旧令牌
    await service.borrowAccount(accBorrowed.id)
    expect(lendCall).toBe(1)

    // 首次 401 -> 携 oldToken 的 sha256 作为 rejectedTokenHash 重借一次成功，返回 retry_same
    const d1 = await service.handleTurnAccountFailure({
      engine: 'codex',
      accountId: accBorrowed.id,
      failureKind: 'auth',
      excludeAccountIds: [],
      authRetriedSameAccount: false,
    })
    expect(d1.action).toBe('retry_same')
    expect(rejectedHashes[1]).toBe(sha256Hex(oldToken))

    // 再次 401（已重借过一次）-> 标记 expired 并自动切换至同引擎本机备号2
    const d2 = await service.handleTurnAccountFailure({
      engine: 'codex',
      accountId: accBorrowed.id,
      failureKind: 'auth',
      excludeAccountIds: [],
      authRetriedSameAccount: true,
    })
    expect(d2.action).toBe('switch')
    if (d2.action === 'switch') {
      expect(d2.nextAccountId).toBe(accBackup.id)
    }
    expect(
      service.scheduler.buildEngineViews('codex', nowMs).find(v => v.account.id === accBorrowed.id)?.authState,
    ).toBe('expired')
  })
})
