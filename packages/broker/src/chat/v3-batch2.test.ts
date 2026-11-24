import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type {
  ChatApprovalProposal,
  ChatEngine,
  ChatStreamEvent,
  ModelEntry,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { waitFor } from '../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type AgentRuntimeProvider,
  type EngineAdapter,
  type EngineAdapterFactory,
  type EngineStartOptions,
  type SendPayload,
  type SetModelRequest,
} from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import {
  buildChatSnapshot,
  readChatLog,
  readChatMeta,
  reconstructChat,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { createChatManager, type ChatManager, type ChatManagerSink } from './manager.js'
import { chatSocketPath } from './socket-path.js'
import { createStubAdapter } from './stub-adapter.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-22T00:00:00.000Z'

function runtimeProvider(models?: ModelEntry[]): AgentRuntimeProvider {
  return {
    async resolve(engine) {
      return {
        engine,
        version: 'test-1',
        binPath: '/bin/true',
        configDir: '/tmp',
        configRev: 7,
        env: {},
        model: 'group/main',
        ...(models !== undefined ? { models } : {}),
      }
    },
  }
}

function baseMeta(overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId: CHAT_ID,
    engine: 'claude',
    cwd: '/tmp',
    mode: 'default',
    createdAt: AT,
    updatedAt: AT,
    configRev: 7,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

interface Frame {
  chatId: string
  seq: number
  event: ChatStreamEvent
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

  constructor(private readonly factory: EngineAdapterFactory) {}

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
    activeHosts.push(host)
  }

  async stop(chatId: string): Promise<void> {
    this.hosts.get(chatId)?.hardStop()
    this.hosts.delete(chatId)
  }

  async isAlive(chatId: string): Promise<boolean> {
    return this.hosts.has(chatId)
  }
}

const activeHosts: AgentHostHandle[] = []
const managers: ChatManager[] = []
const roots: string[] = []
const sockets: Socket[] = []

async function newRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'starhive-v3b2-'))
  roots.push(root)
  return root
}

function makeManager(
  root: string,
  launcher: AgentHostLauncher,
  frames: Frame[],
  provider: AgentRuntimeProvider = runtimeProvider(),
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
    runtimeProvider: provider,
    launcher,
    sink,
    logger: silentLogger,
    hostConnectTimeoutMs: 500,
    hostOpTimeoutMs: 5_000,
  })
  managers.push(manager)
  return manager
}

async function createChat(
  manager: ChatManager,
  root: string,
  engine: 'claude' | 'opencode' = 'claude',
): Promise<string> {
  const { chatId } = (await manager.dispatch('chat.create', {
    engine,
    cwd: root,
  })) as { chatId: string }
  return chatId
}

function findQuestion(frames: Frame[], chatId: string) {
  return frames.find(
    frame => frame.chatId === chatId && frame.event.type === 'question_req',
  )?.event as Extract<ChatStreamEvent, { type: 'question_req' }> | undefined
}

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
  await new Promise<void>(resolve => {
    let buffer = ''
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      if (buffer.includes('"t":"welcome"')) resolve()
    })
    socket.write(`${JSON.stringify(hello)}\n`)
  })
  return socket
}

