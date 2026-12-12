import { describe, expect, it } from 'vitest'

import {
  buildMissionProgress,
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  hostAgentPendingDecisionSchema,
  hostAgentSummarySchema,
  missionLedgerSchema,
  taskCreateBodySchema,
  taskMergeGateBlockSchema,
  taskOrchestratorRefSchema,
  taskTriggerActionSchema,
  taskTriggerCategorySchema,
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
      engine: 'claude',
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
      engine: 'claude',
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
      pendingProposalsCount: 0,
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
})
