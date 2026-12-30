import { describe, expect, it } from 'vitest'

import {
  STARHIVE_BOT_ID,
  TELEMETRY_DOMAINS,
  botDefinitionSchema,
  botRegistryRecordSchema,
  botUpsertInputSchema,
  createGenesisStarhiveBot,
  filterBotOwnedSubtasks,
  flowPreflightTargetSchema,
  hostAgentRemoteTaskCreateBodySchema,
  isDelegatedTaskForBot,
  isSubtaskOrchestrator,
  isTaskOwnedByBot,
  listActiveScenarioBotIdsFromBots,
  shouldTaskWakeBot,
  summarizeBotBoardCounts,
  taskOrchestratorRefSchema,
  telemetryDomainSchema,
  type HostAgentStateBoard,
} from './index.js'

describe('bot domain schemas', () => {
  it('creates valid genesis starhive bot, strips legacy scope, and rejects legacy host kind', () => {
    const genesis = createGenesisStarhiveBot('dev-root', 1000)
    expect(botDefinitionSchema.parse(genesis)).toMatchObject({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      hostDeviceId: 'dev-root',
      pinned: true,
    })

    // 3 天过渡窗口：存量快照中的 scope 字段被静默剥离
    const parsedLegacy = botDefinitionSchema.parse({
      ...genesis,
      scope: { mode: 'cluster', enforceScope: true },
    })
    expect('scope' in parsedLegacy).toBe(false)

    expect(botRegistryRecordSchema.parse({ version: 1, bots: { [genesis.id]: genesis } }).version).toBe(1)
    expect(
      botUpsertInputSchema.safeParse({
        name: 'Legacy Host',
        kind: 'host',
        hostDeviceId: 'dev-wsl',
      }).success,
    ).toBe(false)

    expect(TELEMETRY_DOMAINS).toEqual(['platform_engine', 'infra_ops', 'project_domain'])
    expect(telemetryDomainSchema.parse('platform_engine')).toBe('platform_engine')
    expect(telemetryDomainSchema.safeParse('invalid_domain').success).toBe(false)
    expect(
      botUpsertInputSchema.parse({
        name: 'Platform Dev',
        hostDeviceId: 'dev-root',
        telemetrySubscriptions: ['platform_engine', 'infra_ops'],
      }).telemetrySubscriptions,
    ).toEqual(['platform_engine', 'infra_ops'])
    expect(
      botUpsertInputSchema.safeParse({
        name: 'Too Many',
        hostDeviceId: 'dev-root',
        telemetrySubscriptions: Array.from({ length: 9 }, () => 'platform_engine'),
      }).success,
    ).toBe(false)

    // Flow preflight target 严格校验现行枚举值
    expect(flowPreflightTargetSchema.parse('all_devices')).toBe('all_devices')
    expect(flowPreflightTargetSchema.parse('any_device')).toBe('any_device')
    expect(flowPreflightTargetSchema.safeParse('all_scoped_devices').success).toBe(false)
    expect(flowPreflightTargetSchema.safeParse('any_scoped_device').success).toBe(false)
    expect(flowPreflightTargetSchema.parse({ deviceId: 'dev-1' })).toEqual({ deviceId: 'dev-1' })
  })

  it('preserves backward-compatible orchestrator/remote schemas', () => {
    const orch = taskOrchestratorRefSchema.parse({
      deviceId: 'ivo-wsl',
      hostId: 'bot:scn_proxy',
      botId: 'bot:scn_proxy',
      botName: 'Proxy Ops',
      flowRunId: 'run-1',
      boundAt: '2026-12-09T08:00:00.000Z',
    })
    expect(orch.botId).toBe('bot:scn_proxy')

    const remoteBody = hostAgentRemoteTaskCreateBodySchema.parse({
      projectPath: '/srv/proxy-sync',
      title: 'Check cert',
      prompt: 'check tls expiry',
      callerBotId: 'bot:scn_proxy',
      callerBotName: 'Proxy Ops',
    })
    expect(remoteBody.callerBotId).toBe('bot:scn_proxy')
  })

  it.each([
    { label: 'starhive excludes active scenario bot task', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: 'bot:scn_dev', expected: false },
    { label: 'starhive adopts legacy task without ownerBotId', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: undefined, expected: true },
    { label: 'starhive adopts legacy bot:host:* task', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: 'bot:host:d1', expected: true },
    { label: 'starhive adopts archived scenario bot task', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: 'bot:scn_old', expected: true },
    { label: 'scenario matches only exact ownerBotId', botId: 'bot:scn_dev', botKind: 'scenario' as const, ownerBotId: 'bot:scn_dev', expected: true },
    { label: 'scenario excludes legacy bot:host:* task', botId: 'bot:scn_dev', botKind: 'scenario' as const, ownerBotId: 'bot:host:d1', expected: false },
  ])('isTaskOwnedByBot shared ownership: $label', ({ botId, botKind, ownerBotId, expected }) => {
    const activeScenarios = () => new Set(['bot:scn_dev'])
    const orch = ownerBotId !== undefined
      ? { deviceId: 'd1', hostId: ownerBotId, botId: ownerBotId, boundAt: '2026-12-10T00:00:00.000Z' }
      : undefined
    expect(isTaskOwnedByBot(orch, { botId, botKind, listActiveScenarioBotIds: activeScenarios })).toBe(expected)
  })

  it('aligns filterBotOwnedSubtasks and summarizeBotBoardCounts across starhive and scenario bots', () => {
    const bots = [
      { id: STARHIVE_BOT_ID, kind: 'starhive' as const },
      { id: 'bot:scn_dev', kind: 'scenario' as const },
      { id: 'bot:scn_old', kind: 'scenario' as const, archived: true },
    ]
    const activeIds = () => listActiveScenarioBotIdsFromBots(bots)
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-10T09:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 't-scn-1', title: '巡检任务 1', engine: 'codex', projectPath: '/srv/starhive', turnState: 'running',
          updatedAt: '2026-12-10T09:00:00.000Z',
          orchestrator: { deviceId: 'd1', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-12-10T08:00:00.000Z' },
        },
        {
          chatId: 't-scn-2', title: '巡检任务 2', engine: 'codex', projectPath: '/srv/starhive', turnState: 'idle',
          updatedAt: '2026-12-10T09:00:00.000Z',
          orchestrator: { deviceId: 'd1', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-12-10T08:00:00.000Z' },
        },
      ],
      pendingDecisions: [
        { kind: 'approval', chatId: 't-scn-1', projectPath: '/srv/starhive', taskTitle: '巡检任务 1', requestId: 'r1', summary: '审批', createdAt: '2026-12-10T09:00:00.000Z' },
      ],
      pendingTaskConfirmations: [
        { id: 'c1', taskRef: { chatId: 't-scn-1', title: '巡检任务 1', projectPath: '/srv/starhive' }, category: 'decision_needed', state: 'pending', summary: '重复项', createdAt: '2026-12-10T09:00:00.000Z', updatedAt: '2026-12-10T09:00:00.000Z' },
        { id: 'c2', taskRef: { chatId: 't-scn-2', title: '巡检任务 2', projectPath: '/srv/starhive' }, category: 'review_result', state: 'pending', summary: '待确认', createdAt: '2026-12-10T09:00:00.000Z', updatedAt: '2026-12-10T09:00:00.000Z' },
      ],
      enabledCronsCount: 0,
    }

    const starhiveSlice = filterBotOwnedSubtasks(board, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds })
    expect(starhiveSlice.tasks).toEqual([])
    expect(summarizeBotBoardCounts(starhiveSlice)).toEqual({
      activeTasksCount: 0, runningTasksCount: 0, pendingDecisionsCount: 0, unconfirmedTasksCount: 0,
    })

    const devSlice = filterBotOwnedSubtasks(board, { botId: 'bot:scn_dev', botKind: 'scenario', listActiveScenarioBotIds: activeIds })
    expect(devSlice.tasks.map(t => t.chatId)).toEqual(['t-scn-1', 't-scn-2'])
    expect(summarizeBotBoardCounts(devSlice)).toEqual({
      activeTasksCount: 2, runningTasksCount: 1, pendingDecisionsCount: 1, unconfirmedTasksCount: 1,
    })
  })

  it('excludes standalone botless missions from starhive/host bots and deduplicates stage children in counts', () => {
    const activeIds = () => new Set(['bot:scn_dev'])
    const standaloneMissionOrch = {
      deviceId: 'd1',
      hostId: 'mission:m-free',
      boundAt: '2026-12-10T08:00:00.000Z',
    }
    const standaloneStageOrch = {
      deviceId: 'd1',
      hostId: 'mission:m-free',
      parentTaskId: 'm-free',
      milestoneId: 's1',
      boundAt: '2026-12-10T08:01:00.000Z',
    }
    expect(
      isTaskOwnedByBot(standaloneMissionOrch, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds }),
    ).toBe(false)
    expect(
      isTaskOwnedByBot(standaloneStageOrch, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds }),
    ).toBe(false)

    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-10T09:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 'm-dev',
          title: '多阶段发布',
          engine: 'agy',
          projectPath: '/srv/starhive',
          turnState: 'idle',
          taskKind: 'orchestrator',
          missionProgress: {
            phase: 'running',
            doneMilestones: 0,
            totalMilestones: 0,
            activeChildCount: 1,
            autoAdvanceEnabled: true,
            doneStages: 0,
            totalStages: 2,
            runningStages: 1,
          },
          orchestrator: { deviceId: 'd1', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-12-10T08:00:00.000Z' },
          updatedAt: '2026-12-10T09:00:00.000Z',
        },
        {
          chatId: 's-dev-1',
          title: '阶段 1',
          engine: 'agy',
          projectPath: '/srv/starhive',
          turnState: 'running',
          orchestrator: {
            deviceId: 'd1',
            hostId: 'bot:scn_dev',
            botId: 'bot:scn_dev',
            parentTaskId: 'm-dev',
            parentTaskTitle: '多阶段发布',
            milestoneId: 's1',
            boundAt: '2026-12-10T08:01:00.000Z',
          },
          updatedAt: '2026-12-10T09:00:00.000Z',
        },
      ],
      pendingDecisions: [
        {
          kind: 'approval',
          chatId: 's-dev-1',
          projectPath: '/srv/starhive',
          taskTitle: '阶段 1',
          parentTaskId: 'm-dev',
          parentTaskTitle: '多阶段发布',
          requestId: 'req-1',
          summary: '审批',
          createdAt: '2026-12-10T09:00:00.000Z',
        },
      ],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }

    const starhiveSlice = filterBotOwnedSubtasks(board, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds })
    expect(starhiveSlice.tasks).toEqual([])
    const devSlice = filterBotOwnedSubtasks(board, { botId: 'bot:scn_dev', botKind: 'scenario', listActiveScenarioBotIds: activeIds })
    expect(devSlice.tasks.map(t => t.chatId)).toEqual(['m-dev', 's-dev-1'])
    expect(summarizeBotBoardCounts(devSlice)).toEqual({
      activeTasksCount: 1,
      runningTasksCount: 1,
      pendingDecisionsCount: 1,
      unconfirmedTasksCount: 0,
    })
  })

  it('excludes delegatedFromBotId from delegator ownership, isolates subtasks, and gates shouldTaskWakeBot for manual tasks', () => {
    const activeIds = () => new Set(['bot:scn_ops', 'bot:scn_infra'])
    const delegatedOrch = {
      deviceId: 'ivo-win',
      hostId: 'bot:scn_ops',
      botId: 'bot:scn_ops',
      botName: 'ivo-win Ops',
      delegatedFromBotId: STARHIVE_BOT_ID,
      delegatedFromBotName: 'Starhive',
      delegatedFromDeviceId: 'dev-root',
      delegationId: 'dlg_abc123',
      boundAt: '2026-12-16T00:00:00.000Z',
    }
    // 委托任务仅归属执行方，不再混入委托方或 bot:starhive
    expect(isTaskOwnedByBot(delegatedOrch, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds })).toBe(false)
    expect(isTaskOwnedByBot(delegatedOrch, { botId: 'bot:scn_infra', botKind: 'scenario' })).toBe(false)
    expect(isTaskOwnedByBot(delegatedOrch, { botId: 'bot:scn_ops', botKind: 'scenario' })).toBe(true)
    expect(isDelegatedTaskForBot(delegatedOrch, STARHIVE_BOT_ID)).toBe(true)
    expect(isDelegatedTaskForBot(delegatedOrch, 'bot:scn_ops')).toBe(false)

    // 跨项目 Subtask 隔离标识永不归属或唤醒任何 Bot
    const subtaskOrch = { deviceId: 'dev-root', hostId: 'subtask:parent-1', boundAt: '2026-12-29T00:00:00.000Z' }
    expect(isSubtaskOrchestrator(subtaskOrch)).toBe(true)
    expect(isTaskOwnedByBot(subtaskOrch, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds })).toBe(false)
    expect(isTaskOwnedByBot(undefined, { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: activeIds }, { isSubtask: true })).toBe(false)

    // shouldTaskWakeBot：无主手动任务不唤醒 bot:starhive；仅显式归属 bot:starhive 与已归档 Scenario Bot 允许唤醒
    const starhiveFilter = { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, listActiveScenarioBotIds: activeIds }
    expect(shouldTaskWakeBot(undefined, starhiveFilter)).toBe(false)
    expect(shouldTaskWakeBot({ deviceId: 'd1', hostId: 'device:self', boundAt: '2026-12-29T00:00:00.000Z' }, starhiveFilter)).toBe(false)
    expect(shouldTaskWakeBot(subtaskOrch, starhiveFilter)).toBe(false)
    expect(shouldTaskWakeBot(delegatedOrch, starhiveFilter)).toBe(false)
    expect(shouldTaskWakeBot({ deviceId: 'd1', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, boundAt: '2026-12-29T00:00:00.000Z' }, starhiveFilter)).toBe(true)
    expect(shouldTaskWakeBot({ deviceId: 'd1', hostId: 'bot:scn_archived', botId: 'bot:scn_archived', boundAt: '2026-12-29T00:00:00.000Z' }, starhiveFilter)).toBe(true)
    expect(shouldTaskWakeBot(delegatedOrch, { botId: 'bot:scn_ops', botKind: 'scenario' })).toBe(true)

    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-16T01:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 't-delegated-1',
          title: '跨 Bot 委托任务',
          engine: 'codex',
          projectPath: '/srv/infra',
          turnState: 'running',
          orchestrator: delegatedOrch,
          updatedAt: '2026-12-16T01:00:00.000Z',
        },
      ],
      pendingDecisions: [],
      pendingTaskConfirmations: [
        {
          id: 'conf:rem-err-1',
          taskRef: { chatId: 'rem-err-1', title: 'Windows 巡检', projectPath: 'C:\\state\\device-workspace', deviceId: 'ivo-win', deviceHostname: 'ivo-win' },
          category: 'ci_or_error',
          severity: 'high',
          state: 'pending',
          retainAfterArchive: true,
          summary: '远端任务 [ivo-win]「Windows 巡检」异常终止并已归档',
          createdAt: '2026-12-16T01:00:00.000Z',
          updatedAt: '2026-12-16T01:00:00.000Z',
        },
      ],
      enabledCronsCount: 0,
    }
    const starhiveSlice = filterBotOwnedSubtasks(board, starhiveFilter)
    expect(starhiveSlice.tasks).toEqual([])
    expect(starhiveSlice.confirmations).toHaveLength(1)
    expect(starhiveSlice.confirmations[0]?.taskRef.chatId).toBe('rem-err-1')
    const opsSlice = filterBotOwnedSubtasks(board, { botId: 'bot:scn_ops', botKind: 'scenario' })
    expect(opsSlice.tasks.map(t => t.chatId)).toEqual(['t-delegated-1'])
  })

  it('merges bound Plan↔Mission pairs into 1 top-level active/running task in summarizeBotBoardCounts', () => {
    const orch = { deviceId: 'd1', hostId: 'bot:scn_trade', botId: 'bot:scn_trade', boundAt: '2026-12-30T08:00:00.000Z' }
    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-30T09:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 'plan-1',
          title: '9 阶段联合编排方案',
          engine: 'agy',
          projectPath: '/srv/glu',
          turnState: 'idle',
          taskIntent: 'plan',
          managedMissionId: 'mission-1',
          orchestrator: orch,
          updatedAt: '2026-12-30T09:00:00.000Z',
        },
        {
          chatId: 'mission-1',
          title: '9 阶段联合编排 Mission',
          engine: 'agy',
          projectPath: '/srv/glu',
          turnState: 'idle',
          taskKind: 'orchestrator',
          ownerPlanChatId: 'plan-1',
          missionProgress: {
            phase: 'running',
            doneMilestones: 0,
            totalMilestones: 0,
            activeChildCount: 1,
            autoAdvanceEnabled: true,
            doneStages: 3,
            totalStages: 9,
            runningStages: 1,
          },
          orchestrator: orch,
          updatedAt: '2026-12-30T09:00:00.000Z',
        },
        {
          chatId: 'stage-4',
          title: '阶段 4',
          engine: 'agy',
          projectPath: '/srv/glu',
          turnState: 'running',
          orchestrator: { ...orch, parentTaskId: 'mission-1', milestoneId: 'stage4' },
          updatedAt: '2026-12-30T09:00:00.000Z',
        },
        {
          chatId: 'plan-2',
          title: '6 阶段盘后修复方案',
          engine: 'agy',
          projectPath: '/srv/glu',
          turnState: 'idle',
          taskIntent: 'plan',
          managedMissionId: 'mission-2',
          orchestrator: orch,
          updatedAt: '2026-12-30T09:00:00.000Z',
        },
        {
          chatId: 'mission-2',
          title: '6 阶段盘后修复 Mission',
          engine: 'agy',
          projectPath: '/srv/glu',
          turnState: 'idle',
          taskKind: 'orchestrator',
          ownerPlanChatId: 'plan-2',
          missionProgress: {
            phase: 'waiting_trigger',
            doneMilestones: 0,
            totalMilestones: 0,
            activeChildCount: 0,
            waitingReason: '等待 15:30 盘后时间门禁',
            autoAdvanceEnabled: true,
            doneStages: 0,
            totalStages: 6,
            runningStages: 1,
          },
          orchestrator: orch,
          updatedAt: '2026-12-30T09:00:00.000Z',
        },
      ],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }
    const slice = filterBotOwnedSubtasks(board, { botId: 'bot:scn_trade', botKind: 'scenario' })
    expect(summarizeBotBoardCounts(slice)).toEqual({
      activeTasksCount: 2,
      runningTasksCount: 2,
      pendingDecisionsCount: 0,
      unconfirmedTasksCount: 0,
    })
  })
})