afterEach(async () => {
  for (const host of activeHosts.splice(0)) {
    host.hardStop()
    await host.done.catch(() => undefined)
  }
  for (const manager of managers.splice(0)) await manager.stop().catch(() => undefined)
  for (const socket of sockets.splice(0)) socket.destroy()
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

// ---------------------------------------------------------------------------
// 测试适配器
// ---------------------------------------------------------------------------

/** 问题卡适配器：按 mode 决定发出多小/多大的问题，以及回答时的确认语义。 */
class QuestionAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'claude'
  private readonly queue = new AsyncQueue<AdapterEvent>()
  private turn = 0
  readonly answers: Array<{ nativeRef: string; response: AdapterQuestionAnswer }> = []
  answerAttempts = 0

  constructor(private readonly mode: 'ok' | 'oversize' | 'not-sent' | 'unknown') {}

  async start(_options: EngineStartOptions): Promise<void> {}
  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }
  async send(_payload: SendPayload): Promise<void> {
    const id = `turn-${++this.turn}`
    this.queue.push({ type: 'turn_started', turnId: id })
    const questions =
      this.mode === 'oversize'
        ? Array.from({ length: 4 }, (_, index) => ({
            key: `q${index}`,
            header: `H${index}`,
            question: '问'.repeat(3000),
            multiSelect: false,
            allowOther: false,
            required: true,
            options: [{ value: 'a', label: 'A' }],
          }))
        : [
            {
              key: 'q1',
              header: '选择',
              question: '请选择',
              multiSelect: false,
              allowOther: false,
              required: true,
              options: [
                { value: 'a', label: 'A' },
                { value: 'b', label: 'B' },
              ],
            },
          ]
    this.queue.push({ type: 'question', nativeRef: `native-${id}`, ownerRef: 'owner-1', questions })
  }
  async interrupt(): Promise<void> {}
  async setMode(): Promise<void> {}
  async answer(): Promise<void> {}
  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    this.answerAttempts += 1
    if (this.mode === 'not-sent' && this.answerAttempts === 1) {
      throw new AdapterConfirmError('not-sent', 'write failed before send')
    }
    if (this.mode === 'unknown') throw new Error('connection dropped after send')
    this.answers.push({ nativeRef, response })
    this.queue.push({ type: 'assistant_message', text: '已回答' })
  }
  async catalog(): Promise<AdapterCatalog> {
    return { features: ['question'] }
  }
  async close(): Promise<void> {
    this.queue.close()
  }
}

/** setModel 失败适配器：catalog 公开 setModel 能力，但回传失败。 */
class FailingSetModelAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'claude'
  private readonly queue = new AsyncQueue<AdapterEvent>()

  async start(_options: EngineStartOptions): Promise<void> {}
  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }
  async send(_payload: SendPayload): Promise<void> {}
  async interrupt(): Promise<void> {}
  async setMode(): Promise<void> {}
  async answer(): Promise<void> {}
  async setModel(_req: SetModelRequest): Promise<void> {
    throw new Error('setModel rejected by engine')
  }
  async catalog(): Promise<AdapterCatalog> {
    return { features: ['setModel'] }
  }
  async close(): Promise<void> {
    this.queue.close()
  }
}

function stubOf(_factory: EngineAdapterFactory, _engine: ChatEngine): EngineAdapter {
  return createStubAdapter(_engine)
}

