import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  EffectiveAgentConfig,
  EngineName,
  EngineStatus,
  EngineStatusMap,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from './enroll.js'
import { FakeGateway } from './fake-gateway.js'
import type { EngineManager } from './engines/index.js'
import { createBroker, type Broker } from './index.js'
import { silentLogger } from './log.js'
import { disposeTmuxServer, uniqueTmuxSocket, waitFor } from './test-helpers.js'

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []

interface StubEngines {
  manager: EngineManager
  ensureCalls: [EngineName, string][]
}

function stubEngines(): StubEngines {
  const map: EngineStatusMap = {
    claude: { status: 'missing' },
    codex: { status: 'missing' },
    opencode: { status: 'missing' },
    // 系统引擎状态：只有协商 engines.v2 时才上报（A4）。
    agy: { status: 'ready', activeVersion: '1.5.14' },
  }
  const ensureCalls: [EngineName, string][] = []
  return {
    ensureCalls,
    manager: {
      status: () => map,
      statusOf: (engine): EngineStatus => map[engine] ?? { status: 'missing' },
      setSystemStatus: (engine, status) => {
        map[engine] = status
      },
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
    model: {
      name: 'magpie',
      baseUrl: 'https://magpie.example',
      keySecret: { secretId: 'magpie-key' },
      defaultModels: { claude: 'group/claude', codex: 'group/codex', opencode: 'group/opencode' },
    },
    instructions: { text: 'hello' },
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    skills: [],
    mcp: [],
    agents: [],
  }
}

async function setup(options: {
  features: string[]
  chatSupported?: boolean
}): Promise<{
  gateway: FakeGateway
  root: string
  stub: StubEngines
}> {
  const gateway = new FakeGateway({ features: options.features })
  gateways.push(gateway)
  gateway.helloConfig = { rev: 1, params: { heartbeatIntervalMs: 50 } }
  const url = await gateway.start()
  const root = await mkdtemp(join(tmpdir(), 'starhive-features-'))
  roots.push(root)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })
  const stub = stubEngines()
  const tmuxSocket = uniqueTmuxSocket()
  sockets.push(tmuxSocket)
  const broker = createBroker({
    root,
    tmuxSocket,
    logger: silentLogger,
    toolsDetector: async () => ({ codex: false, claude: false }),
    tailnetDetector: async () => null,
    chatSupported: options.chatSupported === true,
    engines: stub.manager,
    timeouts: {
      reconnectMinMs: 60,
      reconnectMaxMs: 300,
      requestTimeoutMs: 1_000,
      heartbeatIntervalMs: 50,
    },
    random: () => 0.5,
  })
  brokers.push(broker)
  await broker.start()
  return { gateway, root, stub }
}

