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
import {
  clearAllInMemoryChatCaches,
  readCachedHostAgent,
  writeCachedHostAgent,
} from '../chatCore'
import { createBotConnectionAdapter } from '../components/bot/botConnectionAdapter'
import { useHostAgentSession } from '../components/hostAgent/useHostAgentSession'
import type { ConnectionEvent } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { useBots } from '../hooks/useBots'
import { useDeviceChats } from '../hooks/useDeviceChats'
import { MobileBotsView } from '../mobile/MobileBotsView'
import { useMobileBotDecisions } from '../mobile/useMobileBotDecisions'
import { useMobileBotFlows } from '../mobile/useMobileBotTaskActions'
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

  it('复用 hook 实例快切 Bot（A→B→C→B）绝不把 A 状态写入 B 的内存 SWR 或 IDB，也不触发 fromSeq 错位混拼', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 15 })
    await store.setActiveWorkspaceId('ws-switch-race')
    setPersistentCacheForTest(store)

    let releaseBetaFirst = (): void => undefined
    let betaCalls = 0
    const { conn, subscribeSpy } = makeMockBotConnection({
      onSubscribe: async (botId, fromSeq) => {
        if (botId === 'bot:alpha') {
          return {
            summary: makeSummary(botId, 10),
            entries: [makeEntry(9, 'alpha-9'), makeEntry(10, 'alpha-10')],
          }
        }
        if (botId === 'bot:beta') {
          betaCalls += 1
          if (betaCalls === 1) {
            await new Promise<void>(resolve => { releaseBetaFirst = resolve })
          }
          // 若前端被污染而传了 fromSeq=10，beta（lastSeq=3）将返回空增量
          const entries = fromSeq !== undefined && fromSeq >= 3 ? [] : [makeEntry(1, 'beta-1'), makeEntry(3, 'beta-3')]
          return { summary: makeSummary(botId, 3), entries }
        }
        return { summary: makeSummary(botId, 1), entries: [makeEntry(1, 'gamma-1')] }
      },
    })

    const { result, rerender } = renderHook(
      ({ botId }) => {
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

    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([9, 10]))

    // 切到 bot:beta（其首次 subscribe 挂起）：同 commit 内绝不能把 alpha 写入 beta 缓存桶
    rerender({ botId: 'bot:beta' })
    expect(readCachedHostAgent(conn, 'bot:bot:beta')).toBeUndefined()
    // 等超过 writeDebounceMs（15ms），确认 IDB 中 bot:beta 仍为空（未被 alpha 幽灵定时器写脏）
    await new Promise(resolve => setTimeout(resolve, 40))
    expect(await store.readHostAgentSnapshot('bot:bot:beta')).toBeNull()

    // 在 beta 尚未返回前切到 gamma，再切回 beta
    rerender({ botId: 'bot:gamma' })
    await waitFor(() => expect(entryText(result.current.entries[0])).toBe('gamma-1'))

    rerender({ botId: 'bot:beta' })
    releaseBetaFirst()
    await waitFor(() => expect(result.current.entries.map(e => entryText(e))).toEqual(['beta-1', 'beta-3']))
    // 断言对 bot:beta 的每次 subscribe 从未携带 alpha 的 lastSeq=10
    const betaSubCalls = subscribeSpy.mock.calls.filter(([id]) => id === 'bot:beta')
    expect(betaSubCalls.length).toBeGreaterThanOrEqual(2)
    for (const [, fromSeq] of betaSubCalls) {
      expect(fromSeq).toBeUndefined()
    }
  })

  it('历史遗留的跨 Bot 污染 SWR/IDB 快照在打开目标 Bot 时自动丢弃自愈', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 10 })
    await store.setActiveWorkspaceId('ws-self-heal')
    // 注入一条历史被污染的 IDB 快照：key 是 bot:beta，但 summary.hostId 是 bot:alpha
    await store.writeHostAgentSnapshot('bot:bot:beta', {
      summary: makeSummary('bot:alpha', 10),
      board: null,
      crons: [],
      recentRuns: [],
      models: [],
      entries: [makeEntry(10, 'stale-alpha-10')],
      hasMore: false,
    })
    setPersistentCacheForTest(store)

    const { conn, subscribeSpy } = makeMockBotConnection({
      onSubscribe: async (botId, fromSeq) => ({
        summary: makeSummary(botId, 2),
        entries: fromSeq === undefined ? [makeEntry(1, 'clean-beta-1'), makeEntry(2, 'clean-beta-2')] : [],
      }),
    })
    // 同时向内存 SWR 注入脏快照
    writeCachedHostAgent(conn, 'bot:bot:beta', {
      summary: makeSummary('bot:alpha', 10),
      board: null,
      models: [],
      entries: [makeEntry(10, 'stale-alpha-mem')],
      hasMore: false,
      memoryDraft: '',
      projectMemories: {},
      queue: [],
      queueSupported: false,
    })

    const adapted = createBotConnectionAdapter(conn, 'bot:beta', 'dev-1')
    const { result } = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: adapted,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        botId: 'bot:beta',
        onToast: vi.fn(),
      }),
    )

    // 脏快照被拦截：不渲染 stale-alpha，并以 fromSeq=undefined 全量拉回 beta 真实记录
    expect(result.current.entries).toEqual([])
    await waitFor(() => expect(result.current.entries.map(e => entryText(e))).toEqual(['clean-beta-1', 'clean-beta-2']))
    expect(subscribeSpy).toHaveBeenCalledWith('bot:beta', undefined)
  })

  it('移动端 useMobileBotFlows 与 useMobileBotDecisions 切 Bot 时隔离异步响应与忙碌态', async () => {
    let resolveFlowsA: (v: { flows: Array<{ id: string }>; recentRuns: [] }) => void = () => undefined
    let resolveApproveA: () => void = () => undefined
    const conn = {
      bot: {
        listFlows: vi.fn((botId: string) =>
          botId === 'bot:a'
            ? new Promise(resolve => { resolveFlowsA = resolve })
            : Promise.resolve({ flows: [{ id: 'flow-b' }], recentRuns: [] }),
        ),
      },
      approveChat: vi.fn(() => new Promise<void>(resolve => { resolveApproveA = resolve })),
    } as unknown as UiConnection

    const flowsHook = renderHook(
      ({ botId }) =>
        useMobileBotFlows({
          botId,
          connection: conn,
          online: true,
          runAction: async fn => fn(() => true),
          onToast: vi.fn(),
        }),
      { initialProps: { botId: 'bot:a' } },
    )

    flowsHook.rerender({ botId: 'bot:b' })
    await waitFor(() => expect(flowsHook.result.current.flows.map(f => f.id)).toEqual(['flow-b']))
    // bot:a 的慢响应晚到，不应覆盖 bot:b 的 flows
    await act(async () => {
      resolveFlowsA({ flows: [{ id: 'flow-a-stale' }], recentRuns: [] })
      await Promise.resolve()
    })
    expect(flowsHook.result.current.flows.map(f => f.id)).toEqual(['flow-b'])

    // 验证 useMobileBotDecisions 切 Bot 重置 busy 且旧回调不触发新 Bot reloadAll
    const reloadA = vi.fn(async () => undefined)
    const reloadB = vi.fn(async () => undefined)
    const makeSession = (scopeKey: string, reloadAll: () => Promise<void>) =>
      ({
        scopeKey,
        board: null,
        queue: [],
        queueSupported: true,
        reloadAll,
      }) as unknown as Parameters<typeof useMobileBotDecisions>[0]['session']

    const decHook = renderHook(
      ({ scopeKey, reloadAll }) =>
        useMobileBotDecisions({
          connection: conn,
          adaptedConn: conn as unknown as import('../components/bot/botConnectionAdapter').BotAdaptedConnection,
          hostDeviceId: 'dev-1',
          scope: DEVICE_SCOPE,
          online: true,
          canWrite: true,
          isRunning: false,
          sending: false,
          setSending: vi.fn(),
          session: makeSession(scopeKey, reloadAll),
          bridge: { haptic: vi.fn() } as unknown as Parameters<typeof useMobileBotDecisions>[0]['bridge'],
          pinToBottom: vi.fn(),
          startReply: vi.fn(),
          setDraft: vi.fn(),
          openChatPane: vi.fn(),
          focusComposer: vi.fn(),
          onToast: vi.fn(),
        }),
      { initialProps: { scopeKey: 'bot:bot:a', reloadAll: reloadA } },
    )

    let approvePromise: Promise<void> | undefined
    act(() => {
      approvePromise = decHook.result.current.handleApproveDecision(
        {
          chatId: 'c1',
          requestId: 'r1',
          kind: 'approval',
          summary: 'cmd',
          projectPath: '/p',
          taskTitle: 't',
          createdAt: '2026-12-29T00:00:00.000Z',
        },
        'once',
      )
    })
    expect(decHook.result.current.busyDecisionKey).toBe('c1:r1')

    decHook.rerender({ scopeKey: 'bot:bot:b', reloadAll: reloadB })
    expect(decHook.result.current.busyDecisionKey).toBeNull()

    await act(async () => {
      resolveApproveA()
      await approvePromise
    })
    expect(reloadB).not.toHaveBeenCalled()
  })

  it('发送消息拿到 acceptedSeq/queued 回执时即便已切 Bot 卸载也直写原 Bot SWR+IDB，且冷启动水合恢复 queue 与卸载 flush', async () => {
    const idb = createInMemoryIdbFactory()
    const store = new PersistentCacheStore({ idbFactory: idb, writeDebounceMs: 5000 })
    await store.setActiveWorkspaceId('ws-send-cache')
    setPersistentCacheForTest(store)

    const { conn } = makeMockBotConnection({
      onSubscribe: async botId => ({
        summary: makeSummary(botId, 2),
        entries: [makeEntry(1, `${botId}-1`), makeEntry(2, `${botId}-2`)],
      }),
    })

    const adaptedA = createBotConnectionAdapter(conn, 'bot:alpha', 'dev-1')
    const hookA = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: adaptedA,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        botId: 'bot:alpha',
        onToast: vi.fn(),
      }),
    )

    await waitFor(() => expect(hookA.result.current.entries).toHaveLength(2))
    const recordReceipt = hookA.result.current.recordSendReceipt

    // 在 5000ms 防抖窗口内切 Bot 卸载：cleanup 自动 flush，不丢快照
    hookA.unmount()
    await waitFor(async () => {
      const flushed = await store.readHostAgentSnapshot('bot:bot:alpha')
      expect(flushed?.entries.map(e => e.seq)).toEqual([1, 2])
    })

    // 模拟在卸载/切 Bot 后才收到 hostAgent.send 的 acceptedSeq=3 与 queued 回执
    recordReceipt({
      connection: adaptedA,
      scopeKey: 'bot:bot:alpha',
      resolvedBotId: 'bot:alpha',
      text: '刚发的用户消息',
      res: { hostId: 'bot:alpha', acceptedSeq: 3 },
    })
    recordReceipt({
      connection: adaptedA,
      scopeKey: 'bot:bot:alpha',
      resolvedBotId: 'bot:alpha',
      text: '排队中的补充消息',
      delivery: 'queue',
      clientMessageId: 'cm-queued-1',
      res: { hostId: 'bot:alpha', outcome: 'queued', clientMessageId: 'cm-queued-1' },
    })

    // 内存 SWR 立即包含刚发的消息（seq=3）和排队消息
    const memSnap = readCachedHostAgent(conn, 'bot:bot:alpha')
    expect(memSnap?.entries.map(e => e.seq)).toEqual([1, 2, 3])
    expect(entryText(memSnap?.entries[2])).toBe('刚发的用户消息')
    expect(memSnap?.queue?.map(q => q.clientMessageId)).toEqual(['cm-queued-1'])

    // 等待 IDB 写入完成，然后清空内存 SWR 模拟冷启动，验证 IDB 水合恢复用户消息与 queue
    await waitFor(async () => {
      const idbSnap = await store.readHostAgentSnapshot('bot:bot:alpha')
      expect(idbSnap?.entries.map(e => e.seq)).toEqual([1, 2, 3])
      expect(idbSnap?.queue?.map(q => q.clientMessageId)).toEqual(['cm-queued-1'])
    })

    clearAllInMemoryChatCaches()
    // 慢网络（subscribe 挂起），验证冷启动从 IDB 直接回显刚发的用户消息与排队条
    const slowConn = {
      ...conn,
      bot: {
        ...conn.bot,
        subscribe: vi.fn(() => new Promise(() => undefined)),
      },
    } as unknown as UiConnection
    const adaptedSlow = createBotConnectionAdapter(slowConn, 'bot:alpha', 'dev-1')
    const coldHook = renderHook(() =>
      useHostAgentSession({
        enabled: true,
        connection: adaptedSlow,
        deviceId: 'dev-1',
        scope: DEVICE_SCOPE,
        botId: 'bot:alpha',
        onToast: vi.fn(),
      }),
    )

    await waitFor(() => expect(coldHook.result.current.entries.map(e => e.seq)).toEqual([1, 2, 3]))
    expect(entryText(coldHook.result.current.entries[2])).toBe('刚发的用户消息')
    expect(coldHook.result.current.queueSupported).toBe(true)
    expect(coldHook.result.current.queue.map(q => q.preview)).toEqual(['排队中的补充消息'])
  })

  it('切 Bot 时在途 subscribe 尚未返回即刻触发 unsubscribe，且 WS 断线重连后携带 fromSeq 补齐不丢消息', async () => {
    let releaseAlphaSub = (): void => undefined
    let betaSeq = 1
    const emptyBoard = {
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }
    const listeners = new Set<(ev: ConnectionEvent) => void>()
    const unsubscribeSpy = vi.fn(async () => ({}))
    const subscribeSpy = vi.fn(async (botId: string, fromSeq?: number) => {
      if (botId === 'bot:alpha') {
        await new Promise<void>(resolve => { releaseAlphaSub = resolve })
        return { summary: makeSummary(botId, 1), board: emptyBoard, entries: [makeEntry(1, 'a-1')], hasMore: false }
      }
      if (fromSeq === 1 && betaSeq === 2) {
        return { summary: makeSummary(botId, 2), board: emptyBoard, entries: [makeEntry(2, 'b-missed-during-offline')], hasMore: false }
      }
      return { summary: makeSummary(botId, 1), board: emptyBoard, entries: [makeEntry(1, 'b-1')], hasMore: false }
    })
    const conn = {
      subscribe: (fn: (ev: ConnectionEvent) => void) => {
        listeners.add(fn)
        return () => { listeners.delete(fn) }
      },
      bot: {
        subscribe: subscribeSpy,
        unsubscribe: unsubscribeSpy,
        get: vi.fn(async (botId: string) => ({ summary: makeSummary(botId, 1), board: emptyBoard, models: [], memory: '' })),
        listCrons: vi.fn(async () => ({ jobs: [], recentRuns: [] })),
        listTriggers: vi.fn(async () => ({ triggers: [], recentRuns: [], taskMeta: {} })),
      },
    } as unknown as UiConnection

    const { result, rerender } = renderHook(
      ({ botId }) => {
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

    // bot:alpha 的 subscribe 仍在途时立即切到 bot:beta，应 0ms 立即发出 unsubscribe('bot:alpha')
    await waitFor(() => expect(subscribeSpy).toHaveBeenCalledWith('bot:alpha', undefined))
    rerender({ botId: 'bot:beta' })
    expect(unsubscribeSpy).toHaveBeenCalledWith('bot:alpha')
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1)

    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([1]))
    // 迟到的 alpha subscribe 返回后不应重复调用 unsubscribe
    await act(async () => {
      releaseAlphaSub()
      await Promise.resolve()
    })
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1)

    // 模拟 WS 断线重连（state: 'open'），前端应携带当前 lastSeq=1 重新 subscribe 补齐离线期间错过的 seq=2
    betaSeq = 2
    act(() => {
      for (const fn of listeners) fn({ type: 'state', state: 'open' })
    })
    await waitFor(() => expect(result.current.entries.map(e => e.seq)).toEqual([1, 2]))
    expect(subscribeSpy).toHaveBeenLastCalledWith('bot:beta', 1)
  })
})