// ---------------------------------------------------------------------------
// 问题卡（V4）
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：问题卡', () => {
  it('超过 8 KiB 的问题请求被取消并写有界 notice，不留 pending', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const adapters: QuestionAdapter[] = []
    const manager = makeManager(
      root,
      new RealLauncher(engine => {
        const adapter = new QuestionAdapter('oversize')
        adapters.push(adapter as QuestionAdapter)
        return adapter
      }),
      frames,
    )
    await manager.start()
    const chatId = await createChat(manager, root)
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q1',
      input: { kind: 'prompt', text: 'ask' },
      clientProto: 3,
    })

    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'notice' &&
            frame.event.code === 'question_rejected',
        ),
      5_000,
      'question_rejected notice',
    )
    expect(findQuestion(frames, chatId)).toBeUndefined()
    expect(adapters[0]?.answerAttempts).toBe(1)
  })

  it('chat.answer 校验必答/单选/allowOther，成功后写 question_res 并更新快照', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root)
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q-ok',
      input: { kind: 'prompt', text: 'question' },
      clientProto: 3,
    })
    const question = await waitFor(() => findQuestion(frames, chatId), 5_000, 'question_req')

    // 快照包含未回答的问题卡，供重连后恢复（日志重建路径）。
    const meta = await readChatMeta(root, chatId)
    if (meta === null) throw new Error('chat meta missing')
    const log = await readChatLog(root, chatId)
    const snapshot = buildChatSnapshot(meta, reconstructChat(meta, log.events))
    expect(snapshot.questions?.some(item => item.requestId === question.requestId)).toBe(true)

    await expect(
      manager.dispatch('chat.answer', {
        chatId,
        requestId: question.requestId,
        answers: { q1: ['zzz'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/选项不存在/)

    await expect(
      manager.dispatch('chat.answer', {
        chatId,
        requestId: question.requestId,
        answers: { unknown: ['a'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/未知的问题 key/)

    await expect(
      manager.dispatch('chat.answer', {
        chatId,
        requestId: question.requestId,
        answers: { q1: ['a', 'b'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/只允许单选/)

    // 校验失败不消费：正确回答仍可生效。
    await manager.dispatch('chat.answer', {
      chatId,
      requestId: question.requestId,
      answers: { q1: ['a'] },
      clientProto: 3,
    })
    const res = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'question_res' &&
            frame.event.requestId === question.requestId,
        )?.event as Extract<ChatStreamEvent, { type: 'question_res' }> | undefined,
      5_000,
      'question_res',
    )
    expect(res.status).toBe('answered')
    expect(res.by).toBe('user')
    expect(res.summary).toContain('选择: a')

    // 第二个窗口再回答：已占用 → APPROVAL_STALE。
    await expect(
      manager.dispatch('chat.answer', {
        chatId,
        requestId: question.requestId,
        answers: { q1: ['b'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/已被回答/)

    const catalog = (await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })) as {
      features: string[]
    }
    expect(catalog.features).toContain('question')
  })

  it('确定未发出时恢复 pending 可重试；可能已送达时记 expired 不自动重发', async () => {
    const notSentRoot = await newRoot()
    const notSentFrames: Frame[] = []
    const notSentManager = makeManager(
      notSentRoot,
      new RealLauncher(() => new QuestionAdapter('not-sent')),
      notSentFrames,
    )
    await notSentManager.start()
    const chatA = await createChat(notSentManager, notSentRoot)
    await notSentManager.dispatch('chat.send', {
      chatId: chatA,
      clientMessageId: 'n1',
      input: { kind: 'prompt', text: 'ask' },
      clientProto: 3,
    })
    const questionA = await waitFor(() => findQuestion(notSentFrames, chatA), 5_000, 'question A')
    await expect(
      notSentManager.dispatch('chat.answer', {
        chatId: chatA,
        requestId: questionA.requestId,
        answers: { q1: ['a'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/问题回答失败/)
    // pending 保留，第二次成功。
    await notSentManager.dispatch('chat.answer', {
      chatId: chatA,
      requestId: questionA.requestId,
      answers: { q1: ['a'] },
      clientProto: 3,
    })
    await waitFor(
      () =>
        notSentFrames.find(
          frame =>
            frame.chatId === chatA &&
            frame.event.type === 'question_res' &&
            frame.event.requestId === questionA.requestId &&
            frame.event.status === 'answered',
        ),
      5_000,
      'answered after retry',
    )

    const unknownRoot = await newRoot()
    const unknownFrames: Frame[] = []
    const unknownManager = makeManager(
      unknownRoot,
      new RealLauncher(() => new QuestionAdapter('unknown')),
      unknownFrames,
    )
    await unknownManager.start()
    const chatB = await createChat(unknownManager, unknownRoot)
    await unknownManager.dispatch('chat.send', {
      chatId: chatB,
      clientMessageId: 'u1',
      input: { kind: 'prompt', text: 'ask' },
      clientProto: 3,
    })
    const questionB = await waitFor(() => findQuestion(unknownFrames, chatB), 5_000, 'question B')
    await unknownManager.dispatch('chat.answer', {
      chatId: chatB,
      requestId: questionB.requestId,
      answers: { q1: ['a'] },
      clientProto: 3,
    })
    const expired = await waitFor(
      () =>
        unknownFrames.find(
          frame =>
            frame.chatId === chatB &&
            frame.event.type === 'question_res' &&
            frame.event.requestId === questionB.requestId,
        )?.event as Extract<ChatStreamEvent, { type: 'question_res' }> | undefined,
      5_000,
      'expired question',
    )
    expect(expired.status).toBe('expired')
    expect(expired.summary).toBe('结果未知')
  })
})

// ---------------------------------------------------------------------------
// 单次提案审阅（V4）
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：编辑提案', () => {
  type EditRequestEvent = Extract<ChatStreamEvent, { type: 'approval_req' }> & {
    kind: 'edit'
    proposal: ChatApprovalProposal
  }

  function findEdit(frames: Frame[], chatId: string, requestId?: string): EditRequestEvent[] {
    return frames
      .filter(
        frame =>
          frame.chatId === chatId &&
          frame.event.type === 'approval_req' &&
          frame.event.kind === 'edit' &&
          (requestId === undefined || frame.event.requestId === requestId),
      )
      .map(frame => frame.event as EditRequestEvent)
  }

  async function setupEdit() {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root)
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'edit-1',
      input: { kind: 'prompt', text: 'edit' },
      clientProto: 3,
    })
    const request = await waitFor(() => findEdit(frames, chatId)[0], 5_000, 'edit approval')
    return { root, frames, manager, chatId, request }
  }

  it('普通接受与编辑后接受都会回传 allow，并写 approval_res{requestKind:edit}', async () => {
    const first = await setupEdit()
    const proposal = first.request.proposal
    if (proposal === undefined) throw new Error('missing proposal')
    expect(proposal.baseState).toBe('absent')
    expect(proposal.editable).toBe(true)
    expect(proposal.patchRef).toBeDefined()

    await first.manager.dispatch('chat.approve', {
      chatId: first.chatId,
      requestId: first.request.requestId,
      proposalId: proposal.proposalId,
      decision: 'once',
      clientProto: 3,
    })
    const decided = await waitFor(
      () =>
        first.frames.find(
          frame =>
            frame.chatId === first.chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.requestId === first.request.requestId &&
            frame.event.status === 'decided',
        )?.event as Extract<ChatStreamEvent, { type: 'approval_res' }> | undefined,
      5_000,
      'decided edit',
    )
    expect(decided.requestKind).toBe('edit')

    const second = await setupEdit()
    const secondProposal = second.request.proposal
    if (secondProposal === undefined) throw new Error('missing proposal')
    await second.manager.dispatch('chat.approve', {
      chatId: second.chatId,
      requestId: second.request.requestId,
      proposalId: secondProposal.proposalId,
      decision: 'once',
      edited: { proposalId: secondProposal.proposalId, text: '+edited line\n' },
      clientProto: 3,
    })
    await waitFor(
      () =>
        second.frames.find(
          frame =>
            frame.chatId === second.chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.requestId === second.request.requestId &&
            frame.event.status === 'decided',
        ),
      5_000,
      'decided edited',
    )
  })

  it('proposalId 不匹配返回 APPROVAL_STALE', async () => {
    const { manager, chatId, request, frames } = await setupEdit()
    await expect(
      manager.dispatch('chat.approve', {
        chatId,
        requestId: request.requestId,
        proposalId: 'stale-proposal',
        decision: 'once',
        clientProto: 3,
      }),
    ).rejects.toThrow(/提案已变化/)
    expect(
      frames.some(
        frame =>
          frame.chatId === chatId &&
          frame.event.type === 'approval_res' &&
          frame.event.requestId === request.requestId,
      ),
    ).toBe(false)
  })

  it('底稿变化：旧请求 expired（文件已变化），并发起新 requestId + proposalId 的新提案', async () => {
    const { root, manager, chatId, request, frames } = await setupEdit()
    const proposal = request.proposal
    if (proposal === undefined) throw new Error('missing proposal')
    // 原提案 baseState=absent；审批期间文件被外部创建 → 底稿变化。
    await writeFile(join(root, proposal.path), 'external\n')

    await manager.dispatch('chat.approve', {
      chatId,
      requestId: request.requestId,
      proposalId: proposal.proposalId,
      decision: 'once',
      clientProto: 3,
    })

    const expired = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.requestId === request.requestId &&
            frame.event.status === 'expired',
        )?.event as Extract<ChatStreamEvent, { type: 'approval_res' }> | undefined,
      5_000,
      'expired old edit',
    )
    expect(expired.note).toContain('文件已变化')

    const next = await waitFor(
      () => findEdit(frames, chatId).find(item => item.requestId !== request.requestId),
      5_000,
      'reproposed edit',
    )
    expect(next.proposal?.proposalId).not.toBe(proposal.proposalId)
  })
})

// ---------------------------------------------------------------------------
// 模型目录与 setModel（V6/V7）
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：模型目录与 setModel', () => {
  const models: ModelEntry[] = [
    { id: 'group/main' },
    { id: 'group/alt', variants: ['fast'], efforts: ['low'], thinking: true },
  ]

  it('catalog.models 合成默认模型 + 运行时目录；setModel 只能在目录内', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(
      root,
      new RealLauncher(createStubAdapter),
      frames,
      runtimeProvider(models),
    )
    await manager.start()
    const chatId = await createChat(manager, root)

    const catalog = (await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })) as {
      models: Array<{ id: string; default?: boolean; variants?: string[] }>
    }
    expect(catalog.models).toEqual([
      { id: 'group/main', default: true },
      { id: 'group/alt', variants: ['fast'], efforts: ['low'], thinking: true },
    ])

    // 验证 runtime.models 带 pricing / protocols 等扩展元信息时被严格白名单投影，不污染 chat.catalog
    const richRoot = await newRoot()
    const richFrames: Frame[] = []
    const richModels: ModelEntry[] = [
      {
        id: 'group/main',
        label: '主力',
        pricing: { inputPer1M: 4, outputPer1M: 20 },
        protocols: ['anthropic-messages', 'openai-responses'],
      },
      {
        id: 'vm2apicc/claude-fable-5-2',
        label: 'Claude Fable 5.2',
        pricing: { inputPer1M: 8, outputPer1M: 40 },
        protocols: ['anthropic-messages'],
      },
    ]
    const richManager = makeManager(
      richRoot,
      new RealLauncher(createStubAdapter),
      richFrames,
      runtimeProvider(richModels),
    )
    await richManager.start()
    const richChatId = await createChat(richManager, richRoot)
    const richCatalog = (await richManager.dispatch('chat.catalog', {
      chatId: richChatId,
      clientProto: 3,
    })) as { models: unknown[] }
    expect(richCatalog.models).toEqual([
      { id: 'group/main', label: '主力', default: true },
      { id: 'vm2apicc/claude-fable-5-2', label: 'Claude Fable 5.2' },
    ])

    await expect(
      manager.dispatch('chat.setModel', {
        chatId,
        model: 'evil/model',
        clientProto: 3,
      }),
    ).rejects.toThrow(/目录内/)

    await expect(
      manager.dispatch('chat.setModel', {
        chatId,
        model: 'group/alt',
        variant: 'bad',
        clientProto: 3,
      }),
    ).rejects.toThrow(/variant/)

    await manager.dispatch('chat.setModel', {
      chatId,
      model: 'group/alt',
      variant: 'fast',
      effort: 'low',
      thinking: true,
      clientProto: 3,
    })
    const changed = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'model_changed',
        )?.event as Extract<ChatStreamEvent, { type: 'model_changed' }> | undefined,
      5_000,
      'model_changed',
    )
    expect(changed).toMatchObject({
      model: 'group/alt',
      variant: 'fast',
      effort: 'low',
      thinking: true,
    })

    const after = (await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })) as {
      current: { model: string }
    }
    expect(after.current.model).toBe('group/alt')
  })

  it('setModel 失败时 current 不变', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(
      root,
      new RealLauncher(() => new FailingSetModelAdapter()),
      frames,
      runtimeProvider(models),
    )
    await manager.start()
    const chatId = await createChat(manager, root)

    await expect(
      manager.dispatch('chat.setModel', {
        chatId,
        model: 'group/alt',
        clientProto: 3,
      }),
    ).rejects.toThrow(/setModel rejected/)

    const catalog = (await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })) as {
      current: { model: string }
    }
    expect(catalog.current.model).toBe('group/main')
  })
})

