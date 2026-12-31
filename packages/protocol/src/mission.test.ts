import { describe, expect, it } from 'vitest'

import {
  buildMissionProgress,
  chatSummarySchema,
  chatWorkspacePromotionRequestEventSchema,
  chatWorkspacePromotionResponseEventSchema,
  TASKS_V1_ONLY_OPS,
  taskRespondPromotionBodySchema,
  taskRespondPromotionResponseSchema,
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  findReadyMissionStages,
  hostAgentPendingDecisionSchema,
  hostAgentSummarySchema,
  MAX_ACTIVE_MISSIONS_PER_PLAN,
  missionControlBodySchema,
  missionCreateBodySchema,
  missionCreateResponseSchema,
  missionGetBodySchema,
  missionLedgerSchema,
  missionListBodySchema,
  missionUpdateStagesBodySchema,
  parseBrokerResponse,
  parseUiResponse,
  taskCreateBodySchema,
  taskMergeGateBlockSchema,
  taskOrchestratorRefSchema,
  taskTriggerActionSchema,
  taskTriggerCategorySchema,
  validateMissionStagesDag,
} from './index.js'

const NOW = '2026-12-11T12:00:00.000Z'

describe('mission & orchestrator protocol contracts', () => {
  it('validates MissionLedger defaults and computes MissionProgress', () => {
    const ledger = missionLedgerSchema.parse({
      schemaVersion: 1,
      goal: '多服务鉴权升级与回归验收',
      phase: 'waiting_trigger',
      currentMilestoneId: 'm2',
      milestones: [
        { id: 'm1', title: '升级 protocol', status: 'done', linkedTasks: [], updatedAt: NOW },
        { id: 'm2', title: '升级 broker', status: 'in_progress', linkedTasks: [{ chatId: 'child0000001' }], updatedAt: NOW },
        { id: 'm3', title: '回归验证', status: 'skipped', linkedTasks: [], updatedAt: NOW },
      ],
      scopeProjects: ['/repo/starhive'],
      budget: {},
      waitingReason: '等待子任务 PR 合并',
      updatedAt: NOW,
    })

    expect(ledger.budget.maxAutoTurns).toBe(DEFAULT_MISSION_MAX_AUTO_TURNS)
    expect(ledger.budget.maxChildTasks).toBe(DEFAULT_MISSION_MAX_CHILD_TASKS)
    expect(ledger.budget.autoAdvanceEnabled).toBe(true)

    expect(buildMissionProgress(ledger, 2)).toEqual({
      phase: 'waiting_trigger',
      doneMilestones: 2,
      totalMilestones: 3,
      activeChildCount: 2,
      waitingReason: '等待子任务 PR 合并',
      autoAdvanceEnabled: true,
    })
  })

  it('supports orchestrator task.create, active_children gate, parentTaskId ref and wake_orchestrator trigger', () => {
    const createBody = taskCreateBodySchema.parse({
      opId: 'op-orch-1',
      projectPath: '/repo/starhive',
      engine: 'agy',
      taskKind: 'orchestrator',
      workspaceMode: 'none',
      title: '全仓发版编排',
      missionGoal: '完成 3 个服务按序发布',
      missionScopeProjects: ['/repo/a', '/repo/b'],
      missionBudget: { maxAutoTurns: 6, maxChildTasks: 8, autoAdvanceEnabled: true },
    })
    expect(createBody.taskKind).toBe('orchestrator')
    expect(createBody.workspaceMode).toBe('none')

    // 向后兼容普通 Execution Task（不传 taskKind）
    const legacyCreate = taskCreateBodySchema.parse({
      opId: 'op-exec-1',
      projectPath: '/repo/starhive',
      engine: 'agy',
    })
    expect(legacyCreate.taskKind).toBeUndefined()

    const blocked = taskMergeGateBlockSchema.parse({
      reason: 'active_children',
      activeChildIds: ['child0000001', 'child0000002'],
    })
    expect(blocked.reason).toBe('active_children')

    const ref = taskOrchestratorRefSchema.parse({
      deviceId: 'dev-1',
      hostId: 'bot:scn_1',
      botId: 'bot:scn_1',
      parentTaskId: 'orch00000001',
      parentDeviceId: 'dev-1',
      parentTaskTitle: '全仓发版编排',
      milestoneId: 'm1',
      boundAt: NOW,
    })
    expect(ref.parentTaskId).toBe('orch00000001')

    expect(taskTriggerCategorySchema.parse('orchestrator')).toBe('orchestrator')
    const wakeAction = taskTriggerActionSchema.parse({
      kind: 'wake_orchestrator',
      orchestratorChatId: 'orch00000001',
      instruction: '阶段 1 已完成，请推进阶段 2',
    })
    expect(wakeAction.kind).toBe('wake_orchestrator')

    const decision = hostAgentPendingDecisionSchema.parse({
      chatId: 'child0000001',
      taskTitle: '后端改码',
      projectPath: '/repo/a',
      kind: 'approval',
      requestId: 'req-1',
      summary: '确认执行迁移脚本',
      parentTaskId: 'orch00000001',
      parentTaskTitle: '全仓发版编排',
      createdAt: NOW,
    })
    expect(decision.parentTaskId).toBe('orch00000001')

    const summary = hostAgentSummarySchema.parse({
      hostId: 'bot:scn_1',
      scope: { kind: 'device' },
      title: '发版助手',
      turnState: 'idle',
      modelSelection: {},
      activeTasksCount: 1,
      activeOrchestratorsCount: 1,
      pendingDecisionsCount: 1,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 1200,
        softBudgetTokens: 80_000,
        hardBudgetTokens: 120_000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 0,
      updatedAt: NOW,
    })
    expect(summary.activeOrchestratorsCount).toBe(1)
  })

  it('supports Stage DAG schema, validation, ready detection and progress aggregation', () => {
    const ledger = missionLedgerSchema.parse({
      schemaVersion: 1,
      goal: '多阶段自动交付',
      phase: 'running',
      deliveryOverride: { mode: 'autopilot', autoMerge: true },
      maxStageFailures: 2,
      stages: [
        {
          id: 's1',
          title: '阶段 1：底座',
          prompt: '实现底座',
          projectPath: '/repo/starhive',
          dependsOn: [],
          status: 'merged',
          artifacts: { branch: 'task/s1', prNumber: 101, prState: 'merged', changedFiles: ['a.ts'] },
          summary: '底座已合入',
          updatedAt: NOW,
        },
        {
          id: 's2a',
          title: '阶段 2A：后端',
          prompt: '实现后端',
          projectPath: '/repo/starhive',
          dependsOn: ['s1'],
          status: 'pr_open',
          deliveryOverride: { autoFixCi: true },
          updatedAt: NOW,
        },
        {
          id: 's2b',
          title: '阶段 2B：测试',
          prompt: '补齐测试',
          projectPath: '/repo/starhive',
          dependsOn: ['s1'],
          status: 'pending',
          updatedAt: NOW,
        },
        {
          id: 's3',
          title: '阶段 3：汇聚收尾',
          prompt: '文档与验收',
          projectPath: '/repo/starhive',
          dependsOn: ['s2a', 's2b'],
          status: 'pending',
          updatedAt: NOW,
        },
      ],
      budget: {},
      updatedAt: NOW,
    })

    expect(validateMissionStagesDag(ledger.stages!)).toEqual({ ok: true })
    expect(findReadyMissionStages(ledger.stages!).map(s => s.id)).toEqual(['s2b'])
    expect(buildMissionProgress(ledger, 1)).toEqual({
      phase: 'running',
      doneMilestones: 0,
      totalMilestones: 0,
      activeChildCount: 1,
      autoAdvanceEnabled: true,
      doneStages: 1,
      totalStages: 4,
      runningStages: 1,
      failedStages: 0,
      pausedStages: 0,
      currentStageIds: ['s2a'],
    })

    // 循环依赖、重复 ID、缺失依赖均被拦截
    expect(
      validateMissionStagesDag([
        { id: 'a', dependsOn: ['b'] },
        { id: 'b', dependsOn: ['a'] },
      ]).ok,
    ).toBe(false)
    expect(validateMissionStagesDag([{ id: 'a', dependsOn: ['a'] }]).ok).toBe(false)
    expect(validateMissionStagesDag([{ id: 'a', dependsOn: ['missing'] }]).ok).toBe(false)
    expect(
      validateMissionStagesDag([
        { id: 'dup', dependsOn: [] },
        { id: 'dup', dependsOn: [] },
      ]).ok,
    ).toBe(false)
  })

  it('validates mission.get / mission.list / mission.control RPC schemas', () => {
    expect(missionGetBodySchema.parse({ chatId: 'mission00001' }).chatId).toBe('mission00001')
    expect(missionListBodySchema.parse({ phase: 'active', limit: 20 })).toEqual({
      phase: 'active',
      limit: 20,
    })
    const ctrl = missionControlBodySchema.parse({
      chatId: 'mission00001',
      action: 'resume',
      retryFailedStages: true,
    })
    expect(ctrl.action).toBe('resume')
    expect(ctrl.retryFailedStages).toBe(true)
    expect(
      missionControlBodySchema.safeParse({ chatId: 'mission00001', action: 'invalid' }).success,
    ).toBe(false)
  })

  it('validates PR 2 ownerPlanChatId, mission.create, ChatSummary bindings and workspace_promotion_req', () => {
    expect(MAX_ACTIVE_MISSIONS_PER_PLAN).toBe(1)

    const ledger = missionLedgerSchema.parse({
      schemaVersion: 1,
      goal: '由 Plan Task 托管的 Mission',
      phase: 'planning',
      ownerPlanChatId: 'plan00000001',
      milestones: [],
      budget: {},
      updatedAt: NOW,
    })
    expect(ledger.ownerPlanChatId).toBe('plan00000001')

    const createReq = missionCreateBodySchema.parse({
      goal: '多阶段实现',
      ownerPlanChatId: 'plan00000001',
      stages: [
        {
          id: 's1',
          title: '阶段 1',
          prompt: '实现核心模块',
          projectPath: '/repo/starhive',
        },
      ],
    })
    expect(createReq.ownerPlanChatId).toBe('plan00000001')
    expect(createReq.autoStart).toBeUndefined()

    const listReq = missionListBodySchema.parse({ ownerPlanChatId: 'plan00000001' })
    expect(listReq.ownerPlanChatId).toBe('plan00000001')

    const promoReq = chatWorkspacePromotionRequestEventSchema.parse({
      type: 'workspace_promotion_req',
      requestId: 'prom_123456',
      targetMode: 'worktree',
      reason: '需要修改代码并提交 PR',
      baseRef: 'master',
      requestedAt: NOW,
    })
    expect(promoReq.type).toBe('workspace_promotion_req')

    const promoRes = chatWorkspacePromotionResponseEventSchema.parse({
      type: 'workspace_promotion_res',
      requestId: 'prom_123456',
      action: 'reject',
      note: '补充测试方案后再晋升',
      by: 'user',
      respondedAt: NOW,
    })
    expect(promoRes.type).toBe('workspace_promotion_res')
    expect(TASKS_V1_ONLY_OPS).toContain('task.respondPromotion')
    expect(
      taskRespondPromotionBodySchema.parse({
        chatId: 'plan00000001',
        requestId: 'prom_123456',
        action: 'reject',
        note: '先补齐风险评估',
      }).action,
    ).toBe('reject')
    expect(
      taskRespondPromotionResponseSchema.parse({
        responded: true,
        chatId: 'plan00000001',
        requestId: 'prom_123456',
        action: 'reject',
        forwarded: true,
      }).forwarded,
    ).toBe(true)
    const promoDecision = hostAgentPendingDecisionSchema.parse({
      chatId: 'plan00000001',
      taskTitle: '方案设计',
      projectPath: '/repo/starhive',
      kind: 'promotion',
      requestId: 'prom_123456',
      summary: '申请晋升至隔离 Worktree：需要修改代码并提交 PR',
      promotionTargetMode: 'worktree',
      promotionBaseRef: 'master',
      promotionBranch: 'fix/promo',
      createdAt: NOW,
    })
    expect(promoDecision.kind).toBe('promotion')

    const summary = chatSummarySchema.parse({
      chatId: 'plan00000001',
      engine: 'agy',
      cwd: '/repo/starhive',
      mode: 'bypassPermissions',
      turnState: 'idle',
      pendingApprovals: 0,
      kind: 'task',
      taskIntent: 'plan',
      managedMissionId: 'mission00001',
      missionId: 'mission00002',
      createdAt: NOW,
      updatedAt: NOW,
      lastSeq: 1,
    })
    expect(summary.managedMissionId).toBe('mission00001')
    expect(summary.missionId).toBe('mission00002')

    const updateReq = missionUpdateStagesBodySchema.parse({
      chatId: 'mission00001',
      reason: '修订失败阶段',
      stages: [
        {
          id: 's1',
          title: '阶段 1（修订）',
          prompt: '拆分为更小改动',
          projectPath: '/repo/starhive',
        },
      ],
    })
    expect(updateReq.stages).toHaveLength(1)
    expect(missionUpdateStagesBodySchema.safeParse({ chatId: 'mission00001', stages: [] }).success).toBe(
      false,
    )
  })

  it('preserves optional warnings on mission.create response through schema and channel round-trip', () => {
    const baseResponse = {
      chatId: 'mission00001',
      ledger: {
        schemaVersion: 1,
        goal: '多阶段验收',
        phase: 'planning',
        milestones: [],
        budget: {},
        updatedAt: NOW,
      },
      progress: {
        phase: 'planning',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 0,
        autoAdvanceEnabled: true,
      },
      warnings: ['阶段 s2 与 s3 并行修改同一项目，请留意冲突风险'],
    }

    const parsed = missionCreateResponseSchema.parse(baseResponse)
    expect(parsed.warnings).toEqual(baseResponse.warnings)

    const wireFrame = JSON.stringify({
      t: 'res',
      id: 'req-mission-1',
      ok: true,
      body: baseResponse,
    })
    const brokerRes = parseBrokerResponse('mission.create', wireFrame)
    expect(brokerRes.ok && brokerRes.frame.ok ? brokerRes.frame.body.warnings : undefined).toEqual(
      baseResponse.warnings,
    )
    const uiRes = parseUiResponse('mission.create', wireFrame)
    expect(uiRes.ok && uiRes.frame.ok ? uiRes.frame.body.warnings : undefined).toEqual(
      baseResponse.warnings,
    )

    const { warnings: _omitted, ...withoutWarnings } = baseResponse
    expect(missionCreateResponseSchema.parse(withoutWarnings).warnings).toBeUndefined()
  })

  it('enforces DAG static guardrails for concurrent same-project inplace stages and multi-stage parallel roots (AC-5)', () => {
    // 1. 同项目无先后依赖的并发 inplace 写阶段硬拦截
    const concurrentInplace = validateMissionStagesDag([
      { id: 's1', dependsOn: [], projectPath: '/repo/app', workspaceMode: 'inplace' },
      { id: 's2', dependsOn: [], projectPath: '/repo/app/', workspaceMode: 'inplace', allowParallelRoot: true },
    ])
    expect(concurrentInplace.ok).toBe(false)
    if (!concurrentInplace.ok) {
      expect(concurrentInplace.error).toContain('s1')
      expect(concurrentInplace.error).toContain('s2')
      expect(concurrentInplace.error).toContain('/repo/app')
    }

    // 2. 存在直接或传递依赖的同项目 inplace 写阶段放行；不同项目或 verify/time_gate 阶段放行
    expect(
      validateMissionStagesDag([
        { id: 's1', dependsOn: [], projectPath: '/repo/app', workspaceMode: 'inplace' },
        { id: 'gate', kind: 'time_gate', dependsOn: ['s1'], projectPath: '/repo/app' },
        { id: 's2', dependsOn: ['gate'], projectPath: '/repo/app', workspaceMode: 'inplace' },
      ]),
    ).toEqual({ ok: true })
    expect(
      validateMissionStagesDag([
        { id: 's1', dependsOn: [], projectPath: '/repo/a', workspaceMode: 'inplace' },
        { id: 's2', dependsOn: [], projectPath: '/repo/b', workspaceMode: 'inplace', allowParallelRoot: true },
      ]),
    ).toEqual({ ok: true })

    // 3. 多阶段非首根阶段未声明 allowParallelRoot：含 autoMerge=true（阶段级或 Mission 级）或 inplace 硬拦截
    const autoMergeStageRoot = validateMissionStagesDag([
      { id: 's1', dependsOn: [], projectPath: '/repo/app' },
      { id: 's2', dependsOn: [], projectPath: '/repo/app', deliveryOverride: { autoMerge: true } },
    ])
    expect(autoMergeStageRoot.ok).toBe(false)
    if (!autoMergeStageRoot.ok) expect(autoMergeStageRoot.error).toContain('autoMerge=true')

    const autoMergeMissionRoot = validateMissionStagesDag(
      [
        { id: 's1', dependsOn: [], projectPath: '/repo/app' },
        { id: 's2', dependsOn: [], projectPath: '/repo/app' },
      ],
      { missionDeliveryOverride: { autoMerge: true } },
    )
    expect(autoMergeMissionRoot.ok).toBe(false)
    if (!autoMergeMissionRoot.ok) expect(autoMergeMissionRoot.error).toContain('allowParallelRoot')

    const inplaceRoot = validateMissionStagesDag([
      { id: 's1', dependsOn: [], projectPath: '/repo/a' },
      { id: 's2', dependsOn: [], projectPath: '/repo/b', workspaceMode: 'inplace' },
    ])
    expect(inplaceRoot.ok).toBe(false)

    // 4. 显式声明 allowParallelRoot: true 放行且无告警；普通非首根返回明确静态风险告警 warnings
    expect(
      validateMissionStagesDag(
        [
          { id: 's1', dependsOn: [], projectPath: '/repo/app' },
          { id: 's2', dependsOn: [], projectPath: '/repo/app', allowParallelRoot: true },
        ],
        { missionDeliveryOverride: { autoMerge: true } },
      ),
    ).toEqual({ ok: true })

    const warned = validateMissionStagesDag([
      { id: 's1', dependsOn: [], projectPath: '/repo/app' },
      { id: 's2', dependsOn: [], projectPath: '/repo/app' },
    ])
    expect(warned.ok).toBe(true)
    if (warned.ok) {
      expect(warned.warnings).toHaveLength(1)
      expect(warned.warnings?.[0]).toContain('s2')
    }
  })
})
