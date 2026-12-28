import type {
  BotDefinition,
  ChatSummary,
  DeviceSummary,
  HostAgentScope,
  HostAgentSummary,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { act, render, renderHook, waitFor } from '@testing-library/react'
import { useMemo } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiClient } from '../api/client'
import { clearAllInMemoryChatCaches } from '../chatCore'
import { createBotConnectionAdapter } from '../components/bot/botConnectionAdapter'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { useBots } from '../hooks/useBots'
import { useDeviceChats } from '../hooks/useDeviceChats'
import { MobileBotsView } from '../mobile/MobileBotsView'
import { createInMemoryIdbFactory } from '../test/inMemoryIdb'
import { PersistentCacheStore, setPersistentCacheForTest } from './persistentStore'

const DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

function makeEntry(seq: number, text: string): HostAgentTranscriptEntry {
  return {
    seq,
    kind: 'assistant',
    text,
    at: '2026-12-28T00:00:00.000Z',
  } as HostAgentTranscriptEntry
}

function makeSummary(hostId: string, lastSeq: number, contextStartSeq = 0): HostAgentSummary {
  return {
    hostId,
    deviceId: 'dev-1',
    scope: DEVICE_SCOPE,
    title: hostId,
    turnState: 'idle',
    lastSeq,
    contextStartSeq,
    updatedAt: '2026-12-28T00:00:00.000Z',
  } as unknown as HostAgentSummary
}

function entryText(entry: HostAgentTranscriptEntry | undefined): string {
  return entry !== undefined && 'text' in entry ? entry.text : ''
}

function makeMockBotConnection(opts: {
  onSubscribe: (botId: string, fromSeq?: number) => Promise<{
    summary: HostAgentSummary
    entries: HostAgentTranscriptEntry[]
    hasMore?: boolean
  }>
}) {
  const subscribeSpy = vi.fn(async (botId: string, fromSeq?: number) => {
    const res = await opts.onSubscribe(botId, fromSeq)
    return {
      hostId: botId,
      summary: res.summary,
      board: {
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [],
        enabledCronsCount: 0,
      },
      entries: res.entries,
      hasMore: res.hasMore ?? false,
    }
  })
  const conn = {
    subscribe: vi.fn(() => () => undefined),
    bot: {
      subscribe: subscribeSpy,
      unsubscribe: vi.fn(async () => undefined),
      get: vi.fn(async (botId: string) => ({
        summary: makeSummary(botId, 0),
        board: {
          activeTasks: [],
          pendingDecisions: [],
          pendingTaskConfirmations: [],
          enabledCronsCount: 0,
        },
        models: [],
        memory: '',
        projectMemories: {},
      })),
      listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
      listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [], taskMeta: {} })),
      listSummaries: vi.fn(async () => ({ summaries: {}, offlineBotIds: [] })),
      ideas: { list: vi.fn(async () => ({ ideas: [] })) },
      ui: { listPages: vi.fn(async () => ({ pages: [], rev: 'r1', lastKnownGoodCommit: null })) },
    },
  } as unknown as UiConnection
  return { conn, subscribeSpy }
}

afterEach(() => {
  setPersistentCacheForTest(null)
  clearAllInMemoryChatCaches()
})

