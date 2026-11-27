import { mkdtemp, rm, stat } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type {
  ChatApprovalRequestEventV3,
  ChatBlobGetResponse,
  ChatCatalogMcp,
  ChatEngine,
  ChatForkResponse,
  ChatMessage,
  ChatRevertState,
  ChatRewindFilesResponse,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'

import { silentLogger } from '../log.js'
import { waitFor } from '../test-helpers.js'
import { startAgentHost, type AgentHostHandle } from './agent-host.js'
import type { AgentRuntimeProvider, EngineAdapterFactory } from './contracts.js'
import type { AgentHostLaunchInput, AgentHostLauncher } from './launcher.js'
import {
  opencodeFamilyDir,
  putChatBlob,
  readChatAnchors,
  readChatLog,
  readChatMeta,
  removeChatFiles,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { createChatManager, type ChatManager, type ChatManagerSink } from './manager.js'
import { chatSocketPath } from './socket-path.js'
import { createStubAdapter, StubEngineAdapter } from './stub-adapter.js'

const CHAT_ID = 'abcdef012345'
const AT = '2026-11-22T00:00:00.000Z'

function runtimeProvider(): AgentRuntimeProvider {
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
  const root = await mkdtemp(join(tmpdir(), 'starhive-v3b3-'))
  roots.push(root)
  return root
}

function makeManager(
  root: string,
  launcher: AgentHostLauncher,
  frames: Frame[],
  provider: AgentRuntimeProvider = runtimeProvider(),
  extraSink: Partial<ChatManagerSink> = {},
): ChatManager {
  const sink: ChatManagerSink = {
    sendEvent(body) {
      frames.push(body as unknown as Frame)
      return true
    },
    ...extraSink,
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
  engine: ChatEngine = 'claude',
): Promise<string> {
  const { chatId } = (await manager.dispatch('chat.create', {
    engine,
    cwd: root,
  })) as { chatId: string }
  return chatId
}

async function finishStubTurn(
  manager: ChatManager,
  frames: Frame[],
  chatId: string,
  afterCount = 0,
): Promise<void> {
  const req = await waitFor(
    () =>
      frames
        .slice(afterCount)
        .find(frame => frame.chatId === chatId && frame.event.type === 'approval_req')?.event as
        | Extract<ChatStreamEvent, { type: 'approval_req' }>
        | undefined,
    5_000,
    'approval_req for stub turn',
  )
  await manager.dispatch('chat.approve', {
    chatId,
    requestId: req.requestId,
    decision: 'once',
    clientProto: 3,
  })
  await waitFor(
    () =>
      frames
        .slice(afterCount)
        .find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'turn_state' &&
            frame.event.state === 'idle',
        ),
    5_000,
    'turn_state idle',
  )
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
// V2 / V9 / V10：锚点、fork、rewindFiles 与 OpenCode 家族存储
// ---------------------------------------------------------------------------

describe('chat.v3 第三批：锚点、fork、rewindFiles 与家族存储', () => {
  it('Claude 首条用户消息无 prevUuid 不给 fork；第二条给 fork/rewindFiles/forkAndRewind；压缩后旧代际锚点失效', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'claude')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'u1',
      input: { kind: 'prompt', text: 'first prompt' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)

    const beforeSecond = frames.length
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'u2',
      input: { kind: 'prompt', text: 'second prompt' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, beforeSecond)

    const userMessages = frames
      .filter(
        frame =>
          frame.chatId === chatId &&
          frame.event.type === 'message' &&
          frame.event.message.role === 'user',
      )
      .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)
    expect(userMessages).toHaveLength(2)
    expect(userMessages[0]?.actions).toEqual(['rewindFiles'])
    expect(userMessages[1]?.actions).toEqual(['fork', 'rewindFiles', 'forkAndRewind'])

    // 首条消息无 prevUuid，执行 chat.fork 被拒绝。
    await expect(
      manager.dispatch('chat.fork', {
        chatId,
        opId: 'op-fork-first',
        messageId: userMessages[0]!.id!,
        clientProto: 3,
      }),
    ).rejects.toThrow(/首条消息/)

    // 手动压缩后 generation 递增，旧代际锚点不再允许破坏性操作。
    await manager.dispatch('chat.compact', { chatId, clientProto: 3 })
    await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'compaction' &&
            frame.event.phase === 'completed',
        ),
      5_000,
      'compaction completed',
    )

    await expect(
      manager.dispatch('chat.fork', {
        chatId,
        opId: 'op-fork-stale',
        messageId: userMessages[1]!.id!,
        clientProto: 3,
      }),
    ).rejects.toThrow(/锚点/)
  })

  it('chat.fork 支持 opId 幂等、files:true 回退文件、blob 硬链接继承（父对话删除后子对话仍可读）', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'claude')

    const parentBlob = await putChatBlob(
      root,
      chatId,
      Buffer.from('shared-blob-payload', 'utf8'),
      'text/plain; charset=utf-8',
    )

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'u1',
      input: { kind: 'prompt', text: 'turn one' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)

    const beforeSecond = frames.length
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'u2',
      input: { kind: 'prompt', text: 'turn two' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, beforeSecond)

    const secondMsg = frames
      .filter(
        frame =>
          frame.chatId === chatId &&
          frame.event.type === 'message' &&
          frame.event.message.role === 'user',
      )
      .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)[1]!

    const forkRes = (await manager.dispatch('chat.fork', {
      chatId,
      opId: 'fork-op-1',
      messageId: secondMsg.id!,
      files: true,
      clientProto: 3,
    })) as ChatForkResponse
    expect(forkRes.child?.chatId).toBeDefined()
    expect(forkRes.files?.status).toBe('ok')
    expect(forkRes.restoredInput).toBe('turn two')

    // 同一 opId 重试返回同一子 chat，不会多建。
    const retryRes = (await manager.dispatch('chat.fork', {
      chatId,
      opId: 'fork-op-1',
      messageId: secondMsg.id!,
      files: true,
      clientProto: 3,
    })) as ChatForkResponse
    expect(retryRes.child?.chatId).toBe(forkRes.child?.chatId)

    const childChatId = forkRes.child!.chatId
    // 父对话先删，子对话继承的 blob 仍可独立读取。
    await manager.dispatch('chat.close', { chatId, clientProto: 3 })
    await removeChatFiles(root, chatId)

    const blobChunk = (await manager.dispatch('chat.blobGet', {
      chatId: childChatId,
      blobId: parentBlob.blobId,
      offset: 0,
      length: 1024,
      clientProto: 3,
    })) as ChatBlobGetResponse
    expect(Buffer.from(blobChunk.data, 'base64').toString('utf8')).toBe('shared-blob-payload')

    // chat.rewindFiles 单独调用 + opId 幂等。
    const childAnchors = await readChatAnchors(root, childChatId)
    const firstChildMsgId = [...childAnchors.anchors.keys()][0]!
    const rewindRes = (await manager.dispatch('chat.rewindFiles', {
      chatId: childChatId,
      opId: 'rewind-1',
      messageId: firstChildMsgId,
      clientProto: 3,
    })) as ChatRewindFilesResponse
    expect(rewindRes.status).toBe('ok')
    expect(rewindRes.filesChanged).toEqual(['stub-output.txt'])
  })

  it('OpenCode 家族存储：父对话先删时保留 <familyRoot>/opencode/，最后一个子成员删除后才清理', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const parentId = await createChat(manager, root, 'opencode')

    const familyDir = opencodeFamilyDir(root, parentId)
    expect((await stat(familyDir)).isDirectory()).toBe(true)

    await manager.dispatch('chat.send', {
      chatId: parentId,
      clientMessageId: 'oc-u1',
      input: { kind: 'prompt', text: 'opencode turn 1' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, parentId, 0)

    const firstUser = frames
      .filter(
        frame =>
          frame.chatId === parentId &&
          frame.event.type === 'message' &&
          frame.event.message.role === 'user',
      )
      .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)[0]!
    expect(firstUser.actions).toEqual(['fork', 'revert'])

    const forkRes = (await manager.dispatch('chat.fork', {
      chatId: parentId,
      opId: 'oc-fork-1',
      messageId: firstUser.id!,
      clientProto: 3,
    })) as ChatForkResponse
    const childId = forkRes.child!.chatId
    const childMeta = await readChatMeta(root, childId)
    expect(childMeta?.familyRoot).toBe(parentId)

    // 先关闭并删除父对话：子对话仍属于该家族，因此 familyDir 必须保留。
    await manager.dispatch('chat.close', { chatId: parentId, clientProto: 3 })
    await removeChatFiles(root, parentId)
    expect((await stat(familyDir)).isDirectory()).toBe(true)

    // 再删除最后一个成员（子对话）：此时 familyDir 才被清理。
    await manager.dispatch('chat.close', { chatId: childId, clientProto: 3 })
    await removeChatFiles(root, childId)
    await expect(stat(familyDir)).rejects.toThrow()
  })
})

