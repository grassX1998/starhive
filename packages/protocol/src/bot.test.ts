import { describe, expect, it } from 'vitest'

import {
  BOT_LATERAL_ALLOWED_OPS,
  STARHIVE_BOT_ID,
  TELEMETRY_DOMAINS,
  botDefinitionSchema,
  botRegistryRecordSchema,
  botUpsertInputSchema,
  createBuiltinHostBot,
  createGenesisStarhiveBot,
  filterBotOwnedSubtasks,
  hostAgentRemoteTaskCreateBodySchema,
  hostBotIdForDevice,
  isBotScopeEnforced,
  isDelegatedTaskForBot,
  isTargetAllowedForBot,
  isTargetInBotScope,
  isTaskOwnedByBot,
  listActiveScenarioBotIdsFromBots,
  parseHostBotDeviceId,
  summarizeBotBoardCounts,
  taskOrchestratorRefSchema,
  telemetryDomainSchema,
  type BotDefinition,
  type BotTagsRecord,
  type HostAgentStateBoard,
} from './index.js'

describe('bot domain schemas and scope matching', () => {
  it('creates valid genesis starhive bot and builtin host bot', () => {
    const genesis = createGenesisStarhiveBot('dev-root', 1000)
    expect(botDefinitionSchema.parse(genesis)).toMatchObject({
      id: STARHIVE_BOT_ID,
      kind: 'starhive',
      hostDeviceId: 'dev-root',
      scope: { mode: 'cluster' },
      pinned: true,
    })

    const hostBot = createBuiltinHostBot('dev-wsl', 'ivo-wsl', 2000)
    expect(hostBot.id).toBe(hostBotIdForDevice('dev-wsl'))
    expect(parseHostBotDeviceId(hostBot.id)).toBe('dev-wsl')
    expect(parseHostBotDeviceId(STARHIVE_BOT_ID)).toBeNull()
    expect(botRegistryRecordSchema.parse({ version: 1, bots: { [genesis.id]: genesis, [hostBot.id]: hostBot } }).version).toBe(1)

    expect(TELEMETRY_DOMAINS).toEqual(['platform_engine', 'infra_ops', 'project_domain'])
    expect(telemetryDomainSchema.parse('platform_engine')).toBe('platform_engine')
    expect(telemetryDomainSchema.safeParse('invalid_domain').success).toBe(false)
    expect(
      botUpsertInputSchema.parse({
        name: 'Platform Dev',
        scope: { mode: 'scoped', tags: ['starhive'] },
        hostDeviceId: 'dev-root',
        telemetrySubscriptions: ['platform_engine', 'infra_ops'],
      }).telemetrySubscriptions,
    ).toEqual(['platform_engine', 'infra_ops'])
    expect(
      botUpsertInputSchema.safeParse({
        name: 'Too Many',
        scope: { mode: 'cluster' },
        hostDeviceId: 'dev-root',
        telemetrySubscriptions: Array.from({ length: 9 }, () => 'platform_engine'),
      }).success,
    ).toBe(false)
  })

  const scopedBot: BotDefinition = {
    id: 'bot:scn_proxy',
    kind: 'scenario',
    name: 'Proxy Ops',
    description: '代理运维场景',
    personaPrompt: '',
    hostDeviceId: 'ivo-wsl',
    scope: {
      mode: 'scoped',
      deviceIds: ['hk-gw'],
      projects: [{ deviceId: 'nas', projectPath: '/srv/proxy-sync/' }],
      tags: ['domain:proxy'],
      excludeProjects: [{ deviceId: 'hk-gw', projectPath: '/etc/secret-vault' }],
    },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1,
    updatedAt: 1,
  }

  const tags: BotTagsRecord = {
    version: 1,
    deviceTags: { 'jp-gw': ['domain:proxy', 'env:prod'] },
    projectTags: { 'nas:/srv/caddy': ['domain:proxy'] },
  }

  it.each([
    { name: 'explicit deviceId match', target: { deviceId: 'hk-gw', projectPath: '/srv/sing-box' }, expected: true },
    { name: 'excluded project overrides deviceId', target: { deviceId: 'hk-gw', projectPath: '/etc/secret-vault/' }, expected: false },
    { name: 'excluded project blocks dot segment bypass', target: { deviceId: 'hk-gw', projectPath: '/etc/secret-vault/.' }, expected: false },
    { name: 'excluded project blocks parent traversal bypass', target: { deviceId: 'hk-gw', projectPath: '/etc/public/../secret-vault' }, expected: false },
    { name: 'excluded project blocks redundant slashes and nested ..', target: { deviceId: 'hk-gw', projectPath: '/etc//secret-vault/sub/..' }, expected: false },
    { name: 'explicit project match with trailing slash normalization', target: { deviceId: 'nas', projectPath: '/srv/proxy-sync' }, expected: true },
    { name: 'explicit project match rejects traversal to sibling', target: { deviceId: 'nas', projectPath: '/srv/proxy-sync/../private' }, expected: false },
    { name: 'device-level discovery allowed when project on device is in scope', target: { deviceId: 'nas' }, expected: true },
    { name: 'other project on same device rejected', target: { deviceId: 'nas', projectPath: '/srv/private' }, expected: false },
    { name: 'device tag match', target: { deviceId: 'jp-gw', projectPath: '/opt/any' }, expected: true },
    { name: 'project tag match', target: { deviceId: 'nas', projectPath: '/srv/caddy' }, expected: true },
    { name: 'unrelated device rejected', target: { deviceId: 'unknown-box', projectPath: '/tmp' }, expected: false },
  ])('isTargetInBotScope: $name', ({ target, expected }) => {
    expect(isTargetInBotScope(scopedBot, target, tags)).toBe(expected)
  })

  it('allows all targets by default via isTargetAllowedForBot and enforces scope only when enforceScope=true', () => {
    expect(isBotScopeEnforced(scopedBot)).toBe(false)
    expect(isTargetAllowedForBot(scopedBot, { deviceId: 'unknown-box', projectPath: '/tmp' }, tags)).toBe(true)
    expect(isTargetAllowedForBot(scopedBot, { deviceId: 'hk-gw', projectPath: '/etc/secret-vault' }, tags)).toBe(true)

    const restrictedBot: BotDefinition = {
      ...scopedBot,
      scope: { ...scopedBot.scope, enforceScope: true },
    }
    expect(isBotScopeEnforced(restrictedBot)).toBe(true)
    expect(isTargetAllowedForBot(restrictedBot, { deviceId: 'unknown-box', projectPath: '/tmp' }, tags)).toBe(false)
    expect(isTargetAllowedForBot(restrictedBot, { deviceId: 'nas', projectPath: '/srv/proxy-sync' }, tags)).toBe(true)
  })

  it('excludes admin ops from BOT_LATERAL_ALLOWED_OPS and preserves backward-compatible orchestrator/remote schemas', () => {
    expect(BOT_LATERAL_ALLOWED_OPS.has('hostAgent.remote.taskCreate')).toBe(true)
    expect(BOT_LATERAL_ALLOWED_OPS.has('hostAgent.remote.delegate')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('broker.directUpdate')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('sudo.exec')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('exec.start')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('node.webConfig.set')).toBe(false)
    expect(BOT_LATERAL_ALLOWED_OPS.has('flow.remoteCheck')).toBe(false)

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
    { label: 'host excludes active scenario bot task', botId: 'bot:host:d1', botKind: 'host' as const, ownerBotId: 'bot:scn_dev', expected: false },
    { label: 'host excludes starhive task', botId: 'bot:host:d1', botKind: 'host' as const, ownerBotId: STARHIVE_BOT_ID, expected: false },
    { label: 'host owns matching host bot task', botId: 'bot:host:d1', botKind: 'host' as const, ownerBotId: 'bot:host:d1', expected: true },
    { label: 'host owns legacy task without ownerBotId', botId: 'bot:host:d1', botKind: 'host' as const, ownerBotId: undefined, expected: true },
    { label: 'host adopts archived scenario bot task', botId: 'bot:host:d1', botKind: 'host' as const, ownerBotId: 'bot:scn_old', expected: true },
    { label: 'starhive excludes active scenario bot task', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: 'bot:scn_dev', expected: false },
    { label: 'starhive adopts legacy task without ownerBotId', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, ownerBotId: undefined, expected: true },
    { label: 'scenario matches only exact ownerBotId', botId: 'bot:scn_dev', botKind: 'scenario' as const, ownerBotId: 'bot:scn_dev', expected: true },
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
    expect(
      isTaskOwnedByBot(standaloneStageOrch, { botId: 'bot:host:d1', botKind: 'host', listActiveScenarioBotIds: activeIds }),
    ).toBe(false)

    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-10T09:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [
        {
          chatId: 'm-dev',
          title: '多阶段发布',
          engine: 'claude',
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
          engine: 'claude',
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

  it('recognizes delegatedFromBotId in isTaskOwnedByBot & isDelegatedTaskForBot and preserves retainAfterArchive confirmations', () => {
    const delegatedOrch = {
      deviceId: 'ivo-win',
      hostId: 'bot:host:ivo-win',
      botId: 'bot:host:ivo-win',
      botName: 'ivo-win Host',
      delegatedFromBotId: 'bot:scn_infra',
      delegatedFromBotName: '基础设施与多节点',
      delegatedFromDeviceId: 'dev-root',
      delegationId: 'dlg_abc123',
      boundAt: '2026-12-16T00:00:00.000Z',
    }
    expect(isTaskOwnedByBot(delegatedOrch, { botId: 'bot:scn_infra', botKind: 'scenario' })).toBe(true)
    expect(isTaskOwnedByBot(delegatedOrch, { botId: 'bot:host:ivo-win', botKind: 'host' })).toBe(true)
    expect(isTaskOwnedByBot(delegatedOrch, { botId: 'bot:scn_other', botKind: 'scenario' })).toBe(false)
    expect(isDelegatedTaskForBot(delegatedOrch, 'bot:scn_infra')).toBe(true)
    expect(isDelegatedTaskForBot(delegatedOrch, 'bot:host:ivo-win')).toBe(false)

    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-16T01:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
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
    const slice = filterBotOwnedSubtasks(board, { botId: 'bot:scn_infra', botKind: 'scenario' })
    expect(slice.confirmations).toHaveLength(1)
    expect(slice.confirmations[0]?.taskRef.chatId).toBe('rem-err-1')
  })
})
