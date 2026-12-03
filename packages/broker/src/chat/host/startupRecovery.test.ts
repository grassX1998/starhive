import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { enrollDevice } from '../../enroll.js'
import { FakeGateway } from '../../fake-gateway.js'
import { createBroker, type Broker } from '../../index.js'
import { silentLogger } from '../../log.js'
import { disposeTmuxServer, uniqueTmuxSocket, waitFor } from '../../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from '../agent-host.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterEvent,
  AgentRuntimeProvider,
  EngineAdapter,
  EngineStartOptions,
  SendPayload,
} from '../contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from '../launcher.js'
import { readChatLog, readChatMeta } from '../log.js'
import { startErrorKind } from './helpers.js'

const runtimeProvider: AgentRuntimeProvider = {
  async resolve(engine) {
    return {
      engine,
      version: 'test-1',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 1,
      env: {},
    }
  },
}

const FEATURES = ['chat.v2', 'chat.v3', 'agentConfig.v1', 'engines.v1', 'engines.v2']

class CustomLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  constructor(private readonly adapterFactory: () => EngineAdapter) {}

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    this.hosts.set(
      input.chatId,
      startAgentHost({
        chatId: input.chatId,
        root: input.root,
        adapterFactory: () => this.adapterFactory(),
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

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const dirs: string[] = []
const sockets: string[] = []
const launchers: CustomLauncher[] = []

async function setupWithFactory(adapterFactory: () => EngineAdapter) {
  const gateway = new FakeGateway({ features: FEATURES })
  gateways.push(gateway)
  const url = await gateway.start()
  const root = await mkdtemp(join(tmpdir(), 'starhive-host-recovery-'))
  const home = await mkdtemp(join(tmpdir(), 'starhive-host-home-'))
  dirs.push(root, home)
  const tmuxSocket = uniqueTmuxSocket('sh2rec')
  sockets.push(tmuxSocket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })
  const launcher = new CustomLauncher(adapterFactory)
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
  return { root, home, connection }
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

describe('agent-host 启动超时归类、非阻塞快照/关闭与自愈重启', () => {
  it('startErrorKind 将超时/代理错误自动归类为 network，同时尊重显式 kind', () => {
    expect(startErrorKind(new Error('agy session/new 超时：proxy CONNECT timeout'))).toBe('network')
    expect(startErrorKind(new Error('invalid api key'))).toBe('auth')
    expect(startErrorKind(new Error('unexpected crash'))).toBe('engine')
    expect(startErrorKind(Object.assign(new Error('timeout'), { kind: 'engine' }))).toBe('engine')
  })

  it('首次启动超时记录 network 错误后，后续 chat.send 自动用缓存 runtime 重启引擎并完成回复', async () => {
    let attempts = 0
    const receivedTexts: string[] = []
    const { root, home, connection } = await setupWithFactory(() => {
      const attempt = ++attempts
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'agy',
        async start(_options: EngineStartOptions) {
          if (attempt === 1) {
            throw new Error('agy session/new 超时：proxy CONNECT timeout')
          }
          queue.push({ type: 'engine_session', resumeId: `ses-${attempt}` })
          queue.push({ type: 'catalog', catalog: { features: [] } })
        },
        events: () => queue.iterator(),
        async send(payload: SendPayload) {
          receivedTexts.push(payload.text)
          queue.push({ type: 'turn_started', turnId: 'turn-1' })
          queue.push({ type: 'assistant_message', text: `echo:${payload.text}` })
          queue.push({ type: 'turn_finished', turnId: 'turn-1', state: 'completed' })
        },
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
      }
    })

    const { chatId } = (await connection.request('chat.create', {
      engine: 'agy',
      cwd: home,
    })) as { chatId: string }

    // 首次启动失败，错误应归类为 network。
    const firstError = await waitFor(
      async () => {
        const log = await readChatLog(root, chatId)
        return log.events.find(
          entry => entry.event.type === 'error' && entry.event.message.includes('agy session/new 超时'),
        )
      },
      5_000,
      'initial startup timeout error recorded',
    )
    expect(firstError.event.type === 'error' && firstError.event.kind).toBe('network')
    expect(attempts).toBe(1)

    // 代理恢复后，用户直接发送消息应自动重新拉起引擎并成功完成对话。
    await connection.request('chat.send', { chatId, text: 'hello after recovery' })
    const assistantMsg = await waitFor(
      async () => {
        const log = await readChatLog(root, chatId)
        return log.events.find(
          entry =>
            entry.event.type === 'message' &&
            entry.event.message.role === 'assistant' &&
            entry.event.message.text === 'echo:hello after recovery',
        )
      },
      5_000,
      'assistant reply after automatic restart',
    )
    expect(assistantMsg).toBeDefined()
    expect(attempts).toBe(2)
    expect(receivedTexts).toEqual(['hello after recovery'])
  })

  it('引擎启动阻塞期间，snapshot 立即返回且 close 可立刻终止启动中的引擎而不写入虚假启动错误', async () => {
    let startEntered!: () => void
    const startedPromise = new Promise<void>(resolve => {
      startEntered = resolve
    })
    let releaseStart!: (error?: Error) => void
    let closedDuringStart = false

    const { root, home, connection } = await setupWithFactory(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'agy',
        async start() {
          startEntered()
          await new Promise<void>((resolve, reject) => {
            releaseStart = error => {
              if (error !== undefined) reject(error)
              else resolve()
            }
          })
        },
        events: () => queue.iterator(),
        async send() {},
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          closedDuringStart = true
          queue.close()
          releaseStart?.(new Error('aborted on close'))
        },
      }
    })

    const { chatId } = (await connection.request('chat.create', {
      engine: 'agy',
      cwd: home,
    })) as { chatId: string }

    await startedPromise

    // 引擎 start() 仍在阻塞中，chat.subscribe（触发 host snapshot op）必须立即成功返回。
    const subStart = Date.now()
    await connection.request('chat.subscribe', { chatId, fromSeq: 0, clientProto: 3 })
    expect(Date.now() - subStart).toBeLessThan(2_000)

    // 在 start() 阻塞期间关闭对话，应立刻调用 adapter.close() 并完成关闭。
    await connection.request('chat.close', { chatId })
    expect(closedDuringStart).toBe(true)
    const meta = await waitFor(
      async () => {
        const current = await readChatMeta(root, chatId)
        return current?.closedAt !== undefined ? current : undefined
      },
      5_000,
      'chat closed cleanly while adapter was starting',
    )
    expect(meta.closedAt).toBeDefined()

    // 主动关闭中断启动不应写入多余的「引擎启动失败」错误。
    const log = await readChatLog(root, chatId)
    expect(log.events.some(entry => entry.event.type === 'error')).toBe(false)
  })
})
