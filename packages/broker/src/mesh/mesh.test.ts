import { X509Certificate } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer as createNetServer, type Server as NetServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { BROKER_FEATURES, type BrokerEvtBody, type BrokerEvtOp } from '@starhive/protocol'
import type { ZeroHubWebController } from '@starhive/web-server'

import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { ensureWorkspaceSelfSignedTls } from '../workspace/tls.js'
import { LocalControlServer, sendControlCommand } from './controlSocket.js'
import { ClientOnlyPeerRouter } from './clientOnlyRouter.js'
import { LocalProjectsStore, normalizeLocalProjectPath } from './localProjects.js'
import { LocalUsageStore } from './localUsage.js'
import { LocalWebService } from './localWeb.js'
import { PeerPoolEventHub } from './peerPoolEvents.js'
import { MeshPeerRouter } from './peerRouter.js'
import { PeerServer } from './peerServer.js'
import { classifyPeerFromSocket } from './peerServerHttp.js'
import { DeviceRuntime } from './peerSession.js'
import { createDelegatingZeroHubWebController } from './zeroHubWebController.js'

describe('Phase 1 broker local stores & control socket', () => {
  const dirs: string[] = []
  const servers: LocalControlServer[] = []
  const extraCleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of extraCleanups.splice(0).reverse()) await fn()
    for (const s of servers.splice(0)) await s.close()
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
  })

  function makeDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'sh-p1-'))
    dirs.push(dir)
    return dir
  }

  it('persists local projects idempotently and merges migrated projects', () => {
    const root = makeDir()
    expect(normalizeLocalProjectPath('/home/user/repo///')).toBe('/home/user/repo')
    expect(normalizeLocalProjectPath('/')).toBe('/')

    const store = new LocalProjectsStore(root)
    const changes: number[] = []
    store.onChange(items => changes.push(items.length))

    const added = store.add('/home/user/app/', '2026-11-25T10:00:00.000Z')
    expect(added.changed).toBe(true)
    expect(added.project.path).toBe('/home/user/app')
    expect(store.add('/home/user/app', '2026-11-25T11:00:00.000Z').changed).toBe(false)

    // Reload from disk
    const reloaded = new LocalProjectsStore(root)
    expect(reloaded.list()).toEqual([{ path: '/home/user/app', addedAt: '2026-11-25T10:00:00.000Z' }])

    expect(
      reloaded.mergeFromRemote([
        { path: '/home/user/app', addedAt: '2026-11-20T00:00:00.000Z' },
        { path: '/home/user/other', addedAt: '2026-11-21T00:00:00.000Z' },
      ]),
    ).toBe(true)
    expect(reloaded.list().map(p => p.path)).toEqual(['/home/user/other', '/home/user/app'])

    expect(reloaded.remove('/home/user/other')).toBe(true)
    expect(reloaded.list().map(p => p.path)).toEqual(['/home/user/app'])
    expect(changes).toEqual([1])
  })

  it('rejects hidden device-workspace registration and prunes legacy dirty entries on load', () => {
    const root = makeDir()
    const hiddenPath = join(root, 'state', 'device-workspace')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [
          { path: hiddenPath, addedAt: '2026-11-20T00:00:00.000Z' },
          { path: '/home/user/real-repo', addedAt: '2026-11-21T00:00:00.000Z' },
        ],
      }),
    )

    const store = new LocalProjectsStore(root)
    expect(store.list().map(p => p.path)).toEqual(['/home/user/real-repo'])
    expect(() => store.add(hiddenPath)).toThrow(/隐藏系统工作区/)
    expect(() => store.add(join(hiddenPath, 'sub'))).toThrow(/隐藏系统工作区/)
    expect(
      store.mergeFromRemote([{ path: hiddenPath, addedAt: '2026-11-19T00:00:00.000Z' }]),
    ).toBe(false)
    expect(store.list().map(p => p.path)).toEqual(['/home/user/real-repo'])
  })

  it('persists and queries local usage ledger by sinceMs', async () => {
    const root = makeDir()
    const usage = new LocalUsageStore(root)
    usage.record({
      chatId: 'chat12345678',
      seq: 1,
      ts: '2026-11-24T00:00:00.000Z',
      cwd: '/repo',
      engine: 'agy',
      authMode: 'provider',
      inputTokens: 100,
      outputTokens: 50,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 150,
    })
    usage.record({
      chatId: 'chat12345678',
      seq: 2,
      ts: '2026-11-25T12:00:00.000Z',
      cwd: '/repo',
      engine: 'agy',
      authMode: 'provider',
      inputTokens: 200,
      outputTokens: 80,
      reasoningTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 280,
    })
    await usage.flush()

    const reloaded = new LocalUsageStore(root)
    const all = await reloaded.query()
    expect(all).toHaveLength(2)
    const recent = await reloaded.query(Date.parse('2026-11-25T00:00:00.000Z'))
    expect(recent).toHaveLength(1)
    expect(recent[0]?.seq).toBe(2)
  })

  it('handles local CLI control commands over 0600 Unix domain socket', async () => {
    const root = makeDir()
    const srv = new LocalControlServer({
      root,
      handler: (action, params) => ({ echo: action, params }),
    })
    servers.push(srv)
    await srv.listen()

    const res = await sendControlCommand<{ echo: string; params: Record<string, unknown> }>(
      root,
      'web.enable',
      { bind: 'loopback', port: 8443 },
    )
    expect(res).toEqual({ echo: 'web.enable', params: { bind: 'loopback', port: 8443 } })
  })

  it('fans out live summary-affecting chat events to unsubscribed chat.v2 peer sessions', async () => {
    const runtime = new DeviceRuntime({
      deviceId: 'dev-a',
      home: '/tmp',
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: {} as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
    })
    const sent: Array<{ op: BrokerEvtOp; body: unknown }> = []
    const session = runtime.createSession({
      peerDeviceId: 'dev-b',
      negotiated: BROKER_FEATURES,
      sink: {
        sendEvent: <Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>) => {
          sent.push({ op, body })
          return true
        },
        sendBinary: () => undefined,
        bufferedAmount: () => 0,
      },
    })

    // 未订阅该 chatId 时，高频 text_delta 与定向回放帧不扇出；但影响侧栏状态的 turn_state / question_res 应扇出。
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 1,
      event: { type: 'text_delta', text: 'hello' },
    })
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 2,
      subscriptionId: 'sub-other',
      event: { type: 'turn_state', state: 'running', turnId: 't1' },
    })
    expect(sent).toHaveLength(0)

    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 3,
      event: { type: 'turn_state', state: 'running', turnId: 't1' },
    })
    runtime.fanoutChatEvent({
      chatId: 'chat00000001',
      seq: 4,
      event: { type: 'question_res', requestId: 'abcd1234-1', status: 'answered', by: 'user' },
    })
    expect(sent).toHaveLength(2)
    expect(sent.map(item => (item.body as BrokerEvtBody<'chat.event'>).event.type)).toEqual([
      'turn_state',
      'question_res',
    ])
    await session.close()
  })

  it('attachDesktopLocal falls back to an ephemeral loopback port when configured port hits EADDRINUSE', async () => {
    const root = makeDir()
    const webDir = join(root, 'web')
    mkdirSync(webDir, { recursive: true })
    writeFileSync(join(webDir, 'index.html'), '<!doctype html><div id="root"></div>')

    const occupiedServer: NetServer = createNetServer()
    await new Promise<void>(resolve => occupiedServer.listen(0, '127.0.0.1', resolve))
    extraCleanups.push(() => new Promise<void>(resolve => occupiedServer.close(() => resolve())))
    const occupiedPort = (occupiedServer.address() as { port: number }).port

    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'mac-dev',
      webPassphrase: 'test-passphrase-12345',
      logger: silentLogger,
    })
    ws.ensureTlsMaterial('127.0.0.1')

    const runtime = new DeviceRuntime({
      deviceId: ws.deviceId,
      home: root,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: {} as never,
      git: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: null,
      localUsage: null,
    })

    const localWeb = new LocalWebService({
      root,
      selfDeviceId: ws.deviceId,
      version: '0.25.0',
      webDir,
      runtime,
      workspace: ws,
      getSelfSummary: () => ({
        deviceId: ws.deviceId,
        hostname: 'mac-dev',
        os: 'darwin',
        arch: 'arm64',
        version: '0.25.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
      }),
      initialConfig: { enabled: false, bind: 'loopback', port: occupiedPort },
      logger: silentLogger,
    })
    extraCleanups.push(() => localWeb.close())

    const attach = await localWeb.attachDesktopLocal()
    expect(attach.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/)
    const parsedUrl = new URL(attach.url)
    expect(Number(parsedUrl.port)).not.toBe(occupiedPort)
    expect(Number(parsedUrl.port)).toBeGreaterThan(0)
    expect(attach.ticket.length).toBeGreaterThan(10)
    expect(attach.serverPin).toMatch(/^sha256\/\//)
    expect(localWeb.getConfig().config.port).toBe(Number(parsedUrl.port))
  })

  it('PeerServer enforces NS1 verifier, omits ca in reloadTls, and fails closed without legacyId fallback', () => {
    const dir = makeDir()
    const peerId = generateDeviceIdentity('dev-unverified')
    const peerTls = ensureWorkspaceSelfSignedTls({
      stateDir: join(dir, 'peer'),
      identity: peerId,
      persistKey: false,
    })
    const material = {
      keyPem: 'KEY',
      certPem: 'CERT',
      caPem: 'CA',
      fingerprint: 'fp',
      expiresAt: new Date().toISOString(),
    }

    // 1. Zero-Hub NS1-only: reloadTls never passes ca to setSecureContext
    const zeroHubCtx = vi.fn()
    const zeroHubServer = new PeerServer({
      runtime: {} as never,
      tls: material,
      isRevoked: () => false,
      verifyPeerCert: () => 'dev-1',
      getSummary: () => ({}) as never,
      logger: silentLogger,
    })
    ;(zeroHubServer as unknown as { servers: Map<string, { setSecureContext: typeof zeroHubCtx }> }).servers.set(
      '127.0.0.1',
      { setSecureContext: zeroHubCtx },
    )
    zeroHubServer.reloadTls(material)
    expect(zeroHubCtx).toHaveBeenCalledTimes(1)
    expect(zeroHubCtx.mock.calls[0]?.[0]).not.toHaveProperty('ca')

    // 2. Missing both classifyPeerCert and verifyPeerCert fails closed at construction
    expect(
      () =>
        new PeerServer({
          runtime: {} as never,
          tls: material,
          isRevoked: () => false,
          getSummary: () => ({}) as never,
          logger: silentLogger,
        } as never),
    ).toThrow(/classifyPeerCert or verifyPeerCert/)

    // 3. classifyPeerFromSocket fails closed without NS1 verifier even when cert has valid SAN URI
    const fakeReq = {
      socket: {
        getPeerX509Certificate: () => new X509Certificate(peerTls.certPem),
      },
    } as unknown as IncomingMessage
    expect(classifyPeerFromSocket(fakeReq, undefined, undefined, () => false)).toEqual({
      status: 'invalid',
    })
    expect(classifyPeerFromSocket(fakeReq, undefined, () => peerId.deviceId, () => false)).toEqual({
      status: 'ok',
      deviceId: peerId.deviceId,
    })
  })

  it('createDelegatingZeroHubWebController delegates all 9 AgentConfig import/sync and Releases/Updates methods', async () => {
    const spies = {
      syncAgentConfigProviderModels: vi.fn(async () => ({ models: ['m1'] })),
      scanAgentConfigImport: vi.fn(async () => ({ deviceId: 'dev-1', items: [] })),
      applyAgentConfigImport: vi.fn(async () => ({ ok: true as const })),
      getGitHubReleases: vi.fn(() => ({ syncing: false, releases: [] })),
      updateReleaseSource: vi.fn(async () => ({ enabled: true, repo: 'a/b' })),
      syncGitHubReleases: vi.fn(async () => ({ importedCount: 1 })),
      setAutoUpdate: vi.fn(async () => ({ gateway: false, devices: { 'dev-1': true } })),
      listUpdates: vi.fn(() => [{ updateId: 'u-1' }]),
      createDirectUpdate: vi.fn(async () => ({ update: { updateId: 'u-2' } })),
    }
    let active: ZeroHubWebController | undefined = {
      getWorkspaceStatus: vi.fn() as never,
      createWorkspaceInvite: vi.fn() as never,
      approveWorkspaceJoin: vi.fn() as never,
      rejectWorkspaceJoin: vi.fn() as never,
      revokeWorkspaceMember: vi.fn() as never,
      ...(spies as unknown as Partial<ZeroHubWebController>),
    }
    const delegating = createDelegatingZeroHubWebController(() => active)

    await expect(delegating.syncAgentConfigProviderModels({ providerId: 'p1' } as never)).resolves.toEqual({ models: ['m1'] })
    await expect(delegating.scanAgentConfigImport('dev-1')).resolves.toEqual({ deviceId: 'dev-1', items: [] })
    await expect(delegating.applyAgentConfigImport({ deviceId: 'dev-1' } as never)).resolves.toEqual({ ok: true })
    expect(delegating.getGitHubReleases()).toEqual({ syncing: false, releases: [] })
    await expect(delegating.updateReleaseSource({ enabled: true } as never)).resolves.toEqual({ enabled: true, repo: 'a/b' })
    await expect(delegating.syncGitHubReleases({ force: true })).resolves.toEqual({ importedCount: 1 })
    await expect(delegating.setAutoUpdate('dev-1', true)).resolves.toEqual({ gateway: false, devices: { 'dev-1': true } })
    expect(delegating.listUpdates({ target: 'dev-1', limit: 5 })).toEqual([{ updateId: 'u-1' }])
    await expect(
      delegating.createDirectUpdate('dev-1', '1.2.3', { allowDowngrade: true }),
    ).resolves.toEqual({ update: { updateId: 'u-2' } })

    expect(spies.syncAgentConfigProviderModels).toHaveBeenCalledWith({ providerId: 'p1' })
    expect(spies.scanAgentConfigImport).toHaveBeenCalledWith('dev-1')
    expect(spies.applyAgentConfigImport).toHaveBeenCalledWith({ deviceId: 'dev-1' })
    expect(spies.getGitHubReleases).toHaveBeenCalledTimes(1)
    expect(spies.updateReleaseSource).toHaveBeenCalledWith({ enabled: true })
    expect(spies.syncGitHubReleases).toHaveBeenCalledWith({ force: true })
    expect(spies.setAutoUpdate).toHaveBeenCalledWith('dev-1', true)
    expect(spies.listUpdates).toHaveBeenCalledWith({ target: 'dev-1', limit: 5 })
    expect(spies.createDirectUpdate).toHaveBeenCalledWith('dev-1', '1.2.3', { allowDowngrade: true })

    // Backing controller omitting optional method raises UNSUPPORTED_BY_DEVICE
    active = {
      getWorkspaceStatus: vi.fn() as never,
      createWorkspaceInvite: vi.fn() as never,
      approveWorkspaceJoin: vi.fn() as never,
      rejectWorkspaceJoin: vi.fn() as never,
      revokeWorkspaceMember: vi.fn() as never,
    }
    expect(() => delegating.getGitHubReleases()).toThrow(/getGitHubReleases unavailable/)

    // Unpaired state raises CONFLICT
    active = undefined
    expect(() => delegating.listUpdates()).toThrow('workspace not paired')
  })

  it('clears activeExecs on peer disconnect for both MeshPeerRouter and ClientOnlyPeerRouter', async () => {
    const eventHub = new PeerPoolEventHub()
    const fakePool = {
      isOnline: () => true,
      request: vi.fn(async () => ({})),
      addEventListener: (listener: Parameters<PeerPoolEventHub['add']>[0]) => eventHub.add(listener),
    } as never
    const fakeRuntime = {
      createSession: () => ({ close: async () => undefined, hasFeature: () => true, negotiated: [] }),
    } as never
    const meshRouter = new MeshPeerRouter({
      selfDeviceId: 'dev-self',
      runtime: fakeRuntime,
      getSelfSummary: () => ({ deviceId: 'dev-self', hostname: 'self', os: 'linux', arch: 'x64', version: '1.0.0', status: 'online' }) as never,
      pool: fakePool,
      callbacks: {} as never,
    })
    const clientRouter = new ClientOnlyPeerRouter()
    clientRouter.attachPool(fakePool, 'dev-client')

    await meshRouter.startExec('dev-remote', 'exec-1', { execId: 'exec-1', cwd: '/tmp', command: 'echo 1' } as never)
    await clientRouter.startExec('dev-remote', 'exec-2', { execId: 'exec-2', cwd: '/tmp', command: 'echo 2' } as never)
    expect(meshRouter.hasActiveExec('dev-remote', 'exec-1')).toBe(true)
    expect(clientRouter.hasActiveExec('dev-remote', 'exec-2')).toBe(true)

    eventHub.emit('onPeerDisconnected', 'dev-remote', 1)
    expect(meshRouter.hasActiveExec('dev-remote', 'exec-1')).toBe(false)
    expect(clientRouter.hasActiveExec('dev-remote', 'exec-2')).toBe(false)

    await meshRouter.close()
    clientRouter.detachPool()
  })
})
