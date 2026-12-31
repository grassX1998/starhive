import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  MissionLedger,
  MissionPhase,
  TaskArchiveResponse,
} from '@starhive/protocol'

import {
  appendChatEvents,
  buildChatSummary,
  ensureChatDir,
  loadChatState,
  readChatMeta,
  writeChatMeta,
  writeMissionLedger,
  type ChatMeta,
} from '../chat/log.js'
import { createChatLifecycleOps } from '../chat/managerParts/chatLifecycleOps.js'
import { collectSnapshot, createChatRuntime } from '../chat/managerParts/replay.js'
import { archiveTaskInternal } from '../chat/managerParts/taskArchive.js'
import type { ChatManagerOpsContext } from '../chat/managerParts/types.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { silentLogger } from '../log.js'
import { MissionAutoRecycler } from './missionAutoRecycle.js'

const NOW_ISO = '2026-12-30T10:00:00.000Z'
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-archive-plan-mission-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeLedger(
  phase: MissionPhase,
  ownerPlanChatId?: string,
  overrides: Partial<MissionLedger> = {},
): MissionLedger {
  return {
    schemaVersion: 1,
    goal: 'Stage 1 验证目标',
    phase,
    milestones: [],
    stages: [
      {
        id: 's1',
        title: '阶段 1',
        prompt: '执行阶段 1',
        projectPath: '/srv/proj',
        dependsOn: [],
        status: phase === 'completed' ? 'merged' : 'running',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: NOW_ISO,
      },
    ],
    ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
    budget: {
      maxAutoTurns: 10,
      autoTurnsUsed: 0,
      maxChildTasks: 12,
      childTasksCreated: 0,
      autoAdvanceEnabled: true,
    },
    ...(phase === 'completed'
      ? {
          finalSummary: {
            outcome: 'succeeded',
            summary: '全部完成',
            deliverables: [],
            completedAt: '2026-12-30T09:50:00.000Z',
          },
        }
      : {}),
    updatedAt: '2026-12-30T09:50:00.000Z',
    ...overrides,
  }
}

