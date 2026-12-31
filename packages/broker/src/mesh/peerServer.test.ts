import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  FEATURE_HEADER,
  formatFeatureHeader,
  parseFeatureHeader,
  type BrokerEventFrame,
  type BrokerFeature,
  type EffectiveAgentConfig,
  type EngineName,
  type EngineStatus,
  type EngineStatusMap,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'

import { createAgentConfigManager } from '../agentConfig/index.js'
import type { EngineManager } from '../engines/index.js'
import { createGitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { DEFAULT_TIMEOUTS } from '../rpc/clientTypes.js'
import { createZeroHubTestNode, type ZeroHubTestNode } from '../test/zeroHubTestHarness.js'
import { waitFor } from '../test-helpers.js'
import { createTmuxManager } from '../tmux.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { ensureWorkspaceSelfSignedTls } from '../workspace/tls.js'
import { PeerServer } from './peerServer.js'
import { DeviceRuntime } from './peerSession.js'

interface StubEngines {
  manager: EngineManager
  ensureCalls: [EngineName, string][]
}

function stubEngines(): StubEngines {
  const map: EngineStatusMap = {
    codex: { status: 'missing' },
    agy: { status: 'ready', activeVersion: '1.5.14' },
  }
  const ensureCalls: [EngineName, string][] = []
  return {
    ensureCalls,
    manager: {
      status: () => map,
      statusOf: (engine): EngineStatus => map[engine] ?? { status: 'missing' },
      setSystemStatus: (engine, status) => { map[engine] = status },
      setAuthStatuses: () => undefined,
      ensure: async (engine, version) => {
        ensureCalls.push([engine, version])
        return 'accepted'
      },
      installed: () => null,
      managedBinDir: () => '',
      scan: async () => undefined,
      retain: () => undefined,
      release: () => undefined,
      gc: async () => undefined,
      waitForIdle: async () => undefined,
      onChange: () => () => undefined,
    },
  }
}

function makeConfig(): EffectiveAgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-21T00:00:00.000Z',
    deviceId: 'device-test-1',
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'https://magpie.example',
        keySecret: { secretId: 'magpie-key' },
      },
    ],
    instructions: { text: 'hello' },
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'group/codex' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie' },
    },
    skills: [],
    mcp: [],
  }
}

interface ConnectedPeer {
  ws: WebSocket
  negotiated: BrokerFeature[]
  events: BrokerEventFrame[]
  request(op: string, body: unknown): Promise<{ ok: boolean; body?: unknown; error?: { code: string; message: string } }>
  close(): Promise<void>
}

async function connectPeerWs(input: {
  port: number
  keyPem: string
  certPem: string
  requestedFeatures: readonly BrokerFeature[]
}): Promise<ConnectedPeer> {
  const headers: Record<string, string> = {}
  if (input.requestedFeatures.length > 0) {
    headers[FEATURE_HEADER] = formatFeatureHeader(input.requestedFeatures)
  }
  const ws = new WebSocket(`wss://127.0.0.1:${input.port}/ws/peer`, {
    key: input.keyPem,
    cert: input.certPem,
    rejectUnauthorized: false,
    headers,
  })
  let negotiated: BrokerFeature[] = []
  ws.on('upgrade', res => {
    const raw = res.headers[FEATURE_HEADER]
    const value = Array.isArray(raw) ? raw.join(',') : raw
    negotiated = parseFeatureHeader(value)
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })

  const events: BrokerEventFrame[] = []
  const pending = new Map<string, (res: { ok: boolean; body?: unknown; error?: { code: string; message: string } }) => void>()
  let seq = 0
  ws.on('message', (data, isBinary) => {
    if (isBinary) return
    const frame = JSON.parse(data.toString('utf8')) as { t: string; id?: string; ok?: boolean; body?: unknown; error?: { code: string; message: string }; op?: string }
    if (frame.t === 'res' && frame.id !== undefined) {
      pending.get(frame.id)?.({ ok: frame.ok === true, body: frame.body, ...(frame.error !== undefined ? { error: frame.error } : {}) })
      pending.delete(frame.id)
    } else if (frame.t === 'evt') {
      events.push(frame as BrokerEventFrame)
    }
  })

  return {
    ws,
    negotiated,
    events,
    request(op, body) {
      const id = `p${++seq}`
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`timeout waiting for ${op}`))
        }, 3_000)
        pending.set(id, res => {
          clearTimeout(timer)
          resolve(res)
        })
        ws.send(JSON.stringify({ t: 'req', id, op, body }))
      })
    },
    async close() {
      if (ws.readyState === WebSocket.CLOSED) return
      await new Promise<void>(resolve => {
        ws.once('close', () => resolve())
        ws.close()
      })
    },
  }
}

