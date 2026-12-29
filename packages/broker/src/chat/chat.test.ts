import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type {
  ChatApprovalDecision,
  ChatEngine,
  ChatEvent,
} from '@starhive/protocol'

import type { AgentRuntimeProvider, EngineAdapterFactory } from './contracts.js'
import { AsyncQueue } from './async-queue.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AdapterEvent, EngineAdapter, EngineStartOptions } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import { listChatMetas, readChatMeta } from './log.js'
import { createStubAdapter } from './stub-adapter.js'
import { enrollDevice } from '../enroll.js'
import { FakeGateway, type FakeConnection } from '../fake-gateway.js'
import { createBroker, type Broker } from '../index.js'
import { silentLogger } from '../log.js'
import { delay, disposeTmuxServer, uniqueTmuxSocket, waitFor } from '../test-helpers.js'

interface ChatFrameBody {
  chatId: string
  seq: number
  event: ChatEvent
  subscriptionId?: string
}

class FakeAgentHostLauncher implements AgentHostLauncher {
  readonly hosts = new Map<string, AgentHostHandle>()

  constructor(private readonly adapterFactory: EngineAdapterFactory = createStubAdapter) {}

  async ensure(input: AgentHostLaunchInput): Promise<void> {
    if (this.hosts.has(input.chatId)) return
    const host = startAgentHost({
      chatId: input.chatId,
      root: input.root,
      adapterFactory: this.adapterFactory,
      logger: silentLogger,
      checkLock: false,
      connectRetryMs: 25,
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

  /** 模拟 host 进程被直接杀死（不走 close，不写 expired）。 */
  kill(chatId: string): void {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }
}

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

interface Context {
  gateway: FakeGateway
  root: string
  home: string
  tmuxSocket: string
  launcher: FakeAgentHostLauncher
  broker: Broker
}

const brokers: Broker[] = []
const gateways: FakeGateway[] = []
const roots: string[] = []
const sockets: string[] = []
const launchers: FakeAgentHostLauncher[] = []

async function newDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function brokerOptions(context: Omit<Context, 'broker'>) {
  return {
    root: context.root,
    home: context.home,
    tmuxSocket: context.tmuxSocket,
    logger: silentLogger,
    toolsDetector: async () => ({ codex: false, opencode: false }),
    tailnetDetector: async () => null,
    chatSupported: true,
    chat: {
      runtimeProvider,
      launcher: context.launcher,
    },
    timeouts: {
      reconnectMinMs: 60,
      reconnectMaxMs: 500,
      requestTimeoutMs: 10_000,
    },
  }
}

async function setup(
  adapterFactory?: EngineAdapterFactory,
  features: string[] = ['chat.v2', 'agentConfig.v1', 'engines.v1'],
): Promise<Context> {
  const gateway = new FakeGateway({ features })
  gateways.push(gateway)
  const url = await gateway.start()

  const root = await newDir('starhive-chat-root-')
  const home = await newDir('starhive-chat-home-')
  const tmuxSocket = uniqueTmuxSocket('sh2chat')
  sockets.push(tmuxSocket)
  await enrollDevice({ gatewayUrl: url, token: gateway.token, root })

  const launcher = new FakeAgentHostLauncher(adapterFactory)
  launchers.push(launcher)
  const context = { gateway, root, home, tmuxSocket, launcher }
  const broker = createBroker(brokerOptions(context))
  brokers.push(broker)
  await broker.start()
  return { ...context, broker }
}

function chatFrames(connection: FakeConnection, chatId?: string): ChatFrameBody[] {
  return connection.events
    .filter(frame => frame.op === 'chat.event')
    .map(frame => frame.body as ChatFrameBody)
    .filter(body => chatId === undefined || body.chatId === chatId)
}

function waitForChatEvent(
  connection: FakeConnection,
  chatId: string,
  predicate: (body: ChatFrameBody) => boolean,
  timeoutMs = 10_000,
): Promise<ChatFrameBody> {
  return waitFor(
    () => chatFrames(connection, chatId).find(predicate),
    timeoutMs,
    'chat event',
  )
}

function waitForIdle(
  connection: FakeConnection,
  chatId: string,
  afterSeq = 0,
  timeoutMs = 10_000,
): Promise<ChatFrameBody> {
  return waitForChatEvent(
    connection,
    chatId,
    body =>
      body.seq > afterSeq && body.event.type === 'turn_state' && body.event.state === 'idle',
    timeoutMs,
  )
}

async function connect(context: Context, index = 0): Promise<FakeConnection> {
  const connection = await context.gateway.waitForConnection(index, 5_000)
  const hello = await connection.waitForHello(5_000)
  expect(hello.caps).toEqual(expect.arrayContaining(['chat']))
  return connection
}

async function createChat(connection: FakeConnection, cwd: string): Promise<string> {
  const { chatId } = await connection.request('chat.create', { engine: 'dsh', cwd })
  return chatId
}

async function lastSeq(connection: FakeConnection, chatId: string): Promise<number> {
  const frames = chatFrames(connection, chatId)
  return frames.reduce((max, frame) => Math.max(max, frame.seq), 0)
}

afterEach(async () => {
  for (const launcher of launchers.splice(0)) {
    for (const chatId of [...launcher.hosts.keys()]) launcher.kill(chatId)
  }
  for (const broker of brokers.splice(0)) await broker.stop().catch(() => undefined)
  for (const gateway of gateways.splice(0)) await gateway.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) await disposeTmuxServer(socket)
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

class StubLikeAdapter implements EngineAdapter {
  readonly engine: ChatEngine
  private readonly queue = new AsyncQueue<AdapterEvent>()

  constructor(engine: ChatEngine) {
    this.engine = engine
  }

  async start(options: EngineStartOptions): Promise<void> {
    void options
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(): Promise<void> {
    this.queue.push({ type: 'turn_started', turnId: 't-many' })
    for (let index = 0; index < 33; index += 1) {
      this.queue.push({
        type: 'approval',
        nativeRef: `native-${index}`,
        kind: 'command',
        tool: 'bash',
        summary: `approval ${index}`,
        command: `pnpm run job-${index}`,
        choices: ['once', 'reject'],
      })
    }
  }

  async interrupt(): Promise<void> {
    // no-op
  }

  async setMode(): Promise<void> {
    // no-op
  }

  async answer(): Promise<void> {
    // overflow 请求由 host 直接 reject；这里只确认收到。
  }

  async close(): Promise<void> {
    this.queue.close()
  }
}

class ManyApprovalsAdapter extends StubLikeAdapter {}

/** 只提供 once/reject 的适配器：用于验证「schema 合法但不在 choices 里」的 BAD_REQUEST。 */
class NarrowChoicesAdapter implements EngineAdapter {
  readonly engine: ChatEngine
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private mode = 'bypassPermissions'

  constructor(engine: ChatEngine) {
    this.engine = engine
  }

  async start(options: EngineStartOptions): Promise<void> {
    this.mode = options.mode
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(): Promise<void> {
    this.queue.push({ type: 'turn_started', turnId: 't-narrow' })
    this.queue.push({ type: 'text_delta', text: '需要确认' })
    this.queue.push({
      type: 'approval',
      nativeRef: 'native-narrow',
      kind: 'command',
      tool: 'bash',
      summary: '运行命令',
      command: 'pnpm run narrow',
      choices: ['once', 'reject'],
    })
  }

  async interrupt(): Promise<void> {
    this.queue.push({ type: 'turn_finished', turnId: 't-narrow', state: 'interrupted' })
  }

  async setMode(mode: string): Promise<void> {
    this.mode = mode
  }

  async answer(_nativeRef: string, decision: string): Promise<void> {
    this.queue.push({
      type: 'turn_finished',
      turnId: 't-narrow',
      state: decision === 'reject' ? 'failed' : 'completed',
      ...(decision === 'reject' ? { reason: 'rejected' as const } : {}),
    })
  }

  async close(): Promise<void> {
    this.queue.close()
  }
}

describe('chat 全链路（stub 引擎）', () => {
  it('create → send → 流式 → 审批 once → 完成', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)

    const subscription = await connection.request('chat.subscribe', {
      chatId,
      fromSeq: 0,
      subscriptionId: 'sub-1',
    })
    expect(subscription.subscriptionId).toBe('sub-1')
    expect(subscription.summary).toMatchObject({ chatId, turnState: 'idle' })
    expect(subscription.replayTo).toBe(0)

    await connection.request('chat.send', { chatId, text: 'hello' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    expect(approval.event.type).toBe('approval_req')
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    expect(approval.event.requestId).toMatch(/^[0-9a-z]{8}-\d+$/)
    expect(approval.event.choices).toEqual(['once', 'session', 'reject'])

    const deltas = chatFrames(connection, chatId).filter(body => body.event.type === 'text_delta')
    expect(deltas.length).toBeGreaterThan(0)

    await connection.request('chat.approve', {
      chatId,
      requestId: approval.event.requestId,
      decision: 'once',
    })

    await waitForIdle(connection, chatId)
    const assistant = chatFrames(connection, chatId).find(
      body => body.event.type === 'message' && body.event.message.role === 'assistant',
    )
    expect(assistant).toBeDefined()
    if (assistant?.event.type === 'message') {
      expect(assistant.event.message.text).toContain('已完成：hello')
    }
    const decided = chatFrames(connection, chatId).find(
      body => body.event.type === 'approval_res',
    )
    expect(decided?.event).toMatchObject({ status: 'decided', decision: 'once', by: 'user' })

    const list = await connection.request('chat.list', {})
    const summary = list.chats.find(chat => chat.chatId === chatId)
    expect(summary).toMatchObject({ turnState: 'idle', pendingApprovals: 0 })
  })

  it('双决定只有一个生效，后到返回 APPROVAL_STALE', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'race' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')

    const results = await Promise.allSettled([
      connection.request('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        decision: 'once',
      }),
      connection.request('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        decision: 'reject',
      }),
    ])
    const fulfilled = results.filter(result => result.status === 'fulfilled')
    const rejected = results.filter(result => result.status === 'rejected')
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toMatch(/APPROVAL_STALE/)
  })

  it('非法 choice 返回 BAD_REQUEST 且不消费审批', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'choice' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    // 协议 schema 只允许三值；直接构造一个请求体外的决定会先被 schema 拒绝。
    await expect(
      connection.request('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        // @ts-expect-error 故意传入非法 decision，验证宿主/协议拒绝。
        decision: 'always',
      }),
    ).rejects.toThrow(/BAD_REQUEST/)
    // 请求仍可被正常消费。
    await connection.request('chat.approve', {
      chatId,
      requestId: approval.event.requestId,
      decision: 'once',
    })
  })

  it('choice 不在该请求的 choices 里：BAD_REQUEST 且不消费；setMode 运行中允许直接切换', async () => {
    const context = await setup(engine => new NarrowChoicesAdapter(engine))
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'narrow' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    expect(approval.event.choices).toEqual(['once', 'reject'])

    await connection.request('chat.setMode', { chatId, mode: 'default' })
    await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'mode_changed' && body.event.mode === 'default',
    )
    await expect(
      connection.request('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        decision: 'session',
      }),
    ).rejects.toThrow(/BAD_REQUEST/)
    // 非法 choice 不消费：随后合法决定仍然生效。
    await connection.request('chat.approve', {
      chatId,
      requestId: approval.event.requestId,
      decision: 'once',
    })
    await waitForIdle(connection, chatId)
  })

