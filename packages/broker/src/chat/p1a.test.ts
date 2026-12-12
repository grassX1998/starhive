import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatEngine, ChatEvent } from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { delay, waitFor } from '../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import { AdapterConfirmError, type AdapterEvent, type AgentRuntimeProvider, type EngineAdapter, type EngineAdapterFactory, type EngineStartOptions } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import {
  appendChatEvents,
  buildChatSnapshot,
  buildChatSummary,
  chatPaths,
  compactChatLog,
  ensureChatDir,
  loadChatState,
  readChatMeta,
  reconstructChat,
  writeChatMeta,
  writeChatSnapshot,
  type ChatMeta,
} from './log.js'
import {
  createChatManager,
  type ChatManager,
  type ChatManagerSink,
} from './manager.js'
import { chatSocketPath } from './socket-path.js'
import { createStubAdapter } from './stub-adapter.js'

const CHAT_ID = 'abcdef012345'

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

function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/tmp',
    mode: 'bypassPermissions',
    createdAt: '2026-11-21T00:00:00.000Z',
    updatedAt: '2026-11-21T00:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function message(text: string, seq: number): { seq: number; event: ChatEvent } {
  return {
    seq,
    event: {
      type: 'message',
      message: { role: 'user', text, at: '2026-11-21T00:00:00.000Z' },
    },
  }
}

interface Frame {
  chatId: string
  seq: number
  event: ChatEvent
  subscriptionId?: string
}

class NoopLauncher implements AgentHostLauncher {
  async ensure(_input: AgentHostLaunchInput): Promise<void> {}
  async stop(_chatId: string): Promise<void> {}
  async isAlive(_chatId: string): Promise<boolean> {
    return false
  }
}

class RealLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  constructor(private readonly factory: EngineAdapterFactory = createStubAdapter) {}

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: this.factory,
      logger: silentLogger,
      checkLock: false,
      connectRetryMs: 20,
    })
    this.hosts.set(input.chatId, host)
  }

  async stop(chatId: string): Promise<void> {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.hosts.has(chatId)
  }
}

/** 第一次原生回传失败、第二次成功的引擎。 */
class FlakyAnswerAdapter implements EngineAdapter {
  readonly engine: ChatEngine
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private answerCount = 0

  constructor(engine: ChatEngine) {
    this.engine = engine
  }

  async start(_options: EngineStartOptions): Promise<void> {}

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(): Promise<void> {
    this.queue.push({ type: 'turn_started', turnId: 'turn-flaky' })
    this.queue.push({
      type: 'approval',
      nativeRef: 'native-flaky',
      kind: 'command',
      tool: 'bash',
      summary: '运行命令',
      command: 'pnpm run flaky',
      choices: ['once', 'reject'],
    })
  }

  async interrupt(): Promise<void> {
    this.queue.push({ type: 'turn_finished', turnId: 'turn-flaky', state: 'interrupted' })
  }

  async setMode(): Promise<void> {}

  async answer(): Promise<void> {
    this.answerCount += 1
    // V4：确定未发出 → host 恢复 pending，可重试。
    if (this.answerCount === 1) throw new AdapterConfirmError('not-sent', 'native answer failed')
    this.queue.push({ type: 'turn_finished', turnId: 'turn-flaky', state: 'completed' })
  }

  async close(): Promise<void> {
    this.queue.close()
  }
}

const managers: ChatManager[] = []
const roots: string[] = []
const sockets: Socket[] = []

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-p1a-'))
  roots.push(root)
  return root
}

function makeManager(
  root: string,
  launcher: AgentHostLauncher,
  frames: Frame[],
): ChatManager {
  const sink: ChatManagerSink = {
    sendEvent(body) {
      frames.push(body as unknown as Frame)
      return true
    },
  }
  const manager = createChatManager({
    root,
    home: root,
    runtimeProvider,
    launcher,
    sink,
    logger: silentLogger,
    hostConnectTimeoutMs: 200,
    hostOpTimeoutMs: 5_000,
  })
  managers.push(manager)
  return manager
}

/**
 * 预先建好 meta，再借一次会超时的 chat.send 让 manager 起好 socket server
 *（不启动真实 host），随后由测试自己扮演 host 连接。
 */