describe('PeerServer feature negotiation & capability gating', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  const nodes: ZeroHubTestNode[] = []

  afterEach(async () => {
    for (const node of nodes.splice(0)) await node.dispose()
    while (cleanups.length > 0) await cleanups.pop()?.()
  })

  it('negotiates X-Starhive-Features intersection per connection and enforces op gating', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-peerserver-feat-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))

    const serverId = generateDeviceIdentity('dev-server')
    const peerId = generateDeviceIdentity('dev-peer')
    const serverTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'server'), identity: serverId, persistKey: false })
    const peerTls = ensureWorkspaceSelfSignedTls({ stateDir: join(dir, 'peer'), identity: peerId, persistKey: false })
    const stub = stubEngines()
    const agentConfig = createAgentConfigManager({
      root: dir,
      home: dir,
      engines: stub.manager,
      requestBlob: async () => { throw new Error('unused') },
      logger: silentLogger,
    })

    const runtime = new DeviceRuntime({
      deviceId: serverId.deviceId,
      home: dir,
      brokerRoot: dir,
      toolsEnv: {},
      timeouts: DEFAULT_TIMEOUTS,
      logger: silentLogger,
      chatSupported: true,
      tmux: createTmuxManager({ socket: 'unused', logger: silentLogger }),
      git: createGitManager({ env: {}, home: dir, logger: silentLogger }),
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: stub.manager,
      systemEngines: null,
      agentConfig,
      updater: null,
      projects: null,
      localUsage: null,
    })

    let serverSupported: BrokerFeature[] = ['chat.v2', 'agentConfig.v1', 'engines.v1', 'engines.v2', 'mesh.v1']
    const server = new PeerServer({
      runtime,
      tls: serverTls,
      isRevoked: () => false,
      verifyPeerCert: () => peerId.deviceId,
      getSummary: () => ({
        deviceId: serverId.deviceId,
        hostname: 'server-node',
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        status: 'online',
        lastSeenAt: new Date().toISOString(),
        caps: ['fs', 'git', 'chat'],
      }),
      supportedFeatures: () => serverSupported,
      logger: silentLogger,
    })
    cleanups.push(() => server.close())
    const { port } = await server.listen(['127.0.0.1'], 0)

    // 1. 空特性握手：无交集响应头，需协商特性的 op 一律返回 BAD_REQUEST
    const emptyConn = await connectPeerWs({ port, keyPem: peerTls.keyPem, certPem: peerTls.certPem, requestedFeatures: [] })
    cleanups.push(() => emptyConn.close())
    expect(emptyConn.negotiated).toEqual([])
    expect(await emptyConn.request('engines.ensure', { engine: 'agy', version: '1.0.0' })).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST' },
    })
    expect(await emptyConn.request('agentConfig.scan', {})).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST' },
    })
    expect(await emptyConn.request('agentConfig.modelTest', { providerId: 'magpie' })).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST' },
    })

    // 2. 子集握手：返回精确交集，engines.ensure 与 agentConfig.apply 正常放行并回传 applied 事件
    const richConn = await connectPeerWs({
      port,
      keyPem: peerTls.keyPem,
      certPem: peerTls.certPem,
      requestedFeatures: ['chat.v2', 'agentConfig.v1', 'engines.v1', 'usage.v1'],
    })
    cleanups.push(() => richConn.close())
    expect(richConn.negotiated).toEqual(['chat.v2', 'agentConfig.v1', 'engines.v1'])

    expect(await richConn.request('engines.ensure', { engine: 'codex', version: '1.0.0' })).toMatchObject({
      ok: true,
      body: {},
    })
    expect(stub.ensureCalls).toEqual([['codex', '1.0.0']])

    expect(
      await richConn.request('agentConfig.apply', {
        deliveryId: 'd1',
        config: makeConfig(),
        secrets: { 'magpie-key': 'K' },
      }),
    ).toMatchObject({ ok: true, body: {} })
    const applied = await waitFor(
      () => richConn.events.find(e => e.op === 'agentConfig.applied' && (e.body as { deliveryId?: string }).deliveryId === 'd1'),
      3_000,
      'agentConfig.applied event',
    )
    expect(applied.body).toMatchObject({ deliveryId: 'd1', rev: 1, ok: true })

    // 3. 服务端能力缩减后重连：协商结果严格绑定当前连接
    serverSupported = []
    const degradedConn = await connectPeerWs({
      port,
      keyPem: peerTls.keyPem,
      certPem: peerTls.certPem,
      requestedFeatures: ['chat.v2', 'agentConfig.v1', 'engines.v1'],
    })
    cleanups.push(() => degradedConn.close())
    expect(degradedConn.negotiated).toEqual([])
    expect(await degradedConn.request('engines.ensure', { engine: 'codex', version: '1.0.0' })).toMatchObject({
      ok: false,
      error: { code: 'BAD_REQUEST' },
    })
  })

  it('chatSupported gates chat.v2 / chat.lazy.v1 features and local summary chat capability', async () => {
    const noChat = await createZeroHubTestNode({ prefix: 'starhive-nochat-', chatSupported: false })
    nodes.push(noChat)
    expect(noChat.client.negotiatedFeatures).not.toContain('chat.v2')
    expect(noChat.client.negotiatedFeatures).not.toContain('chat.lazy.v1')
    expect(noChat.client.buildLocalSummary().caps).toEqual(['fs', 'git'])

    const withChat = await createZeroHubTestNode({ prefix: 'starhive-withchat-', chatSupported: true })
    nodes.push(withChat)
    expect(withChat.client.negotiatedFeatures).toContain('chat.v2')
    expect(withChat.client.negotiatedFeatures).toContain('chat.v3')
    expect(withChat.client.negotiatedFeatures).toContain('chat.lazy.v1')
    expect(withChat.client.negotiatedFeatures).toContain('engines.v2')
    expect(withChat.client.buildLocalSummary().caps).toContain('chat')
  })
})