  it('杀 host 后未决审批 expired，不自动执行', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'kill' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    const approvalId = approval.event.requestId

    context.launcher.kill(chatId)
    const expired = await waitForChatEvent(
      connection,
      chatId,
      body =>
        body.event.type === 'approval_res' &&
        body.event.requestId === approvalId &&
        body.event.status === 'expired',
    )
    expect(expired.event).toMatchObject({ status: 'expired', by: 'host' })
    expect(
      chatFrames(connection, chatId).some(
        body =>
          body.event.type === 'approval_res' &&
          body.event.requestId === approvalId &&
          body.event.status === 'decided',
      ),
    ).toBe(false)

    await expect(
      connection.request('chat.approve', {
        chatId,
        requestId: approval.event.requestId,
        decision: 'once',
      }),
    ).rejects.toThrow(/APPROVAL_STALE/)
  })

  it('broker 重启后 host 重连续接，回放事件且审批不被放行', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'restart' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    const approvalId = approval.event.requestId
    const beforeSeq = await lastSeq(connection, chatId)

    await context.broker.stop()
    const seconds = createBroker(brokerOptions(context))
    brokers.push(seconds)
    await seconds.start()

    const next = await connect(context, 1)
    const subscription = await next.request('chat.subscribe', {
      chatId,
      fromSeq: 0,
      subscriptionId: 'resume-1',
    })
    expect(subscription.summary.turnState).toBe('running')
    expect(subscription.summary.pendingApprovals).toBe(1)
    expect(subscription.replayTo).toBeGreaterThanOrEqual(beforeSeq)

    await waitForChatEvent(
      next,
      chatId,
      body => body.event.type === 'approval_req',
      10_000,
    )
    // 重连后事件仍标记为 pending，未被自动放行。
    expect(
      chatFrames(next, chatId).some(
        body =>
          body.event.type === 'approval_res' &&
          body.event.requestId === approvalId &&
          body.event.status === 'decided',
      ),
    ).toBe(false)

    await next.request('chat.approve', {
      chatId,
      requestId: approvalId,
      decision: 'once',
    })
    await waitForChatEvent(
      next,
      chatId,
      body =>
        body.event.type === 'approval_res' &&
        body.event.requestId === approvalId &&
        body.event.status === 'decided',
      10_000,
    )
  })

  it('双订阅不同 fromSeq：回放帧带 subscriptionId，实时帧不带且排在回放之后', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'first' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    await connection.request('chat.approve', {
      chatId,
      requestId: approval.event.requestId,
      decision: 'once',
    })
    await waitForIdle(connection, chatId)
    const firstSeq = await lastSeq(connection, chatId)

    const beforeIndex = connection.events.length
    const fromMiddle = await connection.request('chat.subscribe', {
      chatId,
      fromSeq: 3,
      subscriptionId: 'sub-mid',
    })
    expect(fromMiddle.replayTo).toBeGreaterThanOrEqual(firstSeq)

    await delay(60)
    await connection.request('chat.send', { chatId, text: 'second' })
    const secondApproval = await waitForChatEvent(
      connection,
      chatId,
      body =>
        body.event.type === 'approval_req' &&
        body.seq > fromMiddle.replayTo,
      10_000,
    )
    if (secondApproval.event.type !== 'approval_req') throw new Error('expected approval_req')
    await connection.request('chat.approve', {
      chatId,
      requestId: secondApproval.event.requestId,
      decision: 'once',
    })
    await waitForIdle(connection, chatId, fromMiddle.replayTo)

    const slice = connection.events.slice(beforeIndex)
    const chatBodies = slice
      .filter(frame => frame.op === 'chat.event')
      .map(frame => frame.body as ChatFrameBody)
    const replay = chatBodies.filter(body => body.subscriptionId === 'sub-mid')
    expect(replay.length).toBeGreaterThan(0)
    expect(replay.every(body => body.seq > 3 && body.seq <= fromMiddle.replayTo)).toBe(true)
    // 回放帧连续（覆盖 4..replayTo 中实际存在的 seq）。
    const replaySeqs = replay.map(body => body.seq)
    expect(replaySeqs).toEqual([...replaySeqs].sort((left, right) => left - right))

    const live = chatBodies.filter(body => body.subscriptionId === undefined)
    expect(live.length).toBeGreaterThan(0)
    const lastReplayIndex = chatBodies.findLastIndex(body => body.subscriptionId === 'sub-mid')
    const firstLiveAfterReplay = chatBodies.findIndex(
      (body, index) => index > lastReplayIndex && body.subscriptionId === undefined,
    )
    expect(firstLiveAfterReplay).toBeGreaterThan(lastReplayIndex)
  })

  it('内部 agent-host 会话不出现在 session.list，且 create/open/kill 被拒', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)

    const sessions = await connection.request('session.list', {})
    expect(sessions.sessions.map(session => session.name)).not.toContain(`chat-${chatId}`)

    await expect(
      connection.request('session.create', { kind: 'shell', cwd: context.home, name: 'chat-hack' }),
    ).rejects.toThrow(/BAD_REQUEST/)
    await expect(
      connection.request('session.kill', { name: `chat-${chatId}` }),
    ).rejects.toThrow(/BAD_REQUEST/)
    await expect(
      connection.request('term.open', {
        channel: 1,
        session: `chat-${chatId}`,
        cols: 80,
        rows: 24,
      }),
    ).rejects.toThrow(/BAD_REQUEST/)
  })

  it('关闭对话：中断、pending expired、幂等', async () => {
    const context = await setup()
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'close' })
    const approval = await waitForChatEvent(
      connection,
      chatId,
      body => body.event.type === 'approval_req',
    )
    if (approval.event.type !== 'approval_req') throw new Error('expected approval_req')
    const approvalId = approval.event.requestId

    await connection.request('chat.close', { chatId })
    await connection.request('chat.close', { chatId })
    await waitForChatEvent(
      connection,
      chatId,
      body =>
        body.event.type === 'approval_res' &&
        body.event.requestId === approvalId &&
        body.event.status === 'expired',
    )
    const list = await connection.request('chat.list', { includeClosed: true })
    expect(list.chats.find(chat => chat.chatId === chatId)?.closedAt).toBeDefined()
    const open = await connection.request('chat.list', {})
    expect(open.chats.some(chat => chat.chatId === chatId)).toBe(false)
  })

  it('pending 审批超过 32 个时新请求由 host 直接拒绝', async () => {
    class ManyApprovalsAdapter extends StubLikeAdapter {}
    const context = await setup(engine => new ManyApprovalsAdapter(engine))
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'many' })

    await waitFor(
      () =>
        chatFrames(connection, chatId).some(
          body =>
            body.event.type === 'approval_res' &&
            body.event.by === 'host' &&
            body.event.status === 'decided' &&
            body.event.decision === 'reject',
        ),
      10_000,
      'host overflow rejection',
    )
    const requests = chatFrames(connection, chatId).filter(
      body => body.event.type === 'approval_req',
    )
    expect(requests).toHaveLength(33)
    const summary = (
      await connection.request('chat.list', {})
    ).chats.find(chat => chat.chatId === chatId)
    expect(summary?.pendingApprovals).toBe(32)
  })
})

