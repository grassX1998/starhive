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
  it('validates hostAgent.triggers.{list,cancel} broker/ui frames and bot.rpc actions', () => {
    expect(isHostAgentV1OnlyOp('hostAgent.triggers.list')).toBe(true)
    expect(isHostAgentV1OnlyOp('hostAgent.triggers.cancel')).toBe(true)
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
    ).toBe(true)

    expect(
      parseUiFrame(
        JSON.stringify({
          t: 'req',
          id: 'r2',
          op: 'hostAgent.triggers.cancel',
          body: { deviceId: 'dev-1', triggerId: 'trg_abc123', reason: '不再需要' },
        }),
      ).ok,
    ).toBe(true)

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
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      activeTriggersCount: 3,
    })
    expect(parsedBoard.activeTriggersCount).toBe(3)
  })
})
