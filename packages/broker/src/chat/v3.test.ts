import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  chatApprovalRequestEventSchema,
  chatEventSchemaV2,
  type ChatEngine,
  type ChatStreamEvent,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { waitFor } from '../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import { AsyncQueue } from './async-queue.js'
import type {
  AdapterEvent,
  AgentRuntimeProvider,
  EngineAdapter,
  EngineAdapterFactory,
  EngineStartOptions,
} from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import {
  appendChatEvent,
  blobQuotaViolation,
  buildChatSnapshot,
  chatPaths,
  compactChatLog,
  ensureChatDir,
  putChatBlob,
  readChatBlobChunk,
  readChatLog,
  readChatSnapshot,
  reconstructChat,
  writeChatMeta,
  writeChatSnapshot,
  type ChatMeta,
} from './log.js'
import { createChatManager, type ChatManager, type ChatManagerSink } from './manager.js'
import { chatSocketPath } from './socket-path.js'
import { createStubAdapter } from './stub-adapter.js'

const CHAT_ID = 'abcdef012345'
const OTHER_CHAT_ID = 'zyxwvu987654'
const AT = '2026-11-22T00:00:00.000Z'

const runtimeProvider: AgentRuntimeProvider = {
  async resolve(engine) {
    return {
      engine,
      version: 'test-1',
      binPath: '/bin/true',
      configDir: '/tmp',
      configRev: 7,
      env: {},
      model: 'group/main',
    }
  },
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
  const root = await mkdtemp(join(tmpdir(), 'starhive-v3-'))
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
    hostConnectTimeoutMs: 500,
    hostOpTimeoutMs: 5_000,
  })
  managers.push(manager)
  return manager
}

/** 借一次会超时的 chat.send 让 manager 起好 socket server（不启动真实 host）。 */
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

