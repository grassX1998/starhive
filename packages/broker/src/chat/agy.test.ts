import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { AgentRuntimeProvider } from './contracts.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { chatPaths, readChatMeta, serializeChatMeta, writeChatMeta, type ChatMeta } from './log.js'
import { createStubAdapter } from './stub-adapter.js'
import { enrollDevice } from '../enroll.js'
import { FakeGateway, type FakeConnection } from '../fake-gateway.js'
import { createBroker, type Broker } from '../index.js'
import { silentLogger } from '../log.js'
import { disposeTmuxServer, uniqueTmuxSocket, waitFor } from '../test-helpers.js'

/**
 * agy 系统引擎地基（A4）：
 * - broker 回滚保护：agy 对话 meta.json 永不含 `engine`（写 `engineExt`），旧 broker 跳过该对话；
 * - gateway 未协商 engines.v2：chat.list 过滤、chat.subscribe / chat.create 回 PROTOCOL_UNSUPPORTED。
 */

class FakeAgentHostLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    this.hosts.set(
      input.chatId,
      startAgentHost({
        chatId: input.chatId,
        root: input.root,
        adapterFactory: createStubAdapter,
        logger: silentLogger,
        checkLock: false,
        connectRetryMs: 25,
      }),
    )
  }

  async stop(chatId: string): Promise<void> {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.hosts.has(chatId)
  }
}

// B1 的真实 resolveRuntime('agy') 返回 not-installed；这里用桩运行时驱动 stub 适配器，
// 只为覆盖 meta 的写入路径（bind / engine_session / setMode / rename / close）。
const runtimeProvider: AgentRuntimeProvider = {
  async resolve(engine) {
    return {
      engine,
      version: 'test-1',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 3,
      env: {},
    }
  },
}

const V1 = ['chat.v2', 'chat.v3', 'agentConfig.v1', 'engines.v1']
const V2 = [...V1, 'engines.v2']

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const dirs: string[] = []
const sockets: string[] = []
const launchers: FakeAgentHostLauncher[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

async function setup(features: string[]) {
  const gateway = new FakeGateway({ features })
  gateways.push(gateway)
  const url = await gateway.start()
  const root = await newDir('starhive-agy-root-')
  const home = await newDir('starhive-agy-home-')
  const tmuxSocket = uniqueTmuxSocket('sh2agy')
  sockets.push(tmuxSocket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })
  const launcher = new FakeAgentHostLauncher()
  launchers.push(launcher)
  const broker = createBroker({
    root,
    home,
    tmuxSocket,
    logger: silentLogger,
    toolsDetector: async () => ({ codex: false, claude: false, opencode: false }),
    tailnetDetector: async () => null,
    chatSupported: true,
    chat: { runtimeProvider, launcher },
    timeouts: { reconnectMinMs: 60, reconnectMaxMs: 500, requestTimeoutMs: 10_000 },
  })
  brokers.push(broker)
  await broker.start()
  const connection = await gateway.waitForConnection(0, 5_000)
  await connection.waitForHello(5_000)
  return { gateway, root, home, connection }
}

async function rawMeta(root: string, chatId: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(chatPaths(root, chatId).metaPath, 'utf8')) as Record<string, unknown>
}

async function expectNoEngineKey(root: string, chatId: string): Promise<Record<string, unknown>> {
  const raw = await rawMeta(root, chatId)
  expect('engine' in raw).toBe(false)
  expect(raw.engineExt).toBe('agy')
  return raw
}

