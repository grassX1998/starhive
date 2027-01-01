import { describe, expect, it } from 'vitest'

import {
  chatSummarySchema,
  foldPlanMissionTasks,
  resolveDefaultPlanMissionFace,
  scopedTaskKey,
  summarizeBotBoardCounts,
  taskArchiveBodySchema,
  taskArchiveResponseSchema,
  taskMergeGateBlockSchema,
  uiTaskArchiveBodySchema,
  type ChatSummary,
  type HostAgentTaskDigest,
  type MissionPhase,
  type MissionProgress,
} from './index.js'

const BASE_TIME = '2026-12-30T09:00:00.000Z'

function makeProgress(
  phase: MissionPhase,
  overrides: Partial<MissionProgress> = {},
): MissionProgress {
  return {
    phase,
    doneMilestones: 0,
    totalMilestones: 0,
    activeChildCount: 0,
    autoAdvanceEnabled: true,
    doneStages: 0,
    totalStages: 3,
    ...overrides,
  }
}

function makeDigest(
  chatId: string,
  overrides: Partial<HostAgentTaskDigest> = {},
): HostAgentTaskDigest {
  return {
    chatId,
    title: chatId,
    engine: 'agy',
    projectPath: '/srv/project-a',
    turnState: 'idle',
    updatedAt: BASE_TIME,
    ...overrides,
  }
}

function makeSummary(chatId: string, overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId,
    engine: 'agy',
    cwd: '/srv/project-a',
    projectPath: '/srv/project-a',
    mode: 'bypassPermissions',
    kind: 'task',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    lastSeq: 1,
    ...overrides,
  }
}

describe('protocol schemas: ownerPlanChatId & task.archive extensions', () => {
  it('accepts optional ownerPlanChatId on ChatSummary and rejects invalid chatId format', () => {
    const valid = chatSummarySchema.parse(
      makeSummary('mission00001', {
        taskKind: 'orchestrator',
        ownerPlanChatId: 'plan00000001',
      }),
    )
    expect(valid.ownerPlanChatId).toBe('plan00000001')

    expect(() =>
      chatSummarySchema.parse(
        makeSummary('mission00001', {
          taskKind: 'orchestrator',
          ownerPlanChatId: 'INVALID_UPPER' as unknown as string,
        }),
      ),
    ).toThrow()
  })

  it('validates archiveOwnerPlan, archivedOwnerPlanChatId and active_mission merge gate block', () => {
    const req = taskArchiveBodySchema.parse({
      chatId: 'mission00001',
      archiveOwnerPlan: true,
    })
    expect(req.archiveOwnerPlan).toBe(true)

    const uiReq = uiTaskArchiveBodySchema.parse({
      deviceId: 'dev-1',
      chatId: 'mission00001',
      archiveOwnerPlan: false,
    })
    expect(uiReq.archiveOwnerPlan).toBe(false)

    const res = taskArchiveResponseSchema.parse({
      archived: true,
      reason: 'completed',
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
      archivedOwnerPlanChatId: 'plan00000001',
    })
    expect(res.archived && res.archivedOwnerPlanChatId).toBe('plan00000001')

    const blocked = taskMergeGateBlockSchema.parse({
      reason: 'active_mission',
      missionChatId: 'mission00001',
      missionPhase: 'running',
      message: '托管 Mission 仍在运行',
    })
    expect(blocked.reason).toBe('active_mission')
  })
})

