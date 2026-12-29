import type {
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentSummary,
  TaskTriggerRecord,
} from '@starhive/protocol'
import { act, renderHook, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { BotRpcClient } from '../../conn/botClient'
import { HostAgentRpcClient } from '../../conn/hostAgentClient'
import type { ConnChannelHost, ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { createBotConnectionAdapter } from '../bot/botConnectionAdapter'
import { useHostAgentSession } from './useHostAgentSession'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

function makeTrigger(overrides: Partial<TaskTriggerRecord> = {}): TaskTriggerRecord {
  return {
    id: 'trg-1',
    name: 'PR 合入后启动冒烟',
    status: 'pending',
    when: {
      kind: 'task_event',
      target: { chatId: 'chat-a' },
      on: ['pr_merged'],
    },
    then: {
      kind: 'wake_bot',
      instruction: '触发发布验证',
      includeSourceContext: true,
      severity: 'medium',
    },
    createdAt: '2026-12-14T08:00:00.000Z',
    updatedAt: '2026-12-14T08:00:00.000Z',
    onExpire: 'wake_bot',
    chainId: 'chain-1',
    chainDepth: 0,
    createdOrigin: 'user',
    ...overrides,
  }
}

function makeSummary(hostId = 'device:self'): HostAgentSummary {
  return {
    hostId,
    scope: DEVICE_SCOPE,
    title: 'Host',
    turnState: 'idle',
    modelSelection: {},
    activeTasksCount: 0,
    pendingDecisionsCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 0,
      softBudgetTokens: 1000,
      hardBudgetTokens: 2000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    lastSeq: 0,
    updatedAt: '2026-12-14T08:00:00.000Z',
  }
}

function makeBoard(activeTriggersCount?: number): HostAgentStateBoard {
  return {
    generatedAt: '2026-12-14T08:00:00.000Z',
    scope: DEVICE_SCOPE,
    activeTasks: [],
    pendingDecisions: [],
    enabledCronsCount: 0,
    ...(activeTriggersCount !== undefined ? { activeTriggersCount } : {}),
  }
}

describe('TaskTrigger 客户端与 useHostAgentSession 数据层', () => {
  it('HostAgentRpcClient 与 BotRpcClient 正确转发 triggers.list / triggers.cancel', async () => {
    const request = vi.fn().mockResolvedValue({ triggers: [], recentRuns: [], cancelledIds: ['trg-1'] })
    const host = { request } as unknown as ConnChannelHost
    const hostClient = new HostAgentRpcClient(host)
    const botClient = new BotRpcClient(host)

    await hostClient.listTriggers('dev-1', { scope: DEVICE_SCOPE, status: 'active', limit: 20 })
    expect(request).toHaveBeenCalledWith('hostAgent.triggers.list', {
      deviceId: 'dev-1',
      scope: DEVICE_SCOPE,
      status: 'active',
      limit: 20,
    })

    await hostClient.cancelTrigger('dev-1', { scope: DEVICE_SCOPE, triggerId: 'trg-1', reason: '手动取消' })
    expect(request).toHaveBeenCalledWith('hostAgent.triggers.cancel', {
      deviceId: 'dev-1',
      scope: DEVICE_SCOPE,
      triggerId: 'trg-1',
      reason: '手动取消',
    })

    await botClient.listTriggers('bot:scn_demo', { status: 'all', chatId: 'chat-a' })
    expect(request).toHaveBeenCalledWith('bot.rpc', {
      botId: 'bot:scn_demo',
      action: 'triggers.list',
      payload: { status: 'all', chatId: 'chat-a' },
    })

    await botClient.cancelTrigger('bot:scn_demo', { triggerId: 'trg-1', reason: '不再需要' })
    expect(request).toHaveBeenCalledWith('bot.rpc', {
      botId: 'bot:scn_demo',
      action: 'triggers.cancel',
      payload: { triggerId: 'trg-1', reason: '不再需要' },
    })
  })

  it('useHostAgentSession 拉取触发器、订阅 triggers_changed、透传 activeTriggersCount 并支持取消', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const t1 = makeTrigger({ id: 'trg-1', status: 'pending' })
    const t2 = makeTrigger({ id: 'trg-2', status: 'fired' })
    const cancelTriggerMock = vi.fn().mockResolvedValue({ cancelledIds: ['trg-1'] })
    const conn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      hostAgent: {
        subscribe: vi.fn().mockResolvedValue({
          hostId: 'device:self',
          summary: makeSummary(),
          board: makeBoard(1),
          entries: [],
          hasMore: false,
        }),
        unsubscribe: vi.fn().mockResolvedValue({}),
        get: vi.fn().mockResolvedValue({
          summary: makeSummary(),
          board: makeBoard(1),
          memory: '',
          models: [],
        }),
        listProposals: vi.fn().mockResolvedValue({ proposals: [] }),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        listTriggers: vi.fn().mockResolvedValue({ triggers: [t1, t2], recentRuns: [] }),
        cancelTrigger: cancelTriggerMock,
      },
    } as unknown as UiConnection

    const onToast = vi.fn()
    const { result } = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: conn,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        onToast,
      }),
    )

    await waitFor(() => expect(result.current.triggers).toHaveLength(2))
    expect(result.current.activeTriggersCount).toBe(1)

    // 实时推送 triggers_changed（新增 delayed 触发器）
    const t3 = makeTrigger({ id: 'trg-3', status: 'delayed' })
    act(() => {
      for (const fn of listeners) {
        fn({
          type: 'host-agent-event',
          deviceId: 'dev-1',
          hostId: 'device:self',
          scope: DEVICE_SCOPE,
          event: { type: 'triggers_changed', triggers: [t1, t2, t3] },
        })
      }
    })
    expect(result.current.triggers).toHaveLength(3)
    expect(result.current.activeTriggersCount).toBe(2)
    expect(result.current.board?.activeTriggersCount).toBe(2)

    // 执行取消操作
    let ok = false
    await act(async () => {
      ok = await result.current.cancelTrigger('trg-1', '用户取消')
    })
    expect(ok).toBe(true)
    expect(cancelTriggerMock).toHaveBeenCalledWith('dev-1', {
      scope: DEVICE_SCOPE,
      triggerId: 'trg-1',
      reason: '用户取消',
    })
    expect(result.current.triggers.find(t => t.id === 'trg-1')?.status).toBe('cancelled')
    expect(result.current.activeTriggersCount).toBe(1)
    expect(onToast).toHaveBeenCalledWith('已取消触发器')
  })

  it('createBotConnectionAdapter 桥接 Bot 的 triggers RPC 与 triggers_changed 事件', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const listTriggers = vi.fn().mockResolvedValue({ triggers: [makeTrigger()], recentRuns: [] })
    const cancelTrigger = vi.fn().mockResolvedValue({ cancelledIds: ['trg-1'] })
    const rawConn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      bot: {
        listSummaries: vi.fn(),
        get: vi.fn().mockResolvedValue({
          summary: makeSummary('device:self'),
          board: makeBoard(1),
          memory: '',
          models: [],
        }),
        subscribe: vi.fn().mockResolvedValue({
          hostId: 'device:self',
          summary: makeSummary('device:self'),
          board: makeBoard(1),
          entries: [],
          hasMore: false,
        }),
        unsubscribe: vi.fn().mockResolvedValue({}),
        listProposals: vi.fn().mockResolvedValue({ proposals: [] }),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        listTriggers,
        cancelTrigger,
      },
    } as unknown as UiConnection

    const adapted = createBotConnectionAdapter(rawConn, 'bot:scn_ops', 'dev-2')
    const { result } = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: adapted,
        deviceId: 'dev-2',
        scope: DEVICE_SCOPE,
        onToast: vi.fn(),
      }),
    )

    await waitFor(() => expect(result.current.triggers).toHaveLength(1))
    expect(listTriggers).toHaveBeenCalledWith('bot:scn_ops', { status: 'all' })

    act(() => {
      for (const fn of listeners) {
        fn({
          type: 'bot-event',
          botId: 'bot:scn_ops',
          hostDeviceId: 'dev-2',
          event: { type: 'triggers_changed', triggers: [makeTrigger({ status: 'fired' })] },
        })
      }
    })
    expect(result.current.triggers[0]?.status).toBe('fired')
    expect(result.current.activeTriggersCount).toBe(0)

    // triggers_changed 后应防抖补拉 listTriggers 以刷新 triggerRecentRuns 与 triggerTaskMeta
    listTriggers.mockResolvedValueOnce({
      triggers: [makeTrigger({ status: 'fired' })],
      recentRuns: [
        {
          runId: 'trun-1',
          triggerId: 'trg-1',
          triggerName: 'PR 合入后启动冒烟',
          firedAt: '2026-12-14T08:05:00.000Z',
          outcome: 'woke_bot',
        },
      ],
      taskMeta: { 'chat-a': { title: '发布任务', projectPath: '/repo/a' } },
    })
    await waitFor(() => expect(listTriggers).toHaveBeenCalledTimes(2), { timeout: 1500 })
    await waitFor(() => {
      expect(result.current.triggerRecentRuns).toHaveLength(1)
      expect(result.current.triggerTaskMeta['chat-a']?.title).toBe('发布任务')
    })
  })
})
