import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ChatOpError } from '../errors.js'
import {
  ensureChatDir,
  patchMissionLedger,
  readChatMeta,
  readMissionLedger,
  writeChatMeta,
  type ChatMeta,
} from '../log.js'
import { createChatOpDispatcher } from './ops.js'
import { buildSummaryFromCached } from './replay.js'
import { archiveTaskInternal } from './taskArchive.js'
import { createTaskOpHandlers } from './tasks.js'
import type { ChatManagerOpsContext } from './types.js'

function createStubCtx(root: string, chatIds: string[]) {
  let idx = 0
  const progressEvents: unknown[] = []
  const ensureHost = vi.fn(async () => undefined)
  const notifyChatsChanged = vi.fn()
  const listSummaryCache = new Map()
  const git = {
    worktreeCreate: vi.fn(async () => {
      throw new Error('git.worktreeCreate must not be called for orchestrator task')
    }),
    inspectDirectory: vi.fn(async () => {
      throw new Error('git.inspectDirectory must not be called for orchestrator task')
    }),
  }

  const ctx = {
    root,
    git,
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
    now: () => new Date('2026-12-11T12:00:00.000Z'),
    tasksAllowed: () => true,
    systemEnginesAllowed: () => true,
    allocateChatId: async () => chatIds[idx++] ?? 'orch00000099',
    ensureHost,
    notifyChatsChanged,
    listSummaryCache,
    sink: {
      sendTaskSetupProgress: (payload: unknown) => progressEvents.push(payload),
    },
    withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
    requireMeta: async (chatId: string) => {
      const meta = await readChatMeta(root, chatId)
      if (meta === null) throw new Error(`missing meta ${chatId}`)
      return meta
    },
  } as unknown as ChatManagerOpsContext

  return { ctx, progressEvents, ensureHost, notifyChatsChanged, git }
}