async function startServerWithoutHost(manager: ChatManager, chatId: string): Promise<void> {
  await manager.dispatch('chat.send', { chatId, text: 'warmup' }).catch(() => undefined)
}

async function connectFakeHost(
  root: string,
  chatId: string,
  hello: Record<string, unknown>,
): Promise<Socket> {
  const socket = connect(chatSocketPath(root, chatId))
  sockets.push(socket)
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve)
    socket.once('error', reject)
  })
  const welcomed = new Promise<void>(resolve => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('"t":"welcome"')) resolve()
    })
  })
  socket.write(`${JSON.stringify(hello)}\n`)
  await welcomed
  return socket
}

/** 解析 manager 下发给 host 的行消息（测试扮演 host 时用）。 */
function onHostLines(
  socket: Socket,
  handler: (value: Record<string, unknown>) => void,
): void {
  let buffer = ''
  socket.on('data', chunk => {
    buffer += chunk.toString('utf8')
    for (;;) {
      const newline = buffer.indexOf('\n')
      if (newline < 0) break
      const line = buffer.slice(0, newline)
      buffer = buffer.slice(newline + 1)
      if (line.length === 0) continue
      const value = JSON.parse(line) as unknown
      if (typeof value === 'object' && value !== null) handler(value as Record<string, unknown>)
    }
  })
}

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('P1a 兼容底座', () => {
  it('活 host 发来未知事件：以同 seq 的 gap 投影，hello 多余字段/ caps 被容忍', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    await writeChatMeta(root, baseMeta({ cwd: root }))
    await startServerWithoutHost(manager, CHAT_ID)

    const socket = await connectFakeHost(root, CHAT_ID, {
      t: 'hello',
      hostProto: 1,
      chatId: CHAT_ID,
      engine: 'claude',
      lastSeq: 0,
      caps: ['future.cap'],
      futureHelloField: true,
    })
    socket.write(`${JSON.stringify({ t: 'event', ...message('hello', 1) })}\n`)
    socket.write(
      `${JSON.stringify({ t: 'event', seq: 2, event: { type: 'future_event', payload: 1 } })}\n`,
    )

    const gap = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === CHAT_ID &&
            frame.seq === 2 &&
            frame.event.type === 'gap' &&
            frame.event.reason === 'unsupported_event',
        ),
      5_000,
      'unsupported event gap',
    )
    expect(gap.event).toMatchObject({ fromSeq: 2, toSeq: 2 })
    expect(frames.some(frame => frame.chatId === CHAT_ID && frame.seq === 1)).toBe(true)
  })

  it('离线回放：中间未知事件投影为同 seq gap，seq 连续无缺口', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    await writeChatMeta(root, baseMeta({ cwd: root }))

    const paths = await ensureChatDir(root, CHAT_ID)
    await writeFile(
      paths.eventsPath,
      [
        JSON.stringify(message('one', 1)),
        JSON.stringify({ seq: 2, event: { type: 'future_event', payload: 'x' } }),
        JSON.stringify(message('three', 3)),
      ].join('\n') + '\n',
      'utf8',
    )

    const subscription = await manager.dispatch('chat.subscribe', {
      chatId: CHAT_ID,
      fromSeq: 0,
      subscriptionId: 'sub-gap',
    })
    expect(subscription).toMatchObject({ replayTo: 3 })
    await waitFor(
      () =>
        frames.filter(frame => frame.subscriptionId === 'sub-gap' && frame.seq !== 1).length >= 2,
      5_000,
      'replay frames',
    )
    const replay = frames
      .filter(frame => frame.subscriptionId === 'sub-gap')
      .sort((left, right) => left.seq - right.seq)
    expect(replay.map(frame => frame.seq)).toEqual([1, 2, 3])
    expect(replay.map(frame => frame.event.type)).toEqual(['message', 'gap', 'message'])
    expect(replay[1]?.event).toMatchObject({ reason: 'unsupported_event' })
  })

  it('离线回放：存储快照 baseSeq + 尾部事件，seq 连续无重复', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    let meta = baseMeta({ cwd: root, baseSeq: 2 })
    await writeChatMeta(root, meta)
    const snapshotState = reconstructChat(meta, [message('one', 1), message('two', 2)])
    await writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, snapshotState, { baseSeq: 2 }))
    await appendChatEvents(root, CHAT_ID, [message('three', 3), message('four', 4)])

    const subscription = await manager.dispatch('chat.subscribe', {
      chatId: CHAT_ID,
      fromSeq: 0,
      subscriptionId: 'sub-offline',
    })
    expect(subscription).toMatchObject({ replayTo: 4 })
    await waitFor(
      () => frames.filter(frame => frame.subscriptionId === 'sub-offline').length >= 3,
      5_000,
      'offline replay frames',
    )
    const replay = frames
      .filter(frame => frame.subscriptionId === 'sub-offline')
      .sort((left, right) => left.seq - right.seq)
    expect(replay.map(frame => frame.seq)).toEqual([2, 3, 4])
    expect(replay[0]?.event.type).toBe('snapshot')
    expect(replay.map(frame => frame.event.type)).toEqual(['snapshot', 'message', 'message'])
  })

  it('活 host 的 opSnapshot 以当前 lastSeq 为 baseSeq：fromSeq < baseSeq 时不重复回放尾部', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(), frames)
    await manager.start()
    const meta = baseMeta({ cwd: root, baseSeq: 2 })
    await writeChatMeta(root, meta)
    const snapshotState = reconstructChat(meta, [message('one', 1), message('two', 2)])
    await writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, snapshotState, { baseSeq: 2 }))
    await appendChatEvents(root, CHAT_ID, [message('three', 3), message('four', 4)])
    // 成功的 setMode 回执意味着 host 已连接、mode_changed（seq 5）已落盘；
    // 之后再订阅一次，快照必然由活 host 提供（不再轮询重订阅）。
    await manager.dispatch('chat.setMode', { chatId: CHAT_ID, mode: 'bypassPermissions' })

    const subscription = (await manager.dispatch('chat.subscribe', {
      chatId: CHAT_ID,
      fromSeq: 0,
      subscriptionId: 'sub-live-once',
    })) as {
      summary: { chatId: string; mode: string; lastSeq: number }
      replayTo: number
    }
    expect(subscription.replayTo).toBe(5)
    expect(subscription.summary).toMatchObject({
      chatId: CHAT_ID,
      mode: 'bypassPermissions',
      lastSeq: 5,
    })

    await waitFor(
      () => frames.some(frame => frame.subscriptionId === 'sub-live-once'),
      5_000,
      'live snapshot replay',
    )
    const replay = frames
      .filter(frame => frame.subscriptionId === 'sub-live-once')
      .sort((left, right) => left.seq - right.seq)
    // 旧实现会用 meta.baseSeq=2 作快照 baseSeq，再从 3 回放 → 3/4/5 重复。
    expect(replay.map(frame => frame.seq)).toEqual([5])
    expect(replay[0]?.event.type).toBe('snapshot')
    if (replay[0]?.event.type === 'snapshot') {
      expect(replay[0].event.baseSeq).toBe(5)
      expect(replay[0].event.messages.map(item => item.text)).toEqual([
        'one',
        'two',
        'three',
        'four',
      ])
    }
  })

  it('订阅回放（活 host）：host 在返回快照结果前压缩日志，仍按捕获的尾部帧回放到 replayTo', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    await writeChatMeta(root, baseMeta({ cwd: root }))
    await appendChatEvents(root, CHAT_ID, [
      message('one', 1),
      message('two', 2),
      message('three', 3),
      message('four', 4),
      message('five', 5),
    ])
    await startServerWithoutHost(manager, CHAT_ID)
    const socket = await connectFakeHost(root, CHAT_ID, {
      t: 'hello',
      hostProto: 1,
      chatId: CHAT_ID,
      engine: 'claude',
      lastSeq: 5,
    })
    // 扮演 host：在气泡里读到 snapshot op 时，先完成一次压缩（写快照 → 推进
    // baseSeq → 截断日志），再连同尾部事件一起回复——模拟屏障在采集之后落地。
    onHostLines(socket, value => {
      if (value.t !== 'op' || value.op !== 'snapshot') return
      void (async () => {
        const current = await readChatMeta(root, CHAT_ID)
        if (current === null) throw new Error('chat meta missing')
        const loaded = await loadChatState(root, current)
        const compacted = await compactChatLog(root, current, loaded.state)
        const body = {
          summary: buildChatSummary(compacted, loaded.state, { hostAlive: true }),
          replayTo: 5,
          events: [message('three', 3), message('four', 4), message('five', 5)],
        }
        socket.write(`${JSON.stringify({ t: 'res', id: value.id, ok: true, body })}\n`)
      })()
    })

    const subscription = (await manager.dispatch('chat.subscribe', {
      chatId: CHAT_ID,
      fromSeq: 2,
      subscriptionId: 'sub-live-toctou',
    })) as { replayTo: number }
    expect(subscription.replayTo).toBe(5)
    // 日志此刻已被截断：旧实现会二次读盘，尾部 3/4/5 全部丢失。
    const latest = (await readChatMeta(root, CHAT_ID)) as ChatMeta
    expect(latest.baseSeq).toBe(5)
    expect((await loadChatState(root, latest)).state.lastSeq).toBe(5)

    await waitFor(
      () => frames.filter(frame => frame.subscriptionId === 'sub-live-toctou').length >= 3,
      5_000,
      'live replay frames after compaction',
    )
    const replay = frames
      .filter(frame => frame.subscriptionId === 'sub-live-toctou')
      .sort((left, right) => left.seq - right.seq)
    expect(replay.map(frame => frame.seq)).toEqual([3, 4, 5])
    expect(replay.map(frame => frame.event.type)).toEqual(['message', 'message', 'message'])
    const texts = replay.map(frame =>
      frame.event.type === 'message' ? frame.event.message.text : undefined,
    )
    expect(texts).toEqual(['three', 'four', 'five'])
    expect(replay[replay.length - 1]?.seq).toBe(subscription.replayTo)
  })

  it('旧版活 host（回复不带 events）：无快照时 manager 读日志补尾部，有快照时改标到 replayTo', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    await writeChatMeta(root, baseMeta({ cwd: root, baseSeq: 2 }))
    await appendChatEvents(root, CHAT_ID, [message('three', 3), message('four', 4)])
    await startServerWithoutHost(manager, CHAT_ID)
    const socket = await connectFakeHost(root, CHAT_ID, {
      t: 'hello',
      hostProto: 1,
      chatId: CHAT_ID,
      engine: 'claude',
      lastSeq: 4,
    })
    // 扮演升级前的 host：fromSeq < baseSeq 时回「当前状态」快照却标旧 baseSeq，否则只回屏障。
    onHostLines(socket, value => {
      if (value.t !== 'op' || value.op !== 'snapshot') return
      void (async () => {
        const current = (await readChatMeta(root, CHAT_ID)) as ChatMeta
        const loaded = await loadChatState(root, current)
        const fromSeq = (value.body as { fromSeq: number }).fromSeq
        const body: Record<string, unknown> = {
          summary: buildChatSummary(current, loaded.state, { hostAlive: true }),
          replayTo: 4,
        }
        if (fromSeq < current.baseSeq) {
          body.snapshot = buildChatSnapshot(current, loaded.state, { baseSeq: current.baseSeq })
        }
        socket.write(`${JSON.stringify({ t: 'res', id: value.id, ok: true, body })}\n`)
      })()
    })

    await manager.dispatch('chat.subscribe', { chatId: CHAT_ID, fromSeq: 2, subscriptionId: 'legacy-tail' })
    await waitFor(
      () => frames.filter(frame => frame.subscriptionId === 'legacy-tail').length >= 2,
      5_000,
      'legacy tail frames',
    )
    expect(
      frames.filter(frame => frame.subscriptionId === 'legacy-tail').map(frame => frame.seq).sort(),
    ).toEqual([3, 4])

    await manager.dispatch('chat.subscribe', { chatId: CHAT_ID, fromSeq: 0, subscriptionId: 'legacy-snap' })
    await waitFor(
      () => frames.some(frame => frame.subscriptionId === 'legacy-snap'),
      5_000,
      'legacy snapshot frame',
    )
    await delay(50)
    const snap = frames.filter(frame => frame.subscriptionId === 'legacy-snap')
    expect(snap).toHaveLength(1)
    expect(snap[0]?.seq).toBe(4)
    expect(snap[0]?.event).toMatchObject({ type: 'snapshot', baseSeq: 4 })
  })

  it('订阅回放（离线）：collect 与发送之间压缩日志，仍按当次快照+尾部回放到 replayTo', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const root = await newRoot()
    try {
      const frames: Frame[] = []
      const manager = makeManager(root, new NoopLauncher(), frames)
      await manager.start()
      const meta = baseMeta({ cwd: root, baseSeq: 2 })
      await writeChatMeta(root, meta)
      const snapshotState = reconstructChat(meta, [message('one', 1), message('two', 2)])
      await writeChatSnapshot(root, CHAT_ID, buildChatSnapshot(meta, snapshotState, { baseSeq: 2 }))
      await appendChatEvents(root, CHAT_ID, [message('three', 3), message('four', 4)])

      const subscription = (await manager.dispatch('chat.subscribe', {
        chatId: CHAT_ID,
        fromSeq: 0,
        subscriptionId: 'sub-offline-toctou',
      })) as { replayTo: number }
      expect(subscription.replayTo).toBe(4)
      // 回放 timer 尚未触发：压缩可以完整落在 collect 与发送之间。
      expect(frames.filter(frame => frame.subscriptionId === 'sub-offline-toctou')).toHaveLength(0)

      const current = (await readChatMeta(root, CHAT_ID)) as ChatMeta
      const loaded = await loadChatState(root, current)
      await compactChatLog(root, current, loaded.state)
      const afterCompact = (await readChatMeta(root, CHAT_ID)) as ChatMeta
      expect(afterCompact.baseSeq).toBe(4)
      expect((await loadChatState(root, afterCompact)).state.lastSeq).toBe(4)

      await vi.runAllTimersAsync()
      const replay = frames
        .filter(frame => frame.subscriptionId === 'sub-offline-toctou')
        .sort((left, right) => left.seq - right.seq)
      expect(replay.map(frame => frame.seq)).toEqual([2, 3, 4])
      expect(replay.map(frame => frame.event.type)).toEqual(['snapshot', 'message', 'message'])
      const texts = replay.map(frame =>
        frame.event.type === 'message' ? frame.event.message.text : undefined,
      )
      expect(texts).toEqual([undefined, 'three', 'four'])
      expect(replay[replay.length - 1]?.seq).toBe(subscription.replayTo)
    } finally {
      vi.useRealTimers()
    }
  })

  it('adapter.answer 失败：pending 保留、chat.approve 返回错误、重试成功', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(
      root,
      new RealLauncher(engine => new FlakyAnswerAdapter(engine)),
      frames,
    )
    await manager.start()

    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }
    await manager.dispatch('chat.send', { chatId, text: 'flaky' })
    const approval = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'approval_req',
        ),
      5_000,
      'approval request',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')

    await expect(
      manager.dispatch('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        decision: 'once',
      }),
    ).rejects.toThrow(/审批回传失败/)

    const list = (await manager.dispatch('chat.list', {})) as {
      chats: Array<{ chatId: string; pendingApprovals: number }>
    }
    expect(list.chats.find(item => item.chatId === chatId)?.pendingApprovals).toBe(1)

    await manager.dispatch('chat.approve', {
      chatId,
      requestId: approval.event.requestId,
      decision: 'once',
    })
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.status === 'decided',
        ),
      5_000,
      'decided approval',
    )

    const log = await readFile(chatPaths(root, chatId).eventsPath, 'utf8')
    const decidedCount = log
      .split('\n')
      .filter(line => line.includes('"type":"approval_res"') && line.includes('"status":"decided"'))
      .length
    expect(decidedCount).toBe(1)
    const loaded = await loadChatState(root, (await readChatMeta(root, chatId)) as ChatMeta)
    expect(loaded.state.pending.size).toBe(0)
  })

  it('适配器 start 失败带 kind：error 事件沿用该 kind', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const failing: EngineAdapterFactory = engine => {
      const adapter = createStubAdapter(engine)
      adapter.start = async () => {
        throw Object.assign(new Error('OpenCode 鉴权失败（HTTP 401）'), { kind: 'auth' })
      }
      return adapter
    }
    const manager = makeManager(root, new RealLauncher(failing), frames)
    await manager.start()

    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'opencode',
      cwd: root,
    })) as { chatId: string }
    const error = await waitFor(
      () => frames.find(frame => frame.chatId === chatId && frame.event.type === 'error'),
      5_000,
      'start error',
    )
    expect(error.event).toMatchObject({ type: 'error', kind: 'auth' })
  })
})