// ---------------------------------------------------------------------------
// V1 / V9 / V12：OpenCode revert 与 REVERT_STAGED 前置条件
// ---------------------------------------------------------------------------

describe('chat.v3 第三批：暂存回退与 REVERT_STAGED', () => {
  it('revert stage 递增 version；暂存期间缺 revertVersion 发送报 REVERT_STAGED；带匹配版本发送定稿回退', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'opencode')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'oc-1',
      input: { kind: 'prompt', text: 'hello opencode' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)

    const userMsg = frames
      .filter(
        frame =>
          frame.chatId === chatId &&
          frame.event.type === 'message' &&
          frame.event.message.role === 'user',
      )
      .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)[0]!

    const staged = (await manager.dispatch('chat.revert', {
      chatId,
      opId: 'rev-stage-1',
      op: 'stage',
      messageId: userMsg.id!,
      clientProto: 3,
    })) as ChatRevertState
    expect(staged.staged).toBe(true)
    expect(staged.version).toBe(1)

    // v2 或不带匹配 revertVersion 的 v3 发送均以 REVERT_STAGED 拒绝。
    await expect(
      manager.dispatch('chat.send', {
        chatId,
        text: 'v2 send during revert',
        clientProto: 2,
      }),
    ).rejects.toMatchObject({ code: 'REVERT_STAGED' })

    await expect(
      manager.dispatch('chat.send', {
        chatId,
        clientMessageId: 'oc-bad',
        input: { kind: 'prompt', text: 'missing version' },
        clientProto: 3,
      }),
    ).rejects.toMatchObject({ code: 'REVERT_STAGED' })

    // clear 取消暂存后可重新 stage（version 递增为 2）。
    const cleared = (await manager.dispatch('chat.revert', {
      chatId,
      opId: 'rev-clear-1',
      op: 'clear',
      version: 1,
      clientProto: 3,
    })) as ChatRevertState
    expect(cleared.staged).toBe(false)

    const restaged = (await manager.dispatch('chat.revert', {
      chatId,
      opId: 'rev-stage-2',
      op: 'stage',
      messageId: userMsg.id!,
      clientProto: 3,
    })) as ChatRevertState
    expect(restaged.staged).toBe(true)
    expect(restaged.version).toBe(2)

    // 携带 revertVersion: 2 的发送成功并自动清除暂存态、递增 generation。
    const beforeSend = frames.length
    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'oc-commit-send',
      input: { kind: 'prompt', text: 'commit via send' },
      revertVersion: 2,
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, beforeSend)

    const revertEvents = frames
      .filter(frame => frame.chatId === chatId && frame.event.type === 'revert_state')
      .map(frame => frame.event as Extract<ChatStreamEvent, { type: 'revert_state' }>)
    expect(revertEvents[revertEvents.length - 1]?.staged).toBe(false)

    const anchors = await readChatAnchors(root, chatId)
    expect(anchors.generation).toBeGreaterThanOrEqual(1)
  })
})

