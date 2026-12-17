import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { MissionLedger } from '@starhive/protocol'

import { appendChatEvents, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { writeMissionLedger } from '../chat/storage/missionStore.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { buildRecentAutoArchivedTasks } from '../hostAgent/taskAutoRecycle.js'
import { HostTaskBridge } from '../hostAgent/taskBridge.js'
import { silentLogger } from '../log.js'
import {
  DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS,
  MissionAutoRecycler,
  isAutoRecyclableMissionLedger,
} from './missionAutoRecycle.js'
import { createBrokerMissionRunner } from './wireBroker.js'

const createdRoots: string[] = []

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-mission-recycle-'))
  createdRoots.push(dir)
  return dir
}

function makeMissionMeta(chatId: string, projectPath: string, overrides?: Partial<ChatMeta>): ChatMeta {
  return {
    chatId,
    engine: 'claude',
    mode: 'bypassPermissions',
    kind: 'task',
    taskKind: 'orchestrator',
    title: `Mission ${chatId}`,
    cwd: projectPath,
    projectPath,
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T12:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeChildMeta(chatId: string, projectPath: string, overrides?: Partial<ChatMeta>): ChatMeta {
  return {
    chatId,
    engine: 'claude',
    mode: 'bypassPermissions',
    kind: 'task',
    title: `Child ${chatId}`,
    cwd: projectPath,
    projectPath,
    createdAt: '2026-12-14T10:00:00.000Z',
    updatedAt: '2026-12-14T11:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

async function seedChatMeta(root: string, meta: ChatMeta): Promise<void> {
  await ensureChatDir(root, meta.chatId)
  await writeChatMeta(root, meta)
}

function makeLedger(
  phase: MissionLedger['phase'],
  stages: Array<{
    id: string
    status: 'merged' | 'skipped' | 'completed' | 'running'
    chatId?: string
    prNumber?: number
    prUrl?: string
  }>,
  updatedAt = '2026-12-14T12:00:00.000Z',
  extra?: Partial<MissionLedger>,
): MissionLedger {
  return {
    schemaVersion: 1,
    goal: '完成多阶段交付',
    phase,
    milestones: [],
    stages: stages.map(s => ({
      id: s.id,
      title: `Stage ${s.id}`,
      prompt: `execute ${s.id}`,
      projectPath: '/repo/demo',
      dependsOn: [],
      status: s.status,
      advanceOn: 'pr_merged',
      ...(s.chatId !== undefined ? { chatId: s.chatId } : {}),
      ...(s.prNumber !== undefined || s.prUrl !== undefined
        ? {
            artifacts: {
              ...(s.prNumber !== undefined ? { prNumber: s.prNumber } : {}),
              ...(s.prUrl !== undefined ? { prUrl: s.prUrl } : {}),
            },
          }
        : {}),
      failureCount: 0,
      updatedAt,
    })),
    budget: {
      maxAutoTurns: 8,
      autoTurnsUsed: 0,
      maxChildTasks: 8,
      childTasksCreated: stages.length,
      autoAdvanceEnabled: true,
    },
    updatedAt,
    ...extra,
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('waitUntil timed out')
}

afterEach(async () => {
  for (const dir of createdRoots.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('MissionAutoRecycler & event archive gate', () => {
  it('defaults grace period to 60s and auto-recycles all-merged completed mission after grace period', async () => {
    expect(DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS).toBe(60 * 1000)

    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const ledger = makeLedger(
      'completed',
      [
        { id: 's1', status: 'merged', chatId: 'stage0000001' },
        { id: 's2', status: 'merged', chatId: 'stage0000002' },
      ],
      nowIso,
    )
    expect(isAutoRecyclableMissionLedger(ledger)).toBe(true)

    await seedChatMeta(root, makeMissionMeta('missionok001', proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, 'missionok001', ledger)
    await seedChatMeta(root, makeChildMeta('stage0000001', proj, { archived: true }))
    await seedChatMeta(root, makeChildMeta('stage0000002', proj, { archived: true }))

    const archivedIds: string[] = []
    const onAutoArchived = vi.fn()
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archivedIds.push(chatId)
          return { ok: true, projectPath: proj }
        },
        onAutoArchived,
        now: () => new Date(nowIso),
      },
      30,
    )

    recycler.onMissionUpdated('missionok001', ledger)
    expect(recycler.hasPending('missionok001')).toBe(true)

    await waitUntil(() => archivedIds.includes('missionok001'))
    expect(archivedIds).toEqual(['missionok001'])
    expect(onAutoArchived).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: 'missionok001', projectPath: proj, stageCount: 2 }),
    )
    recycler.stop()
  })

  it('re-attaches remaining grace timers on Broker restart via scanPendingOnStart', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    // 23h59m59.97s ago -> remaining ~30ms for 24h grace
    const completedAt = '2026-12-14T10:00:00.000Z'
    const nowMs = Date.parse(completedAt) + DEFAULT_MISSION_AUTO_RECYCLE_GRACE_MS - 30
    const ledger = makeLedger('completed', [{ id: 's1', status: 'merged' }], completedAt)

    await seedChatMeta(root, makeMissionMeta('missionrst01', proj, { updatedAt: completedAt }))
    await writeMissionLedger(root, 'missionrst01', ledger)

    const archivedIds: string[] = []
    const recycler = new MissionAutoRecycler({
      brokerRoot: root,
      archiveMissionTask: async chatId => {
        archivedIds.push(chatId)
        return { ok: true, projectPath: proj }
      },
      now: () => new Date(nowMs),
    })

    const scheduled = await recycler.scanPendingOnStart()
    expect(scheduled).toBe(1)
    expect(recycler.hasPending('missionrst01')).toBe(true)

    await waitUntil(() => archivedIds.includes('missionrst01'))
    expect(archivedIds).toEqual(['missionrst01'])
    recycler.stop()
  })

  it('never auto-recycles completed mission containing skipped stages', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const ledger = makeLedger(
      'completed',
      [
        { id: 's1', status: 'merged' },
        { id: 's2', status: 'skipped' },
      ],
      nowIso,
    )
    expect(isAutoRecyclableMissionLedger(ledger)).toBe(false)

    await seedChatMeta(root, makeMissionMeta('missionskip1', proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, 'missionskip1', ledger)

    const archiveFn = vi.fn(async () => ({ ok: true, projectPath: proj }))
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: archiveFn,
        now: () => new Date(nowIso),
      },
      10,
    )

    recycler.onMissionUpdated('missionskip1', ledger)
    expect(recycler.hasPending('missionskip1')).toBe(false)
    expect(await recycler.scanPendingOnStart()).toBe(0)

    const outcome = await recycler.tryRecycle('missionskip1')
    expect(outcome).toEqual({ archived: false, reason: 'has_skipped_stage' })
    expect(archiveFn).not.toHaveBeenCalled()
    recycler.stop()
  })

  it('skips auto-recycle when active child tasks exist and retries after child is archived', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const ledger = makeLedger(
      'completed',
      [{ id: 's1', status: 'merged', chatId: 'stageactive1' }],
      nowIso,
    )

    await seedChatMeta(root, makeMissionMeta('missionchld1', proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, 'missionchld1', ledger)
    await seedChatMeta(
      root,
      makeChildMeta('stageactive1', proj, {
        archived: false,
        orchestrator: {
          deviceId: 'local',
          hostId: 'local',
          parentTaskId: 'missionchld1',
          boundAt: nowIso,
        },
      }),
    )

    const archivedIds: string[] = []
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archivedIds.push(chatId)
          return { ok: true, projectPath: proj }
        },
        now: () => new Date(nowIso),
      },
      20,
    )

    const blocked = await recycler.tryRecycle('missionchld1')
    expect(blocked).toEqual({ archived: false, reason: 'active_children' })
    expect(archivedIds).toEqual([])

    // 子任务归档后，onTaskArchived 应补挂并在宽限期满后自动回收
    await writeChatMeta(root, makeChildMeta('stageactive1', proj, { archived: true }))
    await recycler.onTaskArchived('stageactive1')
    expect(recycler.hasPending('missionchld1')).toBe(true)

    await waitUntil(() => archivedIds.includes('missionchld1'))
    expect(archivedIds).toEqual(['missionchld1'])
    recycler.stop()
  })

  it('allows taskBridge.archiveTask(origin="event") only for completed Mission orchestrator while blocking inplace tasks and incomplete missions', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'

    await seedChatMeta(root, makeMissionMeta('missiondone1', proj, { updatedAt: nowIso }))
    await writeMissionLedger(
      root,
      'missiondone1',
      makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso),
    )

    await seedChatMeta(root, makeMissionMeta('missionrun01', proj, { updatedAt: nowIso }))
    await writeMissionLedger(
      root,
      'missionrun01',
      makeLedger('running', [{ id: 's1', status: 'running' }], nowIso),
    )

    await seedChatMeta(
      root,
      makeChildMeta('inplacetask1', proj, {
        workspace: { mode: 'inplace', vcsKind: 'git-local', rootPath: proj },
      }),
    )

    const dispatch = vi.fn(async () => ({
      archived: true,
      reason: 'completed',
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    }))
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch } as never),
      listManagedProjects: () => [proj],
      countEnabledCrons: () => 0,
    })

    // 1. 普通 [主目录] 非 Worktree 任务：origin='event' 严格拦截
    const inplaceRes = await bridge.archiveTask('inplacetask1', DEVICE_HOST_SCOPE, false, 'event')
    expect(inplaceRes.ok).toBe(false)
    expect(inplaceRes.reason).toContain('非 Worktree 主目录/副本任务不允许后台事件自动回收')

    // 2. 未完成 Mission 主控任务：origin='event' 严格拦截
    const runningMissionRes = await bridge.archiveTask(
      'missionrun01',
      DEVICE_HOST_SCOPE,
      false,
      'event',
    )
    expect(runningMissionRes.ok).toBe(false)
    expect(runningMissionRes.reason).toContain('未完成的 Mission 主控任务不允许后台事件自动回收')

    // 3. 已完成 Mission 主控任务：origin='event' 精准放行
    const doneMissionRes = await bridge.archiveTask('missiondone1', DEVICE_HOST_SCOPE, false, 'event')
    expect(doneMissionRes).toEqual({ ok: true, projectPath: proj })
    expect(dispatch).toHaveBeenCalledWith('task.archive', {
      chatId: 'missiondone1',
      force: false,
      origin: 'event',
      clientProto: 3,
    })
  })

  it('cancels auto-recycle and retains manually when user sends a new message to mission or its owner plan during grace period', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const m1 = 'missionusr01'
    const m2 = 'missionusr02'
    const plan2 = 'planusr00002'

    const l1 = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso)
    const l2 = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso, {
      ownerPlanChatId: plan2,
    })
    await seedChatMeta(root, makeMissionMeta(m1, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, m1, l1)
    await seedChatMeta(root, makeMissionMeta(m2, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, m2, l2)
    await seedChatMeta(
      root,
      makeChildMeta(plan2, proj, {
        taskIntent: 'plan',
        recyclePolicy: 'manual',
        managedMissionId: m2,
      }),
    )

    const archiveFn = vi.fn(async () => ({ ok: true, projectPath: proj }))
    const recycler = new MissionAutoRecycler(
      { brokerRoot: root, archiveMissionTask: archiveFn, now: () => new Date(nowIso) },
      120,
    )

    recycler.onMissionUpdated(m1, l1)
    recycler.onMissionUpdated(m2, l2)
    expect(recycler.hasPending(m1)).toBe(true)
    expect(recycler.hasPending(m2)).toBe(true)

    // 用户给 Mission 本体发新消息
    recycler.onChatEvent({
      chatId: m1,
      seq: 1,
      event: { type: 'message', message: { id: 'u1', role: 'user', text: '先别归档', at: nowIso } },
    })
    // 用户给绑定监护 Plan Task 发新消息
    recycler.onChatEvent({
      chatId: plan2,
      seq: 1,
      event: { type: 'message', message: { id: 'u2', role: 'user', text: '再补充一点', at: nowIso } },
    })

    expect(recycler.hasPending(m1)).toBe(false)
    expect(recycler.hasPending(m2)).toBe(false)
    expect(await recycler.tryRecycle(m1)).toEqual({ archived: false, reason: 'user_retained' })
    expect(await recycler.tryRecycle(m2)).toEqual({ archived: false, reason: 'user_retained' })
    expect(archiveFn).not.toHaveBeenCalled()
    recycler.stop()
  })

  it('cascades 0-Token safe archive to bound owner Plan Task (bypassing manual & planFiles) and reports merged PRs', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const missionId = 'missionpln01'
    const planId = 'planowner001'
    const ledger = makeLedger(
      'completed',
      [
        { id: 's1', status: 'merged', prNumber: 301, prUrl: 'https://github.com/org/repo/pull/301' },
        { id: 's2', status: 'completed' },
      ],
      nowIso,
      { ownerPlanChatId: planId },
    )

    await seedChatMeta(root, makeMissionMeta(missionId, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, missionId, ledger)
    await seedChatMeta(
      root,
      makeChildMeta(planId, proj, {
        title: '设计方案 Plan',
        taskIntent: 'plan',
        recyclePolicy: 'manual',
        managedMissionId: missionId,
        planFiles: ['/tmp/plan/design.md'],
      }),
    )

    const archived: string[] = []
    const onAutoArchived = vi.fn()
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archived.push(chatId)
          return { ok: true, projectPath: proj }
        },
        onAutoArchived,
        now: () => new Date(nowIso),
      },
      10,
    )

    const outcome = await recycler.tryRecycle(missionId)
    expect(outcome).toEqual({ archived: true, ownerPlanArchived: true })
    expect(archived).toEqual([missionId, planId])
    expect(onAutoArchived).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: missionId,
        ownerPlanChatId: planId,
        ownerPlanArchived: true,
        mergedPrs: [{ stageId: 's1', stageTitle: 'Stage s1', prNumber: 301, prUrl: 'https://github.com/org/repo/pull/301' }],
      }),
    )
    recycler.stop()
  })

  it.each<
    [
      string,
      Partial<ChatMeta>,
      { activelyRunning?: boolean; pendingQuestion?: boolean; activeTrigger?: boolean },
    ]
  >([
    ['binding mismatch', { managedMissionId: 'other-mission' }, {}],
    ['actively running', {}, { activelyRunning: true }],
    ['pending question', {}, { pendingQuestion: true }],
    ['active subtask', {
      subtasks: [{
        linkId: 'lnk-1',
        target: { nodeId: 'nodeb', chatId: 'subremote001', projectPath: '/repo/other' },
        relation: 'subtask' as const,
        goal: '独立活跃子任务',
        idempotencyKey: 'idem-sub-1',
        createdAt: '2026-12-15T09:00:00.000Z',
        snapshot: { archived: false, updatedAt: '2026-12-15T09:00:00.000Z' },
      }],
    }, {}],
    ['active trigger', {}, { activeTrigger: true }],
  ])('keeps owner Plan Task unarchived when guard fails (%s)', async (_label, metaOverrides, flags) => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'
    const missionId = 'missiongrd01'
    const planId = 'planguard001'
    const ledger = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso, {
      ownerPlanChatId: planId,
    })

    await seedChatMeta(root, makeMissionMeta(missionId, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, missionId, ledger)
    await seedChatMeta(
      root,
      makeChildMeta(planId, proj, {
        taskIntent: 'plan',
        recyclePolicy: 'manual',
        managedMissionId: missionId,
        ...metaOverrides,
      }),
    )
    if (flags.pendingQuestion === true) {
      await appendChatEvents(root, planId, [
        {
          seq: 1,
          event: {
            type: 'question_req',
            requestId: 'question-01',
            ownerRef: 'owner-1',
            questions: [
              {
                key: 'k1',
                question: '请确认方案细节',
                options: [{ value: 'yes', label: '确认' }],
                multiSelect: false,
                allowOther: true,
                required: true,
              },
            ],
          },
        },
      ])
    }

    const archived: string[] = []
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archived.push(chatId)
          return { ok: true, projectPath: proj }
        },
        isTaskActivelyRunning: async cid => flags.activelyRunning === true && cid === planId,
        hasActiveTriggers: cid => flags.activeTrigger === true && cid === planId,
        now: () => new Date(nowIso),
      },
      10,
    )

    const outcome = await recycler.tryRecycle(missionId)
    expect(outcome).toEqual({ archived: true, ownerPlanArchived: false })
    expect(archived).toEqual([missionId])
    recycler.stop()
  })

  it('writes archiveDigest and task.auto_archived system event via wireBroker onAutoArchived for 24h recall', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = new Date().toISOString()
    const missionId = 'missionwir01'
    const planId = 'planwire0001'
    const ledger = makeLedger(
      'completed',
      [{ id: 's1', status: 'merged', prNumber: 512, prUrl: 'https://github.com/org/repo/pull/512' }],
      nowIso,
      { ownerPlanChatId: planId },
    )
    await seedChatMeta(root, makeMissionMeta(missionId, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, missionId, ledger)
    await seedChatMeta(
      root,
      makeChildMeta(planId, proj, {
        taskIntent: 'plan',
        recyclePolicy: 'manual',
        managedMissionId: missionId,
      }),
    )

    const archivedChatIds: string[] = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archivedChatIds.push(String(body.chatId))
          return { archived: true }
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }
    const publishedEvents: Array<{ event: { type: string; entry?: { kind?: string; source?: string; summary?: string } } }> = []
    const host = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      listManagedProjects: () => [proj],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'unused' }),
      publishEvent: body => {
        publishedEvents.push(body as never)
        return true
      },
      logger: silentLogger,
    })

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => host,
      getBotManager: () => null,
      autoRecycleGraceMs: 15,
      logger: silentLogger,
    })

    try {
      await runner.start()
      await waitUntil(() => archivedChatIds.includes(missionId) && archivedChatIds.includes(planId))
      await waitUntil(() =>
        publishedEvents.some(
          e =>
            e.event.type === 'entry_appended' &&
            e.event.entry?.kind === 'system_event' &&
            e.event.entry?.source === 'task.auto_archived',
        ),
      )
      const digests = host.store.readArchiveDigests(DEVICE_HOST_ID)
      expect(digests.some(d => d.refId === missionId && d.autoArchived === true && d.line.includes('PR#512') && d.line.includes(planId))).toBe(true)
      const recent = buildRecentAutoArchivedTasks({
        digests,
        metas: [],
        nowMs: Date.now(),
      })
      expect(recent.some(item => item.chatId === missionId && item.summary.includes('PR#512'))).toBe(true)
    } finally {
      runner.stop()
      host.stop()
    }
  })

  it('blocks short-grace auto-recycle when verificationPolicy.mode === skip (anti-bypass 3A)', async () => {
    const root = await makeRoot()
    const missionId = 'mission-skip-verify-3a'
    await seedChatMeta(root, makeMissionMeta(missionId, '/repo/demo'))
    const skippedVerifyLedger = makeLedger(
      'completed',
      [{ id: 's1', status: 'merged', prNumber: 601 }],
      '2026-12-14T12:00:00.000Z',
      {
        verificationPolicy: { mode: 'skip', skipReason: '纯文档修订' },
      },
    )
    await writeMissionLedger(root, missionId, skippedVerifyLedger)

    expect(isAutoRecyclableMissionLedger(skippedVerifyLedger)).toBe(false)

    const archiveMissionTask = vi.fn(async () => ({ ok: true }))
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask,
        now: () => new Date('2026-12-14T12:05:00.000Z'),
      },
      60_000,
    )
    recycler.onMissionUpdated(missionId, skippedVerifyLedger)
    expect(recycler.hasPending(missionId)).toBe(false)
    expect(await recycler.scanPendingOnStart()).toBe(0)

    const outcome = await recycler.tryRecycle(missionId)
    expect(outcome).toEqual({ archived: false, reason: 'verification_skipped' })
    expect(archiveMissionTask).not.toHaveBeenCalled()
    recycler.stop()
  })
})
