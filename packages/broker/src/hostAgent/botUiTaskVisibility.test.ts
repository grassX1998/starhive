import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { STARHIVE_BOT_ID, type BotKind, type HostAgentScope } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { safeBotDirName } from '../bot/uiWorkspace.js'
import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { appendChatEvent } from '../chat/storage/event-log.js'
import { LocalProjectsStore } from '../mesh/localProjects.js'
import { shouldSuppressEventByAttentionGate } from './attentionGate.js'
import { botUiWorkspacePathFor, matchSafeBotUiWorkspacePath } from './botUiWorkspaceAuth.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import type { HostControlEvent } from './eventBus.js'
import { SharedStateBoardCache } from './stateBoardCache.js'
import { HostTaskBridge } from './taskBridge.js'
import { evaluateEventArchiveNonWorktreeGate } from './taskBridgeHelpers.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-bot-ui-vis-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeBotUiMeta(input: {
  chatId: string
  brokerRoot: string
  botId: string
  botName?: string
  recyclePolicy?: ChatMeta['recyclePolicy']
  delegatedFromBotId?: string
}): ChatMeta {
  const wsPath = botUiWorkspacePathFor(input.brokerRoot, input.botId)
  mkdirSync(wsPath, { recursive: true })
  return {
    chatId: input.chatId,
    kind: 'task',
    engine: 'codex',
    mode: 'default',
    cwd: wsPath,
    projectPath: wsPath,
    title: `Bot UI Task ${input.chatId}`,
    taskIntent: 'execute',
    ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
    workspace: {
      mode: 'inplace',
      rootPath: wsPath,
      vcsKind: 'git-local',
      sharedInplace: true,
    },
    orchestrator: {
      hostId: 'device:self',
      deviceId: 'dev-self',
      botId: input.botId,
      botName: input.botName ?? input.botId,
      ...(input.delegatedFromBotId !== undefined
        ? { delegatedFromBotId: input.delegatedFromBotId, delegatedFromBotName: input.delegatedFromBotId }
        : {}),
      boundAt: '2026-12-17T02:00:00.000Z',
    },
    createdAt: '2026-12-17T02:00:00.000Z',
    updatedAt: '2026-12-17T02:05:00.000Z',
    configRev: 1,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
}

function createBridge(input: {
  brokerRoot: string
  managedProjects: string[]
  botId: string
  botKind: BotKind
  dispatch?: ReturnType<typeof vi.fn>
}): { bridge: HostTaskBridge; dispatch: ReturnType<typeof vi.fn> } {
  const dispatch = input.dispatch ?? vi.fn(async (op: string, body: Record<string, unknown>) => {
    if (op === 'task.create') return { chatId: 'chat-created', workspace: { mode: 'inplace' } }
    if (op === 'task.archive') return { archived: true }
    if (op === 'task.reopen') return { reopened: true, chatId: String(body.chatId ?? ''), recyclePolicy: 'manual' }
    return { ok: true }
  })
  const fakeChat = {
    dispatch,
    isHostAlive: () => true,
    invalidateChatSummary: vi.fn(),
  } as unknown as ChatManager

  const bridge = new HostTaskBridge({
    brokerRoot: input.brokerRoot,
    getChat: () => fakeChat,
    listManagedProjects: () => input.managedProjects,
    countEnabledCrons: () => 0,
    botOwnership: {
      selfDeviceId: 'dev-self',
      botId: input.botId,
      botName: input.botId,
      botKind: input.botKind,
    },
  })
  return { bridge, dispatch }
}

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

describe('Bot UI workspace path safety & LocalProjectsStore guard', () => {
  it('validates safe single-level bot-workspaces dir and rejects traversal, NUL, cross-bot and symlink', () => {
    const root = makeTempRoot()
    const botA = 'bot:scn_alpha'
    const botB = 'bot:scn_beta'
    const dirA = botUiWorkspacePathFor(root, botA)
    mkdirSync(dirA, { recursive: true })

    expect(matchSafeBotUiWorkspacePath(root, dirA, botA)).toEqual({
      path: dirA,
      dirName: safeBotDirName(botA),
    })
    expect(matchSafeBotUiWorkspacePath(root, dirA, botB)).toBeNull()
    expect(matchSafeBotUiWorkspacePath(root, `${dirA}/../state/secrets`, botA)).toBeNull()
    expect(matchSafeBotUiWorkspacePath(root, `${dirA}\0`, botA)).toBeNull()

    const outside = makeTempRoot()
    const linkDir = join(root, 'bot-workspaces', safeBotDirName('bot:scn_sym'))
    symlinkSync(outside, linkDir)
    expect(matchSafeBotUiWorkspacePath(root, linkDir, 'bot:scn_sym')).toBeNull()

    const store = new LocalProjectsStore(root)
    expect(() => store.add(dirA)).toThrow()
  })
})

describe('Bot UI task visibility, strict 2A isolation & control plane auth', () => {
  it('shows Bot UI task only to owning Bot, excludes from projectOverviews and includeAllBots', async () => {
    const root = makeTempRoot()
    const managedProj = join(root, 'projects', 'app')
    mkdirSync(managedProj, { recursive: true })

    const botA = 'bot:scn_alpha'
    const botB = 'bot:scn_beta'
    const hostBot = 'bot:host:dev-self'

    await writeChatMeta(
      root,
      makeBotUiMeta({
        chatId: 'chat-ui-a',
        brokerRoot: root,
        botId: botA,
        delegatedFromBotId: botB,
        recyclePolicy: 'on_idle_grace',
      }),
    )
    await writeChatMeta(
      root,
      makeBotUiMeta({
        chatId: 'chat-ui-host',
        brokerRoot: root,
        botId: hostBot,
        recyclePolicy: 'on_idle_grace',
      }),
    )

    const { bridge: bridgeA } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botA, botKind: 'scenario' })
    const { bridge: bridgeB } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botB, botKind: 'scenario' })
    const { bridge: bridgeStarhive } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: STARHIVE_BOT_ID, botKind: 'starhive' })

    const boardA = await bridgeA.buildStateBoard(DEVICE_SCOPE)
    expect(boardA.activeTasks.map(t => t.chatId)).toEqual(['chat-ui-a'])
    expect(boardA.projectOverviews?.map(p => p.projectPath)).toEqual([managedProj])

    // 2A 严格隔离：委托方 Bot B、bot:starhive、跨节点 includeAllBots 均不可见
    const boardB = await bridgeB.buildStateBoard(DEVICE_SCOPE)
    expect(boardB.activeTasks).toEqual([])

    const boardStarhive = await bridgeStarhive.buildStateBoard(DEVICE_SCOPE)
    expect(boardStarhive.activeTasks).toEqual([])

    const boardAll = await bridgeA.buildStateBoard(DEVICE_SCOPE, undefined, { includeAllBots: true })
    expect(boardAll.activeTasks).toEqual([])
  })

  it('allows owner Bot control ops, blocks cross-bot access, and rejects worktree/PR ops with clear errors', async () => {
    const root = makeTempRoot()
    const managedProj = join(root, 'projects', 'app')
    mkdirSync(managedProj, { recursive: true })

    const botA = 'bot:scn_alpha'
    const botB = 'bot:scn_beta'
    const metaA = makeBotUiMeta({ chatId: 'chat-ui-a', brokerRoot: root, botId: botA, recyclePolicy: 'on_idle_grace' })
    await writeChatMeta(root, metaA)

    const { bridge: bridgeA } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botA, botKind: 'scenario' })
    const { bridge: bridgeB } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botB, botKind: 'scenario' })

    // 归属 Bot A 全控制面操作放行
    const detail = await bridgeA.getTaskDetail('chat-ui-a', DEVICE_SCOPE)
    expect(detail.chatId).toBe('chat-ui-a')
    expect((await bridgeA.sendToTask({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE, text: '继续完善页面' })).ok).toBe(true)
    expect((await bridgeA.stopTask('chat-ui-a', DEVICE_SCOPE)).ok).toBe(true)
    expect((await bridgeA.answerDecision({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE, kind: 'approval', requestId: 'req-1', decision: 'once' })).ok).toBe(true)
    expect((await bridgeA.archiveTask('chat-ui-a', DEVICE_SCOPE, false, 'user')).ok).toBe(true)
    expect((await bridgeA.reopenTask({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE })).ok).toBe(true)

    // Worktree/PR 专属操作给出明确语义错误
    const mergeRes = await bridgeA.mergeTaskLocal({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE })
    expect(mergeRes.merged).toBe(false)
    expect(String(mergeRes.message)).toContain('Bot UI')
    await expect(bridgeA.promoteTaskWorkspace({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE })).rejects.toThrow('Bot UI')
    const resumeRes = await bridgeA.resumeTaskDelivery({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE })
    expect(resumeRes.ok).toBe(false)
    expect(resumeRes.message).toContain('Bot UI')

    // 跨 Bot B 全部被拒（含 createTask 指向 Bot A 目录）
    await expect(bridgeB.getTaskDetail('chat-ui-a', DEVICE_SCOPE)).rejects.toThrow()
    await expect(bridgeB.sendToTask({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE, text: 'hi' })).rejects.toThrow()
    await expect(bridgeB.stopTask('chat-ui-a', DEVICE_SCOPE)).rejects.toThrow()
    await expect(bridgeB.archiveTask('chat-ui-a', DEVICE_SCOPE, false, 'user')).rejects.toThrow()
    await expect(bridgeB.reopenTask({ chatId: 'chat-ui-a', scope: DEVICE_SCOPE })).rejects.toThrow()
    await expect(
      bridgeB.createTask({
        projectPath: botUiWorkspacePathFor(root, botA),
        title: '越权创建',
        prompt: '不应成功',
      }),
    ).rejects.toThrow()
  })

  it('wakes owning Bot via AttentionGate and allows non-forced on_idle_grace auto-recycle', async () => {
    const root = makeTempRoot()
    const managedProj = join(root, 'projects', 'app')
    mkdirSync(managedProj, { recursive: true })
    const botA = 'bot:scn_alpha'
    const botB = 'bot:scn_beta'
    const metaA = makeBotUiMeta({ chatId: 'chat-ui-a', brokerRoot: root, botId: botA, recyclePolicy: 'on_idle_grace' })
    await writeChatMeta(root, metaA)
    writeFileSync(join(botUiWorkspacePathFor(root, botA), 'index.html'), '<h1>ok</h1>', 'utf8')

    const { bridge: bridgeA } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botA, botKind: 'scenario' })
    const { bridge: bridgeB } = createBridge({ brokerRoot: root, managedProjects: [managedProj], botId: botB, botKind: 'scenario' })
    const boardA = await bridgeA.buildStateBoard(DEVICE_SCOPE)
    const boardB = await bridgeB.buildStateBoard(DEVICE_SCOPE)

    const completedEv: HostControlEvent = {
      scope: DEVICE_SCOPE,
      source: 'task.completed',
      chatId: 'chat-ui-a',
      projectPath: metaA.projectPath!,
      summary: 'Bot UI 页面已更新',
      at: '2026-12-17T02:10:00.000Z',
    }
    expect(shouldSuppressEventByAttentionGate(completedEv, boardA)).toBe(false)
    expect(shouldSuppressEventByAttentionGate(completedEv, boardB)).toBe(true)

    // 自动回收门禁：非强制 on_idle_grace 放行，force=true 与 manual 拦截
    expect((await evaluateEventArchiveNonWorktreeGate(root, metaA, false)).allowed).toBe(true)
    expect((await evaluateEventArchiveNonWorktreeGate(root, metaA, true)).allowed).toBe(false)
    expect((await evaluateEventArchiveNonWorktreeGate(root, { ...metaA, recyclePolicy: 'manual' }, false)).allowed).toBe(false)
  })

  it('prevents includeAllBots on Bot bridge from polluting Bot confirmations or shared all:device cache', async () => {
    const root = makeTempRoot()
    const managedProj = join(root, 'projects', 'app')
    mkdirSync(managedProj, { recursive: true })
    const botA = 'bot:scn_alpha'
    const botB = 'bot:scn_beta'

    // 写入一条归属 Bot B、带阻塞审批的任务
    const taskB: ChatMeta = {
      chatId: 'task-b-blocked',
      kind: 'task',
      engine: 'codex',
      mode: 'default',
      cwd: managedProj,
      projectPath: managedProj,
      title: 'Bot B Blocked Task',
      taskIntent: 'execute',
      orchestrator: {
        hostId: 'device:self',
        deviceId: 'dev-self',
        botId: botB,
        botName: botB,
        boundAt: '2026-12-29T01:00:00.000Z',
      },
      createdAt: '2026-12-29T01:00:00.000Z',
      updatedAt: '2026-12-29T01:05:00.000Z',
      configRev: 1,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, taskB)
    await appendChatEvent(root, taskB.chatId, 1, {
      type: 'question_req',
      requestId: 'abcd1234-1',
      ownerRef: 'main',
      questions: [
        {
          key: 'mode',
          question: 'Need answer for Bot B?',
          multiSelect: false,
          allowOther: true,
          required: true,
          options: [{ label: '是', value: 'yes' }],
        },
      ],
    })

    const sharedBoardCache = new SharedStateBoardCache()
    const confStoreA = new TaskConfirmationStore(root, join(root, 'conf-bot-a'))
    const confStoreDevice = new TaskConfirmationStore(root, join(root, 'conf-device'))
    const fakeChat = { isHostAlive: () => true } as unknown as ChatManager

    const bridgeA = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [managedProj],
      countEnabledCrons: () => 0,
      confirmations: confStoreA,
      sharedBoardCache,
      readArchiveDigests: () => [{
        at: new Date().toISOString(),
        kind: 'task',
        refId: 'archived-a',
        line: 'Bot A Archived',
        projectPath: managedProj,
        autoArchived: true,
      }],
      botOwnership: {
        selfDeviceId: 'dev-self',
        botId: botA,
        botName: botA,
        botKind: 'scenario',
      },
    })

    const deviceBridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [managedProj],
      countEnabledCrons: () => 0,
      confirmations: confStoreDevice,
      sharedBoardCache,
    })

    // 1. Bot A 调用 includeAllBots=true：能看到阻塞决策，但绝不写入 Bot A 的 confirmations 文件，也不把 Bot A 私有归档塞进共享缓存
    const botAllBoard = await bridgeA.buildStateBoard(DEVICE_SCOPE, undefined, { includeAllBots: true })
    expect(botAllBoard.activeTasks.map(t => t.chatId)).toEqual(['task-b-blocked'])
    expect(botAllBoard.pendingDecisions.map(d => d.chatId)).toEqual(['task-b-blocked'])
    expect(botAllBoard.pendingTaskConfirmations).toEqual([])
    expect(botAllBoard.recentAutoArchived).toBeUndefined()
    expect(confStoreA.list({ includeResolved: true })).toEqual([])
    expect(confStoreA.getByChatId('task-b-blocked')).toBeNull()

    // 2. 设备级无 botOwnership 的 bridge（供 hostAgent.remote.board 使用）命中独立缓存桶 all:device，可正常返回设备级确认项
    const deviceAllBoard = await deviceBridge.buildStateBoard(DEVICE_SCOPE, undefined, { includeAllBots: true })
    expect(deviceAllBoard.pendingTaskConfirmations?.map(c => c.taskRef.chatId)).toEqual(['task-b-blocked'])
  })
})