// 让类型检查确认 decision 类型只允许三值（编译期约束）。
const _decision: ChatApprovalDecision = 'once'
void _decision

/** 一次性发出第一批 v3 状态事件的适配器。 */
class V3StatusAdapter implements EngineAdapter {
  readonly engine: ChatEngine
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private turn = 0

  constructor(engine: ChatEngine) {
    this.engine = engine
  }

  async start(_options: EngineStartOptions): Promise<void> {}

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(): Promise<void> {
    const id = `turn-${++this.turn}`
    this.queue.push({ type: 'turn_started', turnId: id })
    this.queue.push({ type: 'reasoning_delta', text: '想一想', blockId: 'r1' })
    this.queue.push({ type: 'reasoning_end', blockId: 'r1', durationMs: 5 })
    this.queue.push({
      type: 'tool_call',
      id: 'tool-1',
      name: 'bash',
      status: 'succeeded',
      summary: '运行 ls',
      kind: 'shell',
      detail: { command: 'ls' },
      output: 'out',
    })
    this.queue.push({ type: 'tool_output', id: 'tool-1', cursor: 3, text: 'out' })
    this.queue.push({ type: 'todo', items: [{ text: '任务', status: 'pending' }] })
    this.queue.push({ type: 'usage', turn: { totalTokens: 5 } })
    this.queue.push({ type: 'model_changed', model: 'group/main' })
    this.queue.push({ type: 'assistant_message', text: 'done' })
    this.queue.push({ type: 'turn_finished', turnId: id, state: 'completed' })
  }