afterEach(async () => {
  for (const launcher of launchers.splice(0)) {
    for (const chatId of [...launcher.hosts.keys()]) await launcher.stop(chatId)
  }
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('agy meta 回滚保护（serializeChatMeta）', () => {
  const base: ChatMeta = {
    chatId: 'agyagyagy000',
    engine: 'agy',
    cwd: '/repo',
    mode: 'default',
    createdAt: '2026-11-22T00:00:00.000Z',
    updatedAt: '2026-11-22T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }

  it('系统引擎写 engineExt、托管引擎形状不变', () => {
    const agy = serializeChatMeta(base)
    expect('engine' in agy).toBe(false)
    expect(agy.engineExt).toBe('agy')
    const claude = serializeChatMeta({ ...base, engine: 'claude', mode: 'plan' })
    expect(claude.engine).toBe('claude')
    expect('engineExt' in claude).toBe(false)
  })

  it('writeChatMeta 删掉磁盘上已有的 engine；normalizeMeta 读 engine ?? engineExt 并校验', async () => {
    const root = await newDir('starhive-agy-meta-')
    await writeChatMeta(root, { ...base, engine: 'claude', mode: 'plan' })
    const path = chatPaths(root, base.chatId).metaPath
    // 模拟磁盘上残留 engine 键与未来字段。
    const raw = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    await writeFile(path, JSON.stringify({ ...raw, engine: 'agy', future: 1 }))
    await writeChatMeta(root, base)
    const written = JSON.parse(await readFile(path, 'utf8')) as Record<string, unknown>
    expect('engine' in written).toBe(false)
    expect(written.engineExt).toBe('agy')
    expect(written.future).toBe(1)
    expect((await readChatMeta(root, base.chatId))?.engine).toBe('agy')

    // 未知引擎（例如更新版本的系统引擎）跳过该对话。
    await writeFile(path, JSON.stringify({ ...written, engineExt: 'future-engine' }))
    expect(await readChatMeta(root, base.chatId)).toBeNull()
  })
})

describe('agy 对话 meta 全链路不含 engine', () => {
  it('create → bind → engine_session → setMode → rename → close 之后都不含 engine', async () => {
    const { root, home, connection } = await setup(V2)
    const { chatId } = (await connection.request('chat.create', {
      engine: 'agy',
      cwd: home,
    })) as { chatId: string }
    await expectNoEngineKey(root, chatId)

    // bind（configRev/engineVersion）与 engine_session（resumeId）。
    await waitFor(
      async () => {
        const raw = await rawMeta(root, chatId)
        return raw.configRev === 3 && raw.resumeId !== undefined ? raw : undefined
      },
      10_000,
      'agy chat bound with engine session',
    )
    await expectNoEngineKey(root, chatId)

    await connection.request('chat.setMode', { chatId, mode: 'plan' })
    await waitFor(
      async () => ((await rawMeta(root, chatId)).mode === 'plan' ? true : undefined),
      5_000,
      'mode persisted',
    )
    await expectNoEngineKey(root, chatId)

    await connection.request('chat.rename', { chatId, title: '新标题', clientProto: 3 })
    await waitFor(
      async () => ((await rawMeta(root, chatId)).title === '新标题' ? true : undefined),
      5_000,
      'title persisted',
    )
    await expectNoEngineKey(root, chatId)

    await connection.request('chat.close', { chatId })
    await waitFor(
      async () => ((await rawMeta(root, chatId)).closedAt !== undefined ? true : undefined),
      5_000,
      'closedAt persisted',
    )
    await expectNoEngineKey(root, chatId)
    expect((await readChatMeta(root, chatId))?.engine).toBe('agy')
  })

  it('旧 agy 对话绑定的 configRev 回落到当前 rev 时，自动重绑 meta.configRev 且保持不含 engine', async () => {
    const { root, home, connection } = await setup(V2)
    const chatId = 'agyfallback1'
    await writeChatMeta(root, {
      chatId,
      engine: 'agy',
      cwd: home,
      mode: 'bypassPermissions',
      createdAt: '2026-11-22T00:00:00.000Z',
      updatedAt: '2026-11-22T00:00:00.000Z',
      configRev: 2,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    // runtimeProvider 返回 configRev=3（模拟 rev 2 缺失回落到当前 rev 3）。
    await connection.request('chat.subscribe', { chatId, fromSeq: 0, clientProto: 3 })
    await connection.request('chat.send', { chatId, text: 'hello' })

    await waitFor(
      async () => {
        const raw = await rawMeta(root, chatId)
        return raw.configRev === 3 ? raw : undefined
      },
      10_000,
      'agy chat rebound configRev after fallback',
    )
    await expectNoEngineKey(root, chatId)
  })
})

describe('gateway 未协商 engines.v2', () => {
  async function listIds(connection: FakeConnection): Promise<string[]> {
    const list = (await connection.request('chat.list', {})) as { chats: { chatId: string }[] }
    return list.chats.map(chat => chat.chatId)
  }

  it('过滤 chat.list，拒绝 agy 的 chat.subscribe 与 chat.create', async () => {
    const { gateway, home, connection } = await setup(V2)
    const { chatId: agyChat } = (await connection.request('chat.create', {
      engine: 'agy',
      cwd: home,
    })) as { chatId: string }
    const { chatId: claudeChat } = (await connection.request('chat.create', {
      engine: 'claude',
      cwd: home,
    })) as { chatId: string }
    expect(await listIds(connection)).toEqual(expect.arrayContaining([agyChat, claudeChat]))

    // gateway 回滚到不支持 engines.v2 的版本：重连后重新协商。
    gateway.features = [...V1]
    connection.terminate()
    const second = await gateway.waitForConnection(1, 5_000)
    const hello = await second.waitForHello(5_000)
    await waitFor(
      () => (hello.engines !== undefined && hello.engines.agy === undefined ? true : undefined),
      5_000,
      'hello without agy',
    )

    expect(await listIds(second)).toEqual([claudeChat])
    await expect(
      second.request('chat.subscribe', { chatId: agyChat, fromSeq: 0, subscriptionId: 's-agy' }),
    ).rejects.toThrow(/PROTOCOL_UNSUPPORTED/)
    // 被拒的订阅不产生定向回放帧。
    expect(
      second.events.some(
        frame =>
          frame.op === 'chat.event' &&
          (frame.body as { subscriptionId?: string }).subscriptionId === 's-agy',
      ),
    ).toBe(false)
    await expect(
      second.request('chat.create', { engine: 'agy', cwd: home }),
    ).rejects.toThrow(/PROTOCOL_UNSUPPORTED/)
    await expect(
      second.request('chat.subscribe', { chatId: claudeChat, fromSeq: 0 }),
    ).resolves.toMatchObject({ summary: { engine: 'claude' } })
  })
})
