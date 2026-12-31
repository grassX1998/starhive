import {
  filterBotOwnedSubtasks,
  inferBotKindFromId,
  listActiveScenarioBotIdsFromBots,
  summarizeBotBoardCounts,
  type BotDefinition,
  type BotUpsertInput,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { ApiClient } from '../api/client'
import { getPersistentCache } from '../cache'
import type { UiConnection } from '../conn/UiConnection'
import type { AuthState } from '../state/appState'

export interface UseBotsResult {
  bots: BotDefinition[]
  summaries: Record<string, HostAgentSummary>
  offlineBotIds: ReadonlySet<string>
  confirmationsByBotId: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  confirmationsReady: boolean
  loading: boolean
  loaded: boolean
  refresh: () => Promise<void>
  upsertBot: (input: BotUpsertInput) => Promise<BotDefinition>
  archiveBot: (botId: string) => Promise<BotDefinition>
}

const BOTS_LIST_RETRY_DELAYS_MS = [1_500, 3_000, 6_000] as const

/**
 * 加载并实时同步集群 Scenario Bot 注册表（`/api/bots` + `bots.changed`）与各 Bot 运行摘要（`bot.listSummaries` + `bot.event`）。
 */
export function useBots(
  api: ApiClient,
  auth: AuthState,
  connection: UiConnection | null,
  connectionOpen: boolean,
): UseBotsResult {
  const [bots, setBots] = useState<BotDefinition[]>([])
  const botsRef = useRef<BotDefinition[]>([])
  botsRef.current = bots
  const authRef = useRef<AuthState>(auth)
  authRef.current = auth
  const [summaries, setSummaries] = useState<Record<string, HostAgentSummary>>({})
  const [offlineBotIds, setOfflineBotIds] = useState<ReadonlySet<string>>(() => new Set())
  const [confirmationsByBotId, setConfirmationsByBotId] = useState<
    Record<string, readonly HostAgentTaskConfirmation[]>
  >({})
  const [confirmationsReady, setConfirmationsReady] = useState(false)
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const mountedRef = useRef(true)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshSeqRef = useRef(0)
  const liveLoadedRef = useRef(false)
  const botsListInFlightRef = useRef(false)
  const botsListPendingRef = useRef(false)
  const botsListRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const botsListRetryAttemptRef = useRef(0)
  const lastHealedUnknownKeyRef = useRef('')

  const clearBotsListRetry = useCallback((resetAttempts = false) => {
    if (botsListRetryTimerRef.current !== null) {
      clearTimeout(botsListRetryTimerRef.current)
      botsListRetryTimerRef.current = null
    }
    if (resetAttempts) botsListRetryAttemptRef.current = 0
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      clearBotsListRetry(true)
    }
  }, [clearBotsListRetry])

  const refreshBotsList = useCallback(
    async (options?: { scheduleRetryOnError?: boolean; queueIfInFlight?: boolean }): Promise<boolean> => {
      if (authRef.current !== 'authed') return false
      if (botsListInFlightRef.current) {
        if (options?.queueIfInFlight !== false) botsListPendingRef.current = true
        return false
      }
      botsListInFlightRef.current = true
      setLoading(true)
      let succeeded = false
      try {
        const res = await api.bots.listBots()
        if (!mountedRef.current || authRef.current !== 'authed') return false
        liveLoadedRef.current = true
        clearBotsListRetry(true)
        setBots(res.bots)
        getPersistentCache().schedulePatchMeta({ botsSnapshot: res.bots })
        succeeded = true
      } catch {
        // 非 Zero-Hub 节点、旧版 web-server 或冷启瞬态失败：按需短退避重试，避免永久滞留旧 IDB 快照
        if (
          options?.scheduleRetryOnError === true &&
          mountedRef.current &&
          authRef.current === 'authed' &&
          !liveLoadedRef.current &&
          botsListRetryTimerRef.current === null
        ) {
          const delay = BOTS_LIST_RETRY_DELAYS_MS[botsListRetryAttemptRef.current]
          if (delay !== undefined) {
            botsListRetryAttemptRef.current += 1
            botsListRetryTimerRef.current = setTimeout(() => {
              botsListRetryTimerRef.current = null
              void refreshBotsList({ scheduleRetryOnError: true })
            }, delay)
          }
        }
      } finally {
        botsListInFlightRef.current = false
        if (mountedRef.current) {
          setLoading(false)
          setLoaded(true)
        }
        if (botsListPendingRef.current && mountedRef.current && authRef.current === 'authed') {
          botsListPendingRef.current = false
          void refreshBotsList()
        }
      }
      return succeeded
    },
    [api, clearBotsListRetry],
  )

  const refreshSummaries = useCallback(
    async (conn: UiConnection | null) => {
      if (conn === null) return
      const seq = ++refreshSeqRef.current
      try {
        const res = await conn.bot.listSummaries()
        if (seq !== refreshSeqRef.current) return
        const offlineSet = new Set(res.offlineBotIds)
        setSummaries(res.summaries)
        setOfflineBotIds(offlineSet)
        getPersistentCache().schedulePatchMeta({
          botSummariesSnapshot: res.summaries,
          offlineBotIdsSnapshot: [...offlineSet],
        })

        // 差集自愈：若 summaries / offlineBotIds 出现本地 bots 列表缺失的 botId 或尚未 live 加载，主动补拉 /api/bots
        const knownIds = new Set(botsRef.current.map(b => b.id))
        const unknownIds = [...new Set([...Object.keys(res.summaries), ...res.offlineBotIds])]
          .filter(id => !knownIds.has(id))
          .sort()
        if (unknownIds.length === 0) {
          lastHealedUnknownKeyRef.current = ''
          if (
            !liveLoadedRef.current &&
            botsListRetryTimerRef.current === null &&
            botsListRetryAttemptRef.current === 0
          ) {
            void refreshBotsList({ scheduleRetryOnError: true, queueIfInFlight: false })
          }
        } else {
          const unknownKey = unknownIds.join('\u0000')
          if (lastHealedUnknownKeyRef.current !== unknownKey) {
            lastHealedUnknownKeyRef.current = unknownKey
            void refreshBotsList({ scheduleRetryOnError: !liveLoadedRef.current })
          }
        }

        const idsToFetch: string[] = []
        const clearedIds: string[] = []
        for (const [botId, summary] of Object.entries(res.summaries)) {
          if (offlineSet.has(botId)) continue
          if ((summary.unconfirmedTasksCount ?? 0) > 0) idsToFetch.push(botId)
          else clearedIds.push(botId)
        }

        if (clearedIds.length > 0 || idsToFetch.length === 0) {
          setConfirmationsByBotId(prev => {
            let changed = false
            const next = { ...prev }
            for (const botId of clearedIds) {
              if ((next[botId]?.length ?? 0) > 0) {
                next[botId] = []
                changed = true
              }
            }
            for (const botId of Object.keys(next)) {
              if (!(botId in res.summaries) || offlineSet.has(botId)) {
                delete next[botId]
                changed = true
              }
            }
            return changed ? next : prev
          })
        }

        if (idsToFetch.length > 0 && typeof conn.bot?.get === 'function') {
          const fetched = await Promise.all(
            idsToFetch.map(async botId => {
              try {
                const detail = await conn.bot.get(botId)
                return [botId, detail.board.pendingTaskConfirmations ?? []] as const
              } catch {
                return null
              }
            }),
          )
          if (seq !== refreshSeqRef.current) return
          setConfirmationsByBotId(prev => {
            const next = { ...prev }
            for (const pair of fetched) {
              if (pair !== null) next[pair[0]] = pair[1]
            }
            return next
          })
        }
        if (seq === refreshSeqRef.current) setConfirmationsReady(true)
      } catch {
        // 旧端或离线状态静默容错
      }
    },
    [refreshBotsList],
  )

  const scheduleRefreshSummaries = useCallback(
    (conn: UiConnection, delayMs = 240) => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null
        void refreshSummaries(conn)
      }, delayMs)
    },
    [refreshSummaries],
  )

  const refresh = useCallback(async () => {
    if (auth !== 'authed') return
    clearBotsListRetry(true)
    await refreshBotsList({ scheduleRetryOnError: true })
    if (connection !== null && connectionOpen) {
      await refreshSummaries(connection)
    }
  }, [auth, clearBotsListRetry, connection, connectionOpen, refreshBotsList, refreshSummaries])

  useEffect(() => {
    if (auth !== 'authed') {
      liveLoadedRef.current = false
      botsListPendingRef.current = false
      lastHealedUnknownKeyRef.current = ''
      clearBotsListRetry(true)
      setBots([])
      setSummaries({})
      setOfflineBotIds(new Set())
      setConfirmationsByBotId({})
      setConfirmationsReady(false)
      setLoaded(false)
      return
    }
    let cancelled = false
    if (getPersistentCache().isAvailable()) {
      void getPersistentCache().readMeta().then(meta => {
        if (cancelled || liveLoadedRef.current || meta === null) return
        if (meta.botsSnapshot !== undefined && meta.botsSnapshot.length > 0) {
          setBots(prev => (prev.length === 0 ? meta.botsSnapshot! : prev))
          setLoaded(true)
        }
        if (meta.botSummariesSnapshot !== undefined) {
          setSummaries(prev => (Object.keys(prev).length === 0 ? meta.botSummariesSnapshot! : prev))
        }
        if (meta.offlineBotIdsSnapshot !== undefined) {
          setOfflineBotIds(prev => (prev.size === 0 ? new Set(meta.offlineBotIdsSnapshot!) : prev))
        }
      })
    }
    void refresh()
    return () => {
      cancelled = true
    }
  }, [auth, clearBotsListRetry, refresh])

  useEffect(() => {
    if (connection === null || !connectionOpen) return
    void refreshSummaries(connection)
    const unsubscribe = connection.subscribe(event => {
      if (event.type === 'bots-changed') {
        liveLoadedRef.current = true
        lastHealedUnknownKeyRef.current = ''
        clearBotsListRetry(true)
        setBots(event.bots)
        getPersistentCache().schedulePatchMeta({ botsSnapshot: event.bots })
        void refreshSummaries(connection)
        return
      }
      if (event.type === 'devices') {
        void refreshBotsList({ scheduleRetryOnError: !liveLoadedRef.current })
        scheduleRefreshSummaries(connection, 120)
        return
      }
      if (event.type === 'device') {
        if (!liveLoadedRef.current) {
          void refreshBotsList({ scheduleRetryOnError: true, queueIfInFlight: false })
        }
        scheduleRefreshSummaries(connection, 120)
        return
      }
      if (event.type === 'chats-changed' || event.type === 'task-remote-status') {
        scheduleRefreshSummaries(connection, 240)
        return
      }
      if (event.type === 'bot-event') {
        const { botId, event: streamEv } = event
        if (streamEv.type === 'turn_start') {
          setSummaries(prev => {
            const cur = prev[botId]
            if (cur === undefined) return prev
            return { ...prev, [botId]: { ...cur, turnState: 'running' } }
          })
          return
        }
        if (streamEv.type === 'turn_end') {
          setSummaries(prev => {
            const cur = prev[botId]
            if (cur === undefined) return prev
            const preview = streamEv.aborted !== true ? streamEv.replyPreview : undefined
            return {
              ...prev,
              [botId]: {
                ...cur,
                turnState: 'idle',
                ...(preview !== undefined
                  ? {
                      lastSeq: Math.max(cur.lastSeq, preview.seq),
                      lastAssistantReply: {
                        seq: preview.seq,
                        origin: preview.origin,
                        preview: preview.text,
                      },
                      ...(preview.text.trim().length > 0 ? { previewText: preview.text } : {}),
                    }
                  : {}),
              },
            }
          })
          return
        }
        if (streamEv.type === 'summary_updated') {
          setSummaries(prev => {
            const cur = prev[botId]
            return {
              ...prev,
              [botId]: {
                ...streamEv.summary,
                hostId: botId,
                title: cur?.title ?? streamEv.summary.title,
              },
            }
          })
          return
        }
        if (streamEv.type === 'state_board') {
          const knownBots = botsRef.current
          const matchedBot = knownBots.find(b => b.id === botId)
          const scoped = filterBotOwnedSubtasks(streamEv.board, {
            botId,
            botKind: matchedBot?.kind ?? inferBotKindFromId(botId),
            ...(knownBots.length > 0
              ? { listActiveScenarioBotIds: () => listActiveScenarioBotIdsFromBots(knownBots) }
              : {}),
          })
          setConfirmationsByBotId(prev => ({
            ...prev,
            [botId]: scoped.confirmations,
          }))
          setSummaries(prev => {
            const cur = prev[botId]
            if (cur === undefined) return prev
            const counts = summarizeBotBoardCounts(scoped)
            return {
              ...prev,
              [botId]: {
                ...cur,
                ...counts,
                enabledCronsCount: streamEv.board.enabledCronsCount,
              },
            }
          })
          return
        }
        if (streamEv.type === 'entry_appended') {
          setSummaries(prev => {
            const cur = prev[botId]
            if (cur === undefined) return prev
            const previewText =
              streamEv.entry.kind === 'assistant' || streamEv.entry.kind === 'user'
                ? streamEv.entry.text.slice(0, 120)
                : cur.previewText
            return {
              ...prev,
              [botId]: {
                ...cur,
                lastSeq: Math.max(cur.lastSeq, streamEv.entry.seq),
                updatedAt: streamEv.entry.at,
                ...(previewText !== undefined ? { previewText } : {}),
              },
            }
          })
        }
      }
    })
    return () => {
      unsubscribe()
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [
    clearBotsListRetry,
    connection,
    connectionOpen,
    refreshBotsList,
    refreshSummaries,
    scheduleRefreshSummaries,
  ])

  const upsertBot = useCallback(
    async (input: BotUpsertInput): Promise<BotDefinition> => {
      const res = await api.bots.upsertBot(input)
      setBots(prev => {
        const exists = prev.some(b => b.id === res.bot.id)
        return exists ? prev.map(b => (b.id === res.bot.id ? res.bot : b)) : [...prev, res.bot]
      })
      if (connection !== null && connectionOpen) {
        void refreshSummaries(connection)
      }
      return res.bot
    },
    [api, connection, connectionOpen, refreshSummaries],
  )

  const archiveBot = useCallback(
    async (botId: string): Promise<BotDefinition> => {
      const res = await api.bots.archiveBot(botId)
      setBots(prev => prev.filter(b => b.id !== botId))
      setSummaries(prev => {
        if (!(botId in prev)) return prev
        const next = { ...prev }
        delete next[botId]
        return next
      })
      setConfirmationsByBotId(prev => {
        if (!(botId in prev)) return prev
        const next = { ...prev }
        delete next[botId]
        return next
      })
      return res.bot
    },
    [api],
  )

  return {
    bots,
    summaries,
    offlineBotIds,
    confirmationsByBotId,
    confirmationsReady,
    loading,
    loaded,
    refresh,
    upsertBot,
    archiveBot,
  }
}
