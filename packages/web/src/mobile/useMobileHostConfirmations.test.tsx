import type { HostAgentTaskConfirmation } from '@starhive/protocol'
import { cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import type { ClientBridge } from '../lib/clientBridge'
import { useMobileHostConfirmations } from './useMobileHostConfirmations'

function makeConf(chatId: string): HostAgentTaskConfirmation {
  return {
    id: `conf:${chatId}`,
    taskRef: { chatId, deviceId: 'dev-1', projectPath: '/workspace/starhive', title: `任务 ${chatId}` },
    category: 'plan_approval',
    summary: `待确认 ${chatId}`,
    recommendedAction: { label: '按推荐确认', prompt: '按推荐确认' },
    state: 'pending',
    createdAt: '2026-12-18T00:00:00Z',
    updatedAt: '2026-12-18T00:00:00Z',
  }
}

function makeHostAttention(botId: string, unconfirmedTasksCount = 1): UnifiedAttentionItem {
  return {
    kind: 'host_attention',
    id: `bot:${botId}`,
    priority: 1,
    updatedAtMs: 1_700_000_000_000,
    attention: {
      id: `bot:${botId}`,
      sourceKind: 'bot',
      targetId: botId,
      label: botId,
      pendingDecisionsCount: 0,
      unconfirmedTasksCount,
      updatedAtMs: 1_700_000_000_000,
    },
  }
}

const mockBridge = { haptic: vi.fn() } as unknown as ClientBridge

afterEach(() => {
  cleanup()
})

describe('useMobileHostConfirmations', () => {
  it('单个 bot 待确认消解及 unifiedAttention 清零时立即裁剪并清空旧缓存', async () => {
    const confA = makeConf('task-a')
    const confB = makeConf('task-b')
    const conn = {
      bot: {
        get: vi.fn(async (botId: string) => ({
          board: {
            activeTasks: [],
            pendingDecisions: [],
            pendingTaskConfirmations: botId === 'bot-a' ? [confA] : [confB],
          },
        })),
      },
    } as unknown as UiConnection

    const { result, rerender } = renderHook(
      ({ unifiedAttention }: { unifiedAttention: readonly UnifiedAttentionItem[] }) =>
        useMobileHostConfirmations({
          connection: conn,
          connectionPhase: 'open',
          unifiedAttention,
          bridge: mockBridge,
          onToast: vi.fn(),
        }),
      {
        initialProps: {
          unifiedAttention: [makeHostAttention('bot-a'), makeHostAttention('bot-b')],
        },
      },
    )

    await waitFor(() => {
      expect(result.current.confirmationsByAttentionId['bot:bot-a']).toEqual([confA])
      expect(result.current.confirmationsByAttentionId['bot:bot-b']).toEqual([confB])
    })

    // bot-a 的待确认消解后，立即从缓存裁剪 bot:bot-a，仅保留 bot:bot-b
    rerender({ unifiedAttention: [makeHostAttention('bot-b')] })
    await waitFor(() => {
      expect(result.current.confirmationsByAttentionId['bot:bot-a']).toBeUndefined()
      expect(result.current.confirmationsByAttentionId['bot:bot-b']).toEqual([confB])
    })

    // unifiedAttention 全部清零后，立即清空为 {}
    rerender({ unifiedAttention: [] })
    await waitFor(() => {
      expect(result.current.confirmationsByAttentionId).toEqual({})
    })
  })
})