describe('resolveDefaultPlanMissionFace', () => {
  it.each<{
    name: string
    input: Parameters<typeof resolveDefaultPlanMissionFace>[0]
    expected: 'plan' | 'mission'
  }>([
    {
      name: 'planBlocked takes priority over running mission',
      input: { planBlocked: true, missionPhase: 'running' },
      expected: 'plan',
    },
    {
      name: 'planPendingApprovals > 0 takes priority over failed mission',
      input: { planPendingApprovals: 2, missionPhase: 'paused', failedStages: 1 },
      expected: 'plan',
    },
    {
      name: 'planning draft phase lands on plan',
      input: { missionPhase: 'planning' },
      expected: 'plan',
    },
    {
      name: 'running phase lands on mission',
      input: { missionPhase: 'running' },
      expected: 'mission',
    },
    {
      name: 'waiting_trigger phase lands on mission',
      input: { missionPhase: 'waiting_trigger' },
      expected: 'mission',
    },
    {
      name: 'paused phase lands on mission',
      input: { missionPhase: 'paused' },
      expected: 'mission',
    },
    {
      name: 'waiting_decision phase lands on mission',
      input: { missionPhase: 'waiting_decision' },
      expected: 'mission',
    },
    {
      name: 'completed phase lands on mission',
      input: { missionPhase: 'completed' },
      expected: 'mission',
    },
    {
      name: 'failedStages > 0 lands on mission even if phase omitted',
      input: { failedStages: 1 },
      expected: 'mission',
    },
    {
      name: 'cancelled phase falls back to plan',
      input: { missionPhase: 'cancelled' },
      expected: 'plan',
    },
    {
      name: 'empty input falls back to plan',
      input: {},
      expected: 'plan',
    },
  ])('$name -> $expected', ({ input, expected }) => {
    expect(resolveDefaultPlanMissionFace(input)).toBe(expected)
  })
})