// ---------------------------------------------------------------------------
// 运行中 setMode（V6）
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：运行中 setMode', () => {
  it('v2 忙时 CHAT_BUSY，v3 允许运行中切换', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root)
    // stub 在审批处停下，turnState 保持 running。
    await manager.dispatch('chat.send', { chatId, text: 'hold' })
    await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'approval_req',
        ),
      5_000,
      'pending approval (running)',
    )

    await expect(
      manager.dispatch('chat.setMode', { chatId, mode: 'acceptEdits', clientProto: 2 }),
    ).rejects.toThrow(/空闲/)

    await manager.dispatch('chat.setMode', { chatId, mode: 'acceptEdits', clientProto: 3 })
    const changed = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'mode_changed',
        )?.event as Extract<ChatStreamEvent, { type: 'mode_changed' }> | undefined,
      5_000,
      'running mode_changed',
    )
    expect(changed.mode).toBe('acceptEdits')
  })
})

// ---------------------------------------------------------------------------
// v3 send 与 queueEdit（V5）
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：发送与队列', () => {
  it('prompt 首字符 / 与 ! 按纯文本处理，delivery 需适配器声明', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root)

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'slash',
      input: { kind: 'prompt', text: '/review' },
      delivery: 'queue',
      clientProto: 3,
    })
    const message = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'message' &&
            frame.event.message.text === '/review',
        )?.event as Extract<ChatStreamEvent, { type: 'message' }> | undefined,
      5_000,
      'slash prompt as text',
    )
    expect(message.message.role).toBe('user')

    const queue = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'queue',
        )?.event as Extract<ChatStreamEvent, { type: 'queue' }> | undefined,
      5_000,
      'queue event',
    )
    expect(queue.items[0]?.delivery).toBe('queue')
    expect(queue.items[0]?.state).toBe('queued')
  })

  it('queueEdit：版本不匹配 CONFLICT、未知项 NOT_FOUND、replace 本批拒绝、cancel 透传', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root)
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'queued-1',
      input: { kind: 'prompt', text: 'queued text' },
      delivery: 'queue',
      clientProto: 3,
    })
    await waitFor(
      () => frames.find(frame => frame.chatId === chatId && frame.event.type === 'queue'),
      5_000,
      'queued item',
    )

    await expect(
      manager.dispatch('chat.queueEdit', {
        chatId,
        clientMessageId: 'queued-1',
        version: 9,
        op: 'cancel',
        clientProto: 3,
      }),
    ).rejects.toThrow(/版本已变化/)

    await expect(
      manager.dispatch('chat.queueEdit', {
        chatId,
        clientMessageId: 'missing',
        version: 1,
        op: 'cancel',
        clientProto: 3,
      }),
    ).rejects.toThrow(/不存在或已送达/)

    await expect(
      manager.dispatch('chat.queueEdit', {
        chatId,
        clientMessageId: 'queued-1',
        version: 1,
        op: 'replace',
        text: 'new text',
        clientProto: 3,
      }),
    ).rejects.toThrow(/第三批/)

    await manager.dispatch('chat.queueEdit', {
      chatId,
      clientMessageId: 'queued-1',
      version: 1,
      op: 'cancel',
      clientProto: 3,
    })
    const cancelled = await waitFor(
      () =>
        frames
          .filter(frame => frame.chatId === chatId && frame.event.type === 'queue')
          .map(frame => frame.event as Extract<ChatStreamEvent, { type: 'queue' }>)
          .find(event => event.items[0]?.state === 'cancelled'),
      5_000,
      'cancelled queue item',
    )
    expect(cancelled.items[0]?.version).toBe(2)
  })

  it('运行中排队的消息不提前嵌入对话流：编辑/取消同步生效，生效时才插在对应轮次之前', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'opencode')

    // 第一轮触发审批，保持 turnState === 'running'。
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'turn-1-msg',
      input: { kind: 'prompt', text: '第一轮请执行' },
      clientProto: 3,
    })
    const approval = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'approval_req',
        )?.event as Extract<ChatStreamEvent, { type: 'approval_req' }> | undefined,
      5_000,
      'turn 1 approval',
    )

    // 第一轮运行中排队两条消息：一条将编辑，一条将取消。
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q-edit',
      input: { kind: 'prompt', text: '旧排队内容' },
      delivery: 'queue',
      clientProto: 3,
    })
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q-cancel',
      input: { kind: 'prompt', text: '将被取消的内容' },
      delivery: 'queue',
      clientProto: 3,
    })
    await waitFor(
      () =>
        frames
          .filter(frame => frame.chatId === chatId && frame.event.type === 'queue')
          .map(frame => frame.event as Extract<ChatStreamEvent, { type: 'queue' }>)
          .find(event => event.items.length === 2),
      5_000,
      'two queued items',
    )

    // 幂等校验：排队中同 clientMessageId 同文本不报错，不同文本返回 CONFLICT。
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q-edit',
      input: { kind: 'prompt', text: '旧排队内容' },
      delivery: 'queue',
      clientProto: 3,
    })
    await expect(
      manager.dispatch('chat.send', {
        chatId,
        clientMessageId: 'q-edit',
        input: { kind: 'prompt', text: '冲突内容' },
        delivery: 'queue',
        clientProto: 3,
      }),
    ).rejects.toThrow(/不同内容/)

    // 此时对话流里绝不能出现这两条排队消息的用户气泡。
    const messagesWhileRunning = frames
      .filter(frame => frame.chatId === chatId && frame.event.type === 'message')
      .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)
    expect(messagesWhileRunning.some(msg => msg.clientMessageId === 'q-edit')).toBe(false)
    expect(messagesWhileRunning.some(msg => msg.clientMessageId === 'q-cancel')).toBe(false)

    // 编辑 q-edit、取消 q-cancel。
    await manager.dispatch('chat.queueEdit', {
      chatId,
      clientMessageId: 'q-edit',
      version: 1,
      op: 'replace',
      text: '新排队内容',
      clientProto: 3,
    })
    await manager.dispatch('chat.queueEdit', {
      chatId,
      clientMessageId: 'q-cancel',
      version: 1,
      op: 'cancel',
      clientProto: 3,
    })

    // 批准第一轮，第一轮完成后 q-edit 生效并开启第二轮。
    await manager.dispatch('chat.approve', {
      chatId,
      requestId: approval.requestId,
      decision: 'once',
    })
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'message' &&
            frame.event.message.role === 'assistant' &&
            frame.event.message.text === '已完成排队：新排队内容',
        ),
      5_000,
      'second turn assistant reply',
    )

    const chatFrames = frames.filter(frame => frame.chatId === chatId)
    const turn1AssistantIdx = chatFrames.findIndex(
      frame =>
        frame.event.type === 'message' &&
        frame.event.message.role === 'assistant' &&
        frame.event.message.text.includes('第一轮请执行'),
    )
    const turn1IdleIdx = chatFrames.findIndex(
      (frame, idx) =>
        idx > turn1AssistantIdx &&
        frame.event.type === 'turn_state' &&
        frame.event.state === 'idle',
    )
    const queuedUserIdx = chatFrames.findIndex(
      frame => frame.event.type === 'message' && frame.event.message.clientMessageId === 'q-edit',
    )
    const turn2RunningIdx = chatFrames.findIndex(
      (frame, idx) =>
        idx > turn1IdleIdx &&
        frame.event.type === 'turn_state' &&
        frame.event.state === 'running',
    )
    const turn2AssistantIdx = chatFrames.findIndex(
      frame =>
        frame.event.type === 'message' &&
        frame.event.message.role === 'assistant' &&
        frame.event.message.text === '已完成排队：新排队内容',
    )

    // q-edit 必须在第一轮结束之后、第二轮开始之前嵌入，且文本为替换后的「新排队内容」。
    expect(turn1AssistantIdx).toBeGreaterThan(-1)
    expect(turn1IdleIdx).toBeGreaterThan(turn1AssistantIdx)
    expect(queuedUserIdx).toBeGreaterThan(turn1IdleIdx)
    expect(turn2RunningIdx).toBeGreaterThan(queuedUserIdx)
    expect(turn2AssistantIdx).toBeGreaterThan(turn2RunningIdx)
    const queuedMsg = (
      chatFrames[queuedUserIdx]?.event as Extract<ChatStreamEvent, { type: 'message' }>
    ).message
    expect(queuedMsg.text).toBe('新排队内容')

    // 被取消的 q-cancel 从未进入对话消息流。
    expect(
      chatFrames.some(
        frame => frame.event.type === 'message' && frame.event.message.clientMessageId === 'q-cancel',
      ),
    ).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// 旧 host 能力门控