async function seedPlanAndMission(
  root: string,
  opts: {
    planChatId: string
    missionChatId: string
    projectPath: string
    phase: MissionPhase
    planMode?: 'inplace' | 'worktree' | 'detached-readonly'
    planTurnState?: 'idle' | 'running'
    missionArchived?: boolean
  },
): Promise<{ planMeta: ChatMeta; missionMeta: ChatMeta }> {
  await ensureChatDir(root, opts.planChatId)
  await ensureChatDir(root, opts.missionChatId)
  const planMode = opts.planMode ?? 'inplace'
  const planMeta: ChatMeta = {
    chatId: opts.planChatId,
    engine: 'agy',
    cwd: opts.projectPath,
    projectPath: opts.projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    taskIntent: 'plan',
    recyclePolicy: 'manual',
    managedMissionId: opts.missionChatId,
    ...(planMode === 'inplace'
      ? {
          workspace: {
            mode: 'inplace',
            rootPath: opts.projectPath,
            vcsKind: 'git-remote',
            readonly: true,
          },
        }
      : {
          worktree: {
            path: join(root, 'wt', opts.planChatId),
            branch: planMode === 'detached-readonly' ? 'HEAD' : 'task/plan-branch',
            baseBranch: 'master',
            managed: true,
            ...(planMode === 'detached-readonly' ? { detached: true } : {}),
          },
          workspace: {
            mode: 'worktree',
            rootPath: join(root, 'wt', opts.planChatId),
            vcsKind: 'git-remote',
            ...(planMode === 'detached-readonly' ? { readonly: true } : {}),
          },
        }),
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  const missionMeta: ChatMeta = {
    chatId: opts.missionChatId,
    engine: 'agy',
    cwd: opts.projectPath,
    projectPath: opts.projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    taskKind: 'orchestrator',
    ...(opts.missionArchived === true ? { archived: true, archiveReason: 'completed' } : {}),
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
  }
  await writeChatMeta(root, planMeta)
  await writeChatMeta(root, missionMeta)
  await writeMissionLedger(root, opts.missionChatId, makeLedger(opts.phase, opts.planChatId))
  await appendChatEvents(root, opts.planChatId, [
    { seq: 1, event: { type: 'turn_state', state: opts.planTurnState ?? 'idle' } },
  ])
  return { planMeta, missionMeta }
}

function makeTestContext(
  root: string,
  overrides: Partial<ChatManagerOpsContext> = {},
): ChatManagerOpsContext {
  const cwdLock = new KeyedLock()
  const runtimes = new Map<string, ReturnType<typeof createChatRuntime>>()
  const listSummaryCache = new Map()
  return {
    root,
    logger: silentLogger,
    now: () => new Date(NOW_ISO),
    sink: { sendEvent: () => true },
    launcher: { stop: vi.fn(async () => undefined) } as never,
    env: {},
    setupScriptTimeoutMs: 5_000,
    archiveRemoteCheckTimeoutMs: 500,
    isStopping: () => false,
    systemEnginesAllowed: () => true,
    lazyEventsAllowed: () => true,
    tasksAllowed: () => true,
    notifyChatsChanged: vi.fn(),
    runtimes,
    listSummaryCache,
    // 使用真实非重入 KeyedLock 验证同 cwd 下的 Mission + Plan 同步联动归档不会死锁
    withCwdLock: <T>(cwd: string, action: () => Promise<T>) => cwdLock.run(cwd, action),
    runtimeFor: chatId => {
      let rt = runtimes.get(chatId)
      if (rt === undefined) {
        rt = createChatRuntime(chatId)
        runtimes.set(chatId, rt)
      }
      return rt
    },
    resolveChatCwd: async cwd => cwd,
    allocateChatId: async () => 'alloc0000001',
    requireMeta: async chatId => {
      const m = await readChatMeta(root, chatId)
      if (m === null) throw new Error(`missing meta ${chatId}`)
      return m
    },
    closeServer: vi.fn(async () => undefined),
    ensureServer: vi.fn(async () => undefined),
    waitForConnection: vi.fn(async () => undefined),
    waitForAttach: vi.fn(async () => undefined),
    recoverAfterHostDeath: vi.fn(async () => undefined),
    ensureHost: async chatId => (await readChatMeta(root, chatId))!,
    recycleIfStale: vi.fn(async () => undefined),
    requestHost: vi.fn(async () => ({})),
    emit: vi.fn(),
    handleLiveEvent: vi.fn(),
    ...overrides,
  }
}

describe('Broker summary ownerPlanChatId projection (AC-1)', () => {
  it('exposes ownerPlanChatId in chat.list, collectSnapshot replay and buildChatSummary', async () => {
    const root = makeTempDir()
    const { missionMeta } = await seedPlanAndMission(root, {
      planChatId: 'plan00000001',
      missionChatId: 'miss00000001',
      projectPath: '/srv/proj',
      phase: 'running',
    })
    const ctx = makeTestContext(root)
    const lifecycle = createChatLifecycleOps(ctx)

    // 1. chatLifecycleOps.handleList + buildSummaryFromCached
    const listed = await lifecycle.handleList({})
    const listedMission = listed.chats.find(c => c.chatId === 'miss00000001')
    expect(listedMission?.ownerPlanChatId).toBe('plan00000001')
    expect(listedMission?.missionProgress?.phase).toBe('running')

    // 2. replay.collectSnapshot (offline fallback -> buildChatSummary)
    const snap = await collectSnapshot(
      { root, logger: silentLogger, requestHost: ctx.requestHost },
      ctx.runtimeFor('miss00000001'),
      missionMeta,
      0,
    )
    expect(snap.summary.ownerPlanChatId).toBe('plan00000001')

    // 3. snapshot-store.buildChatSummary explicit option
    const loaded = await loadChatState(root, missionMeta)
    const built = buildChatSummary(missionMeta, loaded.state, {
      hostAlive: false,
      ownerPlanChatId: 'plan00000001',
    })
    expect(built.ownerPlanChatId).toBe('plan00000001')
  })
})

describe('Sync archiveOwnerPlan & idempotency with #639 (AC-3)', () => {
  it('atomically archives eligible ownerPlanChatId in single task.archive without cwdLock deadlock and stays idempotent with MissionAutoRecycler', async () => {
    const root = makeTempDir()
    await seedPlanAndMission(root, {
      planChatId: 'plan00000010',
      missionChatId: 'miss00000010',
      projectPath: '/srv/same-cwd',
      phase: 'completed',
    })

    const cascadeSpy = vi.fn()
    const recycler = new MissionAutoRecycler({
      brokerRoot: root,
      archiveMissionTask: vi.fn(async () => ({ ok: true })),
      onOwnerPlanCascadeArchived: cascadeSpy,
    })

    const archivedEvents: string[] = []
    const ctx = makeTestContext(root, {
      onChatArchived: id => {
        archivedEvents.push(id)
        void recycler.onTaskArchived(id)
      },
    })
    const closeChatInternal = vi.fn(async () => undefined)

    // 缺省 archiveOwnerPlan 且 force=false -> 单次 RPC 同步归档 Mission 与同 cwd Plan
    const res = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'miss00000010', force: false },
    )
    expect(res.archived).toBe(true)
    if (res.archived) {
      expect(res.archivedOwnerPlanChatId).toBe('plan00000010')
    }

    const [missionAfter, planAfter] = await Promise.all([
      readChatMeta(root, 'miss00000010'),
      readChatMeta(root, 'plan00000010'),
    ])
    expect(missionAfter?.archived).toBe(true)
    expect(planAfter?.archived).toBe(true)
    // Plan 先落盘归档，再触发 Mission onChatArchived，#639 异步 onTaskArchived 幂等跳过不重复通知
    expect(archivedEvents).toEqual(['plan00000010', 'miss00000010'])
    await recycler.onTaskArchived('miss00000010')
    expect(cascadeSpy).not.toHaveBeenCalled()
    recycler.stop()
  })

  it('respects archiveOwnerPlan=false, force=true protection, guard blocks, and explicit force+archiveOwnerPlan=true', async () => {
    const root = makeTempDir()
    const ctx = makeTestContext(root)
    const closeChatInternal = vi.fn(async () => undefined)

    // 1. archiveOwnerPlan=false -> 仅归档 Mission，保留 Plan 并释放 manual 锁
    await seedPlanAndMission(root, {
      planChatId: 'plan00000021',
      missionChatId: 'miss00000021',
      projectPath: '/srv/p1',
      phase: 'completed',
    })
    const keepPlanRes = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'miss00000021', force: false, archiveOwnerPlan: false },
    )
    expect(keepPlanRes.archived).toBe(true)
    if (keepPlanRes.archived) expect(keepPlanRes.archivedOwnerPlanChatId).toBeUndefined()
    const keptPlan = await readChatMeta(root, 'plan00000021')
    expect(keptPlan?.archived).not.toBe(true)
    expect((await readChatMeta(root, 'miss00000021'))?.archived).toBe(true)

    // 2. 缺省 archiveOwnerPlan 但 Plan 结案后有真实用户新消息 -> 守卫拦截保留 Plan
    await seedPlanAndMission(root, {
      planChatId: 'plan00000022',
      missionChatId: 'miss00000022',
      projectPath: '/srv/p2',
      phase: 'completed',
    })
    await appendChatEvents(root, 'plan00000022', [
      {
        seq: 2,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: '我还要继续补充下一轮需求',
            at: '2026-12-30T09:55:00.000Z',
          },
        },
      },
    ])
    const guardBlockedRes = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'miss00000022', force: false },
    )
    expect(guardBlockedRes.archived).toBe(true)
    if (guardBlockedRes.archived) expect(guardBlockedRes.archivedOwnerPlanChatId).toBeUndefined()
    expect((await readChatMeta(root, 'plan00000022'))?.archived).not.toBe(true)

    // 3. force=true 且未显式指定 archiveOwnerPlan -> 保护来源 Plan 不误删
    await seedPlanAndMission(root, {
      planChatId: 'plan00000023',
      missionChatId: 'miss00000023',
      projectPath: '/srv/p3',
      phase: 'running',
    })
    const forceDefaultRes = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'miss00000023', force: true },
    )
    expect(forceDefaultRes.archived).toBe(true)
    if (forceDefaultRes.archived) expect(forceDefaultRes.archivedOwnerPlanChatId).toBeUndefined()
    expect((await readChatMeta(root, 'plan00000023'))?.archived).not.toBe(true)

    // 4. force=true 且显式 archiveOwnerPlan=true -> 同步一并归档 Plan
    await seedPlanAndMission(root, {
      planChatId: 'plan00000024',
      missionChatId: 'miss00000024',
      projectPath: '/srv/p4',
      phase: 'running',
      planTurnState: 'running',
    })
    const forceExplicitRes = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'miss00000024', force: true, archiveOwnerPlan: true },
    )
    expect(forceExplicitRes.archived).toBe(true)
    if (forceExplicitRes.archived) {
      expect(forceExplicitRes.archivedOwnerPlanChatId).toBe('plan00000024')
    }
    expect((await readChatMeta(root, 'plan00000024'))?.archived).toBe(true)
  })
})