  async interrupt(): Promise<void> {}

  async setMode(): Promise<void> {}

  async answer(): Promise<void> {}

  async close(): Promise<void> {
    this.queue.close()
  }
}

describe('chat.v3 事件透传', () => {
  it('协商 chat.v3：原样下发状态事件与消息 id', async () => {
    const context = await setup(engine => new V3StatusAdapter(engine), [
      'chat.v2',
      'chat.v3',
      'agentConfig.v1',
      'engines.v1',
    ])
    const connection = await connect(context)
    const chatId = await createChat(connection, context.home)
    await connection.request('chat.send', { chatId, text: 'hi' })
    await waitForIdle(connection, chatId)

    const frames = chatFrames(connection, chatId)
    const types = frames.map(frame => frame.event.type)
    expect(types).toContain('todo')
    expect(types).toContain('usage')
    expect(types).toContain('reasoning_end')
    expect(types).toContain('tool_output')
    expect(types).toContain('model_changed')
    const assistant = frames.find(
      frame => frame.event.type === 'message' && frame.event.message.role === 'assistant',
    )
    if (assistant?.event.type !== 'message') throw new Error('expected assistant message')
    expect(assistant.event.message.id).toMatch(/^m\d+$/)
  })
})

describe('已下线引擎历史对话只读兼容（AC-2）', () => {
  it.each(['opencode', 'omo'] as const)(
    '%s 历史对话可只读列表/回放历史消息，且 chat.send 拒绝并提示已下线、不拉起 host',
    async retiredEngine => {
      const context = await setup(createStubAdapter, [
        'chat.v2',
        'chat.v3',
        'agentConfig.v1',
        'engines.v1',
      ])
      const chatId = `ret${retiredEngine}00000001`.slice(0, 12)
      const now = '2026-12-28T00:00:00.000Z'
      const dir = join(context.root, 'state', 'chats', chatId)
      await mkdir(dir, { recursive: true })
      await writeFile(
        join(dir, 'meta.json'),
        JSON.stringify({
          chatId,
          engine: retiredEngine,
          cwd: context.home,
          mode: 'default',
          title: `历史 ${retiredEngine} 对话`,
          configRev: 1,
          createdAt: now,
          updatedAt: now,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
        }),
        'utf8',
      )
      await writeFile(
        join(dir, 'events.jsonl'),
        [
          JSON.stringify({
            seq: 1,
            at: now,
            event: {
              type: 'message',
              message: { id: 'm1', role: 'user', text: '旧问题', at: now },
            },
          }),
          JSON.stringify({
            seq: 2,
            at: now,
            event: {
              type: 'message',
              message: { id: 'm2', role: 'assistant', text: '旧回答', at: now },
            },
          }),
        ].join('\n') + '\n',
        'utf8',
      )

      // 1. readChatMeta / listChatMetas 正确保留 retiredEngine 并映射到合法默认引擎 codex
      const loaded = await readChatMeta(context.root, chatId)
      expect(loaded).not.toBeNull()
      expect(loaded?.retiredEngine).toBe(retiredEngine)
      expect(loaded?.engine).toBe('codex')
      const listedMetas = await listChatMetas(context.root)
      expect(listedMetas.find(m => m.chatId === chatId)).toMatchObject({
        chatId,
        engine: 'codex',
        retiredEngine,
      })

      const connection = await connect(context)

      // 2. chat.list 包含该历史对话，带 retiredEngine 且 turnState 为 idle，不拉起 host
      const listRes = await connection.request('chat.list', {})
      const summary = listRes.chats.find(c => c.chatId === chatId)
      expect(summary).toMatchObject({
        chatId,
        retiredEngine,
        turnState: 'idle',
      })
      expect(context.launcher.hosts.size).toBe(0)

      // 3. chat.subscribe 与 chat.history 只读回放历史消息，不拉起 host
      await connection.request('chat.subscribe', { chatId, fromSeq: 0 })
      const replayed = await waitFor(
        () => {
          const msgs = chatFrames(connection, chatId)
            .filter(f => f.event.type === 'message')
            .map(f => (f.event as Extract<ChatEvent, { type: 'message' }>).message.text)
          return msgs.length >= 2 ? msgs : undefined
        },
        3_000,
        'retired chat subscribe replay',
      )
      expect(replayed).toEqual(['旧问题', '旧回答'])
      expect(context.launcher.hosts.size).toBe(0)

      const historyRes = await connection.request('chat.history', {
        chatId,
        beforeSeq: 3,
        clientProto: 3,
      })
      expect(historyRes.events.filter(e => e.event.type === 'message')).toHaveLength(2)
      expect(context.launcher.hosts.size).toBe(0)

      // 4. chat.send 拒绝并明确提示已下线，且不拉起 host
      await expect(
        connection.request('chat.send', { chatId, text: '尝试续聊' }),
      ).rejects.toThrow(/已下线/)
      expect(context.launcher.hosts.size).toBe(0)
    },
  )
})
