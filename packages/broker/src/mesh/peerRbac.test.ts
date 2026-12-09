import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  formatFeatureHeader,
  type BrokerRequestFrame,
  type DeviceSummary,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'

import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { dispatchMeshRequest, type WebConfigController } from '../rpc/meshHandlers.js'
import { BrokerRequestError } from '../rpc/router.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { LocalProjectsStore } from './localProjects.js'
import { LocalUsageStore } from './localUsage.js'
import { PeerServer } from './peerServer.js'
import { DeviceRuntime } from './peerSession.js'

interface PeerRpcResponse {
  t: 'res'
  id: string
  ok: boolean
  body?: unknown
  error?: { code: string; message: string }
}

function makeWebController(): WebConfigController {
  let cfg = { enabled: true, bind: 'loopback' as const, port: 8443 }
  return {
    getConfig: () => ({ config: cfg, urls: ['https://127.0.0.1:8443'] }),
    setConfig: async patch => {
      cfg = { ...cfg, ...patch } as typeof cfg
      return { config: cfg, urls: ['https://127.0.0.1:8443'] }
    },
  }
}

async function connectPeerWs(
  port: number,
  tls: { certPem: string; keyPem: string },
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}/ws/peer`, {
      cert: tls.certPem,
      key: tls.keyPem,
      rejectUnauthorized: false,
      headers: { [FEATURE_HEADER]: formatFeatureHeader(BROKER_FEATURES) },
    })
    ws.once('open', () => resolve(ws))
    ws.once('error', err => reject(err))
  })
}

async function sendPeerReq(
  ws: WebSocket,
  id: string,
  op: string,
  body: Record<string, unknown>,
): Promise<PeerRpcResponse> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${id} (${op})`)), 5_000)
    const onMessage = (data: WebSocket.RawData): void => {
      const parsed = JSON.parse(data.toString('utf8')) as PeerRpcResponse
      if (parsed.t === 'res' && parsed.id === id) {
        clearTimeout(timer)
        ws.off('message', onMessage)
        resolve(parsed)
      }
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ t: 'req', id, op, body }))
  })
}