describe('orchestrator task creation, mission ledger, and archive gates', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('creates an orchestrator task without git worktree or external agent host and initializes mission.json', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-orch-create-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const { ctx, progressEvents, ensureHost, git, notifyChatsChanged } = createStubCtx(root, [
      'orch00000001',
    ])
    const handlers = createTaskOpHandlers(ctx, async () => {
      throw new Error('unexpected archive')
    })

    const res = await handlers.handleTaskCreate({
      opId: 'op-orch-create-1',
      projectPath: '/repo/starhive',
      engine: 'agy',
      taskKind: 'orchestrator',
      title: '多阶段发布编排',
      missionGoal: '依次完成 3 个模块改造并回归',
      missionScopeProjects: ['/repo/starhive', '/repo/web'],
      missionBudget: { maxAutoTurns: 6, maxChildTasks: 8 },
    })

    expect(res.chatId).toBe('orch00000001')
    expect(res.worktree).toBeUndefined()
    expect(res.workspace).toMatchObject({ mode: 'none', vcsKind: 'non-git', readonly: true })
    expect(git.worktreeCreate).not.toHaveBeenCalled()
    expect(git.inspectDirectory).not.toHaveBeenCalled()
    expect(ensureHost).not.toHaveBeenCalled()
    expect(notifyChatsChanged).toHaveBeenCalledTimes(1)
    expect(progressEvents).toHaveLength(1)

    // 幂等校验
    const dup = await handlers.handleTaskCreate({
      opId: 'op-orch-create-1',
      projectPath: '/repo/starhive',
      engine: 'agy',
      taskKind: 'orchestrator',
    })
    expect(dup).toEqual(res)

    const meta = await readChatMeta(root, 'orch00000001')
    expect(meta?.kind).toBe('task')
    expect(meta?.taskKind).toBe('orchestrator')
    expect(meta?.worktree).toBeUndefined()
    expect(meta?.workspace?.mode).toBe('none')

    const ledger = await readMissionLedger(root, 'orch00000001')
    expect(ledger).toMatchObject({
      schemaVersion: 1,
      goal: '依次完成 3 个模块改造并回归',
      phase: 'planning',
      scopeProjects: ['/repo/starhive', '/repo/web'],
      budget: { maxAutoTurns: 6, maxChildTasks: 8, autoAdvanceEnabled: true },
    })

    const updated = await patchMissionLedger(root, 'orch00000001', cur => ({
      ...cur,
      phase: 'waiting_trigger',
      waitingReason: '等待阶段 1 完成',
    }))
    expect(updated?.phase).toBe('waiting_trigger')
  })

  it('blocks archiving orchestrator with active children, supports cascade archiveChildren and force abandon', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-orch-archive-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const { ctx } = createStubCtx(root, ['orch00000002'])
    const closeChatInternal = vi.fn(async () => undefined)
    const archiveDeps = { ctx, closeChatInternal }
    const handlers = createTaskOpHandlers(ctx, input => archiveTaskInternal(archiveDeps, input))

    await handlers.handleTaskCreate({
      opId: 'op-orch-2',
      projectPath: '/repo/starhive',
      engine: 'agy',
      taskKind: 'orchestrator',
      title: '编排测试',
    })

    // 构造一个挂靠在该 Orchestrator 下的活跃 L3 inplace 子任务
    await ensureChatDir(root, 'child0000001')
    const childMeta: ChatMeta = {
      chatId: 'child0000001',
      engine: 'agy',
      cwd: tmpBase,
      mode: 'default',
      kind: 'task',
      projectPath: tmpBase,
      workspace: { mode: 'inplace', rootPath: tmpBase, vcsKind: 'non-git', readonly: true },
      orchestrator: {
        deviceId: 'dev-self',
        hostId: 'bot:scn_1',
        botId: 'bot:scn_1',
        parentTaskId: 'orch00000002',
        boundAt: '2026-12-11T12:00:00.000Z',
      },
      createdAt: '2026-12-11T12:00:00.000Z',
      updatedAt: '2026-12-11T12:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    await writeChatMeta(root, childMeta)

    // 1. 默认归档被活跃子任务拦截
    const blocked = await handlers.handleTaskArchive({
      chatId: 'orch00000002',
      clientProto: 3,
    })
    expect(blocked).toEqual({
      archived: false,
      blocked: { reason: 'active_children', activeChildIds: ['child0000001'] },
    })

    // 2. 开启 archiveChildren: true 后级联归档子任务并收口 mission.json
    const cascaded = await handlers.handleTaskArchive({
      chatId: 'orch00000002',
      archiveChildren: true,
      clientProto: 3,
    })
    expect(cascaded).toMatchObject({ archived: true, reason: 'completed' })
    expect((await readChatMeta(root, 'child0000001'))?.archived).toBe(true)
    expect((await readChatMeta(root, 'orch00000002'))?.archived).toBe(true)
    expect((await readMissionLedger(root, 'orch00000002'))?.phase).toBe('completed')
  })

  it('buildSummaryFromCached preserves meta.orchestrator for chat.list consumers', () => {
    const meta: ChatMeta = {
      chatId: 'scntask00001',
      engine: 'agy',
      cwd: '/repo/gluttonous',
      mode: 'default',
      kind: 'task',
      projectPath: '/repo/gluttonous',
      orchestrator: {
        deviceId: 'dev-remote-glu',
        hostId: 'bot:scn_gluttonous_trade',
        botId: 'bot:scn_gluttonous_trade',
        boundAt: '2026-12-11T12:00:00.000Z',
      },
      createdAt: '2026-12-11T12:00:00.000Z',
      updatedAt: '2026-12-11T12:05:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }
    const summary = buildSummaryFromCached(
      meta,
      {
        sig: 'sig-1',
        turnState: 'running',
        mode: 'default',
        lastSeq: 5,
        pendingApprovals: 1,
        runningSubagents: 0,
        runningBgTasks: 0,
      },
      true,
    )
    expect(summary.orchestrator).toEqual(meta.orchestrator)
  })

  it('rejects chat.send on orchestrator Mission chat with CONFLICT without starting external host', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-orch-send-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const { ctx, ensureHost } = createStubCtx(root, ['orch00000009'])
    const dispatcher = createChatOpDispatcher(ctx)
    await dispatcher.dispatch('task.create', {
      opId: 'op-orch-send-1',
      projectPath: '/repo/starhive',
      engine: 'agy',
      taskKind: 'orchestrator',
      title: '禁止直发指令的 Mission',
    })

    await expect(
      dispatcher.dispatch('chat.send', {
        chatId: 'orch00000009',
        text: 'hello',
      }),
    ).rejects.toMatchObject({
      name: 'ChatOpError',
      code: 'CONFLICT',
    } satisfies Partial<ChatOpError>)
    expect(ensureHost).not.toHaveBeenCalled()
  })
})