describe('foldPlanMissionTasks', () => {
  it('supports bidirectional matching, cross-project pairing, child folding and status aggregation on HostAgentTaskDigest', () => {
    const planForward = makeDigest('plan00000001', {
      projectPath: '/srv/workspace-plan',
      taskIntent: 'plan',
      managedMissionId: 'mission00001',
      updatedAt: '2026-12-30T09:00:00.000Z',
    })
    const missionForward = makeDigest('mission00001', {
      projectPath: '/srv/repo-code',
      taskKind: 'orchestrator',
      missionProgress: makeProgress('running', { doneStages: 1, totalStages: 3, runningStages: 1 }),
      updatedAt: '2026-12-30T09:05:00.000Z',
    })
    const childBlocked = makeDigest('stage0000001', {
      projectPath: '/srv/repo-code',
      turnState: 'running',
      blockedKind: 'approval',
      blockedSummary: '等待审批执行部署',
      orchestrator: {
        deviceId: 'dev-a',
        hostId: 'bot:starhive',
        parentTaskId: 'mission00001',
        milestoneId: 's2',
        boundAt: BASE_TIME,
      },
      updatedAt: '2026-12-30T09:08:00.000Z',
    })
    // 反向匹配：仅 mission 携带 ownerPlanChatId，plan 无 managedMissionId
    const planReverse = makeDigest('plan00000002', {
      taskIntent: 'plan',
      blockedKind: 'question',
      blockedSummary: '确认方案细节',
    })
    const missionReverse = makeDigest('mission00002', {
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan00000002',
      missionProgress: makeProgress('running', { runningStages: 1 }),
    })
    const standalone = makeDigest('task00000009', { turnState: 'running' })

    const folded = foldPlanMissionTasks([
      planForward,
      missionForward,
      childBlocked,
      planReverse,
      missionReverse,
      standalone,
    ])

    expect(folded.items).toHaveLength(3)
    expect(folded.mergedMissionIds.has('mission00001')).toBe(true)
    expect(folded.mergedMissionIds.has('mission00002')).toBe(true)
    expect(folded.foldedChildIds.has('stage0000001')).toBe(true)

    const [first, second, third] = folded.items
    expect(first?.kind).toBe('composite')
    expect(first?.plan?.chatId).toBe('plan00000001')
    expect(first?.mission?.chatId).toBe('mission00001')
    expect(first?.children.map(c => c.chatId)).toEqual(['stage0000001'])
    expect(first?.isRunning).toBe(true)
    expect(first?.isBlocked).toBe(true)
    expect(first?.blockedKind).toBe('approval')
    expect(first?.blockedTask?.chatId).toBe('stage0000001')
    expect(first?.pendingApprovalsCount).toBe(1)
    expect(first?.updatedAt).toBe('2026-12-30T09:08:00.000Z')
    expect(first?.defaultFace).toBe('mission')

    // Plan 自身阻塞时抑制运行态，且默认落面为 plan
    expect(second?.kind).toBe('composite')
    expect(second?.missionChatId).toBe('mission00002')
    expect(second?.isRunning).toBe(false)
    expect(second?.isBlocked).toBe(true)
    expect(second?.blockedKind).toBe('question')
    expect(second?.defaultFace).toBe('plan')

    expect(third?.kind).toBe('task')
    expect(third?.isRunning).toBe(true)

    // botTaskOwnership.summarizeBotBoardCounts 复用同一折叠器
    expect(
      summarizeBotBoardCounts({
        tasks: [planForward, missionForward, childBlocked, planReverse, missionReverse, standalone],
        decisions: [],
        confirmations: [],
      }),
    ).toEqual({
      activeTasksCount: 3,
      runningTasksCount: 2,
      pendingDecisionsCount: 0,
      unconfirmedTasksCount: 0,
    })
  })

  it('supports ChatSummary input with ownerPlanChatId, pendingApprovals rollup, skipArchived and cross-device indexing', () => {
    const devAPlan = makeSummary('plan0000000a', {
      taskIntent: 'plan',
      managedMissionId: 'miss0000000a',
      pendingApprovals: 1,
    })
    const devAMission = makeSummary('miss0000000a', {
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan0000000a',
      missionProgress: makeProgress('paused', { pausedStages: 1 }),
    })
    const devAChild = makeSummary('stga00000001', {
      missionId: 'miss0000000a',
      pendingApprovals: 2,
      turnState: 'running',
    })
    const devBPlan = makeSummary('plan0000000a', {
      taskIntent: 'plan',
    })
    const devBMission = makeSummary('miss0000000b', {
      taskKind: 'orchestrator',
      ownerPlanChatId: 'plan0000000a',
      missionProgress: makeProgress('waiting_trigger', { runningStages: 1 }),
    })
    const archivedTask = makeSummary('arch00000001', { archived: true })

    type TaggedSummary = ChatSummary & { deviceId: string }
    const input: TaggedSummary[] = [
      { ...devAPlan, deviceId: 'dev-a' },
      { ...devAMission, deviceId: 'dev-a' },
      { ...devAChild, deviceId: 'dev-a' },
      { ...devBPlan, deviceId: 'dev-b' },
      { ...devBMission, deviceId: 'dev-b' },
      { ...archivedTask, deviceId: 'dev-a' },
    ]

    const folded = foldPlanMissionTasks(input, {
      getDeviceId: t => t.deviceId,
      skipArchived: true,
    })

    // dev-a 与 dev-b 即使 plan chatId 同名，按 deviceId 独立配对不串台
    expect(folded.items).toHaveLength(2)
    expect(folded.boundMissionByPlanId.get(scopedTaskKey('dev-a', 'plan0000000a'))?.chatId).toBe(
      'miss0000000a',
    )
    expect(folded.boundMissionByPlanId.get(scopedTaskKey('dev-b', 'plan0000000a'))?.chatId).toBe(
      'miss0000000b',
    )

    const [itemA, itemB] = folded.items
    expect(itemA?.deviceId).toBe('dev-a')
    expect(itemA?.children.map(c => c.chatId)).toEqual(['stga00000001'])
    expect(itemA?.pendingApprovalsCount).toBe(3)
    expect(itemA?.isRunning).toBe(false) // paused 态抑制运行
    expect(itemA?.defaultFace).toBe('plan') // planPendingApprovals = 1

    expect(itemB?.deviceId).toBe('dev-b')
    expect(itemB?.missionChatId).toBe('miss0000000b')
    expect(itemB?.isRunning).toBe(true) // waiting_trigger 运行中
    expect(itemB?.defaultFace).toBe('mission')
  })
})