function v3Message(text: string, seq: number, extra: Record<string, unknown> = {}) {
  return {
    seq,
    event: {
      type: 'message' as const,
      message: { role: 'user' as const, text, at: AT, id: `m${seq}`, ...extra },
    },
  }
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

describe('chat.v3 日志、回放与快照', () => {
  it('写入 v3 事件后可回放，重建 todo/usage/model/revert 并写入 v3 快照', async () => {
    const root = await newRoot()
    const meta = baseMeta()
    await writeChatMeta(root, meta)
    const events: { seq: number; event: ChatStreamEvent }[] = [
      v3Message('你好', 1, { clientMessageId: 'c1' }),
      { seq: 2, event: { type: 'reasoning_delta', text: '想一想', blockId: 'r1' } },
      { seq: 3, event: { type: 'reasoning_end', blockId: 'r1', durationMs: 1200 } },
      { seq: 4, event: { type: 'tool_output', id: 'tool-1', cursor: 0, text: '输出' } },
      {
        seq: 5,
        event: {
          type: 'todo',
          items: [
            { id: 't1', text: '写测试', status: 'completed' },
            { text: '跑测试', status: 'in_progress' },
          ],
        },
      },
      {
        seq: 6,
        event: { type: 'usage', turn: { totalTokens: 42 }, context: { usedTokens: 10, limitTokens: 100 }, costUsd: 0.01 },
      },
      { seq: 7, event: { type: 'model_changed', model: 'group/main', thinking: true } },
      { seq: 8, event: { type: 'revert_state', staged: true, version: 2, files: ['a.ts'] } },
      { seq: 9, event: { type: 'queue', items: [] } },
      { seq: 10, event: { type: 'compaction', phase: 'completed', trigger: 'auto', preTokens: 1000 } },
      { seq: 11, event: { type: 'notice', level: 'info', code: 'x', message: '提示' } },
    ]
    for (const entry of events) await appendChatEvent(root, CHAT_ID, entry.seq, entry.event)

    const log = await readChatLog(root, CHAT_ID)
    expect(log.unknownCount).toBe(0)
    expect(log.lastSeq).toBe(11)

    const state = reconstructChat(meta, log.events)
    expect(state.messages.map(message => message.id)).toEqual(['m1'])
    expect(state.messages[0]?.clientMessageId).toBe('c1')
    expect(state.todo?.items.map(item => item.status)).toEqual(['completed', 'in_progress'])
    expect(state.usage).toMatchObject({ costUsd: 0.01, context: { usedTokens: 10 } })
    expect(state.model).toEqual({ model: 'group/main', thinking: true })
    expect(state.revert).toMatchObject({ staged: true, version: 2 })
    expect(state.queue).toEqual({ items: [] })

    const snapshot = buildChatSnapshot(meta, state)
    expect(snapshot.todo?.items).toHaveLength(2)
    expect(snapshot.usage?.costUsd).toBe(0.01)
    expect(snapshot.model?.model).toBe('group/main')
    expect(snapshot.revert?.version).toBe(2)
    expect(snapshot.messages[0]?.id).toBe('m1')
    await writeChatSnapshot(root, CHAT_ID, snapshot)

    const read = await readChatSnapshot(root, CHAT_ID)
    expect(read.unknownFormat).toBe(false)
    expect(read.snapshot?.todo?.items).toHaveLength(2)
    expect(read.snapshot?.messages[0]?.clientMessageId).toBe('c1')
  })

  it('快照按协议完整帧预算截断消息并标记 truncated', async () => {
    const meta = baseMeta()
    const events: { seq: number; event: ChatStreamEvent }[] = []
    for (let index = 0; index < 220; index += 1) {
      events.push({
        seq: index + 1,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: 'x'.repeat(8 * 1024),
            at: AT,
            id: `m${index + 1}`,
          },
        },
      })
    }
    const state = reconstructChat(meta, events)
    const snapshot = buildChatSnapshot(meta, state)
    expect(snapshot.truncated).toBe(true)
    expect(snapshot.messages.length).toBeGreaterThan(0)
    expect(snapshot.messages.length).toBeLessThan(200)
  })

  it('P1a 宽松读取 v3 snapshot.json：不报错、不覆盖、baseSeq 保留', async () => {
    const root = await newRoot()
    const meta = baseMeta()
    await writeChatMeta(root, meta)
    const state = reconstructChat(meta, [
      v3Message('one', 1),
      v3Message('two', 2),
      { seq: 3, event: { type: 'todo', items: [{ text: '任务', status: 'pending' }] } },
    ])
    const snapshot = buildChatSnapshot(meta, state, { baseSeq: 3 })
    await writeChatSnapshot(root, CHAT_ID, snapshot)
    const original = await readFile(chatPaths(root, CHAT_ID).snapshotPath, 'utf8')

    const p1a = readSnapshotP1a(original)
    expect(p1a.unknownFormat).toBe(true)
    expect(p1a.snapshot?.baseSeq).toBe(3)
    expect(p1a.snapshot?.turnState).toBe('idle')
    // P1a 的 chatMessageSchema 是 strict：带 id 的消息会被过滤掉——这是回滚降级，
    // 但只要文件不被覆盖、升级回 v3 后仍能恢复完整消息即可。
    expect(p1a.snapshot?.messages).toHaveLength(0)

    // P1a 读到 unknownFormat 时禁止压缩：再次 compact 不写快照、不动日志。
    const p1aState = reconstructChat(meta, [], {
      snapshot: p1a.snapshot as never,
      unknownFormat: true,
    })
    const next = await compactChatLog(root, meta, p1aState)
    expect(next.baseSeq).toBe(0)
    expect(await readFile(chatPaths(root, CHAT_ID).snapshotPath, 'utf8')).toBe(original)

    // 升级回 v3 后，原 v3 快照仍可被严格读取，消息与 v3 状态完整。
    const current = await readChatSnapshot(root, CHAT_ID)
    expect(current.unknownFormat).toBe(false)
    expect(current.snapshot?.messages.map(message => message.id)).toEqual(['m1', 'm2'])
    expect(current.snapshot?.todo?.items).toHaveLength(1)
  })
})