// ---------------------------------------------------------------------------
// V4 / V12：计划审阅卡（approval_req{kind:'plan'}）与原子 nextMode
// ---------------------------------------------------------------------------

describe('chat.v3 第三批：计划审阅卡', () => {
  it('发出 approval_req{kind:plan} 并冻结 blob；批准时可编辑计划并原子切换到 acceptEdits 模式', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'claude')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'plan-1',
      input: { kind: 'prompt', text: 'plan' },
      clientProto: 3,
    })

    const planReq = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'approval_req' &&
            frame.event.kind === 'plan',
        )?.event as ChatApprovalRequestEventV3 | undefined,
      5_000,
      'plan approval_req',
    )
    expect(planReq.plan?.editable).toBe(true)
    expect(planReq.plan?.ref?.blobId).toBeDefined()

    // 非法 nextMode（如 bypassPermissions）返回 BAD_REQUEST 且不消费该请求。
    await expect(
      manager.dispatch('chat.approve', {
        chatId,
        requestId: planReq.requestId,
        decision: 'once',
        nextMode: 'bypassPermissions',
        clientProto: 3,
      }),
    ).rejects.toThrow(/不支持切换到模式/)

    // 编辑计划后批准并切换到 acceptEdits。
    await manager.dispatch('chat.approve', {
      chatId,
      requestId: planReq.requestId,
      decision: 'once',
      edited: {
        proposalId: planReq.requestId,
        text: '# 修改后的计划\n\n1. 先跑测试\n',
      },
      nextMode: 'acceptEdits',
      clientProto: 3,
    })

    const decided = await waitFor(
      () =>
        frames.find(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'approval_res' &&
            frame.event.requestId === planReq.requestId,
        )?.event as Extract<ChatStreamEvent, { type: 'approval_res' }> | undefined,
      5_000,
      'plan approval_res',
    )
    expect(decided.status).toBe('decided')
    expect(decided.requestKind).toBe('plan')

    const modeChanged = await waitFor(
      () =>
        frames.find(
          frame => frame.chatId === chatId && frame.event.type === 'mode_changed',
        )?.event as Extract<ChatStreamEvent, { type: 'mode_changed' }> | undefined,
      5_000,
      'mode_changed after plan approval',
    )
    expect(modeChanged.mode).toBe('acceptEdits')
    expect((await readChatMeta(root, chatId))?.mode).toBe('acceptEdits')
  })
})

