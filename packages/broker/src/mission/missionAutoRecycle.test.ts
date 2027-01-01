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
import { evaluateMissionAutoRecycleEligibility } from './ownerPlanBinding.js'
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
    engine: 'agy',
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
    engine: 'agy',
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
    kind?: 'execute' | 'verify'
    advanceOn?: 'pr_merged' | 'completed'
    chatId?: string
    prNumber?: number
    prUrl?: string
    verifyVerdict?: 'pass' | 'fail'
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
      ...(s.kind !== undefined ? { kind: s.kind } : {}),
      status: s.status,
      advanceOn: s.advanceOn ?? (s.kind === 'verify' ? 'completed' : 'pr_merged'),
      ...(s.chatId !== undefined ? { chatId: s.chatId } : {}),
      ...(s.prNumber !== undefined || s.prUrl !== undefined || s.verifyVerdict !== undefined
        ? {
            artifacts: {
              ...(s.prNumber !== undefined ? { prNumber: s.prNumber } : {}),
              ...(s.prUrl !== undefined ? { prUrl: s.prUrl } : {}),
              ...(s.verifyVerdict !== undefined
                ? {
                    verifyResult: {
                      verdict: s.verifyVerdict,
                      tier: 'L2' as const,
                      summary: s.verifyVerdict === 'pass' ? '全部验证通过' : '发现阻塞缺陷',
                      checks: [],
                      findings: [],
                    },
                  }
                : {}),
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

  it.each<
    [
      string,
      MissionLedger,
      { eligible: boolean; reason?: string },
    ]
  >([
    [
      'skipped implementation stage + __verify__ PASS -> eligible (96hb0q55cw7r)',
      makeLedger('completed', [
        { id: 's1', status: 'merged', prNumber: 701 },
        { id: 's2', status: 'skipped' },
        { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'pass' },
      ]),
      { eligible: true },
    ],
    [
      'rerun_verify skipped verify-fix-* + __verify__ PASS -> eligible',
      makeLedger('completed', [
        { id: 's1', status: 'merged' },
        { id: 'verify-fix-1', status: 'skipped' },
        { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'pass' },
      ]),
      { eligible: true },
    ],
    [
      'no-op skipped verify-fix-* (artifacts.noOp=true) + __verify__ PASS -> eligible',
      (() => {
        const l = makeLedger('completed', [
          { id: 's1', status: 'merged', prNumber: 702 },
          { id: 'verify-fix-1', status: 'skipped' },
          { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'pass' },
        ])
        l.stages![1]!.artifacts = { noOp: true, summary: 'zero-diff no-op' }
        return l
      })(),
      { eligible: true },
    ],
    [
      'verificationPolicy.mode === skip -> blocked',
      makeLedger('completed', [{ id: 's1', status: 'merged' }], undefined, {
        verificationPolicy: { mode: 'skip', skipReason: '手动跳过' },
      }),
      { eligible: false, reason: 'verification_skipped' },
    ],
    [
      '__verify__ stage skipped -> blocked',
      makeLedger('completed', [
        { id: 's1', status: 'merged' },
        { id: '__verify__', kind: 'verify', status: 'skipped' },
      ]),
      { eligible: false, reason: 'verify_stage_skipped' },
    ],
    [
      '__verify__ verdict fail -> blocked',
      makeLedger('completed', [
        { id: 's1', status: 'merged' },
        { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'fail' },
      ]),
      { eligible: false, reason: 'verify_not_passed' },
    ],
    [
      'all implementation stages skipped even with verify PASS -> blocked',
      makeLedger('completed', [
        { id: 's1', status: 'skipped' },
        { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'pass' },
      ]),
      { eligible: false, reason: 'all_stages_skipped' },
    ],
    [
      'skipped implementation stage without verify stage -> blocked',
      makeLedger('completed', [
        { id: 's1', status: 'merged' },
        { id: 's2', status: 'skipped' },
      ]),
      { eligible: false, reason: 'has_skipped_stage' },
    ],
  ])('evaluateMissionAutoRecycleEligibility matrix: %s', (_label, ledger, expected) => {
    expect(evaluateMissionAutoRecycleEligibility(ledger)).toEqual(expected)
    expect(isAutoRecyclableMissionLedger(ledger)).toBe(expected.eligible)
  })

  it('cascades archive to ownerPlanChatId on manual archive_task(mission) even without workspace.readonly, but skips abandoned', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = '2026-12-15T10:00:00.000Z'

    // 1. Bot 抢先非强制归档 Mission（复现 1aje8uyndeco / ow7beang7l49，plan 缺少 workspace.readonly）
    const m1 = 'missionman01'
    const p1 = 'planorphan01'
    const l1 = makeLedger(
      'completed',
      [
        { id: 's1', status: 'merged', prNumber: 801 },
        { id: '__verify__', kind: 'verify', status: 'completed', verifyVerdict: 'pass' },
      ],
      nowIso,
      { ownerPlanChatId: p1 },
    )
    await seedChatMeta(root, makeMissionMeta(m1, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, m1, l1)
    await seedChatMeta(
      root,
      makeChildMeta(p1, proj, {
        title: '规划卡无 readonly',
        taskIntent: 'plan',
        recyclePolicy: 'manual',
        managedMissionId: m1,
        workspace: { mode: 'inplace', vcsKind: 'git-remote', rootPath: proj },
      }),
    )

    // 2. 用户 force=true 废弃归档 Mission（archiveReason='abandoned'）：不联动归档 Plan 卡
    const m2 = 'missionabn01'
    const p2 = 'planabn00001'
    const l2 = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso, { ownerPlanChatId: p2 })
    await seedChatMeta(root, makeMissionMeta(m2, proj, { updatedAt: nowIso, archived: true, archiveReason: 'abandoned' }))
    await writeMissionLedger(root, m2, l2)
    await seedChatMeta(root, makeChildMeta(p2, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: m2 }))

    const archived: string[] = []
    const onCascade = vi.fn()
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archived.push(chatId)
          return { ok: true, projectPath: proj }
        },
        onOwnerPlanCascadeArchived: onCascade,
        reconcileIntervalMs: 0,
        now: () => new Date(nowIso),
      },
      60_000,
    )

    recycler.onMissionUpdated(m1, l1)
    expect(recycler.hasPending(m1)).toBe(true)
    await writeChatMeta(root, makeMissionMeta(m1, proj, { updatedAt: nowIso, archived: true, archiveReason: 'completed' }))
    await recycler.onTaskArchived(m1)
    expect(recycler.hasPending(m1)).toBe(false)
    expect(archived).toEqual([p1])
    expect(onCascade).toHaveBeenCalledWith(expect.objectContaining({ missionChatId: m1, planChatId: p1 }))

    await recycler.onTaskArchived(m2)
    expect(archived).toEqual([p1])
    recycler.stop()
  })

  it('cooperatively archives terminal verify child and self-heals stale backlog & orphan ownerPlan via reconcileOnce without waking host', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const staleCompletedAt = '2026-12-15T05:00:00.000Z'
    const nowIso = '2026-12-15T10:00:00.000Z' // 5 hours later (> 30m notify window)

    // Pass 1：存量滞留 Mission（含 skipped 阶段 + __verify__ PASS + 终态未归档 __verify__ 子任务 + ownerPlan）
    const mStale = 'missionstl01'
    const vChild = 'stagever0001'
    const pStale = 'planstale001'
    await seedChatMeta(root, makeMissionMeta(mStale, proj, { updatedAt: staleCompletedAt }))
    await writeMissionLedger(
      root,
      mStale,
      makeLedger(
        'completed',
        [
          { id: 's1', status: 'merged', prNumber: 901 },
          { id: 's2', status: 'skipped' },
          { id: '__verify__', kind: 'verify', status: 'completed', chatId: vChild, verifyVerdict: 'pass' },
        ],
        staleCompletedAt,
        { ownerPlanChatId: pStale, finalSummary: { outcome: 'partial', deliverables: [], completedAt: staleCompletedAt, summary: 'done' } },
      ),
    )
    await seedChatMeta(
      root,
      makeChildMeta(vChild, proj, {
        archived: false,
        recyclePolicy: 'on_stage_done',
        orchestrator: { deviceId: 'local', hostId: 'local', parentTaskId: mStale, boundAt: staleCompletedAt },
      }),
    )
    await seedChatMeta(root, makeChildMeta(pStale, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: mStale }))

    // Pass 2：已归档 Mission 的存量孤儿 ownerPlanChatId
    const mArchived = 'missionarc01'
    const pOrphan = 'planorph0002'
    await seedChatMeta(root, makeMissionMeta(mArchived, proj, { updatedAt: staleCompletedAt, archived: true, archiveReason: 'completed' }))
    await writeMissionLedger(root, mArchived, makeLedger('completed', [{ id: 's1', status: 'merged' }], staleCompletedAt, { ownerPlanChatId: pOrphan }))
    await seedChatMeta(root, makeChildMeta(pOrphan, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: mArchived }))

    const archived: string[] = []
    const onAutoArchived = vi.fn()
    const onCascade = vi.fn()
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archived.push(chatId)
          return { ok: true, projectPath: proj }
        },
        onAutoArchived,
        onOwnerPlanCascadeArchived: onCascade,
        reconcileIntervalMs: 0,
        now: () => new Date(nowIso),
      },
      60_000,
    )

    const result = await recycler.reconcileOnce()
    expect(result).toEqual({ scheduled: 0, recycledMissions: 1, cascadedOwnerPlans: 2 })
    expect(archived).toEqual([vChild, mStale, pStale, pOrphan])
    expect(onAutoArchived).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: mStale, ownerPlanChatId: pStale, ownerPlanArchived: true, shouldNotifyHost: false }),
    )
    expect(onCascade).toHaveBeenCalledWith(expect.objectContaining({ missionChatId: mArchived, planChatId: pOrphan }))
    recycler.stop()
  })

  it('guards ownerPlanChatId with persisted post-completion user messages while ignoring internal system notices', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const completedAt = '2026-12-15T10:00:00.000Z'
    const afterAt = '2026-12-15T10:00:30.000Z'
    const nowIso = '2026-12-15T10:05:00.000Z'

    // 1. 结案后有真实用户消息 -> 重启后新实例 reconcileOnce 依然保留 ownerPlanChatId
    const mUser = 'missionmsg01'
    const pUser = 'planusermsg1'
    await seedChatMeta(root, makeMissionMeta(mUser, proj, { updatedAt: completedAt, archived: true }))
    await writeMissionLedger(root, mUser, makeLedger('completed', [{ id: 's1', status: 'merged' }], completedAt, { ownerPlanChatId: pUser }))
    await seedChatMeta(root, makeChildMeta(pUser, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: mUser }))
    await appendChatEvents(root, pUser, [
      { seq: 1, event: { type: 'message', message: { id: 'u-after', role: 'user', text: '我还要顺便改个字段', at: afterAt } } },
    ])

    // 2. 结案后仅有内部系统消息（mission-notice- / [Starhive Mission）-> 不阻塞自动归档，也不触发 onChatEvent userRetained
    const mSys = 'missionsys01'
    const pSys = 'plansysmsg01'
    const lSys = makeLedger('completed', [{ id: 's1', status: 'merged' }], completedAt, { ownerPlanChatId: pSys })
    await seedChatMeta(root, makeMissionMeta(mSys, proj, { updatedAt: completedAt }))
    await writeMissionLedger(root, mSys, lSys)
    await seedChatMeta(root, makeChildMeta(pSys, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: mSys }))
    await appendChatEvents(root, pSys, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: {
            id: 'sys-1',
            clientMessageId: 'mission-notice-abc',
            role: 'user',
            text: '[Starhive Mission 监护通知] 系统注入',
            at: afterAt,
          },
        },
      },
    ])

    const archived: string[] = []
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async chatId => {
          archived.push(chatId)
          return { ok: true, projectPath: proj }
        },
        reconcileIntervalMs: 0,
        now: () => new Date(nowIso),
      },
      60_000,
    )

    recycler.onMissionUpdated(mSys, lSys)
    recycler.onChatEvent({
      chatId: pSys,
      seq: 2,
      event: {
        type: 'message',
        message: { id: 'sys-2', role: 'user', text: '[Starhive 任务意图热切换：explore → plan]', at: afterAt },
      },
    })
    expect(recycler.hasPending(mSys)).toBe(true)
    recycler.cancel(mSys)

    const res = await recycler.reconcileOnce()
    expect(res).toEqual({ scheduled: 0, recycledMissions: 1, cascadedOwnerPlans: 1 })
    expect(archived).toEqual([mSys, pSys])
    recycler.stop()
  })

  it('Plan A: emits single post-archive report event with no-archive_task hint, and fires fallback notify on grace interruption or block', async () => {
    const root = await makeRoot()
    const proj = '/repo/demo'
    const nowIso = new Date().toISOString()

    // 1. 正常收口后通过 wireBroker 推送唯一 1 次带 autoArchived=true 与无需调 archive_task 的汇报事件
    const mOk = 'missionplna1'
    const pOk = 'planplna0001'
    await seedChatMeta(root, makeMissionMeta(mOk, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, mOk, makeLedger('completed', [{ id: 's1', status: 'merged', prNumber: 950 }], nowIso, { ownerPlanChatId: pOk }))
    await seedChatMeta(root, makeChildMeta(pOk, proj, { taskIntent: 'plan', recyclePolicy: 'manual', managedMissionId: mOk }))

    const archivedIds: string[] = []
    const controlEvents: Array<{ source: string; summary: string; autoArchived?: boolean; chatId?: string }> = []
    const fakeHost = {
      recordAutoArchivedTask: vi.fn(async () => undefined),
      publishControlEvent: vi.fn((ev: { source: string; summary: string; autoArchived?: boolean; chatId?: string }) => {
        controlEvents.push(ev)
      }),
      getTaskBridge: () => null,
      triggers: undefined,
    }
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archivedIds.push(String(body.chatId))
          return { archived: true }
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }
    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => fakeHost as never,
      getBotManager: () => null,
      autoRecycleGraceMs: 15,
      logger: silentLogger,
    })
    try {
      await runner.start()
      await waitUntil(() => controlEvents.length >= 1)
      expect(archivedIds).toEqual([mOk, pOk])
      expect(controlEvents).toHaveLength(1)
      expect(controlEvents[0]).toMatchObject({
        source: 'trigger.fired',
        chatId: mOk,
        autoArchived: true,
      })
      expect(controlEvents[0]!.summary).toContain('无需再次调用 archive_task')
    } finally {
      runner.stop()
    }

    // 2. 宽限期插话 & 归档阻断触发 onAutoRecycleFallbackNotify 回落补发，绝不漏报
    const mInterrupt = 'missionfb001'
    const mBlocked = 'missionfb002'
    const lInt = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso)
    const lBlk = makeLedger('completed', [{ id: 's1', status: 'merged' }], nowIso)
    await seedChatMeta(root, makeMissionMeta(mInterrupt, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, mInterrupt, lInt)
    await seedChatMeta(root, makeMissionMeta(mBlocked, proj, { updatedAt: nowIso }))
    await writeMissionLedger(root, mBlocked, lBlk)

    const fallbacks: Array<{ missionChatId: string; reason: string }> = []
    const recycler = new MissionAutoRecycler(
      {
        brokerRoot: root,
        archiveMissionTask: async () => ({ ok: false, reason: 'dirty_worktree' }),
        onAutoRecycleFallbackNotify: info => {
          fallbacks.push({ missionChatId: info.missionChatId, reason: info.reason })
        },
        reconcileIntervalMs: 0,
        now: () => new Date(nowIso),
      },
      60_000,
    )
    recycler.onMissionUpdated(mInterrupt, lInt)
    expect(recycler.onUserMessage(mInterrupt)).toBe(true)
    await waitUntil(() => fallbacks.some(f => f.missionChatId === mInterrupt))
    expect(fallbacks.find(f => f.missionChatId === mInterrupt)?.reason).toContain('宽限期内收到用户新消息')

    const blkRes = await recycler.tryRecycle(mBlocked)
    expect(blkRes).toEqual({ archived: false, reason: 'dirty_worktree' })
    expect(fallbacks.find(f => f.missionChatId === mBlocked)?.reason).toBe('dirty_worktree')
    recycler.stop()
  })
})