describe('chat.v3 blob 存储与授权', () => {
  it('写入/读取分块、其他对话 blobId 与越界 offset 被拒，配额生效', async () => {
    const root = await newRoot()
    await ensureChatDir(root, CHAT_ID)
    await ensureChatDir(root, OTHER_CHAT_ID)

    const content = Buffer.from('hello blob world', 'utf8')
    const ref = await putChatBlob(root, CHAT_ID, content, 'text/plain', { seq: 4 })
    expect(ref.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(ref.bytes).toBe(content.byteLength)

    const path = chatPaths(root, CHAT_ID).blobsDir
    const stored = await readFile(join(path, ref.sha256))
    expect(stored.toString('utf8')).toBe('hello blob world')

    const first = await readChatBlobChunk(root, CHAT_ID, ref.blobId, 0, 5)
    expect(first.data.toString('utf8')).toBe('hello')
    expect(first.eof).toBe(false)
    const rest = await readChatBlobChunk(root, CHAT_ID, ref.blobId, 6, 100)
    expect(rest.data.toString('utf8')).toBe('blob world')
    expect(rest.eof).toBe(true)

    await expect(readChatBlobChunk(root, OTHER_CHAT_ID, ref.blobId, 0, 5)).rejects.toThrow(/blob 不存在/)
    await expect(readChatBlobChunk(root, CHAT_ID, ref.blobId, content.byteLength + 1, 5)).rejects.toThrow(
      /offset 越界/,
    )

    // 同 sha256 去重：返回同一 blobId，不重复计数。
    const again = await putChatBlob(root, CHAT_ID, content, 'text/plain')
    expect(again.blobId).toBe(ref.blobId)

    // 配额：用小阈值直接验证判定逻辑与写入拒绝。
    expect(blobQuotaViolation(6, 0, { maxBlobBytes: 4, maxTotalBytes: 100 })).toBe('blob-too-large')
    expect(blobQuotaViolation(6, 6, { maxBlobBytes: 100, maxTotalBytes: 10 })).toBe(
      'chat-quota-exceeded',
    )
    await expect(
      putChatBlob(root, CHAT_ID, Buffer.from('12345'), 'text/plain', {}, {
        maxBlobBytes: 4,
        maxTotalBytes: 100,
      }),
    ).rejects.toThrow(/单个 blob 超过上限/)
    await expect(
      putChatBlob(root, CHAT_ID, Buffer.from('123456'), 'text/plain', {}, {
        maxBlobBytes: 100,
        maxTotalBytes: 10,
      }),
    ).rejects.toThrow(/总量超过上限/)
  })

  it('chat.blobGet 返回 base64；clientProto:2 与未知 blobId 被拒', async () => {
    const root = await newRoot()
    await writeChatMeta(root, baseMeta())
    const ref = await putChatBlob(root, CHAT_ID, Buffer.from('abcdef'), 'text/plain')
    const frames: Frame[] = []
    const manager = makeManager(root, new NoopLauncher(), frames)
    await manager.start()

    const response = (await manager.dispatch('chat.blobGet', {
      chatId: CHAT_ID,
      blobId: ref.blobId,
      offset: 1,
      length: 3,
      clientProto: 3,
    })) as { data: string; eof: boolean }
    expect(Buffer.from(response.data, 'base64').toString('utf8')).toBe('bcd')
    expect(response.eof).toBe(false)

    await expect(
      manager.dispatch('chat.blobGet', {
        chatId: CHAT_ID,
        blobId: ref.blobId,
        offset: 0,
        length: 3,
        clientProto: 2,
      }),
    ).rejects.toThrow(/chat\.v3/)
    await expect(
      manager.dispatch('chat.blobGet', {
        chatId: CHAT_ID,
        blobId: 'blunknown',
        offset: 0,
        length: 3,
        clientProto: 3,
      }),
    ).rejects.toThrow(/blob 不存在/)
  })
})

describe('chat.v3 catalog 合成', () => {
  it('合成 configRev/features/命令过滤/默认模型', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }

    const catalog = (await manager.dispatch('chat.catalog', {
      chatId,
      clientProto: 3,
    })) as {
      configRev: number
      features: string[]
      commands: Array<{ name: string }>
      models: Array<{ id: string; default?: boolean }>
      current: { model: string; mode?: string }
    }
    expect(catalog.configRev).toBe(7)
    expect(catalog.features).toContain('usage')
    expect(catalog.features).toContain('todo')
    expect(catalog.commands.map(command => command.name)).toContain('help')
    expect(catalog.commands.map(command => command.name)).not.toContain('login')
    expect(catalog.commands.map(command => command.name)).not.toContain('vim')
    expect(catalog.models).toEqual([{ id: 'group/main', default: true }])
    expect(catalog.current.model).toBe('group/main')
  })

  it('旧 host 未声明 catalog 能力时返回 PROTOCOL_UNSUPPORTED', async () => {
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
    })

    await expect(
      manager.dispatch('chat.catalog', { chatId: CHAT_ID, clientProto: 3 }),
    ).rejects.toThrow(/不支持目录/)
  })
})