// ---------------------------------------------------------------------------
// V5 / V6 / V8 / V9：queue replace、rename、archive、mcp、export、diff、childHistory
// ---------------------------------------------------------------------------

describe('chat.v3 第三批：队列替换、重命名、归档、MCP、导出、Diff 与子会话历史', () => {
  it('OpenCode 队列支持 replace；chat.rename、chat.archive（须先关闭）与 includeArchived 列表过滤', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const manager = makeManager(root, new RealLauncher(createStubAdapter), frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'opencode')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'q-rep-1',
      input: { kind: 'prompt', text: 'original queued' },
      delivery: 'queue',
      clientProto: 3,
    })
    await waitFor(
      () => frames.find(frame => frame.chatId === chatId && frame.event.type === 'queue'),
      5_000,
      'initial queue',
    )

    await manager.dispatch('chat.queueEdit', {
      chatId,
      clientMessageId: 'q-rep-1',
      version: 1,
      op: 'replace',
      text: 'replaced queued text',
      clientProto: 3,
    })
    const replaced = await waitFor(
      () =>
        frames
          .filter(frame => frame.chatId === chatId && frame.event.type === 'queue')
          .map(frame => frame.event as Extract<ChatStreamEvent, { type: 'queue' }>)
          .find(event => event.items[0]?.preview === 'replaced queued text'),
      5_000,
      'replaced queue item',
    )
    expect(replaced.items[0]?.version).toBe(2)

    // 重命名
    await manager.dispatch('chat.rename', {
      chatId,
      title: '新标题测试',
      clientProto: 3,
    })
    const listAfterRename = (await manager.dispatch('chat.list', {
      clientProto: 3,
    })) as { chats: ChatSummary[] }
    expect(listAfterRename.chats.find(item => item.chatId === chatId)?.title).toBe('新标题测试')

    // 未关闭时归档报错
    await expect(
      manager.dispatch('chat.archive', {
        chatId,
        archived: true,
        clientProto: 3,
      }),
    ).rejects.toThrow(/先结束对话/)

    await manager.dispatch('chat.close', { chatId, clientProto: 3 })
    await manager.dispatch('chat.archive', {
      chatId,
      archived: true,
      clientProto: 3,
    })

    // 默认列表（即使 includeClosed: true）不含已归档；includeArchived: true 才返回。
    const defaultClosedList = (await manager.dispatch('chat.list', {
      includeClosed: true,
      clientProto: 3,
    })) as { chats: ChatSummary[] }
    expect(defaultClosedList.chats.some(item => item.chatId === chatId)).toBe(false)

    const archivedList = (await manager.dispatch('chat.list', {
      includeClosed: true,
      includeArchived: true,
      clientProto: 3,
    })) as { chats: ChatSummary[] }
    const found = archivedList.chats.find(item => item.chatId === chatId)
    expect(found?.archived).toBe(true)
  })

  it('chat.mcp、chat.export、chat.diff 与 chat.childHistory 正常工作；旧 host 缺 sessionOps3 时返回 PROTOCOL_UNSUPPORTED', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const adapters: StubEngineAdapter[] = []
    const manager = makeManager(
      root,
      new RealLauncher(engine => {
        const adapter = new StubEngineAdapter(engine)
        adapters.push(adapter)
        return adapter
      }),
      frames,
    )
    await manager.start()
    const chatId = await createChat(manager, root, 'claude')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'turn-diff-1',
      input: { kind: 'prompt', text: 'make change' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)

    // MCP toggle & reconnect
    const toggled = (await manager.dispatch('chat.mcp', {
      chatId,
      op: 'toggle',
      name: 'stub-mcp',
      enabled: false,
      clientProto: 3,
    })) as { servers: ChatCatalogMcp[] }
    expect(toggled.servers[0]?.state).toBe('disabled')

    const reconnected = (await manager.dispatch('chat.mcp', {
      chatId,
      op: 'reconnect',
      name: 'stub-mcp',
      clientProto: 3,
    })) as { servers: ChatCatalogMcp[] }
    expect(reconnected.servers[0]?.state).toBe('connected')

    // Export markdown -> blobGet
    const exported = (await manager.dispatch('chat.export', {
      chatId,
      format: 'markdown',
      clientProto: 3,
    })) as { blob: { blobId: string } }
    const exportBlob = (await manager.dispatch('chat.blobGet', {
      chatId,
      blobId: exported.blob.blobId,
      offset: 0,
      length: 4096,
      clientProto: 3,
    })) as ChatBlobGetResponse
    const exportText = Buffer.from(exportBlob.data, 'base64').toString('utf8')
    expect(exportText).toContain('make change')

    // Diff汇总（turn / chat）
    const diffRes = (await manager.dispatch('chat.diff', {
      chatId,
      scope: 'chat',
      clientProto: 3,
    })) as { patch: string; added: number; removed: number }
    expect(diffRes.added).toBe(2)
    expect(diffRes.patch).toContain('stub-output.txt')

    // Child history
    const childRes = (await manager.dispatch('chat.childHistory', {
      chatId,
      childRef: 'sub-1',
      clientProto: 3,
    })) as { messages: ChatMessage[] }
    expect(childRes.messages).toHaveLength(2)
    expect(childRes.messages[0]?.text).toContain('sub-1')

    // 旧版活 host（未声明 sessionOps3）拒绝第三批 op
    const legacyRoot = await newRoot()
    const legacyFrames: Frame[] = []
    const legacyManager = makeManager(legacyRoot, new NoopLauncher(), legacyFrames)
    await legacyManager.start()
    await writeChatMeta(legacyRoot, baseMeta({ cwd: legacyRoot }))
    await startServerWithoutHost(legacyManager, CHAT_ID)
    await connectFakeHost(legacyRoot, CHAT_ID, {
      t: 'hello',
      hostProto: 1,
      chatId: CHAT_ID,
      engine: 'claude',
      lastSeq: 0,
      caps: ['catalog', 'blob', 'v3events', 'interactions2'],
    })

    await expect(
      legacyManager.dispatch('chat.compact', { chatId: CHAT_ID, clientProto: 3 }),
    ).rejects.toThrow(/版本过旧/)
  })

  it('broker 重启尚未同步密钥时不向对话写入 missing-secret 错误，同步后自动补发 runtime', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    let pendingSync = true
    const provider: AgentRuntimeProvider = {
      isPendingInitialSync: () => pendingSync,
      async resolve(engine) {
        if (pendingSync) {
          return { unavailable: { reason: 'missing-secret', message: '缺少模型服务密钥' } }
        }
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
    const launcher = new RealLauncher(createStubAdapter)
    const manager = createChatManager({
      root,
      home: root,
      runtimeProvider: provider,
      launcher,
      sink: {
        sendEvent: body => {
          frames.push({
            chatId: body.chatId,
            seq: body.seq,
            event: body.event,
            ...(body.subscriptionId === undefined ? {} : { subscriptionId: body.subscriptionId }),
          })
          return true
        },
      },
      logger: silentLogger,
    })
    managers.push(manager)
    await manager.start()

    const chatId = await createChat(manager, root, 'opencode')
    // 启动竞态期间（isPendingInitialSync = true）不应写入任何 auth 错误事件。
    await new Promise(resolve => setTimeout(resolve, 60))
    const logBeforeSync = await readChatLog(root, chatId)
    expect(logBeforeSync.events.some(e => e.event.type === 'error')).toBe(false)

    // 模拟 gateway 推来 agentConfig.apply，同步密钥后通知 ChatManager。
    pendingSync = false
    manager.onAgentConfigApplied()

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'after-sync-1',
      input: { kind: 'prompt', text: 'hello after sync' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)
    const logAfterSync = await readChatLog(root, chatId)
    expect(logAfterSync.events.some(e => e.event.type === 'error')).toBe(false)
    expect(
      logAfterSync.events.some(
        e => e.event.type === 'message' && e.event.message.role === 'assistant',
      ),
    ).toBe(true)
  })

  it('OpenCode host 重启恢复时 engine_session 先于 adapter_catalog 到达不会重复落盘用户消息', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const launcher = new RealLauncher(createStubAdapter)
    const manager = makeManager(root, launcher, frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'opencode')

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'oc-restart-1',
      input: { kind: 'prompt', text: 'first turn' },
      clientProto: 3,
    })
    await finishStubTurn(manager, frames, chatId, 0)

    const logBeforeRestart = await readChatLog(root, chatId)
    const userCountBefore = logBeforeRestart.events.filter(
      e => e.event.type === 'message' && e.event.message.role === 'user',
    ).length

    // 停掉旧 host 并用新 manager 重启同一个对话，验证不会把历史 user 消息重复追加进 events.jsonl。
    await launcher.stop(chatId)
    await manager.stop()

    const frames2: Frame[] = []
    const launcher2 = new RealLauncher(createStubAdapter)
    const manager2 = makeManager(root, launcher2, frames2)
    await manager2.start()
    await manager2.dispatch('chat.catalog', { chatId, clientProto: 3 })
    await new Promise(resolve => setTimeout(resolve, 60))

    const logAfterRestart = await readChatLog(root, chatId)
    const userCountAfter = logAfterRestart.events.filter(
      e => e.event.type === 'message' && e.event.message.role === 'user',
    ).length
    expect(userCountAfter).toBe(userCountBefore)
  })

  it('引擎异步生成 title 时 host 持久化并通过 meta_changed 触发 onChatsChanged 刷新列表缓存', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const adapters: StubEngineAdapter[] = []
    let chatsChangedCount = 0
    const launcher = new RealLauncher(engine => {
      const adapter = new StubEngineAdapter(engine)
      adapters.push(adapter)
      return adapter
    })
    const manager = makeManager(root, launcher, frames, runtimeProvider(), {
      onChatsChanged: () => {
        chatsChangedCount += 1
      },
    })
    await manager.start()
    const chatId = await createChat(manager, root, 'opencode')
    await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })

    // 预热 listSummaryCache，此时标题为空
    const before = (await manager.dispatch('chat.list', { clientProto: 3 })) as {
      chats: ChatSummary[]
    }
    expect(before.chats.find(item => item.chatId === chatId)?.title).toBeUndefined()
    const changedBefore = chatsChangedCount

    // 模拟轮次空闲后 OpenCode 异步推送 session.renamed -> adapter title
    adapters[0]!.emit({ type: 'title', title: '修复 OpenCode 标题同步' })
    await waitFor(
      () => (chatsChangedCount > changedBefore ? true : undefined),
      5_000,
      'onChatsChanged after title',
    )

    const after = (await manager.dispatch('chat.list', { clientProto: 3 })) as {
      chats: ChatSummary[]
    }
    expect(after.chats.find(item => item.chatId === chatId)?.title).toBe('修复 OpenCode 标题同步')

    // 已有标题时后续引擎 title 事件不覆盖
    adapters[0]!.emit({ type: 'title', title: '不应覆盖的新标题' })
    await new Promise(resolve => setTimeout(resolve, 60))
    expect((await readChatMeta(root, chatId))?.title).toBe('修复 OpenCode 标题同步')
  })

  it('Codex 上报 codex.turnId 锚点后消息具备 fork 动作，chat.fork 透传 codex 锚点并创建分支子会话', async () => {
    const root = await newRoot()
    const frames: Frame[] = []
    const adapters: StubEngineAdapter[] = []
    let receivedForkReq: unknown
    const launcher = new RealLauncher(engine => {
      const adapter = new StubEngineAdapter(engine)
      adapter.catalog = async () => ({
        features: ['fork', 'usage', 'todo'],
      })
      adapter.fork = async req => {
        receivedForkReq = req
        return { resumeId: 'thr-codex-fork-child' }
      }
      adapters.push(adapter)
      return adapter
    })
    const manager = makeManager(root, launcher, frames)
    await manager.start()
    const chatId = await createChat(manager, root, 'codex')
    await manager.dispatch('chat.catalog', { chatId, clientProto: 3 })
    adapters[0]!.emit({ type: 'engine_session', resumeId: 'thr-codex-main' })
    adapters[0]!.emit({ type: 'catalog', catalog: { features: ['fork', 'usage', 'todo'] } })

    await manager.dispatch('chat.send', {
      chatId,
      clientMessageId: 'cm-codex-turn1',
      input: { kind: 'prompt', text: '第一轮消息' },
      clientProto: 3,
    })
    adapters[0]!.emit({
      type: 'message_anchor',
      role: 'user',
      clientMessageId: 'cm-codex-turn1',
      nativeSession: 'thr-codex-main',
      codex: { turnId: 'turn-101' },
    })
    await finishStubTurn(manager, frames, chatId, 0)

    const anchoredMsg = await waitFor(() => {
      const candidates = frames
        .filter(
          frame =>
            frame.chatId === chatId &&
            frame.event.type === 'message' &&
            frame.event.message.clientMessageId === 'cm-codex-turn1',
        )
        .map(frame => (frame.event as Extract<ChatStreamEvent, { type: 'message' }>).message)
      return candidates.find(item => item.actions?.includes('fork'))
    }, 5_000, 'codex fork action on message')

    expect(anchoredMsg.actions).toEqual(['fork'])
    const storedAnchors = await readChatAnchors(root, chatId)
    expect(storedAnchors.anchors.get(anchoredMsg.id!)?.codex).toEqual({ turnId: 'turn-101' })

    const forkRes = (await manager.dispatch('chat.fork', {
      chatId,
      messageId: anchoredMsg.id!,
      opId: 'op-codex-fork-1',
      clientProto: 3,
    })) as ChatForkResponse

    expect(receivedForkReq).toMatchObject({
      nativeSession: 'thr-codex-main',
      codex: { turnId: 'turn-101' },
    })
    expect(forkRes.child?.chatId).toBeDefined()
    expect(forkRes.restoredInput).toBe('第一轮消息')
    const childMeta = await readChatMeta(root, forkRes.child!.chatId)
    expect(childMeta?.engine).toBe('codex')
    expect(childMeta?.resumeId).toBe('thr-codex-fork-child')
  })
})
