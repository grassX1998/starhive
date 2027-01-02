import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SubscriptionAccountConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { prepareBorrowedAccountBeforeSend } from '../chat/managerParts/accountLeaseTurn.js'
import type { ChatManagerOpsContext, ChatRuntime } from '../chat/managerParts/types.js'
import { createGitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { MtlsPeerPool } from '../mesh/peerPool.js'
import { PeerServer } from '../mesh/peerServer.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import { createNoopPeerPoolCallbacks } from '../mesh/subtaskTransport.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { createTmuxManager } from '../tmux.js'
import { WorkspaceRuntime, ensureLocalDeviceIdentity } from '../workspace/runtime.js'
import {
  BORROWER_AGY_GRACE_MIN_MS,
  BORROWER_AGY_RESTART_THRESHOLD_MS,
  BORROWER_CODEX_GRACE_MIN_MS,
  BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS,
} from './leaseClient.js'
import { AccountService } from './service.js'
import {
  accountAgyTokenPath,
  accountCodexAuthPath,
  accountLeaseAgyGeminiDir,
  accountLeaseCodexAuthPath,
  accountLeaseDir,
  prepareManagedAccountDirs,
} from './store.js'
import { CODEX_LENT_REFRESH_TOKEN_PLACEHOLDER, sha256Hex } from './tokenCodec.js'

const CREATED_AT = '2027-01-02T00:00:00.000Z'

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeAccount(
  id: string,
  engine: 'agy' | 'codex',
  hostDeviceId: string,
  sharedTo: SubscriptionAccountConfig['sharedTo'] = 'all',
): SubscriptionAccountConfig {
  return {
    id,
    engine,
    label: `${engine}-${id}`,
    hostDeviceId,
    storageKind: 'managed',
    sharedTo,
    enabled: true,
    createdAt: CREATED_AT,
  }
}

function createCapturingLogger(): { logger: Logger; entries: string[] } {
  const entries: string[] = []
  const record = (level: string, msg: string): void => {
    entries.push(`[${level}] ${msg}`)
  }
  return {
    entries,
    logger: {
      debug: msg => record('debug', msg),
      info: msg => record('info', msg),
      warn: msg => record('warn', msg),
      error: msg => record('error', msg),
    },
  }
}

interface DualMtlsHarness {
  hostRoot: string
  borrowerRoot: string
  hostDeviceId: string
  borrowerDeviceId: string
  hostWorkspace: WorkspaceRuntime
  hostServer: PeerServer
  borrowerPool: MtlsPeerPool
  hostService: AccountService
  borrowerService: AccountService
  hostLogs: string[]
  borrowerLogs: string[]
  setAccounts: (next: SubscriptionAccountConfig[]) => void
  setNowMs: (ms: number) => void
  setAgyRefreshMode: (mode: 'ok' | 'invalid_grant') => void
  getAgyRefreshCalls: () => number
  close: () => Promise<void>
}

async function createDualMtlsHarness(initialNowMs: number): Promise<DualMtlsHarness> {
  let nowMs = initialNowMs
  let sharedAccounts: SubscriptionAccountConfig[] = []
  let agyRefreshCalls = 0
  let agyRefreshMode: 'ok' | 'invalid_grant' = 'ok'

  const hostRoot = await mkdtemp(join(tmpdir(), 'starhive-acc-host-'))
  const borrowerRoot = await mkdtemp(join(tmpdir(), 'starhive-acc-borrower-'))
  const hostLog = createCapturingLogger()
  const borrowerLog = createCapturingLogger()

  const { runtime: hostWorkspace } = WorkspaceRuntime.initRoot({
    root: hostRoot,
    label: 'host-node',
    deviceId: 'dev-host-mtls',
    webPassphrase: 'test-passphrase-1234',
    logger: hostLog.logger,
  })
  const borrowerIdentity = ensureLocalDeviceIdentity(borrowerRoot, 'dev-borrower-mtls')
  await hostWorkspace.approveDevice({
    deviceId: borrowerIdentity.deviceId,
    label: 'borrower-node',
    signPubKey: borrowerIdentity.sign.pubKey,
    boxPubKey: borrowerIdentity.box.pubKey,
    role: 'member',
  })
  const borrowerWorkspace = WorkspaceRuntime.importSnapshot({
    root: borrowerRoot,
    identity: borrowerIdentity,
    snapshot: hostWorkspace.store.getSnapshot(),
    logger: borrowerLog.logger,
  })

  const makeDeviceRuntime = (root: string, workspace: WorkspaceRuntime, logger: Logger): DeviceRuntime =>
    new DeviceRuntime({
      deviceId: workspace.deviceId,
      home: root,
      brokerRoot: root,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger,
      chatSupported: true,
      tmux: createTmuxManager({ socket: 'unused-acc-e2e', logger }),
      git: createGitManager({ env: {}, home: root, logger }),
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
      workspace,
    })

  const hostRuntime = makeDeviceRuntime(hostRoot, hostWorkspace, hostLog.logger)
  const borrowerRuntime = makeDeviceRuntime(borrowerRoot, borrowerWorkspace, borrowerLog.logger)

  let hostPoolRef: MtlsPeerPool | null = null
  let borrowerPoolRef: MtlsPeerPool | null = null

  const poolToTransport = (getPool: () => MtlsPeerPool | null) => () => {
    const pool = getPool()
    if (pool === null) return null
    return {
      isOnline: (id: string) => pool.isOnline(id),
      ensureConnected: (id: string, ms?: number) => pool.ensureConnected(id, ms),
      requestLend: (
        hostId: string,
        body: Parameters<AccountService['handlePeerLend']>[1],
        timeoutMs: number,
      ) => pool.request(hostId, 'account.lend', body, timeoutMs),
      sendRevoke: (
        peerId: string,
        body: Parameters<AccountService['handlePeerRevoke']>[1],
        timeoutMs: number,
      ) => pool.request(peerId, 'account.revoke', body, timeoutMs),
    }
  }

  const hostService = new AccountService({
    root: hostRoot,
    home: hostRoot,
    selfDeviceId: hostWorkspace.deviceId,
    getAccounts: () => sharedAccounts,
    resolveBinPath: engine => `/usr/bin/${engine}`,
    getPeerTransport: poolToTransport(() => hostPoolRef),
    now: () => nowMs,
    logger: hostLog.logger,
    refresherOverrides: {
      runAgyRefresh: async input => {
        agyRefreshCalls += 1
        await new Promise(resolve => setTimeout(resolve, 30))
        if (agyRefreshMode === 'invalid_grant') {
          return {
            exitCode: 1,
            timedOut: false,
            stdoutTail: '',
            stderrTail: '',
            logTail: 'ERROR saved token invalid: oauth2: "invalid_grant"',
          }
        }
        const copyPath = join(input.renewingGeminiDir, 'antigravity-cli', 'antigravity-oauth-token')
        await writeFile(
          copyPath,
          JSON.stringify({
            id_token_email: 'agy-host@example.com',
            token: {
              access_token: `ya29.refreshed-${agyRefreshCalls}`,
              expiry: new Date(nowMs + 3 * 3600_000).toISOString(),
            },
          }),
          { mode: 0o600 },
        )
        return { exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', logTail: '' }
      },
    },
  })

  const borrowerService = new AccountService({
    root: borrowerRoot,
    home: borrowerRoot,
    selfDeviceId: borrowerWorkspace.deviceId,
    getAccounts: () => sharedAccounts,
    resolveBinPath: () => null,
    getPeerTransport: poolToTransport(() => borrowerPoolRef),
    connectWaitMs: 120,
    now: () => nowMs,
    logger: borrowerLog.logger,
  })

  hostRuntime.setAccountService(hostService)
  borrowerRuntime.setAccountService(borrowerService)

  const makeSummary = (ws: WorkspaceRuntime, peerPort: number) => ({
    deviceId: ws.deviceId,
    hostname: ws.deviceId,
    os: 'linux',
    arch: 'x64',
    version: '1.0.0',
    status: 'online' as const,
    lastSeenAt: new Date(nowMs).toISOString(),
    caps: ['fs', 'git', 'chat'] as ('fs' | 'git' | 'chat')[],
    peerPort,
  })

  const hostServer: PeerServer = new PeerServer({
    runtime: hostRuntime,
    tls: hostWorkspace.ensureTlsMaterial(),
    isRevoked: id => hostWorkspace.isRevoked(id),
    classifyPeerCert: cert => hostWorkspace.classifyPeerCert(cert),
    getSummary: () => makeSummary(hostWorkspace, hostServer.port),
    logger: hostLog.logger,
  })
  const borrowerServer: PeerServer = new PeerServer({
    runtime: borrowerRuntime,
    tls: borrowerWorkspace.ensureTlsMaterial(),
    isRevoked: id => borrowerWorkspace.isRevoked(id),
    classifyPeerCert: cert => borrowerWorkspace.classifyPeerCert(cert),
    getSummary: () => makeSummary(borrowerWorkspace, borrowerServer.port),
    logger: borrowerLog.logger,
  })

  const { port: hostPort } = await hostServer.listen(['127.0.0.1'], 0)
  const { port: borrowerPort } = await borrowerServer.listen(['127.0.0.1'], 0)
  const endpoints = new Map([
    [hostWorkspace.deviceId, { host: '127.0.0.1', port: hostPort }],
    [borrowerWorkspace.deviceId, { host: '127.0.0.1', port: borrowerPort }],
  ])

  const makePool = (ws: WorkspaceRuntime, logger: Logger): MtlsPeerPool =>
    new MtlsPeerPool({
      selfDeviceId: ws.deviceId,
      getTls: () => ws.ensureTlsMaterial(),
      isRevoked: id => ws.isRevoked(id),
      verifyServerCert: (expectedId, cert) => ws.verifyPeerCert(cert, expectedId)?.deviceId === expectedId,
      resolveEndpoint: entry => endpoints.get(entry.deviceId) ?? null,
      callbacks: createNoopPeerPoolCallbacks(),
      logger,
    })

  const hostPool = makePool(hostWorkspace, hostLog.logger)
  const borrowerPool = makePool(borrowerWorkspace, borrowerLog.logger)
  hostPoolRef = hostPool
  borrowerPoolRef = borrowerPool

  hostPool.syncDirectory(hostWorkspace.toPeerDirectoryDocument())
  borrowerPool.syncDirectory(borrowerWorkspace.toPeerDirectoryDocument())
  hostPool.setActive(true)
  borrowerPool.setActive(true)

  expect(await borrowerPool.ensureConnected(hostWorkspace.deviceId, 5_000)).toBe(true)
  expect(await hostPool.ensureConnected(borrowerWorkspace.deviceId, 5_000)).toBe(true)

  return {
    hostRoot,
    borrowerRoot,
    hostDeviceId: hostWorkspace.deviceId,
    borrowerDeviceId: borrowerWorkspace.deviceId,
    hostWorkspace,
    hostServer,
    borrowerPool,
    hostService,
    borrowerService,
    hostLogs: hostLog.entries,
    borrowerLogs: borrowerLog.entries,
    setAccounts: next => { sharedAccounts = next },
    setNowMs: ms => { nowMs = ms },
    setAgyRefreshMode: mode => { agyRefreshMode = mode },
    getAgyRefreshCalls: () => agyRefreshCalls,
    close: async () => {
      hostService.stop(); borrowerService.stop()
      hostPool.close(); borrowerPool.close()
      await hostServer.close(); await borrowerServer.close()
      hostWorkspace.close(); borrowerWorkspace.close()
      await rm(hostRoot, { recursive: true, force: true })
      await rm(borrowerRoot, { recursive: true, force: true })
    },
  }
}

describe('双 Broker 真实 mTLS 跨机账号租借端到端闭环 (AC-4 & AC-6)', () => {
  const harnesses: DualMtlsHarness[] = []

  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      await h.close()
    }
  })

  it('mTLS 跨机借用 codex & agy：零 refresh_token 泄露、0600 落盘、日志脱敏、单飞刷新与永久熔断', async () => {
    const startMs = Date.parse('2027-01-02T10:00:00.000Z')
    const h = await createDualMtlsHarness(startMs)
    harnesses.push(h)

    const agyAcc = makeAccount('acc_mtlsagy001', 'agy', h.hostDeviceId, 'all')
    const agyBadAcc = makeAccount('acc_mtlsagy002', 'agy', h.hostDeviceId, 'all')
    const cdxAcc = makeAccount('acc_mtlscdx001', 'codex', h.hostDeviceId, [h.borrowerDeviceId])
    h.setAccounts([agyAcc, agyBadAcc, cdxAcc])
    await h.hostService.onAccountsConfigChanged([agyAcc, agyBadAcc, cdxAcc])

    const hostAgyRefresh = '1//host-super-secret-agy-refresh'
    const hostCodexRefresh = 'rt_host_super_secret_codex_refresh'
    const codexAccess = makeJwt({ exp: Math.floor((startMs + 10 * 3600_000) / 1000) })
    const codexId = makeJwt({ email: 'cdx-host@example.com', sub: 'sub-host-1' })

    await prepareManagedAccountDirs(h.hostRoot, agyAcc.id, 'agy')
    await writeFile(
      accountAgyTokenPath(h.hostRoot, agyAcc.id),
      JSON.stringify({
        id_token_email: 'agy-host@example.com',
        token: {
          access_token: 'ya29.expiring-agy-token',
          refresh_token: hostAgyRefresh,
          expiry: new Date(startMs + 10 * 60_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )
    await prepareManagedAccountDirs(h.hostRoot, agyBadAcc.id, 'agy')
    await writeFile(
      accountAgyTokenPath(h.hostRoot, agyBadAcc.id),
      JSON.stringify({
        token: {
          access_token: 'ya29.bad-agy-token',
          refresh_token: '1//revoked-agy-refresh',
          expiry: new Date(startMs + 5 * 60_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )
    await prepareManagedAccountDirs(h.hostRoot, cdxAcc.id, 'codex')
    await writeFile(
      accountCodexAuthPath(h.hostRoot, cdxAcc.id),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: codexAccess,
          refresh_token: hostCodexRefresh,
          id_token: codexId,
          account_id: 'acct-host-1',
        },
      }),
      { mode: 0o600 },
    )

    // 1. 经真实 mTLS 并发 3 次请求 agy 租借：验证 Host 单飞去重只刷新 1 次且不携带 refresh_token
    const rawAgyList = await Promise.all(
      Array.from({ length: 3 }, () =>
        h.borrowerPool.request(h.hostDeviceId, 'account.lend', {
          accountId: agyAcc.id,
          engine: 'agy',
        }),
      ),
    )
    expect(h.getAgyRefreshCalls()).toBe(1)
    for (const r of rawAgyList) {
      expect(r.engine).toBe('agy')
      if (r.engine === 'agy') {
        expect(r.tokenPayloadJson).not.toContain('refresh_token')
        expect(r.tokenPayloadJson).not.toContain(hostAgyRefresh)
      }
    }

    // 2. Borrower 落地 agy & codex 租约并校验 0600 与 refresh_token 剥离/占位
    const agyLease = await h.borrowerService.borrowAccount(agyAcc.id)
    const cdxLease = await h.borrowerService.borrowAccount(cdxAcc.id)
    const agyDisk = await readFile(
      join(agyLease.agyGeminiDir!, 'antigravity-cli', 'antigravity-oauth-token'),
      'utf8',
    )
    expect(agyDisk).not.toContain('refresh_token')
    expect(agyDisk).not.toContain(hostAgyRefresh)

    const cdxDisk = JSON.parse(await readFile(cdxLease.codexAuthJsonPath!, 'utf8')) as {
      auth_mode: string
      OPENAI_API_KEY: null
      tokens: { access_token: string; refresh_token: string }
    }
    expect(cdxDisk.auth_mode).toBe('chatgpt')
    expect(cdxDisk.OPENAI_API_KEY).toBeNull()
    expect(cdxDisk.tokens.access_token).toBe(codexAccess)
    expect(cdxDisk.tokens.refresh_token).toBe(CODEX_LENT_REFRESH_TOKEN_PLACEHOLDER)
    expect(JSON.stringify(cdxDisk)).not.toContain(hostCodexRefresh)
    if (process.platform !== 'win32') {
      expect((await stat(cdxLease.codexAuthJsonPath!)).mode & 0o777).toBe(0o600)
    }

    // 3. 永久失效熔断经 mTLS 精确传播 HOST_AUTH_EXPIRED 且不再重试刷新
    h.setAgyRefreshMode('invalid_grant')
    await expect(h.borrowerService.borrowAccount(agyBadAcc.id)).rejects.toMatchObject({
      code: 'HOST_AUTH_EXPIRED',
    })
    const callsAfterTrip = h.getAgyRefreshCalls()
    await expect(h.borrowerService.borrowAccount(agyBadAcc.id)).rejects.toMatchObject({
      code: 'HOST_AUTH_EXPIRED',
    })
    expect(h.getAgyRefreshCalls()).toBe(callsAfterTrip)

    // 4. account.status 返回脱敏运行态且全链路日志零明文 token
    const statusRes = await h.borrowerPool.request(h.hostDeviceId, 'account.status', {
      accountId: cdxAcc.id,
    })
    expect(statusRes.snapshot.authState).toBe('ok')
    expect(statusRes.snapshot.accountEmail).toBe('cdx-host@example.com')

    const allLogs = [...h.hostLogs, ...h.borrowerLogs].join('\n')
    expect(allLogs).not.toContain(hostAgyRefresh)
    expect(allLogs).not.toContain(hostCodexRefresh)
    expect(allLogs).not.toContain(codexAccess)
    expect(allLogs).not.toContain('ya29.refreshed-1')
  })

  it('取消共享经 mTLS 广播 account.revoke 并 unlent 清理，吊销节点后 mTLS 403 拒绝', async () => {
    const startMs = Date.parse('2027-01-02T10:00:00.000Z')
    const h = await createDualMtlsHarness(startMs)
    harnesses.push(h)

    const cdxAcc = makeAccount('acc_unshare001', 'codex', h.hostDeviceId, [h.borrowerDeviceId])
    h.setAccounts([cdxAcc])
    await h.hostService.onAccountsConfigChanged([cdxAcc])

    await prepareManagedAccountDirs(h.hostRoot, cdxAcc.id, 'codex')
    await writeFile(
      accountCodexAuthPath(h.hostRoot, cdxAcc.id),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: makeJwt({ exp: Math.floor((startMs + 12 * 3600_000) / 1000) }),
          refresh_token: 'rt_host_secret',
        },
      }),
      { mode: 0o600 },
    )

    await h.borrowerService.borrowAccount(cdxAcc.id)
    const leaseDir = accountLeaseDir(h.borrowerRoot, cdxAcc.id)
    expect((await stat(leaseDir)).isDirectory()).toBe(true)

    const unshared: SubscriptionAccountConfig = { ...cdxAcc, sharedTo: [] }
    h.setAccounts([unshared])
    await h.hostService.onAccountsConfigChanged([unshared])
    await expect(stat(leaseDir)).rejects.toThrow()

    await expect(
      h.borrowerPool.request(h.hostDeviceId, 'account.lend', {
        accountId: cdxAcc.id,
        engine: 'codex',
      }),
    ).rejects.toMatchObject({ code: 'NOT_ALLOWED' })

    await h.hostWorkspace.revokeDevice(h.borrowerDeviceId, 'test_revoke')
    expect(h.hostServer.kickDevice(h.borrowerDeviceId)).toBeGreaterThanOrEqual(1)
    await expect(
      h.borrowerPool.request(h.hostDeviceId, 'account.status', { accountId: cdxAcc.id }),
    ).rejects.toBeTruthy()
  })

  it('Host 离线宽限缓存复用（codex >=60m / agy >=10m）与余量不足/rejectedTokenHash 拒绝', async () => {
    const startMs = Date.parse('2027-01-02T10:00:00.000Z')
    const h = await createDualMtlsHarness(startMs)
    harnesses.push(h)

    const cdxAcc = makeAccount('acc_gracecdx01', 'codex', h.hostDeviceId)
    const agyAcc = makeAccount('acc_graceagy01', 'agy', h.hostDeviceId)
    h.setAccounts([cdxAcc, agyAcc])

    const cdxAccess = makeJwt({ exp: Math.floor((startMs + 2 * 3600_000) / 1000) })
    await prepareManagedAccountDirs(h.hostRoot, cdxAcc.id, 'codex')
    await writeFile(
      accountCodexAuthPath(h.hostRoot, cdxAcc.id),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { access_token: cdxAccess, refresh_token: 'rt_grace_cdx' },
      }),
      { mode: 0o600 },
    )
    await prepareManagedAccountDirs(h.hostRoot, agyAcc.id, 'agy')
    await writeFile(
      accountAgyTokenPath(h.hostRoot, agyAcc.id),
      JSON.stringify({
        token: {
          access_token: 'ya29.grace-agy',
          refresh_token: '1//rt_grace_agy',
          expiry: new Date(startMs + 50 * 60_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )

    await h.borrowerService.borrowAccount(cdxAcc.id)
    await h.borrowerService.borrowAccount(agyAcc.id)

    await h.hostServer.close()
    h.borrowerPool.disconnectPeer(h.hostDeviceId)

    h.setNowMs(startMs + 30 * 60_000)
    expect((await h.borrowerService.borrowAccount(cdxAcc.id, { forceRefresh: true })).fromOfflineGraceCache).toBe(true)
    expect((await h.borrowerService.borrowAccount(agyAcc.id, { forceRefresh: true })).fromOfflineGraceCache).toBe(true)

    await expect(
      h.borrowerService.borrowAccount(cdxAcc.id, { rejectedTokenHash: sha256Hex(cdxAccess) }),
    ).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })

    h.setNowMs(startMs + 50 * 60_000 - (BORROWER_AGY_GRACE_MIN_MS - 60_000))
    await expect(
      h.borrowerService.borrowAccount(agyAcc.id, { forceRefresh: true }),
    ).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })

    h.setNowMs(startMs + 2 * 3600_000 - (BORROWER_CODEX_GRACE_MIN_MS - 60_000))
    await expect(
      h.borrowerService.borrowAccount(cdxAcc.id, { forceRefresh: true }),
    ).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })
  })

  it('回合前租约检查：codex <6h 热覆写零重启，agy <38m 空闲续借并触发平滑重建', async () => {
    const startMs = Date.parse('2027-01-02T10:00:00.000Z')
    const h = await createDualMtlsHarness(startMs)
    harnesses.push(h)

    const cdxAcc = makeAccount('acc_turncdx001', 'codex', h.hostDeviceId)
    const agyAcc = makeAccount('acc_turnagy001', 'agy', h.hostDeviceId)
    h.setAccounts([cdxAcc, agyAcc])

    const cdxV1 = makeJwt({ exp: Math.floor((startMs + 8 * 3600_000) / 1000) })
    const cdxV2 = makeJwt({ exp: Math.floor((startMs + 24 * 3600_000) / 1000) })
    await prepareManagedAccountDirs(h.hostRoot, cdxAcc.id, 'codex')
    await writeFile(
      accountCodexAuthPath(h.hostRoot, cdxAcc.id),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: cdxV1, refresh_token: 'rt_turn_cdx' } }),
      { mode: 0o600 },
    )
    await prepareManagedAccountDirs(h.hostRoot, agyAcc.id, 'agy')
    await writeFile(
      accountAgyTokenPath(h.hostRoot, agyAcc.id),
      JSON.stringify({
        token: {
          access_token: 'ya29.turn-agy-v1',
          refresh_token: '1//rt_turn_agy',
          expiry: new Date(startMs + 60 * 60_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )

    const cdxLease1 = await h.borrowerService.borrowAccount(cdxAcc.id)
    const agyLease1 = await h.borrowerService.borrowAccount(agyAcc.id)

    await writeFile(
      accountCodexAuthPath(h.hostRoot, cdxAcc.id),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: cdxV2, refresh_token: 'rt_turn_cdx' } }),
      { mode: 0o600 },
    )

    const restartHostEngine = vi.fn(async () => true)
    const requestHost = vi.fn(async () => ({
      summary: { turnState: 'idle', pendingApprovals: 0, runningSubagents: 0, runningBgTasks: 0 },
      runningTools: 0,
    }))
    const cdxRuntime = {
      chatId: 'chat-cdx',
      connected: true,
      stopping: false,
      currentTurnId: null,
      runtime: { engine: 'codex', accountId: cdxAcc.id, accountIsBorrowed: true, accountLeaseExpiresAtMs: cdxLease1.expiresAtMs },
    } as unknown as ChatRuntime
    const agyRuntime = {
      chatId: 'chat-agy',
      connected: true,
      stopping: false,
      currentTurnId: null,
      runtime: { engine: 'agy', accountId: agyAcc.id, accountIsBorrowed: true, accountLeaseExpiresAtMs: agyLease1.expiresAtMs },
    } as unknown as ChatRuntime

    const fakeCtx = {
      runtimes: new Map<string, ChatRuntime>([
        ['chat-cdx', cdxRuntime],
        ['chat-agy', agyRuntime],
      ]),
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      requestHost,
      restartHostEngine,
      ensureBorrowedTurnLease: (input: Parameters<AccountService['ensureBorrowedTurnLease']>[0]) =>
        h.borrowerService.ensureBorrowedTurnLease(input),
    } as unknown as ChatManagerOpsContext

    h.setNowMs(startMs + 8 * 3600_000 - (BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS - 3600_000))
    await prepareBorrowedAccountBeforeSend(fakeCtx, 'chat-cdx')
    expect(restartHostEngine).toHaveBeenCalledTimes(0)
    const updatedCdxDisk = JSON.parse(
      await readFile(accountLeaseCodexAuthPath(h.borrowerRoot, cdxAcc.id), 'utf8'),
    ) as { tokens: { access_token: string; refresh_token: string } }
    expect(updatedCdxDisk.tokens.access_token).toBe(cdxV2)
    expect(updatedCdxDisk.tokens.refresh_token).toBe(CODEX_LENT_REFRESH_TOKEN_PLACEHOLDER)

    h.setNowMs(startMs + 60 * 60_000 - (BORROWER_AGY_RESTART_THRESHOLD_MS - 8 * 60_000))
    await prepareBorrowedAccountBeforeSend(fakeCtx, 'chat-agy')
    expect(restartHostEngine).toHaveBeenCalledTimes(1)
    expect(restartHostEngine).toHaveBeenCalledWith(agyRuntime)
    const updatedAgyDisk = await readFile(
      join(accountLeaseAgyGeminiDir(h.borrowerRoot, agyAcc.id), 'antigravity-cli', 'antigravity-oauth-token'),
      'utf8',
    )
    expect(updatedAgyDisk).toContain('ya29.refreshed-1')
    expect(updatedAgyDisk).not.toContain('refresh_token')
  })
})