describe('chat.v3 上行约束与消息幂等', () => {
  it('clientMessageId 幂等：同内容不重复发送，不同内容 CONFLICT', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(engine => new PlainAdapter(engine)), frames)
    await manager.start()
    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'c1',
      input: { kind: 'prompt', text: 'hello' },
      clientProto: 3,
    })
    await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'turn_state' && frame.event.state === 'idle',
        ),
      5_000,
      'idle after first send',
    )

    // 重试同内容：直接成功、不再追加消息。
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'c1',
      input: { kind: 'prompt', text: 'hello' },
      clientProto: 3,
    })
    // 同 id 不同内容：CONFLICT。
    await expect(
      manager.dispatch('chat.send', {
        chatId,
        clientMessageId: 'c1',
        input: { kind: 'prompt', text: 'different' },
        clientProto: 3,
      }),
    ).rejects.toThrow(/已用于不同内容/)

    const log = await readFile(chatPaths(root, chatId).eventsPath, 'utf8')
    const userMessages = log
      .split('\n')
      .filter(line => line.includes('"clientMessageId":"c1"') && line.includes('"role":"user"'))
    expect(userMessages).toHaveLength(1)
    expect(userMessages[0]).toContain('"id":"m')
  })

  it('v3 命令：denylist/类型化 op 拒绝，声明支持后命令与 shell 正常执行；缺能力不降级', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }

    await expect(
      manager.dispatch('chat.send', {
        chatId,
        clientMessageId: 'cmd-1',
        input: { kind: 'command', name: 'login' },
        clientProto: 3,
      }),
    ).rejects.toThrow(/不允许/)

    await expect(
      manager.dispatch('chat.send', {
        chatId,
        clientMessageId: 'cmd-model',
        input: { kind: 'command', name: 'model' },
        clientProto: 3,
      }),
    ).rejects.toThrow(/界面操作/)

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'cmd-2',
      input: { kind: 'command', name: 'review' },
      clientProto: 3,
    })
    const cmdMsg = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'message' &&
            frame.event.message.text === '/review',
        ),
      5_000,
      'command message',
    )
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.seq > cmdMsg.seq &&
            frame.event.type === 'turn_state' &&
            frame.event.state === 'idle',
        ),
      5_000,
      'command turn idle',
    )

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'shell-1',
      input: { kind: 'shell', command: 'ls' },
      clientProto: 3,
    })
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'message' &&
            frame.event.message.text === '!ls',
        ),
      5_000,
      'shell message',
    )

    // 未声明 commands/shell/mentions 的适配器：拒绝对应字段，不静默降级成 prompt。
    const bare = makeManager(root, new RealLauncher(engine => new PlainAdapter(engine)), frames)
    await bare.start()
    const created = (await bare.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }
    await expect(
      bare.dispatch('chat.send', {
        chatId: created.chatId,
        clientMessageId: 'bare-cmd',
        input: { kind: 'command', name: 'review' },
        clientProto: 3,
      }),
    ).rejects.toThrow(/不支持命令/)
    await expect(
      bare.dispatch('chat.send', {
        chatId: created.chatId,
        clientMessageId: 'bare-shell',
        input: { kind: 'shell', command: 'ls' },
        clientProto: 3,
      }),
    ).rejects.toThrow(/不支持 shell/)
    await expect(
      bare.dispatch('chat.send', {
        chatId: created.chatId,
        clientMessageId: 'bare-mention',
        input: { kind: 'prompt', text: '看看', mentions: [{ path: 'a.ts' }] },
        clientProto: 3,
      }),
    ).rejects.toThrow(/不支持 mentions/)
    await expect(
      bare.dispatch('chat.send', {
        chatId: created.chatId,
        clientMessageId: 'bare-queue',
        input: { kind: 'prompt', text: '排队' },
        delivery: 'queue',
        clientProto: 3,
      }),
    ).rejects.toThrow(/不支持 queue/)
  })

  it('clientProto:2 不能处理 v3 专属的 edit 审批（不消费）', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(engine => new EditApprovalAdapter(engine)), frames)
    await manager.start()
    const { chatId } = (await manager.dispatch('chat.create', {
      engine: 'claude',
      cwd: root,
    })) as { chatId: string }
    await manager.dispatch('chat.send', { chatId, text: 'go' })

    // 等 host 把 edit 审批写进日志后取 requestId 与 proposalId。
    const edit = await waitFor(
      async () => {
        const raw = await readFile(chatPaths(root, chatId).eventsPath, 'utf8').catch(() => '')
        for (const line of raw.split('\n')) {
          if (!line.includes('"kind":"edit"')) continue
          const parsed = JSON.parse(line) as {
            event?: { requestId?: unknown; proposal?: { proposalId?: unknown } }
          }
          if (
            typeof parsed.event?.requestId === 'string' &&
            typeof parsed.event.proposal?.proposalId === 'string'
          ) {
            return {
              requestId: parsed.event.requestId,
              proposalId: parsed.event.proposal.proposalId,
            }
          }
        }
        return undefined
      },
      5_000,
      'edit approval requestId',
    )

    await expect(
      manager.dispatch('chat.approve', {
        chatId,
        requestId: edit.requestId,
        decision: 'once',
        clientProto: 2,
      }),
    ).rejects.toThrow(/chat\.v3/)

    // 请求未被消费：v3 窗口还能处理（提案未变化，正常接受）。
    await manager.dispatch('chat.approve', {
      chatId,
      requestId: edit.requestId,
      proposalId: edit.proposalId,
      decision: 'once',
      clientProto: 3,
    })
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.requestId === edit.requestId &&
            frame.event.status === 'decided',
        ),
      5_000,
      'decided approval',
    )
  })
})