describe('Reverse archive protection for Plan bound to active Mission (AC-3)', () => {
  it.each<MissionPhase>(['planning', 'running', 'paused', 'waiting_decision', 'waiting_trigger'])(
    'blocks non-force archive of inplace Plan when linked Mission is unarchived in phase=%s',
    async phase => {
      const root = makeTempDir()
      await seedPlanAndMission(root, {
        planChatId: 'plan00000031',
        missionChatId: 'miss00000031',
        projectPath: '/srv/proj-reverse',
        phase,
        planMode: 'inplace',
      })
      const ctx = makeTestContext(root)
      const closeChatInternal = vi.fn(async () => undefined)

      const blocked: TaskArchiveResponse = await archiveTaskInternal(
        { ctx, closeChatInternal },
        { chatId: 'plan00000031', force: false },
      )
      expect(blocked.archived).toBe(false)
      if (!blocked.archived) {
        expect(blocked.blocked.reason).toBe('active_mission')
        if (blocked.blocked.reason === 'active_mission') {
          expect(blocked.blocked.missionChatId).toBe('miss00000031')
          expect(blocked.blocked.missionPhase).toBe(phase)
          expect(blocked.blocked.message).toContain('miss00000031')
        }
      }
      expect((await readChatMeta(root, 'plan00000031'))?.archived).not.toBe(true)

      // force=true 允许显式突破反向拦截
      const forced = await archiveTaskInternal(
        { ctx, closeChatInternal },
        { chatId: 'plan00000031', force: true },
      )
      expect(forced.archived).toBe(true)
    },
  )

  it('blocks non-force archive of worktree/detached-readonly Plan for active Mission, and allows once Mission is terminal or archived', async () => {
    const root = makeTempDir()
    await seedPlanAndMission(root, {
      planChatId: 'plan00000041',
      missionChatId: 'miss00000041',
      projectPath: '/srv/proj-wt',
      phase: 'running',
      planMode: 'detached-readonly',
    })
    const git = {
      worktreeRemove: vi.fn(async () => undefined),
      branchDelete: vi.fn(async () => undefined),
      mergeCheck: vi.fn(async () => ({ isAncestor: true, dirtyFiles: 0, unpushedCommits: 0, headSha: null })),
      remoteInfo: vi.fn(async () => ({ remotes: [] })),
      status: vi.fn(async () => ({})),
    } as never
    const ctx = makeTestContext(root, { git })
    const closeChatInternal = vi.fn(async () => undefined)

    // 即使是 detached-readonly Worktree Plan，也必须被反向门禁拦截
    const blocked = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'plan00000041', force: false },
    )
    expect(blocked.archived).toBe(false)
    if (!blocked.archived) {
      expect(blocked.blocked.reason).toBe('active_mission')
    }

    // 当 Mission 进入终态 completed 后放行非 force 归档
    await writeMissionLedger(root, 'miss00000041', makeLedger('completed', 'plan00000041'))
    const allowed = await archiveTaskInternal(
      { ctx, closeChatInternal },
      { chatId: 'plan00000041', force: false },
    )
    expect(allowed.archived).toBe(true)
  })
})