// ---------------------------------------------------------------------------

describe('chat.v3 第二批：host 能力协商', () => {
  it('旧 host 未声明 interactions2 时，第二批 op 返回 PROTOCOL_UNSUPPORTED', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()
    await writeChatMeta(root, baseMeta({ cwd: root }))
    await startServerWithoutHost(manager, CHAT_ID)
    await connectFakeHost(root, CHAT_ID, {
      t: 'hello',
      hostProto: 1,
      chatId: CHAT_ID,
      engine: 'claude',
      lastSeq: 0,
      caps: ['catalog', 'blob', 'v3events'],
    })

    await expect(
      manager.dispatch('chat.setModel', { chatId: CHAT_ID, model: 'group/main', clientProto: 3 }),
    ).rejects.toThrow(/版本过旧/)
    await expect(
      manager.dispatch('chat.answer', {
        chatId: CHAT_ID,
        requestId: 'r1',
        answers: { q1: ['a'] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/版本过旧/)
    await expect(
      manager.dispatch('chat.queueEdit', {
        chatId: CHAT_ID,
        clientMessageId: 'c1',
        version: 1,
        op: 'cancel',
        clientProto: 3,
      }),
    ).rejects.toThrow(/版本过旧/)
  })
})

// 保留类型夹具，避免未使用告警。
void (stubOf as unknown)