// ---------------------------------------------------------------------------
// 测试替身与 P1a 读取器
// ---------------------------------------------------------------------------

class PlainAdapter implements EngineAdapter {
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
    this.queue.push({ type: 'assistant_message', text: 'ok' })
    this.queue.push({ type: 'turn_finished', turnId: id, state: 'completed' })
  }

  async interrupt(): Promise<void> {}

  async setMode(): Promise<void> {}

  async answer(): Promise<void> {}

  async close(): Promise<void> {
    this.queue.close()
  }
}

class EditApprovalAdapter implements EngineAdapter {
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
    // 第二批：edit 审批必须带 proposal，host 才会生成可审阅的卡片。
    this.queue.push({
      type: 'approval',
      nativeRef: `native-${id}`,
      kind: 'edit',
      tool: 'Edit',
      summary: '修改文件',
      choices: ['once', 'reject'],
      proposal: {
        path: 'stub-edit.txt',
        tool: 'Edit',
        added: 1,
        removed: 0,
        patch: '+new line\n',
        preview: '+new line',
        baseState: 'absent',
        editable: true,
      },
    })
  }

  async interrupt(): Promise<void> {}

  async setMode(): Promise<void> {}

  async answer(): Promise<void> {
    this.queue.push({ type: 'turn_finished', turnId: `turn-${this.turn}`, state: 'completed' })
  }

  async close(): Promise<void> {
    this.queue.close()
  }
}

/**
 * 忠实模拟 P1a（5eaff92）的 readChatSnapshot：
 * - 严格解析用当时的 v2 chatEventSchema（现由导出的 chatEventSchemaV2 等价表示）；
 * - 宽松解析用 strict 的 v2 消息 schema（带 id 等未知字段的整条消息会被丢弃）。
 */
function readSnapshotP1a(rawText: string): {
  snapshot: {
    type: 'snapshot'
    baseSeq: number
    messages: Array<{ role: string; text: string; at: string }>
    pending: unknown[]
    turnState: string
    mode: string
    truncated: boolean
  } | null
  unknownFormat: boolean
} {
  let raw: unknown
  try {
    raw = JSON.parse(rawText) as unknown
  } catch {
    return { snapshot: null, unknownFormat: true }
  }
  const strict = chatEventSchemaV2.safeParse(raw)
  if (strict.success && strict.data.type === 'snapshot') {
    return { snapshot: strict.data as never, unknownFormat: false }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { snapshot: null, unknownFormat: true }
  }
  const record = raw as Record<string, unknown>
  if (typeof record.baseSeq !== 'number' || record.baseSeq <= 0) {
    return { snapshot: null, unknownFormat: true }
  }
  const messages: Array<{ role: string; text: string; at: string }> = []
  for (const item of Array.isArray(record.messages) ? record.messages : []) {
    if (!p1aStrictMessage(item)) continue
    const message = item as { role: string; text: string; at: string }
    messages.push({ role: message.role, text: message.text, at: message.at })
  }
  const pending: unknown[] = []
  for (const item of Array.isArray(record.pending) ? record.pending : []) {
    if (chatApprovalRequestEventSchema.safeParse(item).success) pending.push(item)
  }
  return {
    snapshot: {
      type: 'snapshot',
      baseSeq: record.baseSeq,
      messages,
      pending,
      turnState: record.turnState === 'running' ? 'running' : 'idle',
      mode: typeof record.mode === 'string' ? record.mode : 'default',
      truncated: record.truncated === true,
    },
    unknownFormat: true,
  }
}

/** P1a 的 chatMessageSchema 是 `.strict()`：未知字段（v3 的 id/actions）会让整条消息被丢弃。 */
function p1aStrictMessage(raw: unknown): boolean {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false
  const allowed = new Set(['role', 'text', 'at', 'attachments'])
  for (const key of Object.keys(raw)) if (!allowed.has(key)) return false
  const record = raw as Record<string, unknown>
  return (
    (record.role === 'user' || record.role === 'assistant') &&
    typeof record.text === 'string' &&
    typeof record.at === 'string'
  )
}
