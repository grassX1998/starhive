import type { BotDefinition, HostAgentSummary } from '@starhive/protocol'
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { PersistentCacheStore, setPersistentCacheForTest } from '../cache'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { createInMemoryIdbFactory } from '../test/inMemoryIdb'
import { useBots } from './useBots'

function makeBot(id: string, name: string, createdAt: number): BotDefinition {
  return {
    id,
    kind: id === 'bot:starhive' ? 'starhive' : 'scenario',
    name,
    description: '',
    personaPrompt: '',
    hostDeviceId: 'dev-1',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt,
    updatedAt: createdAt,
  }
}

function makeSummary(botId: string): HostAgentSummary {
  return {
    hostId: botId,
    scope: { kind: 'device' },
    title: botId,
    turnState: 'idle',
    lastSeq: 1,
    activeTasksCount: 0,
    runningTasksCount: 0,
    pendingDecisionsCount: 0,
    unconfirmedTasksCount: 0,
    enabledCronsCount: 0,
    modelSelection: {},
    compression: {
      estimatedTokens: 0,
      softBudgetTokens: 80_000,
      hardBudgetTokens: 120_000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    updatedAt: new Date(1000).toISOString(),
  }
}

function makeConnMock(listSummaries: ReturnType<typeof vi.fn>) {
  const listeners = new Set<(ev: ConnectionEvent) => void>()
  const conn = {
    subscribe: (fn: (ev: ConnectionEvent) => void) => {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    bot: { listSummaries },
  } as unknown as UiConnection
  const emit = (ev: ConnectionEvent) => {
    for (const fn of [...listeners]) fn(ev)
  }
  return { conn, emit }
}

const SIX_BOTS = [
  makeBot('bot:starhive', 'Starhive', 1),
  makeBot('bot:scn_1', 'Bot 1', 2),
  makeBot('bot:scn_2', 'Bot 2', 3),
  makeBot('bot:scn_3', 'Bot 3', 4),
  makeBot('bot:scn_4', 'Bot 4', 5),
  makeBot('bot:scn_5', 'Bot 5', 6),
]

const SEVEN_BOTS = [...SIX_BOTS, makeBot('bot:scn_mind_journal', '灵感随记', 7)]

describe('useBots self-healing, foreground refresh & retry', () => {
  afterEach(() => {
    setPersistentCacheForTest(null)
    vi.useRealTimers()
  })

  it('hydrates stale 6-bot IDB snapshot on cold start and retries failed /api/bots with bounded backoff', async () => {
    const cache = new PersistentCacheStore({ idbFactory: createInMemoryIdbFactory(), writeDebounceMs: 10 })
    await cache.setActiveWorkspaceId('ws_test')
    await cache.patchMeta({ botsSnapshot: SIX_BOTS })
    setPersistentCacheForTest(cache)

    const listBots = vi
      .fn()
      .mockRejectedValueOnce(new Error('503 boot'))
      .mockRejectedValueOnce(new Error('502 transient'))
      .mockResolvedValueOnce({ bots: SEVEN_BOTS })
    const api = { bots: { listBots } } as unknown as ApiClient

    vi.useFakeTimers()
    const { result, unmount } = renderHook(() => useBots(api, 'authed', null, false))

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10)
    })
    expect(result.current.bots.map(b => b.id)).toHaveLength(6)
    expect(listBots).toHaveBeenCalledTimes(1)

    // 第 1 次重试（1.5s）仍失败
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(listBots).toHaveBeenCalledTimes(2)
    expect(result.current.bots.map(b => b.id)).toHaveLength(6)

    // 第 2 次重试（3s）成功，补齐第 7 个 Bot 并写回 IDB
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(listBots).toHaveBeenCalledTimes(3)
    expect(result.current.bots.map(b => b.id)).toContain('bot:scn_mind_journal')

    // 后续不会再触发第 3 次重试
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(listBots).toHaveBeenCalledTimes(3)
    unmount()
  })

  it('caps backoff retries at 3 attempts (1.5s -> 3s -> 6s) and cancels pending retries when bots-changed arrives', async () => {
    vi.useFakeTimers()
    // 1. 持续失败最多重试 3 次即封顶（初次 1 次 + 3 次退避 = 4 次）
    const listBotsCap = vi.fn().mockRejectedValue(new Error('offline'))
    const apiCap = { bots: { listBots: listBotsCap } } as unknown as ApiClient
    const capHook = renderHook(() => useBots(apiCap, 'authed', null, false))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listBotsCap).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(listBotsCap).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(listBotsCap).toHaveBeenCalledTimes(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000)
    })
    expect(listBotsCap).toHaveBeenCalledTimes(4)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(listBotsCap).toHaveBeenCalledTimes(4)
    capHook.unmount()

    // 2. 收到 bots-changed 立即取消剩余退避重试
    const listBots = vi.fn().mockRejectedValue(new Error('offline'))
    const api = { bots: { listBots } } as unknown as ApiClient
    const listSummaries = vi.fn().mockResolvedValue({ summaries: {}, offlineBotIds: [] })
    const { conn, emit } = makeConnMock(listSummaries)

    const { result, unmount } = renderHook(() => useBots(api, 'authed', conn, true))
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(listBots).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500)
    })
    expect(listBots).toHaveBeenCalledTimes(2)

    await act(async () => {
      emit({ type: 'bots-changed', bots: SEVEN_BOTS })
      await Promise.resolve()
    })
    expect(result.current.bots).toHaveLength(7)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(listBots).toHaveBeenCalledTimes(2)
    unmount()
  })

  it('self-heals missing botId detected in bot.listSummaries without looping if still absent', async () => {
    let serverBots = SIX_BOTS
    const listBots = vi.fn().mockImplementation(async () => ({ bots: serverBots }))
    const api = { bots: { listBots } } as unknown as ApiClient
    let serverSummaries: Record<string, HostAgentSummary> = {
      'bot:starhive': makeSummary('bot:starhive'),
    }
    const listSummaries = vi
      .fn()
      .mockImplementation(async () => ({ summaries: serverSummaries, offlineBotIds: [] }))
    const { conn, emit } = makeConnMock(listSummaries)

    const { result } = renderHook(() => useBots(api, 'authed', conn, true))
    await waitFor(() => expect(result.current.bots).toHaveLength(6))
    const initialCalls = listBots.mock.calls.length

    // 服务端摘要已包含新 Bot，触发差集自愈拉取 /api/bots
    serverBots = SEVEN_BOTS
    serverSummaries = {
      'bot:starhive': makeSummary('bot:starhive'),
      'bot:scn_mind_journal': makeSummary('bot:scn_mind_journal'),
    }
    act(() => {
      emit({ type: 'chats-changed', deviceId: 'dev-1' })
    })
    await waitFor(() =>
      expect(result.current.bots.some(b => b.id === 'bot:scn_mind_journal')).toBe(true),
    )
    expect(listBots.mock.calls.length).toBeGreaterThan(initialCalls)

    // 若 summaries 出现服务端 /api/bots 始终未返回的异常 botId，仅自愈 1 次不死循环
    const callsAfterHeal = listBots.mock.calls.length
    serverSummaries = {
      ...serverSummaries,
      'bot:scn_ghost': makeSummary('bot:scn_ghost'),
    }
    act(() => {
      emit({ type: 'chats-changed', deviceId: 'dev-1' })
    })
    await waitFor(() => expect(listBots.mock.calls.length).toBe(callsAfterHeal + 1))

    act(() => {
      emit({ type: 'chats-changed', deviceId: 'dev-1' })
    })
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(listBots.mock.calls.length).toBe(callsAfterHeal + 1)
  })

  it('refreshes /api/bots and updates IDB botsSnapshot on foreground devices event', async () => {
    const cache = new PersistentCacheStore({ idbFactory: createInMemoryIdbFactory(), writeDebounceMs: 10 })
    await cache.setActiveWorkspaceId('ws_fg')
    setPersistentCacheForTest(cache)

    let serverBots = SIX_BOTS
    const listBots = vi.fn().mockImplementation(async () => ({ bots: serverBots }))
    const api = { bots: { listBots } } as unknown as ApiClient
    const listSummaries = vi.fn().mockResolvedValue({ summaries: {}, offlineBotIds: [] })
    const { conn, emit } = makeConnMock(listSummaries)

    const { result } = renderHook(() => useBots(api, 'authed', conn, true))
    await waitFor(() => expect(result.current.bots).toHaveLength(6))

    serverBots = SEVEN_BOTS
    act(() => {
      emit({ type: 'devices', devices: [] })
    })

    await waitFor(() =>
      expect(result.current.bots.some(b => b.id === 'bot:scn_mind_journal')).toBe(true),
    )
    await cache.flushAllPendingWrites()
    const meta = await cache.readMeta()
    expect(meta?.botsSnapshot?.map(b => b.id)).toContain('bot:scn_mind_journal')
  })
})