describe('跨端 SWR 缓存集成与增量游标同步', () => {
  it('切换 Bot 重建 createBotConnectionAdapter 时命中同一底层 UiConnection 缓存且携带 fromSeq 增量同步', async () => {
    const { conn, subscribeSpy } = makeMockBotConnection({
      onSubscribe: async (botId, fromSeq) => {
        if (botId === 'bot:alpha') {
          if (fromSeq === 2) {
            return { summary: makeSummary(botId, 3), entries: [makeEntry(3, 'alpha-delta')] }
          }
          return {
            summary: makeSummary(botId, 2),
            entries: [makeEntry(1, 'alpha-1'), makeEntry(2, 'alpha-2')],
          }
        }
        return {
          summary: makeSummary(botId, 1),
          entries: [makeEntry(1, 'beta-1')],
        }
      },
    })

    const { result, rerender } = renderHook(
      ({ botId }) => {
        // 模拟 MobileBotWorkspace：每次切换 botId 都会重建全新的 createBotConnectionAdapter Proxy
        const adapted = useMemo(() => createBotConnectionAdapter(conn, botId, 'dev-1'), [botId])
        return useHostAgentSession({
          enabled: true,
          connection: adapted,
          deviceId: 'dev-1',
          scope: DEVICE_SCOPE,
          botId,
          onToast: vi.fn(),
        })
      },
      { initialProps: { botId: 'bot:alpha' } },
    )

    await waitFor(() => expect(result.current.entries).toHaveLength(2))
    expect(result.current.scopeKey).toBe('bot:bot:alpha')
    expect(subscribeSpy).toHaveBeenCalledWith('bot:alpha', undefined)

    // 切到同宿主设备的另一个 Bot（bot:beta），不与 bot:alpha 串台
    rerender({ botId: 'bot:beta' })
    await waitFor(() => expect(entryText(result.current.entries[0])).toBe('beta-1'))
    expect(result.current.scopeKey).toBe('bot:bot:beta')

    // 切回 bot:alpha（全新 Proxy 实例）：0ms 命中内存 SWR 缓存，且仅带 fromSeq=2 拉取增量
    rerender({ botId: 'bot:alpha' })
    expect(result.current.entries.map(e => e.seq)).toEqual([1, 2])
    expect(result.current.loading).toBe(false)

    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([1, 2, 3]))
    expect(subscribeSpy).toHaveBeenLastCalledWith('bot:alpha', 2)
  })

  it('冷启动从 IndexedDB 秒开快照、携带 cached.lastSeq 增量合入，并在 contextStartSeq 推进时自动失效重拉', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 10 })
    await store.setActiveWorkspaceId('ws-cold')
    await store.writeHostAgentSnapshot('bot:bot:starhive', {
      summary: makeSummary('bot:starhive', 2, 0),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(1, 'cached-1'), makeEntry(2, 'cached-2')],
      hasMore: true,
    })
    setPersistentCacheForTest(store)

    let serverEpoch = 0
    const { conn, subscribeSpy } = makeMockBotConnection({
      onSubscribe: async (botId, fromSeq) => {
        if (serverEpoch === 0) {
          expect(fromSeq).toBe(2)
          return {
            summary: makeSummary(botId, 3, 0),
            entries: [makeEntry(3, 'live-delta-3')],
            hasMore: false,
          }
        }
        // 服务端清空上下文后 contextStartSeq 推进到 10
        if (fromSeq !== undefined) {
          return {
            summary: makeSummary(botId, 11, 10),
            entries: [],
            hasMore: false,
          }
        }
        return {
          summary: makeSummary(botId, 11, 10),
          entries: [makeEntry(11, 'post-clear-11')],
          hasMore: false,
        }
      },
    })

    const adapted = createBotConnectionAdapter(conn, 'bot:starhive', 'dev-1')
    const { result } = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: adapted,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        botId: 'bot:starhive',
        onToast: vi.fn(),
      }),
    )

    // 先合并 IDB 快照 [1, 2] 与增量 [3] -> [1, 2, 3]，并保留 hasMore=true
    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([1, 2, 3]))
    expect(result.current.hasMore).toBe(true)
    expect(subscribeSpy).toHaveBeenCalledWith('bot:starhive', 2)

    // 模拟远端清空上下文（contextStartSeq: 0 -> 10）：自动失效旧缓存并全量重拉 [11]
    serverEpoch = 1
    await act(async () => {
      await result.current.reloadAll({ clearStream: true })
    })
    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([11]))
    expect(entryText(result.current.entries[0])).toBe('post-clear-11')
    expect(subscribeSpy).toHaveBeenLastCalledWith('bot:starhive', undefined)
  })

  it('useBots 与 useDeviceChats 冷启动优先回显 IDB meta 与 deviceChatsIndex 快照', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 10 })
    await store.setActiveWorkspaceId('ws-boot')
    const cachedBot = { id: 'bot:ops', name: 'Ops', hostDeviceId: 'dev-1', kind: 'scenario' } as BotDefinition
    const cachedSummary = makeSummary('bot:ops', 5)
    await store.patchMeta({
      botsSnapshot: [cachedBot],
      botSummariesSnapshot: { 'bot:ops': cachedSummary },
      offlineBotIdsSnapshot: [],
    })
    await store.writeDeviceChatsIndex('dev-1', [
      { chatId: 'chat-cached', title: 'Cached Task', updatedAt: '2026-12-28T00:00:00Z' } as ChatSummary,
    ])
    setPersistentCacheForTest(store)

    // 模拟慢网络（Promise 永不 resolve），验证无需等网络即完成 IDB 秒开
    const pendingApi = {
      bots: { listBots: vi.fn(() => new Promise(() => undefined)) },
    } as unknown as ApiClient
    const botsHook = renderHook(() => useBots(pendingApi, 'authed', null, false))
    await waitFor(() => expect(botsHook.result.current.bots).toHaveLength(1))
    expect(botsHook.result.current.bots[0]?.id).toBe('bot:ops')
    expect(botsHook.result.current.summaries['bot:ops']?.lastSeq).toBe(5)

    const devices = [{ deviceId: 'dev-1', hostname: 'box', status: 'online' } as DeviceSummary]
    const chatsHook = renderHook(() =>
      useDeviceChats({ connection: null, connectionOpen: false, devices, projects: [] }),
    )
    await waitFor(() => expect(chatsHook.result.current.chatsByDevice['dev-1']).toHaveLength(1))
    expect(chatsHook.result.current.chatsByDevice['dev-1']?.[0]?.chatId).toBe('chat-cached')
  })

  it('MobileBotsView 不再发起 2N 并发 bot.ideas.list / bot.ui.listPages 请求风暴', () => {
    const ideasList = vi.fn(async () => ({ ideas: [] }))
    const listPages = vi.fn(async () => ({ pages: [], rev: 'r1', lastKnownGoodCommit: null }))
    const conn = {
      bot: { ideas: { list: ideasList }, ui: { listPages } },
    } as unknown as UiConnection
    const bots: BotDefinition[] = [
      { id: 'bot:1', name: 'Bot 1', hostDeviceId: 'dev-1', kind: 'starhive' } as BotDefinition,
      { id: 'bot:2', name: 'Bot 2', hostDeviceId: 'dev-1', kind: 'scenario' } as BotDefinition,
      { id: 'bot:3', name: 'Bot 3', hostDeviceId: 'dev-1', kind: 'scenario' } as BotDefinition,
    ]
    const devices = [{ deviceId: 'dev-1', hostname: 'node-1', status: 'online' } as DeviceSummary]
    render(
      <MobileBotsView
        bots={bots}
        botSummaries={{}}
        offlineBotIds={new Set()}
        devices={devices}
        connection={conn}
        connectionOpen={true}
        onOpenBot={vi.fn()}
      />,
    )
    expect(ideasList).not.toHaveBeenCalled()
    expect(listPages).not.toHaveBeenCalled()
  })
})
