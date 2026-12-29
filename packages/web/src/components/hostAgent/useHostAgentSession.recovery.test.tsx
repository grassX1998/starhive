import type { BotDefinition, BotUiPageDefinition, HostAgentScope, HostAgentStateBoard, HostAgentSummary } from '@starhive/protocol'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../../api/client'
import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { useBots } from '../../hooks/useBots'
import { useBotUiPages, type BotUiPagesConnection } from '../bot/pages/useBotUiPages'
import { useHostAgentSession } from './useHostAgentSession'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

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
    updatedAt: '2026-12-28T08:00:00.000Z',
  }
}

function makeBoard(): HostAgentStateBoard {
  return {
    generatedAt: '2026-12-28T08:00:00.000Z',
    scope: DEVICE_SCOPE,
    activeTasks: [],
    pendingDecisions: [],
    enabledCronsCount: 0,
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('前台恢复与断连自愈 Hooks', () => {
  it('useHostAgentSession 遇瞬态网络错误有限次自动重试并在成功后清除错误，卸载时清理 timer', async () => {
    vi.useFakeTimers()
    const subscribe = vi
      .fn()
      .mockRejectedValueOnce(new Error('connection closed'))
      .mockResolvedValueOnce({
        summary: makeSummary(),
        board: makeBoard(),
        entries: [],
        hasMore: false,
      })
    const conn = {
      subscribe: () => () => undefined,
      hostAgent: {
        subscribe,
        get: vi.fn().mockResolvedValue({ models: [], memory: '', projectMemories: {} }),
        unsubscribe: vi.fn().mockResolvedValue({}),
        listCrons: vi.fn().mockResolvedValue({ jobs: [], recentRuns: [] }),
        listTriggers: vi.fn().mockResolvedValue({ triggers: [], recentRuns: [], taskMeta: {} }),
      },
    } as unknown as import('../bot/botConnectionAdapter').BotAdaptedConnection

    const { result, unmount } = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: conn,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        onToast: vi.fn(),
      }),
    )

    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(result.current.errorMsg).toBe('connection closed')
    expect(subscribe).toHaveBeenCalledTimes(1)

    // 800ms 后自动重试并恢复
    await act(async () => {
      vi.advanceTimersByTime(800)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(result.current.errorMsg).toBeNull()
    expect(result.current.summary?.hostId).toBe('device:self')

    // 切回前台触发 visibilitychange 补拉
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    await act(async () => {
      vi.advanceTimersByTime(5_100)
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(subscribe).toHaveBeenCalledTimes(3)
    unmount()
  })

  it('useBots 监听复数 devices 事件刷新 bot.listSummaries 并清除离线标记', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    let currentOffline = ['bot:scn_1']
    const listSummaries = vi.fn().mockImplementation(async () => ({
      summaries: {},
      offlineBotIds: currentOffline,
    }))
    const api = {
      bots: {
        listBots: vi.fn().mockResolvedValue({
          bots: [{ id: 'bot:scn_1', kind: 'scenario', name: 'Ops', hostDeviceId: 'dev-1' } as BotDefinition],
        }),
      },
    } as unknown as ApiClient
    const conn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      bot: { listSummaries },
    } as unknown as import('../bot/botConnectionAdapter').BotAdaptedConnection

    const { result } = renderHook(() => useBots(api, 'authed', conn, true))
    await waitFor(() => expect(result.current.offlineBotIds.has('bot:scn_1')).toBe(true))
    const callsBefore = listSummaries.mock.calls.length

    currentOffline = []
    act(() => {
      for (const fn of listeners) fn({ type: 'devices', devices: [] })
    })
    await waitFor(() => expect(result.current.offlineBotIds.size).toBe(0), { timeout: 1000 })
    expect(listSummaries.mock.calls.length).toBeGreaterThan(callsBefore)
  })

  it('useBotUiPages 监听 state:open 与 visibilitychange 自动刷新自举页清单', async () => {
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const page: BotUiPageDefinition = { id: 'overview', title: '概览', order: 0, entry: 'overview.js' }
    const listPages = vi.fn().mockResolvedValue({ pages: [page], rev: 'r1', lastKnownGoodCommit: null })
    const conn: BotUiPagesConnection = {
      subscribe: fn => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      bot: {
        ui: {
          listPages,
          readPageBundle: vi.fn(),
          readData: vi.fn(),
          history: vi.fn(),
          rollback: vi.fn(),
          deletePage: vi.fn(),
        } as unknown as BotUiPagesConnection['bot']['ui'],
      },
    }

    renderHook(() => useBotUiPages(conn, 'bot:scn_1', true))
    await waitFor(() => expect(listPages).toHaveBeenCalledTimes(1))

    act(() => {
      for (const fn of listeners) fn({ type: 'state', state: 'open' })
    })
    await waitFor(() => expect(listPages).toHaveBeenCalledTimes(2))

    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true })
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await waitFor(() => expect(listPages).toHaveBeenCalledTimes(3))
  })
})