describe('Zero-Hub PeerServer & PeerSession untrusted RBAC', () => {
  const dirs: string[] = []
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    for (const fn of cleanups.splice(0).reverse()) await fn()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix))
    dirs.push(dir)
    return dir
  }

  async function setupWorkspaceWithMembers(): Promise<{
    rootDir: string
    secretFile: string
    rootWs: WorkspaceRuntime
    trustedWs: WorkspaceRuntime
    untrustedWs: WorkspaceRuntime
  }> {
    const rootDir = makeTempDir('sh-rbac-root-')
    const trustedDir = makeTempDir('sh-rbac-trusted-')
    const untrustedDir = makeTempDir('sh-rbac-untrusted-')
    const secretFile = join(rootDir, 'recovery-phrase.txt')
    writeFileSync(secretFile, 'top-secret-recovery-words', 'utf8')

    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'Root Node',
      webPassphrase: 'root-passphrase-1234',
      deviceId: 'dev-root',
    })
    cleanups.push(() => rootWs.close())

    const trustedIdentity = generateDeviceIdentity('dev-trusted')
    const { snapshot: trustedSnap } = await rootWs.approveDevice({
      deviceId: trustedIdentity.deviceId,
      signPubKey: trustedIdentity.sign.pubKey,
      boxPubKey: trustedIdentity.box.pubKey,
      role: 'trusted',
      label: 'Trusted Node',
    })
    const trustedWs = WorkspaceRuntime.importSnapshot({
      root: trustedDir,
      identity: trustedIdentity,
      snapshot: trustedSnap,
    })
    cleanups.push(() => trustedWs.close())

    const untrustedIdentity = generateDeviceIdentity('dev-untrusted')
    const { snapshot: untrustedSnap } = await rootWs.approveDevice({
      deviceId: untrustedIdentity.deviceId,
      signPubKey: untrustedIdentity.sign.pubKey,
      boxPubKey: untrustedIdentity.box.pubKey,
      role: 'untrusted',
      label: 'Untrusted Node',
    })
    const untrustedWs = WorkspaceRuntime.importSnapshot({
      root: untrustedDir,
      identity: untrustedIdentity,
      snapshot: untrustedSnap,
    })
    cleanups.push(() => untrustedWs.close())

    return { rootDir, secretFile, rootWs, trustedWs, untrustedWs }
  }

  it('enforces isTrustedRole in dispatchMeshRequest for node.webConfig.set and projects.add/remove', async () => {
    const { rootDir, rootWs } = await setupWorkspaceWithMembers()
    const projects = new LocalProjectsStore(rootDir)
    const webController = makeWebController()
    const baseCtx = {
      negotiated: BROKER_FEATURES,
      projects,
      localUsage: new LocalUsageStore(rootDir),
      webController,
      workspace: rootWs,
    }

    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'm1', op: 'node.webConfig.set', body: { enabled: false } } as BrokerRequestFrame,
        { ...baseCtx, peerDeviceId: 'dev-untrusted' },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'm2', op: 'projects.add', body: { path: rootDir } } as BrokerRequestFrame,
        { ...baseCtx, peerDeviceId: 'dev-untrusted' },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    await expect(
      dispatchMeshRequest(
        { t: 'req', id: 'm3', op: 'projects.remove', body: { path: rootDir } } as BrokerRequestFrame,
        { ...baseCtx, peerDeviceId: 'dev-untrusted' },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })

    // trusted / root callers succeed
    const added = await dispatchMeshRequest(
      { t: 'req', id: 'm4', op: 'projects.add', body: { path: rootDir } } as BrokerRequestFrame,
      { ...baseCtx, peerDeviceId: 'dev-trusted' },
    )
    expect(added).toMatchObject({ project: { path: rootDir } })

    const updated = await dispatchMeshRequest(
      { t: 'req', id: 'm5', op: 'node.webConfig.set', body: { enabled: false } } as BrokerRequestFrame,
      { ...baseCtx, peerDeviceId: 'dev-root' },
    )
    expect(updated).toMatchObject({ config: { enabled: false } })
  })

  it('blocks untrusted PeerSession from control/read-write RPCs and allows explicit read-only queries', async () => {
    const { rootDir, secretFile, rootWs } = await setupWorkspaceWithMembers()
    const runtime = new DeviceRuntime({
      deviceId: 'dev-root',
      home: rootDir,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: false,
      tmux: { list: vi.fn(async () => []), create: vi.fn(), kill: vi.fn() } as never,
      git: { status: vi.fn(async () => ({ branch: 'main', entries: [] })) } as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: new LocalProjectsStore(rootDir),
      localUsage: new LocalUsageStore(rootDir),
      webController: makeWebController(),
      workspace: rootWs,
    })

    const sink = {
      sendEvent: () => true,
      sendBinary: () => undefined,
      bufferedAmount: () => 0,
    }
    const untrustedSession = runtime.createSession({
      peerDeviceId: 'dev-untrusted',
      negotiated: BROKER_FEATURES,
      sink,
    })
    cleanups.push(() => untrustedSession.close())

    const blockedFrames: BrokerRequestFrame[] = [
      { t: 'req', id: 'u1', op: 'fs.read', body: { path: secretFile } } as BrokerRequestFrame,
      { t: 'req', id: 'u2', op: 'exec.start', body: { execId: 'e1', cmd: 'id' } } as BrokerRequestFrame,
      { t: 'req', id: 'u3', op: 'term.open', body: { channel: 1, session: 'main', cols: 80, rows: 24 } } as BrokerRequestFrame,
      { t: 'req', id: 'u4', op: 'session.create', body: { cwd: rootDir } } as BrokerRequestFrame,
      { t: 'req', id: 'u5', op: 'session.kill', body: { name: 'main' } } as BrokerRequestFrame,
      { t: 'req', id: 'u6', op: 'git.status', body: { root: rootDir } } as BrokerRequestFrame,
      { t: 'req', id: 'u7', op: 'node.webConfig.set', body: { enabled: false } } as BrokerRequestFrame,
      { t: 'req', id: 'u8', op: 'projects.add', body: { path: rootDir } } as BrokerRequestFrame,
      { t: 'req', id: 'u9', op: 'projects.remove', body: { path: rootDir } } as BrokerRequestFrame,
      { t: 'req', id: 'u10', op: 'broker.update', body: { updateId: 'u', version: '1.0.0', url: 'https://example.com', sha256: 'a'.repeat(64) } } as BrokerRequestFrame,
      { t: 'req', id: 'u11', op: 'agentConfig.apply', body: { rev: 1, config: {} } } as unknown as BrokerRequestFrame,
    ]
    for (const frame of blockedFrames) {
      let caught: unknown
      try {
        await untrustedSession.dispatch(frame)
      } catch (err) {
        caught = err
      }
      expect(caught).toBeInstanceOf(BrokerRequestError)
      expect((caught as BrokerRequestError).code).toBe('UNAUTHORIZED')
    }
    expect(untrustedSession.writeTerminal(1, new Uint8Array([65]))).toBe(false)

    // Explicit read-only queries are allowed
    await expect(
      untrustedSession.dispatch({ t: 'req', id: 'r1', op: 'projects.list', body: {} } as BrokerRequestFrame),
    ).resolves.toEqual({ projects: [] })
    await expect(
      untrustedSession.dispatch({ t: 'req', id: 'r2', op: 'node.webConfig.get', body: {} } as BrokerRequestFrame),
    ).resolves.toMatchObject({ config: { enabled: true } })
    await expect(
      untrustedSession.dispatch({ t: 'req', id: 'r3', op: 'session.list', body: {} } as BrokerRequestFrame),
    ).resolves.toEqual({ sessions: [] })
  })

  it('rejects untrusted mTLS peer RPCs over real PeerServer while allowing trusted peers and workspace.sync', async () => {
    const { rootDir, secretFile, rootWs, trustedWs, untrustedWs } = await setupWorkspaceWithMembers()
    const rootTls = rootWs.ensureTlsMaterial('127.0.0.1')
    const trustedTls = trustedWs.ensureTlsMaterial('127.0.0.1')
    const untrustedTls = untrustedWs.ensureTlsMaterial('127.0.0.1')

    const runtime = new DeviceRuntime({
      deviceId: 'dev-root',
      home: rootDir,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: false,
      tmux: { list: vi.fn(async () => []), create: vi.fn(), kill: vi.fn() } as never,
      git: { status: vi.fn(async () => ({ branch: 'main', entries: [] })) } as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      systemEngines: null,
      agentConfig: null,
      updater: null,
      projects: new LocalProjectsStore(rootDir),
      localUsage: new LocalUsageStore(rootDir),
      webController: makeWebController(),
      workspace: rootWs,
    })

    const syncReceived: string[] = []
    const summary: DeviceSummary = {
      deviceId: 'dev-root',
      hostname: 'root-node',
      os: 'linux',
      arch: 'x64',
      version: '0.25.0',
      status: 'online',
      lastSeenAt: null,
      caps: ['fs', 'git'],
    }
    const server = new PeerServer({
      runtime,
      tls: rootTls,
      isRevoked: id => rootWs.isRevoked(id),
      verifyPeerCert: cert => rootWs.verifyPeerCert(cert),
      resolvePeerRole: id => rootWs.getRoleOf(id),
      onWorkspaceSync: peerId => {
        syncReceived.push(peerId)
      },
      getSummary: () => summary,
      logger: silentLogger,
    })
    cleanups.push(() => server.close())
    const { port } = await server.listen(['127.0.0.1'], 0)

    // 1. Untrusted mTLS peer: control & fs.read rejected with UNAUTHORIZED, read-only & workspace.sync allowed
    const untrustedSocket = await connectPeerWs(port, untrustedTls)
    cleanups.push(() => untrustedSocket.close())

    for (const [id, op, body] of [
      ['p1', 'fs.read', { path: secretFile }],
      ['p2', 'exec.start', { execId: 'e-1', cmd: 'echo pwn' }],
      ['p3', 'term.open', { channel: 1, session: 'main', cols: 80, rows: 24 }],
      ['p4', 'node.webConfig.set', { enabled: false }],
      ['p5', 'projects.add', { path: rootDir }],
    ] as const) {
      const res = await sendPeerReq(untrustedSocket, id, op, body as Record<string, unknown>)
      expect(res.ok).toBe(false)
      expect(res.error?.code).toBe('UNAUTHORIZED')
    }

    const listRes = await sendPeerReq(untrustedSocket, 'p-list', 'projects.list', {})
    expect(listRes.ok).toBe(true)

    const zeroSha = '0'.repeat(64)
    untrustedSocket.send(
      JSON.stringify({
        t: 'evt',
        op: 'workspace.sync',
        body: {
          type: 'sync.hello',
          workspaceId: rootWs.workspaceId,
          configEpoch: 1,
          gcFloorHlc: { pt: 0, lc: 0, nodeId: '' },
          lastSyncedHlc: { pt: 0, lc: 0, nodeId: '' },
          digests: { ns1: zeroSha, ns2: zeroSha, ns3: zeroSha, ns4: zeroSha },
        },
      }),
    )
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(syncReceived).toContain('dev-untrusted')

    // 2. Trusted mTLS peer: fs.read, projects.add, node.webConfig.set succeed
    const trustedSocket = await connectPeerWs(port, trustedTls)
    cleanups.push(() => trustedSocket.close())

    const fsReadRes = await sendPeerReq(trustedSocket, 't1', 'fs.read', { path: secretFile })
    expect(fsReadRes.ok).toBe(true)

    const addProjRes = await sendPeerReq(trustedSocket, 't2', 'projects.add', { path: rootDir })
    expect(addProjRes.ok).toBe(true)

    const setWebRes = await sendPeerReq(trustedSocket, 't3', 'node.webConfig.set', { enabled: false })
    expect(setWebRes.ok).toBe(true)
  })
})