afterEach(async () => {
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

describe('broker feature negotiation', () => {
  it('旧 gateway 不回头时保持旧行为：hello/heartbeat 无 engines、caps 无 chat、新 op 被拒', async () => {
    const { gateway } = await setup({ features: [], chatSupported: true })
    const connection = await gateway.waitForConnection(0)
    const hello = await connection.waitForHello()

    // broker 仍然请求特性；旧 gateway 忽略请求头、不回 101 响应头。
    expect(gateway.featureRequests[0]).toContain('agentConfig.v1')
    expect(gateway.featureRequests[0]).toContain('engines.v1')
    expect(hello.caps).toEqual(['fs', 'git'])
    expect(hello.engines).toBeUndefined()

    await connection.waitForHeartbeats(1)
    expect(connection.heartbeatBodies[0]?.engines).toBeUndefined()
    expect(connection.events.some(event => event.op === 'engines.status')).toBe(false)

    await expect(
      connection.request('engines.ensure', { engine: 'claude', version: '1.0.0' }),
    ).rejects.toThrow(/BAD_REQUEST/)
    await expect(connection.request('agentConfig.scan', {})).rejects.toThrow(/BAD_REQUEST/)
    await expect(
      connection.request('agentConfig.modelTest', {}),
    ).rejects.toThrow(/BAD_REQUEST/)
  })

  it('新 gateway 协商成功后声明 chat、上报 engines、接受新 op 并回 applied', async () => {
    const { gateway, stub } = await setup({
      features: ['chat.v2', 'agentConfig.v1', 'engines.v1'],
      chatSupported: true,
    })
    const connection = await gateway.waitForConnection(0)
    const hello = await connection.waitForHello()

    expect(hello.caps).toContain('chat')
    expect(hello.engines).toEqual({
      claude: { status: 'missing' },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
    })

    await connection.waitForHeartbeats(1)
    expect(connection.heartbeatBodies[0]?.engines).toBeDefined()
    await connection.waitForEvent('engines.status')

    await expect(
      connection.request('engines.ensure', { engine: 'claude', version: '1.0.0' }),
    ).resolves.toEqual({})
    expect(stub.ensureCalls).toEqual([['claude', '1.0.0']])

    await expect(
      connection.request('agentConfig.apply', {
        deliveryId: 'd1',
        config: makeConfig(),
        secrets: { 'magpie-key': 'K' },
      }),
    ).resolves.toEqual({})
    const applied = await connection.waitForEvent(
      'agentConfig.applied',
      event => (event.body as { deliveryId?: string }).deliveryId === 'd1',
    )
    expect(applied.body as { deliveryId: string; rev: number; ok: boolean }).toMatchObject({
      deliveryId: 'd1',
      rev: 1,
      ok: true,
    })
  })

  it('engines.v2：只有协商后 hello/heartbeat/engines.status 才带 agy', async () => {
    const { gateway } = await setup({
      features: ['chat.v2', 'agentConfig.v1', 'engines.v1', 'engines.v2'],
      chatSupported: true,
    })
    const connection = await gateway.waitForConnection(0)
    const hello = await connection.waitForHello()
    expect(gateway.featureRequests[0]).toContain('engines.v2')
    expect(hello.engines?.agy).toEqual({ status: 'ready', activeVersion: '1.5.14' })
    await connection.waitForHeartbeats(1)
    expect(connection.heartbeatBodies[0]?.engines?.agy).toBeDefined()
    const status = await connection.waitForEvent('engines.status')
    expect((status.body as { engines: EngineStatusMap }).engines.agy).toBeDefined()

    // 未协商 engines.v1 时 engines.v2 不生效（A4）。
    const second = await setup({ features: ['chat.v2', 'engines.v2'], chatSupported: true })
    const secondHello = await (await second.gateway.waitForConnection(0)).waitForHello()
    expect(secondHello.engines).toBeUndefined()
  })

  it('engines.v1 但未协商 engines.v2：上报不含 agy', async () => {
    const { gateway } = await setup({
      features: ['chat.v2', 'agentConfig.v1', 'engines.v1'],
      chatSupported: true,
    })
    const connection = await gateway.waitForConnection(0)
    const hello = await connection.waitForHello()
    expect(hello.engines).toBeDefined()
    expect(hello.engines?.agy).toBeUndefined()
    await connection.waitForHeartbeats(1)
    expect(connection.heartbeatBodies[0]?.engines).toBeDefined()
    expect(connection.heartbeatBodies[0]?.engines?.agy).toBeUndefined()
    const status = await connection.waitForEvent('engines.status')
    expect('agy' in (status.body as { engines: EngineStatusMap }).engines).toBe(false)
  })

  it('chat.v2 只在本 broker 具备 chat 能力时请求', async () => {
    const { gateway } = await setup({
      features: ['chat.v2', 'agentConfig.v1', 'engines.v1'],
      chatSupported: false,
    })
    const connection = await gateway.waitForConnection(0)
    const hello = await connection.waitForHello()
    expect(gateway.featureRequests[0]).not.toContain('chat.v2')
    expect(gateway.featureRequests[0]).not.toContain('chat.lazy.v1')
    expect(hello.caps).toEqual(['fs', 'git'])
    expect(hello.engines).toBeDefined()
  })

  it('具备 chat 能力时请求 chat.lazy.v1', async () => {
    const { gateway } = await setup({
      features: ['chat.v2', 'chat.v3', 'chat.lazy.v1', 'agentConfig.v1', 'engines.v1'],
      chatSupported: true,
    })
    const connection = await gateway.waitForConnection(0)
    await connection.waitForHello()
    expect(gateway.featureRequests[0]).toContain('chat.v3')
    expect(gateway.featureRequests[0]).toContain('chat.lazy.v1')
  })

  it('重连后重新协商：协商结果绑定当前连接', async () => {
    const { gateway } = await setup({
      features: ['chat.v2', 'agentConfig.v1', 'engines.v1'],
      chatSupported: true,
    })
    const first = await gateway.waitForConnection(0)
    const firstHello = await first.waitForHello()
    expect(firstHello.caps).toContain('chat')
    expect(firstHello.engines).toBeDefined()

    gateway.features = []
    first.terminate()

    const second = await gateway.waitForConnection(1, 5_000)
    const secondHello = await second.waitForHello(5_000)
    await waitFor(
      () => (secondHello.engines === undefined && !secondHello.caps?.includes('chat') ? true : undefined),
      5_000,
      'second hello is legacy-shaped',
    )
    expect(secondHello.caps).toEqual(['fs', 'git'])
    expect(secondHello.engines).toBeUndefined()
    await expect(
      second.request('engines.ensure', { engine: 'claude', version: '1.0.0' }),
    ).rejects.toThrow(/BAD_REQUEST/)
  })
})
