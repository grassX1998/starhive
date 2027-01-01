import { describe, expect, it } from 'vitest'

import {
  botRpcActionSchema,
  hostAgentStateBoardSchema,
  hostAgentStreamEventSchema,
  hostAgentTriggersCancelResponseSchema,
  hostAgentTriggersListResponseSchema,
  isHostAgentV1OnlyOp,
  parseBrokerFrame,
  parseUiFrame,
  taskTriggerActionSchema,
  taskTriggerRecordSchema,
  taskTriggerRunRecordSchema,
} from './index.js'

const sampleTrigger = {
  id: 'trg_abc123',
  name: '构建完成后通知',
  status: 'pending' as const,
  when: {
    kind: 'task_event' as const,
    target: { chatId: 'chat-1' },
    on: ['completed' as const],
  },
  then: {
    kind: 'wake_bot' as const,
    instruction: '汇总结果',
    includeSourceContext: true,
    severity: 'medium' as const,
  },
  createdAt: '2026-12-14T08:00:00.000Z',
  updatedAt: '2026-12-14T08:00:00.000Z',
  onExpire: 'wake_bot' as const,
  chainId: 'chn_1',
  chainDepth: 0,
  createdOrigin: 'user' as const,
}

describe('taskTrigger RPC & stream protocol', () => {
  it('validates bot.rpc triggers.{list,cancel} actions and rejects retired standalone hostAgent.triggers.* frames', () => {
    expect(isHostAgentV1OnlyOp('hostAgent.triggers.list')).toBe(false)
    expect(isHostAgentV1OnlyOp('hostAgent.triggers.cancel')).toBe(false)
    expect(botRpcActionSchema.safeParse('triggers.list').success).toBe(true)
    expect(botRpcActionSchema.safeParse('triggers.cancel').success).toBe(true)

    expect(
      parseBrokerFrame(
        JSON.stringify({
          t: 'req',
          id: 'r1',
          op: 'hostAgent.triggers.list',
          body: { status: 'active', limit: 50 },
        }),
      ).ok,
    ).toBe(false)

    expect(
      parseUiFrame(
        JSON.stringify({
          t: 'req',
          id: 'r2',
          op: 'hostAgent.triggers.cancel',
          body: { deviceId: 'dev-1', triggerId: 'trg_abc123', reason: '不再需要' },
        }),
      ).ok,
    ).toBe(false)

    expect(
      hostAgentTriggersListResponseSchema.safeParse({
        triggers: [sampleTrigger],
        recentRuns: [],
      }).success,
    ).toBe(true)
    expect(
      hostAgentTriggersCancelResponseSchema.safeParse({ cancelledIds: ['trg_abc123'] }).success,
    ).toBe(true)
  })

  it('validates triggers_changed stream event and state board activeTriggersCount', () => {
    expect(
      hostAgentStreamEventSchema.safeParse({
        type: 'triggers_changed',
        triggers: [sampleTrigger],
      }).success,
    ).toBe(true)
    expect(
      hostAgentStreamEventSchema.safeParse({
        type: 'triggers_changed',
        triggers: [sampleTrigger],
        extra: 1,
      }).success,
    ).toBe(false)

    const parsedBoard = hostAgentStateBoardSchema.parse({
      generatedAt: '2026-12-14T08:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
      activeTriggersCount: 3,
    })
    expect(parsedBoard.activeTriggersCount).toBe(3)
  })

  it('validates promote_task action schema defaults, optional fields, retryCount, and run record', () => {
    const minimal = taskTriggerActionSchema.parse({
      kind: 'promote_task',
      target: { chatId: 'chat-plan-1' },
    })
    expect(minimal).toEqual({
      kind: 'promote_task',
      target: { chatId: 'chat-plan-1' },
      fetchRemote: true,
      includeSourceContext: true,
    })

    const full = taskTriggerActionSchema.parse({
      kind: 'promote_task',
      target: { chatId: 'chat-plan-2', deviceId: 'dev-2' },
      targetMode: 'worktree',
      baseRef: 'origin/master',
      branch: 'feat/auto-promote',
      fetchRemote: false,
      deliveryOverride: { mode: 'autopilot', draft: false },
      carryUncommitted: 'drop',
      handoffNotes: '上游 {{source.title}} 已合入',
      message: '请立即按方案开工',
      includeSourceContext: false,
    })
    expect(full.kind).toBe('promote_task')
    if (full.kind === 'promote_task') {
      expect(full.fetchRemote).toBe(false)
      expect(full.carryUncommitted).toBe('drop')
      expect(full.baseRef).toBe('origin/master')
    }

    expect(
      taskTriggerActionSchema.safeParse({
        kind: 'promote_task',
        target: { chatId: 'chat-1' },
        unknownField: true,
      }).success,
    ).toBe(false)

    const record = taskTriggerRecordSchema.parse({
      ...sampleTrigger,
      then: minimal,
      retryCount: 2,
      taintSources: ['ci_failed', 'pr_comment:external'],
      autoChainDepth: 1,
    })
    expect(record.retryCount).toBe(2)
    expect(record.taintSources).toEqual(['ci_failed', 'pr_comment:external'])
    expect(record.autoChainDepth).toBe(1)

    const run = taskTriggerRunRecordSchema.parse({
      runId: 'run_promote_1',
      triggerId: 'trg_abc123',
      triggerName: 'PR 合入后自动晋升',
      outcome: 'fired',
      at: '2026-12-14T08:10:00.000Z',
      actionKind: 'promote_task',
      summary: '已自动晋升',
      affectedChatId: 'chat-plan-1',
      chainId: 'chn_1',
      chainDepth: 0,
    })
    expect(run.actionKind).toBe('promote_task')
  })
})
