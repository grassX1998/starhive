import {
  filterBotOwnedSubtasks,
  inferBotKindFromId,
  listActiveScenarioBotIdsFromBots,
  summarizeBotBoardCounts,
  type BotDefinition,
  type BotTagsPutRequest,
  type BotTagsRecord,
  type BotUpsertInput,
  type HostAgentSummary,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

import type { ApiClient } from '../api/client'
import type { UiConnection } from '../conn/UiConnection'
import type { AuthState } from '../state/appState'

export interface UseBotsResult {
  bots: BotDefinition[]
  tags: BotTagsRecord
  summaries: Record<string, HostAgentSummary>
  offlineBotIds: ReadonlySet<string>
  loading: boolean
  loaded: boolean
  refresh: () => Promise<void>
  upsertBot: (input: BotUpsertInput) => Promise<BotDefinition>
  archiveBot: (botId: string) => Promise<BotDefinition>
  putBotTags: (input: BotTagsPutRequest) => Promise<BotTagsRecord>
}

const EMPTY_TAGS: BotTagsRecord = { version: 1, deviceTags: {}, projectTags: {} }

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
  const [tags, setTags] = useState<BotTagsRecord>(EMPTY_TAGS)
  const [summaries, setSummaries] = useState<Record<string, HostAgentSummary>>({})
  const [offlineBotIds, setOfflineBotIds] = useState<ReadonlySet<string>>(() => new Set())
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refreshSummaries = useCallback(async (conn: UiConnection | null) => {
    if (conn === null) return
    try {
      const res = await conn.bot.listSummaries()
      setSummaries(res.summaries)
      setOfflineBotIds(new Set(res.offlineBotIds))
    } catch {
      // 旧端或离线状态静默容错
    }
  }, [])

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
    setLoading(true)
    try {
      const res = await api.bots.listBots()
      setBots(res.bots)
      setTags(res.tags)
    } catch {
      // 非 Zero-Hub 节点或旧版 web-server 降级为空列表
    } finally {
      setLoading(false)
      setLoaded(true)
    }
    if (connection !== null && connectionOpen) {
      await refreshSummaries(connection)
    }
  }, [api, auth, connection, connectionOpen, refreshSummaries])

  useEffect(() => {
    if (auth !== 'authed') {
      setBots([])
      setTags(EMPTY_TAGS)
      setSummaries({})
      setOfflineBotIds(new Set())
      setLoaded(false)
      return
    }
    void refresh()
  }, [auth, refresh])

  useEffect(() => {
    if (connection === null || !connectionOpen) return
    void refreshSummaries(connection)
    const unsubscribe = connection.subscribe(event => {
      if (event.type === 'bots-changed') {
        setBots(event.bots)
        setTags(event.tags)
        void refreshSummaries(connection)
        return
      }
      if (event.type === 'device') {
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
            return { ...prev, [botId]: { ...cur, turnState: 'idle' } }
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
          setSummaries(prev => {
            const cur = prev[botId]
            if (cur === undefined) return prev
            const knownBots = botsRef.current
            const matchedBot = knownBots.find(b => b.id === botId)
            const scoped = filterBotOwnedSubtasks(streamEv.board, {
              botId,
              botKind: matchedBot?.kind ?? inferBotKindFromId(botId),
              ...(knownBots.length > 0
                ? { listActiveScenarioBotIds: () => listActiveScenarioBotIdsFromBots(knownBots) }
                : {}),
            })
            const counts = summarizeBotBoardCounts(scoped)
            return {
              ...prev,
              [botId]: {
                ...cur,
                ...counts,
                pendingProposalsCount: streamEv.board.pendingProposalsCount,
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
  }, [connection, connectionOpen, refreshSummaries, scheduleRefreshSummaries])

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
      return res.bot
    },
    [api],
  )

  const putBotTags = useCallback(
    async (input: BotTagsPutRequest): Promise<BotTagsRecord> => {
      const res = await api.bots.putBotTags(input)
      setTags(res.tags)
      return res.tags
    },
    [api],
  )

  return {
    bots,
    tags,
    summaries,
    offlineBotIds,
    loading,
    loaded,
    refresh,
    upsertBot,
    archiveBot,
    putBotTags,
  }
}
