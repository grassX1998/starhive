import { getEventListeners } from 'node:events'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BrokerFeature } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../../log.js'
import { createZeroHubTestNode, type ZeroHubTestNode } from '../../test/zeroHubTestHarness.js'
import { waitFor } from '../../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from '../agent-host.js'
import { planRecoveryExpirations } from '../approvals.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterEvent,
  AgentRuntimeProvider,
  EngineAdapter,
  EngineStartOptions,
  SendPayload,
} from '../contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from '../launcher.js'
import { createChatManager } from '../manager.js'
import {
  appendChatEvent,
  chatPaths,
  reconstructChat,
  readChatLog,
  readChatMeta,
  writeChatMeta,
} from '../log.js'
import { ADAPTER_INIT_OP_TIMEOUT_MS, resolveHostOpTimeoutMs } from '../wire.js'
import { delayWithAbort, formatRuntimeUnavailableMessage, startErrorKind } from './helpers.js'
import { connectHostSocketOnce } from './ipcDispatch.js'
import { HostSendAndControlOps } from './sendAndControl.js'
import { buildOpSnapshot } from './snapshotAndLog.js'
import {
  deliverHelloHandshake,
  recoverAfterHostDeathInternal,
} from '../managerParts/hostRuntimeDelivery.js'
import { createChatRuntime } from '../managerParts/replay.js'
import { schedulePendingHostOpTimeout } from '../managerParts/runtimeLifecycle.js'
import type { PendingHostOp } from '../managerParts/types.js'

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

const FEATURES: BrokerFeature[] = ['chat.v2', 'chat.v3', 'agentConfig.v1', 'engines.v1', 'engines.v2']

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

const nodes: ZeroHubTestNode[] = []
const dirs: string[] = []
const launchers: CustomLauncher[] = []

async function setupWithFactory(adapterFactory: () => EngineAdapter) {
  const launcher = new CustomLauncher(adapterFactory)
  launchers.push(launcher)
  const node = await createZeroHubTestNode({
    prefix: 'starhive-host-recovery-',
    chatSupported: true,
    chat: { runtimeProvider, launcher },
    negotiated: FEATURES,
    timeouts: { requestTimeoutMs: 10_000 },
  })
  nodes.push(node)
  return { root: node.root, home: node.home, connection: node.peer }
}

afterEach(async () => {
  for (const launcher of launchers.splice(0)) {
    for (const chatId of [...launcher.hosts.keys()]) await launcher.stop(chatId)
  }
  for (const node of nodes.splice(0)) await node.dispose()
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
        engine: 'dsh',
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
      engine: 'dsh',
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
        engine: 'dsh',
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
      engine: 'dsh',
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

  it('resolveHostOpTimeoutMs 不钳制显式大超时，默认放宽慢启动类 op，且已超时入队的 send 不会被幽灵执行', async () => {
    // 1. 纯策略检查：显式 timeoutMs > defaultOpTimeoutMs 不被 Math.min 截断
    expect(resolveHostOpTimeoutMs('send', 15_000, 95_000, true)).toBe(95_000)
    expect(resolveHostOpTimeoutMs('send', 15_000, undefined, false)).toBe(ADAPTER_INIT_OP_TIMEOUT_MS)
    expect(resolveHostOpTimeoutMs('catalog', 15_000, undefined, false)).toBe(
      ADAPTER_INIT_OP_TIMEOUT_MS,
    )
    expect(resolveHostOpTimeoutMs('snapshot', 15_000, undefined, false)).toBe(15_000)
    expect(resolveHostOpTimeoutMs('send', 200, undefined, true)).toBe(200)

    // 2. 端到端幽灵执行验证：慢启动超过 hostOpTimeoutMs(250ms) 致 chat.send 超时，
    //    随后启动完成时 agent-host 必须根据 deadlineMs 丢弃已过期的 send，绝不调用 adapter.send。
    let startEntered!: () => void
    const startedPromise = new Promise<void>(resolve => {
      startEntered = resolve
    })
    let finishStart!: () => void
    const sentPayloads: SendPayload[] = []

    const root = await mkdtemp(join(tmpdir(), 'starhive-host-deadline-'))
    dirs.push(root)
    const launcher = new CustomLauncher(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'dsh',
        async start() {
          startEntered()
          await new Promise<void>(resolve => {
            finishStart = resolve
          })
          queue.push({ type: 'engine_session', resumeId: 'agy-slow-1' })
        },
        events: () => queue.iterator(),
        async send(payload) {
          sentPayloads.push(payload)
        },
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
      }
    })
    launchers.push(launcher)
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher,
      sink: { sendEvent: () => true },
      logger: silentLogger,
      hostOpTimeoutMs: 250,
    })

    try {
      const { chatId } = (await manager.dispatch('chat.create', {
        engine: 'dsh',
        cwd: root,
      })) as { chatId: string }

      await startedPromise
      await expect(
        manager.dispatch('chat.send', { chatId, text: 'ghost-should-not-run' }),
      ).rejects.toThrow(/timed out/i)

      // 启动完成后等待一小段时间，确认超时遗留在 opChain 中的 send 被丢弃而未执行。
      finishStart()
      await new Promise(resolve => setTimeout(resolve, 150))
      expect(sentPayloads).toEqual([])
    } finally {
      await manager.stop()
    }
  })

  it('opClose 会中止正在启动中的 adapter startOptions.signal，且不破坏 close IPC 响应', async () => {
    let startSignal: AbortSignal | undefined
    let startEntered!: () => void
    const startedPromise = new Promise<void>(resolve => {
      startEntered = resolve
    })

    const { home, connection } = await setupWithFactory(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'dsh',
        async start(opts: EngineStartOptions) {
          startSignal = opts.signal
          startEntered()
          await new Promise<void>((_, reject) => {
            opts.signal.addEventListener('abort', () => reject(new Error('signal aborted')), {
              once: true,
            })
          })
        },
        events: () => queue.iterator(),
        async send() {},
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
      }
    })

    const { chatId } = (await connection.request('chat.create', {
      engine: 'dsh',
      cwd: home,
    })) as { chatId: string }
    await startedPromise
    expect(startSignal?.aborted).toBe(false)

    await connection.request('chat.close', { chatId })
    expect(startSignal?.aborted).toBe(true)
  })

  it('AgentHost 启动恢复在持有 host.lock 后才修复损坏尾行', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-host-repair-'))
    dirs.push(root)
    const chatId = 'repair000001'
    await writeChatMeta(root, {
      chatId,
      engine: 'dsh',
      cwd: root,
      mode: 'default',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await appendChatEvent(root, chatId, 1, {
      type: 'message',
      message: { role: 'user', text: 'ok', at: '2026-12-03T00:00:00.000Z' },
    })
    const eventsPath = chatPaths(root, chatId).eventsPath
    const valid = await readFile(eventsPath, 'utf8')
    await writeFile(eventsPath, `${valid}{"seq":2,"event":{"type":"broken`, 'utf8')

    // 只读 readChatLog 不破坏文件
    expect(await readFile(eventsPath, 'utf8')).toContain('"broken')

    // 启动 AgentHost 并在启动恢复后立即停止，坏尾必须已被原子修复
    const handle = startAgentHost({
      root,
      chatId,
      socketPath: join(root, 'nonexistent.sock'),
      connectRetryMs: 50,
      logger: silentLogger,
    })
    try {
      await waitFor(
        async () => ((await readFile(eventsPath, 'utf8')) === valid ? true : undefined),
        3_000,
        'agent-host repaired corrupt tail under host.lock',
      )
    } finally {
      handle.hardStop()
      await handle.done.catch(() => undefined)
    }
  })

  it('delayWithAbort 与 connectHostSocketOnce 正常结束后移除 AbortSignal 监听器，避免重连循环内存泄漏', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-abort-leak-'))
    dirs.push(root)
    const controller = new AbortController()
    const missingSocket = join(root, 'missing.sock')

    for (let i = 0; i < 10; i += 1) {
      await delayWithAbort(1, controller.signal)
      await connectHostSocketOnce({
        socketPath: missingSocket,
        signal: controller.signal,
        logger: silentLogger,
        setSocket: () => undefined,
        onConnect: () => undefined,
        onMessage: () => undefined,
      })
    }
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('buildOpSnapshot 在进入 writeBarrier 前拉取 ensureAdapterCatalog，避免慢外部目录查询阻塞事件持久化', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-snap-barrier-'))
    dirs.push(root)
    const chatId = 'snap00000001'
    const meta = {
      chatId,
      engine: 'dsh' as const,
      cwd: root,
      mode: 'default',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    const state = reconstructChat(meta, [])

    let releaseCatalog!: () => void
    let catalogStarted!: () => void
    const catalogStartedPromise = new Promise<void>(resolve => {
      catalogStarted = resolve
    })
    let writeChain: Promise<void> = Promise.resolve()
    const runInWriteBarrier = <T>(action: () => Promise<T>): Promise<T> => {
      const next = writeChain.then(action, action)
      writeChain = next.then(() => undefined, () => undefined)
      return next
    }

    const snapPromise = buildOpSnapshot(
      {
        root,
        chatId,
        getMeta: () => meta,
        getState: () => state,
        getLastSeq: () => 0,
        runInWriteBarrier,
        ensureAdapterCatalog: async () => {
          catalogStarted()
          await new Promise<void>(resolve => {
            releaseCatalog = resolve
          })
        },
        refreshStateMessageActions: () => undefined,
        refreshMessageAction: msg => msg,
      },
      { fromSeq: 0 },
    )

    await catalogStartedPromise
    // ensureAdapterCatalog 仍在等待时，独立的写屏障操作必须立即完成而不被阻塞！
    let writeDone = false
    await runInWriteBarrier(async () => {
      writeDone = true
    })
    expect(writeDone).toBe(true)

    releaseCatalog()
    const result = await snapPromise
    expect(result.replayTo).toBe(0)
  })

  it('formatRuntimeUnavailableMessage 保留前缀、折叠空白并在 500 字符处安全截断', () => {
    expect(formatRuntimeUnavailableMessage(null)).toBe('引擎运行时不可用')
    expect(formatRuntimeUnavailableMessage('   \n\t ')).toBe('引擎运行时不可用')
    expect(formatRuntimeUnavailableMessage('缺少密钥\n请检查   配置')).toBe('引擎运行时不可用：缺少密钥 请检查 配置')
    const longDetail = 'x'.repeat(600)
    const clipped = formatRuntimeUnavailableMessage(longDetail)
    expect(clipped.startsWith('引擎运行时不可用：')).toBe(true)
    expect(clipped.length).toBe(500)
    expect(clipped.endsWith('…')).toBe(true)
  })

  it('adapter === null 时按优先级透出 adapter.start 失败与 runtime_unavailable 的真实原因', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-unavail-reason-'))
    dirs.push(root)
    const unavailableProvider: AgentRuntimeProvider = {
      async resolve() {
        return { unavailable: { reason: 'missing-secret', message: '缺少模型服务密钥' } }
      },
    }
    const launcher = new CustomLauncher(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'dsh',
        async start() {},
        async send() {},
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
        events: () => queue.iterator(),
      }
    })
    launchers.push(launcher)
    const manager1 = createChatManager({
      root,
      home: root,
      runtimeProvider: unavailableProvider,
      launcher,
      sink: { sendEvent: () => true, onChatsChanged: () => undefined },
      logger: silentLogger,
    })
    try {
      const created = (await manager1.dispatch('chat.create', {
        engine: 'dsh',
        cwd: root,
        mode: 'default',
      })) as { chatId: string }
      await expect(
        manager1.dispatch('chat.send', { chatId: created.chatId, text: 'hi' }),
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: '引擎运行时不可用：缺少模型服务密钥',
      })
    } finally {
      await manager1.stop()
    }

    const startFailLauncher = new CustomLauncher(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'dsh',
        async start() {
          throw new Error('dsh engine exited (code 1): invalid patch')
        },
        async send() {},
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
        events: () => queue.iterator(),
      }
    })
    launchers.push(startFailLauncher)
    const manager2 = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher: startFailLauncher,
      sink: { sendEvent: () => true, onChatsChanged: () => undefined },
      logger: silentLogger,
    })
    try {
      const created = (await manager2.dispatch('chat.create', {
        engine: 'dsh',
        cwd: root,
        mode: 'default',
      })) as { chatId: string }
      await expect(
        manager2.dispatch('chat.send', { chatId: created.chatId, text: 'hi' }),
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: '引擎运行时不可用：引擎启动失败：dsh engine exited (code 1): invalid patch',
      })
    } finally {
      await manager2.stop()
    }
  })

  it.each(['queue', 'steer', 'interrupt'] as const)(
    'adapter === null 时 opSend(delivery=%s) 返回 SERVICE_UNAVAILABLE 真实原因而非 UNSUPPORTED_BY_DEVICE',
    async delivery => {
      const root = await mkdtemp(join(tmpdir(), 'starhive-unavail-delivery-'))
      dirs.push(root)
      const chatId = 'unavail00001'
      const meta = {
        chatId,
        engine: 'agy' as const,
        cwd: root,
        mode: 'default',
        createdAt: '2026-12-29T07:05:00.000Z',
        updatedAt: '2026-12-29T07:05:00.000Z',
        configRev: 109,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      }
      const state = reconstructChat(meta, [])
      let catalogCalls = 0
      const ops = new HostSendAndControlOps({
        root,
        chatId,
        logger: silentLogger,
        events: {
          ensureAdapterCatalog: async () => {
            catalogCalls += 1
          },
          getCatalog: () => ({ features: [] }),
        } as unknown as import('./adapterEvents.js').HostAdapterEventHandler,
        getMeta: () => meta,
        getState: () => state,
        getAdapter: () => null,
        getUnavailableReason: () => '缺少模型服务密钥',
        persistMetaInBarrier: async () => undefined,
        record: async () => undefined,
      })

      await expect(
        ops.opSend({
          clientMessageId: `msg-${delivery}`,
          delivery,
          input: { kind: 'prompt', text: 'hello' },
        }),
      ).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: '引擎运行时不可用：缺少模型服务密钥',
      })
      expect(catalogCalls).toBe(0)
    },
  )

  it('hello 握手等待异步 sendHostRuntime 落定后再放行发送，且断连时不误 resolve waiters', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-hello-race-'))
    dirs.push(root)
    let resolveCalls = 0
    const delayedProvider: AgentRuntimeProvider = {
      async resolve(engine) {
        resolveCalls += 1
        if (resolveCalls === 1) {
          return { unavailable: { reason: 'not-installed', message: '首次探活中' } }
        }
        await new Promise(resolve => setTimeout(resolve, 60))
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
    const sentTexts: string[] = []
    const launcher = new CustomLauncher(() => {
      const queue = new AsyncQueue<AdapterEvent>()
      return {
        engine: 'dsh',
        async start() {},
        async send(payload: SendPayload) {
          sentTexts.push(payload.text)
        },
        async interrupt() {},
        async setMode() {},
        async answer() {},
        async close() {
          queue.close()
        },
        events: () => queue.iterator(),
      }
    })
    launchers.push(launcher)
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider: delayedProvider,
      launcher,
      sink: { sendEvent: () => true, onChatsChanged: () => undefined },
      logger: silentLogger,
    })
    try {
      const created = (await manager.dispatch('chat.create', {
        engine: 'dsh',
        cwd: root,
        mode: 'default',
      })) as { chatId: string }
      await expect(
        manager.dispatch('chat.send', { chatId: created.chatId, text: 'hello-race-ok' }),
      ).resolves.toBeDefined()
      expect(sentTexts).toEqual(['hello-race-ok'])
    } finally {
      await manager.stop()
    }

    // 验证 sendHostRuntime 挂起期间若 socket 提前断开，deliverHelloHandshake 不会误调用 resolveWaiters
    await writeChatMeta(root, {
      chatId: 'race00000001',
      engine: 'dsh',
      cwd: root,
      mode: 'default',
      createdAt: '2026-12-03T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    let resolveStarted!: () => void
    const resolveStartedPromise = new Promise<void>(resolve => {
      resolveStarted = resolve
    })
    let releaseRuntime!: () => void
    const runtime = createChatRuntime('race00000001')
    const fakeSocket = {} as import('node:net').Socket
    runtime.socket = fakeSocket
    runtime.connected = true
    let resolvedCount = 0
    const handshakePromise = deliverHelloHandshake(
      {
        options: {
          root,
          home: root,
          runtimeProvider: {
            async resolve(engine) {
              resolveStarted()
              await new Promise<void>(resolve => {
                releaseRuntime = resolve
              })
              return {
                engine,
                version: 'test-1',
                binPath: '/bin/true',
                configDir: '/tmp',
                configRev: 1,
                env: {},
              }
            },
          },
          launcher,
          sink: { sendEvent: () => true, onChatsChanged: () => undefined },
        },
        logger: silentLogger,
        now: () => new Date(),
        sendHostMessage: () => true,
        emit: () => undefined,
      },
      runtime,
      fakeSocket,
      () => {
        resolvedCount += 1
      },
    )
    await resolveStartedPromise
    // 模拟 socket 断开
    runtime.socket = null
    runtime.connected = false
    releaseRuntime()
    await handshakePromise
    expect(resolvedCount).toBe(0)
  })

  it.each([
    {
      name: 'running 态默认在挂起工具之后追加 host_restart',
      turnState: 'running' as const,
      turnStateReason: undefined,
      expectedReason: 'host_restart',
    },
    {
      name: 'running 态显式 user_close 时写出 user_close',
      turnState: 'running' as const,
      turnStateReason: 'user_close' as const,
      expectedReason: 'user_close',
    },
    {
      name: 'idle 态不追加 turn_state',
      turnState: 'idle' as const,
      turnStateReason: undefined,
      expectedReason: undefined,
    },
  ])('planRecoveryExpirations: $name', ({ turnState, turnStateReason, expectedReason }) => {
    const runningTools = new Map([
      [
        'tool-1',
        { type: 'tool_call' as const, id: 'tool-1', name: 'bash', status: 'running' as const, summary: 'ls' },
      ],
    ])
    const plan = planRecoveryExpirations({
      startSeq: 5,
      pending: new Map(),
      pendingNativeConfirms: [],
      runningTools,
      turnState,
      ...(turnStateReason !== undefined ? { turnStateReason } : {}),
      note: 'host 已退出',
    })
    if (expectedReason === undefined) {
      expect(plan.entries.map(e => e.event.type)).toEqual(['tool_call'])
    } else {
      expect(plan.entries.map(e => [e.seq, e.event.type])).toEqual([
        [6, 'tool_call'],
        [7, 'turn_state'],
      ])
      expect(plan.entries[1]?.event).toEqual({
        type: 'turn_state',
        state: 'interrupted',
        reason: expectedReason,
      })
    }
  })

  it('agent-host 启动恢复、recoverAfterHostDeathInternal 与 hostPool.start() 均能清理残留假 running', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-fake-running-'))
    dirs.push(root)
    const seedRunningChat = async (chatId: string) => {
      await writeChatMeta(root, {
        chatId,
        engine: 'dsh',
        cwd: root,
        mode: 'default',
        createdAt: '2026-12-03T00:00:00.000Z',
        updatedAt: '2026-12-03T00:00:00.000Z',
        configRev: 1,
        baseSeq: 0,
        hostInstances: [{ instance: 'oldhost1', startedAt: '2026-12-03T00:00:00.000Z' }],
        pendingNativeConfirms: [],
      })
      await appendChatEvent(root, chatId, 1, { type: 'turn_state', state: 'running', turnId: 't-1' })
    }

    // 1. agent-host 启动恢复
    const hostChatId = 'runhost00001'
    await seedRunningChat(hostChatId)
    const handle = startAgentHost({
      root,
      chatId: hostChatId,
      socketPath: join(root, 'missing.sock'),
      connectRetryMs: 50,
      logger: silentLogger,
    })
    try {
      await waitFor(
        async () => {
          const log = await readChatLog(root, hostChatId)
          return log.events.find(
            e =>
              e.event.type === 'turn_state' &&
              e.event.state === 'interrupted' &&
              e.event.reason === 'host_restart',
          )
        },
        3_000,
        'agent-host startup recovery cleared stale running',
      )
    } finally {
      handle.hardStop()
      await handle.done.catch(() => undefined)
    }

    // 2. recoverAfterHostDeathInternal（仅残留 turnState: running，无 pending/tools）
    const deathChatId = 'rundead00001'
    await seedRunningChat(deathChatId)
    const emitted: Array<{ chatId: string; seq: number; event: unknown }> = []
    const deadLauncher: AgentHostLauncher = {
      async ensure() {},
      async stop() {},
      async isAlive() {
        return false
      },
    }
    const recovered = await recoverAfterHostDeathInternal(
      {
        options: {
          root,
          home: root,
          runtimeProvider,
          launcher: deadLauncher,
          sink: { sendEvent: () => true },
        },
        logger: silentLogger,
        now: () => new Date('2026-12-03T00:01:00.000Z'),
        sendHostMessage: () => true,
        emit: (chatId, seq, event) => emitted.push({ chatId, seq, event }),
      },
      createChatRuntime(deathChatId),
    )
    expect(recovered).toBe(true)
    expect(emitted).toEqual([
      {
        chatId: deathChatId,
        seq: 2,
        event: { type: 'turn_state', state: 'interrupted', reason: 'host_restart' },
      },
    ])

    // 3. hostPool.start() 在旧 host 进程已死 (!alive) 时自动异步清理残留假 running
    const poolChatId = 'runpool00001'
    await seedRunningChat(poolChatId)
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider,
      launcher: deadLauncher,
      sink: { sendEvent: () => true, onChatsChanged: () => undefined },
      logger: silentLogger,
    })
    try {
      await manager.start()
      const recoveryEntry = await waitFor(
        async () => {
          const log = await readChatLog(root, poolChatId)
          return log.events.find(
            e =>
              e.event.type === 'turn_state' &&
              e.event.state === 'interrupted' &&
              e.event.reason === 'host_restart',
          )
        },
        3_000,
        'hostPool.start() cleared stale running for dead host',
      )
      expect(recoveryEntry.seq).toBe(2)
    } finally {
      await manager.stop()
    }
  })

  it('deliverHelloHandshake deterministically backfills knownTurnStates and hydrates running activity from disk', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-hello-hydrate-'))
    dirs.push(root)
    const chatId = 'hellohyd0001'
    const startedIso = '2026-12-03T07:30:00.000Z'
    const lastFlushedMs = Date.parse('2026-12-03T07:43:00.000Z')
    const reconnectNowMs = Date.parse('2026-12-03T08:10:00.000Z')

    await writeChatMeta(root, {
      chatId,
      engine: 'agy',
      cwd: root,
      mode: 'bypassPermissions',
      createdAt: startedIso,
      updatedAt: startedIso,
      configRev: 1,
      baseSeq: 0,
      hostInstances: [{ instance: 'alivehost', startedAt: startedIso }],
      pendingNativeConfirms: [],
    })
    await appendChatEvent(root, chatId, 1, { type: 'turn_state', state: 'running', turnId: 't-1' })
    await appendChatEvent(root, chatId, 2, {
      type: 'tool_call',
      id: 'tc-1',
      name: 'run_command',
      status: 'running',
      summary: 'npx playwright --version',
    })
    await utimes(join(root, 'state', 'chats', chatId, 'events.jsonl'), new Date(lastFlushedMs), new Date(lastFlushedMs))

    const runtime = createChatRuntime(chatId)
    const fakeSocket = {} as never
    runtime.socket = fakeSocket
    runtime.connected = true
    const knownTurnStates = new Map<string, 'idle' | 'running' | 'interrupted'>()
    const sentMessages: unknown[] = []
    let resolved = 0

    await deliverHelloHandshake(
      {
        options: {
          root,
          home: root,
          runtimeProvider,
          launcher: { async ensure() {}, async stop() {}, async isAlive() { return true } },
          sink: { sendEvent: () => true },
        },
        logger: silentLogger,
        now: () => new Date(reconnectNowMs),
        sendHostMessage: (_rt, msg) => { sentMessages.push(msg); return true },
        emit: () => undefined,
        knownTurnStates,
      },
      runtime,
      fakeSocket,
      () => { resolved += 1 },
    )

    expect(resolved).toBe(1)
    expect(knownTurnStates.get(chatId)).toBe('running')
    expect(runtime.runningSinceMs).toBe(Date.parse(startedIso))
    expect(runtime.lastActivityAtMs).toBe(lastFlushedMs)
    expect(runtime.currentTurnId).toBe('t2')
    expect(runtime.activeToolSummary).toContain('npx playwright --version')
    expect(sentMessages.some(m => typeof m === 'object' && m !== null && (m as { t?: string }).t === 'welcome')).toBe(true)
  })

  it.each([1, 5, 20])(
    'schedulePendingHostOpTimeout 在定时器早于 deadlineMs %ims 触发时重挂定时器直至墙钟到期',
    earlyMs => {
      vi.useFakeTimers()
      try {
        let currentNow = 10_000
        const effectiveTimeoutMs = 250
        const deadlineMs = currentNow + effectiveTimeoutMs
        const pendingOps = new Map<string, PendingHostOp>()
        let expired = 0

        const initialTimer = schedulePendingHostOpTimeout({
          pendingOps,
          id: 'op-early',
          effectiveTimeoutMs,
          deadlineMs,
          onExpired: () => { expired += 1 },
          now: () => currentNow,
        })
        const pending: PendingHostOp = { resolve: () => undefined, reject: () => undefined, timer: initialTimer }
        pendingOps.set('op-early', pending)

        currentNow = deadlineMs - earlyMs
        vi.advanceTimersByTime(effectiveTimeoutMs)
        expect(expired).toBe(0)
        expect(pendingOps.has('op-early')).toBe(true)
        expect(pending.timer).not.toBe(initialTimer)

        currentNow = deadlineMs
        vi.advanceTimersByTime(earlyMs)
        expect(expired).toBe(1)
        expect(pendingOps.has('op-early')).toBe(false)
      } finally {
        vi.useRealTimers()
      }
    },
  )

  it('schedulePendingHostOpTimeout 在重挂补等窗口内收到响应并清理后不会误触发 onExpired', () => {
    vi.useFakeTimers()
    try {
      let currentNow = 20_000
      const effectiveTimeoutMs = 250
      const deadlineMs = currentNow + effectiveTimeoutMs
      const pendingOps = new Map<string, PendingHostOp>()
      let expired = 0

      const initialTimer = schedulePendingHostOpTimeout({
        pendingOps,
        id: 'op-settled',
        effectiveTimeoutMs,
        deadlineMs,
        onExpired: () => { expired += 1 },
        now: () => currentNow,
      })
      const pending: PendingHostOp = { resolve: () => undefined, reject: () => undefined, timer: initialTimer }
      pendingOps.set('op-settled', pending)

      currentNow = deadlineMs - 10
      vi.advanceTimersByTime(effectiveTimeoutMs)
      expect(expired).toBe(0)
      expect(pending.timer).not.toBe(initialTimer)

      pendingOps.delete('op-settled')
      clearTimeout(pending.timer)
      currentNow = deadlineMs + 50
      vi.advanceTimersByTime(50)
      expect(expired).toBe(0)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    { effectiveTimeoutMs: 250, jumpBackMs: 251 },
    { effectiveTimeoutMs: 5_000, jumpBackMs: 1_500 },
  ])(
    'schedulePendingHostOpTimeout 在墙钟大幅回拨($jumpBackMs ms > grace)时按时触发 onExpired',
    ({ effectiveTimeoutMs, jumpBackMs }) => {
      vi.useFakeTimers()
      try {
        let currentNow = 30_000
        const deadlineMs = currentNow + effectiveTimeoutMs
        const pendingOps = new Map<string, PendingHostOp>()
        let expired = 0

        const timer = schedulePendingHostOpTimeout({
          pendingOps,
          id: 'op-ntp-back',
          effectiveTimeoutMs,
          deadlineMs,
          onExpired: () => { expired += 1 },
          now: () => currentNow,
        })
        pendingOps.set('op-ntp-back', { resolve: () => undefined, reject: () => undefined, timer })

        currentNow = deadlineMs - jumpBackMs
        vi.advanceTimersByTime(effectiveTimeoutMs)
        expect(expired).toBe(1)
        expect(pendingOps.has('op-ntp-back')).toBe(false)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    },
  )
})
