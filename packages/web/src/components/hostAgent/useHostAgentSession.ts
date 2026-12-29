import {
  humanizeInplaceLockedError, type HostAgentModelOption, type HostAgentQueueItem, type HostAgentScope,
  type HostAgentStateBoard, type HostAgentSummary, type HostAgentTranscriptEntry,
  type TaskTriggerRecord, type TaskTriggerRunRecord, type TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getPersistentCache, type PersistedHostAgentSnapshot } from '../../cache'
import { getAdaptedBotId, readCachedHostAgent } from '../../chatCore'
import type { BotAdaptedConnection } from '../bot/botConnectionAdapter'
import { CHAT_UI } from '../../copy'
import { useVisibilityRefresh } from '../../hooks/useVisibilityRefresh'
import { createStreamDeltaBatcher, type StreamDeltaBatcher } from '../../lib/rafBatcher'
import {
  HOST_AGENT_TRANSIENT_RETRY_DELAYS_MS, appendLiveToolStart, applyBoardToSummary, applyCancelledTriggers,
  canAppendEntryContiguously, evaluateSubscribeSyncHealth, isHostAgentEntriesHealthy, isHostAgentSnapshotOwnedByBot,
  isHostAgentTransientError, isHostAgentUnsupportedError, markLiveToolEnded, mergeEntriesAfterEpoch,
  mergeEntriesBySeq, normalizeHostPath, persistHostAgentScopeSnapshot, pickHostAgentSessionView,
  pickOwnedCachedSnapshot, purgeHostAgentScopeCache, recordHostAgentSendReceipt, resolveRetryFailedTurnMessage,
  sameHostScope, scopeKeyOf, type ActiveToolStatus, type HostAgentRetryStatus, type HostAgentSendReceiptInput,
} from './hostAgentSessionHelpers'
import { countActiveTriggers } from './taskTriggerFormat'

export { scopeKeyOf, type ActiveToolStatus, type HostAgentRetryStatus }

export interface UseHostAgentSessionOptions {
  enabled: boolean
  connection: BotAdaptedConnection | null
  deviceId: string
  scope: HostAgentScope
  botId?: string
  onToast: (message: string) => void
}

export function useHostAgentSession(options: UseHostAgentSessionOptions) {
  const { enabled, connection, deviceId, scope, onToast } = options
  const resolvedBotId = options.botId ?? getAdaptedBotId(connection)
  const scopeKey = scopeKeyOf(deviceId, scope, resolvedBotId)

  const initCached = useRef<ReturnType<typeof readCachedHostAgent> | null>(null)
  if (initCached.current === null) {
    initCached.current = pickOwnedCachedSnapshot(readCachedHostAgent(connection, scopeKey), resolvedBotId).snapshot
  }
  const ic = initCached.current
  const [stateOwnerKey, setStateOwnerKey] = useState<string>(scopeKey)
  const [summary, setSummary] = useState<HostAgentSummary | null>(() => ic?.summary ?? null); const [board, setBoard] = useState<HostAgentStateBoard | null>(() => ic?.board ?? null)
  const [models, setModels] = useState<HostAgentModelOption[]>(() => ic?.models ?? []); const [entries, setEntries] = useState<HostAgentTranscriptEntry[]>(() => ic?.entries ?? [])
  const [hasMore, setHasMore] = useState(() => ic?.hasMore ?? false); const [loadingOlder, setLoadingOlder] = useState(false)
  const [triggers, setTriggers] = useState<TaskTriggerRecord[]>(() => ic?.triggers ?? []); const [triggerRecentRuns, setTriggerRecentRuns] = useState<TaskTriggerRunRecord[]>(() => ic?.triggerRecentRuns ?? [])
  const [triggerTaskMeta, setTriggerTaskMeta] = useState<Record<string, TaskTriggerTaskMeta>>(() => ic?.triggerTaskMeta ?? {}); const [triggersLoaded, setTriggersLoaded] = useState(() => ic?.triggers !== undefined)
  const [memoryDraft, setMemoryDraft] = useState(() => ic?.memoryDraft ?? ''); const [projectMemories, setProjectMemories] = useState<Record<string, string>>(() => ic?.projectMemories ?? {})
  const [streamingText, setStreamingText] = useState(''); const [streamingReasoning, setStreamingReasoning] = useState('')
  const [retryStatus, setRetryStatus] = useState<HostAgentRetryStatus | null>(null); const [liveTools, setLiveTools] = useState<ActiveToolStatus[]>([])
  const [queue, setQueue] = useState<HostAgentQueueItem[]>(() => ic?.queue ?? []); const [queueSupported, setQueueSupported] = useState(() => ic?.queueSupported ?? false)
  const [loading, setLoading] = useState(false); const [busyAction, setBusyAction] = useState(false)
  const [aborting, setAborting] = useState(false); const [clearing, setClearing] = useState(false)
  const [retryingFailedTurn, setRetryingFailedTurn] = useState(false); const [retryFailedTurnError, setRetryFailedTurnError] = useState<string | null>(null)
  const [errorMsg, setErrorMsg] = useState<string | null>(null); const [unsupported, setUnsupported] = useState(false)

  const loadSeqRef = useRef(0); const queueEventSeqRef = useRef(0); const busyCountRef = useRef(0)
  const metaLoadedKeyRef = useRef<string | null>(null); const initializedKeyRef = useRef<string | null>(null)
  const activeKeyRef = useRef(scopeKey); const scopeRef = useRef(scope)
  const subscribedRef = useRef<{ conn: BotAdaptedConnection; deviceId: string; hostId: string } | null>(null)
  const hostIdRef = useRef<string | null>(null); const turnStateRef = useRef<HostAgentSummary['turnState'] | undefined>(undefined)
  const entriesRef = useRef<readonly HostAgentTranscriptEntry[]>(entries)
  const loadingOlderRef = useRef(false); const abortingRef = useRef(false); const clearingRef = useRef(false); const retryingFailedRef = useRef(false)
  const contextStartSeqRef = useRef(0); const summaryLastSeqRef = useRef<number | undefined>(ic?.summary?.lastSeq)
  const selfHealAttemptedKeyRef = useRef<string | null>(null); const idbHydratePromiseRef = useRef<Promise<void> | null>(null)
  const transientRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null); const transientRetryAttemptRef = useRef(0)
  const deltaBatcherRef = useRef<StreamDeltaBatcher | null>(null)
  if (deltaBatcherRef.current === null) {
    deltaBatcherRef.current = createStreamDeltaBatcher(({ text, reasoning, clearRetry }) => {
      if (text !== '') setStreamingText(prev => prev + text)
      if (reasoning !== '') setStreamingReasoning(prev => prev + reasoning)
      if (clearRetry) setRetryStatus(null)
    })
  }

  const clearTransientRetry = useCallback(() => {
    if (transientRetryTimerRef.current !== null) { clearTimeout(transientRetryTimerRef.current); transientRetryTimerRef.current = null }
  }, [])

  activeKeyRef.current = scopeKey
  scopeRef.current = scope
  if (stateOwnerKey === scopeKey) {
    hostIdRef.current = summary?.hostId ?? null
    turnStateRef.current = summary?.turnState
    entriesRef.current = entries
    contextStartSeqRef.current = summary?.contextStartSeq ?? 0
    summaryLastSeqRef.current = summary?.lastSeq
  }

  const resetStreamUi = useCallback(() => {
    deltaBatcherRef.current?.clear()
    setStreamingText(''); setStreamingReasoning(''); setRetryStatus(null); setLiveTools([])
  }, [])

  const applyClearedSnapshot = useCallback((contextStartSeq: number, nextSummary: HostAgentSummary) => {
    contextStartSeqRef.current = contextStartSeq; summaryLastSeqRef.current = nextSummary.lastSeq
    turnStateRef.current = nextSummary.turnState
    abortingRef.current = false; setAborting(false)
    entriesRef.current = []; setSummary(nextSummary); setEntries([]); setHasMore(false); setQueue([])
    resetStreamUi(); setErrorMsg(null); setRetryFailedTurnError(null)
  }, [resetStreamUi])

  const applyHydratedSnapshot = useCallback((snap: PersistedHostAgentSnapshot) => {
    setSummary(snap.summary); setBoard(snap.board); setModels(snap.models)
    setEntries(snap.entries); entriesRef.current = snap.entries
    setHasMore(snap.hasMore)
    if (snap.queueSupported !== undefined) setQueueSupported(snap.queueSupported)
    hostIdRef.current = snap.summary?.hostId ?? null
    contextStartSeqRef.current = snap.contextStartSeq
    summaryLastSeqRef.current = snap.summary?.lastSeq
  }, [])

  const appendContiguousEntry = useCallback((entry: HostAgentTranscriptEntry): 'append' | 'gap' | 'ignore' => {
    const decision = canAppendEntryContiguously(entriesRef.current, entry, contextStartSeqRef.current, summaryLastSeqRef.current)
    if (decision !== 'append') return decision
    const nextEntries = mergeEntriesBySeq(entriesRef.current, [entry])
    entriesRef.current = nextEntries; setEntries(nextEntries)
    summaryLastSeqRef.current = Math.max(summaryLastSeqRef.current ?? 0, entry.seq)
    setSummary(prev => (prev ? { ...prev, lastSeq: Math.max(prev.lastSeq, entry.seq) } : prev))
    return 'append'
  }, [])

  // 切换设备/Bot/项目作用域时：优先命中内存 SWR 缓存，未命中则从 IDB 异步秒开快照
  useEffect(() => {
    clearTransientRetry(); transientRetryAttemptRef.current = 0; selfHealAttemptedKeyRef.current = null
    const { snapshot: cached, stale } = pickOwnedCachedSnapshot(readCachedHostAgent(connection, scopeKey), resolvedBotId)
    if (stale) purgeHostAgentScopeCache(connection, scopeKey)
    loadSeqRef.current += 1
    metaLoadedKeyRef.current = null; initializedKeyRef.current = null; loadingOlderRef.current = false
    setStateOwnerKey(scopeKey)
    setSummary(cached?.summary ?? null); setBoard(cached?.board ?? null); setModels(cached?.models ?? [])
    setEntries(cached?.entries ?? []); entriesRef.current = cached?.entries ?? []
    setHasMore(cached?.hasMore ?? false); setLoadingOlder(false); setLoading(false)
    setTriggers(cached?.triggers ?? []); setTriggerRecentRuns(cached?.triggerRecentRuns ?? []); setTriggerTaskMeta(cached?.triggerTaskMeta ?? {}); setTriggersLoaded(cached?.triggers !== undefined)
    setMemoryDraft(cached?.memoryDraft ?? ''); setProjectMemories(cached?.projectMemories ?? {})
    deltaBatcherRef.current?.clear(); setStreamingText(''); setStreamingReasoning(''); setRetryStatus(null); setLiveTools([])
    queueEventSeqRef.current = 0; setQueue(cached?.queue ?? []); setQueueSupported(cached?.queueSupported ?? false)
    abortingRef.current = false; setAborting(false); clearingRef.current = false; setClearing(false)
    hostIdRef.current = cached?.summary?.hostId ?? null
    contextStartSeqRef.current = cached?.summary?.contextStartSeq ?? 0
    summaryLastSeqRef.current = cached?.summary?.lastSeq
    retryingFailedRef.current = false; setRetryingFailedTurn(false); setRetryFailedTurnError(null)
    setErrorMsg(null); setUnsupported(false)
    if (cached === undefined && getPersistentCache().isAvailable()) {
      let cancelled = false
      const p = getPersistentCache().readHostAgentSnapshot(scopeKey).then(snap => {
        if (cancelled || snap === null || activeKeyRef.current !== scopeKey || initializedKeyRef.current === scopeKey) return
        if (!isHostAgentSnapshotOwnedByBot(snap, resolvedBotId)) { void getPersistentCache().deleteHostAgentSnapshot(scopeKey); return }
        applyHydratedSnapshot(snap)
      }).finally(() => { if (idbHydratePromiseRef.current === p) idbHydratePromiseRef.current = null })
      idbHydratePromiseRef.current = p
      return () => { cancelled = true }
    }
    idbHydratePromiseRef.current = null
    return undefined
  }, [connection, scopeKey, resolvedBotId, applyHydratedSnapshot, clearTransientRetry])

  // 将当前作用域最新快照写入内存 SWR + 防抖 IDB（stateOwnerKey 与 state 同源，杜绝同 commit 跨 Bot 污染）
  useEffect(() => {
    if (stateOwnerKey !== scopeKey) return
    persistHostAgentScopeSnapshot(connection, scopeKey, resolvedBotId, {
      summary, board, models, entries, hasMore,
      triggers, triggerRecentRuns, triggerTaskMeta, memoryDraft, projectMemories, queue, queueSupported,
    })
  }, [connection, scopeKey, stateOwnerKey, resolvedBotId, summary, board, models, entries, hasMore, triggers, triggerRecentRuns, triggerTaskMeta, memoryDraft, projectMemories, queue, queueSupported])

  // 作用域切换、离线禁用或组件卸载时 flush 待落盘快照、主动退订远端订阅并清理瞬态重试定时器
  useEffect(() => {
    if (!enabled) { setLoading(false); clearTransientRetry(); transientRetryAttemptRef.current = 0 }
    return () => {
      void getPersistentCache().flushHostAgentWrite(scopeKey)
      clearTransientRetry(); deltaBatcherRef.current?.clear()
      const sub = subscribedRef.current
      if (sub === null) return
      subscribedRef.current = null
      void sub.conn.hostAgent?.unsubscribe?.(sub.deviceId, sub.hostId).catch(() => undefined)
    }
  }, [connection, deviceId, scopeKey, enabled, clearTransientRetry])

  const reloadAll = useCallback(
    async (opts: { clearStream?: boolean; fetchMeta?: boolean; full?: boolean } = {}) => {
      if (!enabled || !connection?.hostAgent || !deviceId) {
        setLoading(false)
        return
      }
      const reqSeq = ++loadSeqRef.current
      const queueEventSeqAtStart = queueEventSeqRef.current
      const reqScope = scopeRef.current
      const reqKey = scopeKeyOf(deviceId, reqScope, resolvedBotId)
      if (idbHydratePromiseRef.current !== null && opts.full !== true) {
        await idbHydratePromiseRef.current
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
      }
      const needMeta = opts.fetchMeta === true || metaLoadedKeyRef.current !== reqKey
      const curHealthy = isHostAgentEntriesHealthy(entriesRef.current, {
        ...(summaryLastSeqRef.current !== undefined ? { maxSeq: summaryLastSeqRef.current } : {}),
        contextStartSeq: contextStartSeqRef.current,
      })
      if (!curHealthy) purgeHostAgentScopeCache(connection, reqKey)
      const cachedLastSeq = curHealthy ? entriesRef.current[entriesRef.current.length - 1]?.seq : undefined
      const fromSeq = opts.full === true ? undefined : cachedLastSeq
      const hasCachedData = (curHealthy && entriesRef.current.length > 0) || hostIdRef.current !== null
      if (!hasCachedData) setLoading(true)
      setErrorMsg(null)
      const eagerBotSub = resolvedBotId !== undefined
      if (eagerBotSub) subscribedRef.current = { conn: connection, deviceId, hostId: resolvedBotId }
      try {
        const [subRes, getRes, triggerRes] = await Promise.all([
          connection.hostAgent.subscribe(deviceId, reqScope, fromSeq),
          needMeta ? connection.hostAgent.get(deviceId, reqScope) : Promise.resolve(null),
          connection.hostAgent.listTriggers?.(deviceId, { scope: reqScope, status: 'all' }).catch(() => null) ??
            Promise.resolve(null),
        ])
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) {
          if (activeKeyRef.current !== reqKey && !eagerBotSub) {
            void connection.hostAgent.unsubscribe?.(deviceId, subRes.summary.hostId).catch(() => undefined)
          }
          return
        }
        subscribedRef.current = { conn: connection, deviceId, hostId: subRes.summary.hostId }
        setUnsupported(false)
        turnStateRef.current = subRes.summary.turnState
        setSummary(subRes.summary)
        if (subRes.summary.turnState !== 'running') {
          abortingRef.current = false
          setAborting(false)
        }
        setBoard(subRes.board)
        // subscribe 响应带 queue 字段（哪怕空数组）即代表设备支持 hostAgent.queue.v1
        const queueEventArrived = queueEventSeqRef.current !== queueEventSeqAtStart
        if (subRes.queue !== undefined) {
          setQueueSupported(true)
          if (!queueEventArrived) setQueue(subRes.queue)
        } else if (!queueEventArrived) {
          setQueue([])
          setQueueSupported(false)
        }
        if (getRes !== null) {
          setModels(getRes.models)
          setMemoryDraft(getRes.memory)
          setProjectMemories(getRes.projectMemories ?? {})
          metaLoadedKeyRef.current = reqKey
        }
        initializedKeyRef.current = reqKey
        const prevStartSeq = contextStartSeqRef.current
        const serverStartSeq = subRes.summary.contextStartSeq ?? 0
        contextStartSeqRef.current = serverStartSeq
        summaryLastSeqRef.current = subRes.summary.lastSeq
        const epochAdvanced = serverStartSeq > prevStartSeq
        if (epochAdvanced) {
          purgeHostAgentScopeCache(connection, reqKey)
          if (fromSeq !== undefined) { entriesRef.current = []; setEntries([]); void reloadAll({ clearStream: true, full: true }); return }
        }
        const syncHealth = evaluateSubscribeSyncHealth(entriesRef.current, subRes.entries, subRes.summary, fromSeq, subRes.hasMore === true)
        if (syncHealth.needsFullHeal && opts.full !== true && selfHealAttemptedKeyRef.current !== reqKey) {
          selfHealAttemptedKeyRef.current = reqKey; purgeHostAgentScopeCache(connection, reqKey)
          entriesRef.current = []; setEntries([]); void reloadAll({ clearStream: false, full: true }); return
        }
        if (fromSeq === undefined || epochAdvanced) {
          setHasMore(subRes.hasMore === true); entriesRef.current = syncHealth.entries; setEntries(syncHealth.entries)
          const tailSeq = syncHealth.entries[syncHealth.entries.length - 1]?.seq
          if (tailSeq !== undefined) summaryLastSeqRef.current = Math.max(subRes.summary.lastSeq, tailSeq)
          if (isHostAgentEntriesHealthy(syncHealth.entries, { maxSeq: summaryLastSeqRef.current, contextStartSeq: serverStartSeq })) selfHealAttemptedKeyRef.current = null
        } else {
          selfHealAttemptedKeyRef.current = null
          setEntries(prev => mergeEntriesAfterEpoch(prev, subRes.entries, serverStartSeq, false))
        }
        if (triggerRes !== null && Array.isArray(triggerRes.triggers)) {
          setTriggers(triggerRes.triggers)
          setTriggerRecentRuns(Array.isArray(triggerRes.recentRuns) ? triggerRes.recentRuns : [])
          setTriggerTaskMeta(triggerRes.taskMeta ?? {})
          setTriggersLoaded(true)
        }
        if (opts.clearStream || subRes.summary.turnState !== 'running') resetStreamUi()
        transientRetryAttemptRef.current = 0
        clearTransientRetry()
      } catch (err) {
        if (loadSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        if (isHostAgentUnsupportedError(err)) {
          transientRetryAttemptRef.current = 0; clearTransientRetry(); setUnsupported(true); setErrorMsg(null)
        } else {
          setErrorMsg(err instanceof Error ? err.message : String(err))
          const retryIdx = transientRetryAttemptRef.current
          if (isHostAgentTransientError(err) && retryIdx < HOST_AGENT_TRANSIENT_RETRY_DELAYS_MS.length) {
            transientRetryAttemptRef.current = retryIdx + 1; clearTransientRetry()
            transientRetryTimerRef.current = setTimeout(() => {
              transientRetryTimerRef.current = null
              if (activeKeyRef.current !== reqKey) return
              void reloadAll({ clearStream: opts.clearStream === true })
            }, HOST_AGENT_TRANSIENT_RETRY_DELAYS_MS[retryIdx])
          }
        }
      } finally {
        if (loadSeqRef.current === reqSeq && activeKeyRef.current === reqKey) setLoading(false)
      }
    },
    [enabled, connection, deviceId, scopeKey, resolvedBotId, clearTransientRetry, resetStreamUi],
  )

  const loadOlderHistory = useCallback(async () => {
    if (!enabled || !connection?.hostAgent || !deviceId || !hasMore || loadingOlderRef.current) return
    const earliestSeq = entriesRef.current[0]?.seq
    if (earliestSeq === undefined || earliestSeq <= contextStartSeqRef.current + 1) { setHasMore(false); return }
    const reqScope = scopeRef.current; const reqKey = scopeKeyOf(deviceId, reqScope, resolvedBotId)
    const reqLoadSeq = loadSeqRef.current; const reqStartSeq = contextStartSeqRef.current
    loadingOlderRef.current = true; setLoadingOlder(true)
    try {
      const res = await connection.hostAgent.history(deviceId, reqScope, { beforeSeq: earliestSeq, limit: 30 })
      if (activeKeyRef.current !== reqKey || loadSeqRef.current !== reqLoadSeq || contextStartSeqRef.current !== reqStartSeq) return
      setEntries(prev => mergeEntriesBySeq(prev, res.entries.filter(item => item.seq > reqStartSeq)))
      setHasMore(res.hasMore && res.entries.length > 0)
    } catch (err) {
      if (activeKeyRef.current === reqKey) onToast(`加载历史消息失败：${err instanceof Error ? err.message : String(err)}`)
    } finally {
      if (activeKeyRef.current === reqKey) { loadingOlderRef.current = false; setLoadingOlder(false) }
    }
  }, [enabled, connection, deviceId, hasMore, resolvedBotId, onToast])

  useEffect(() => {
    void reloadAll({ clearStream: true })
  }, [reloadAll])

  // 页面切回前台时做节流补拉，兜底 WS 处于半开或重连期间丢失的事件
  useVisibilityRefresh(enabled && connection !== null && Boolean(deviceId), () => {
    void reloadAll({ clearStream: false })
  })

  // 订阅实时事件 + WS 重连增量补拉
  useEffect(() => {
    if (!enabled || !connection?.hostAgent || !deviceId) return
    let triggerMetaTimer: ReturnType<typeof setTimeout> | null = null
    let gapReloadTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleGapReload = (): void => {
      if (gapReloadTimer !== null) return
      gapReloadTimer = setTimeout(() => { gapReloadTimer = null; void reloadAll({ clearStream: false }) }, 200)
    }
    const scheduleRefreshTriggerMeta = (): void => {
      if (triggerMetaTimer !== null) clearTimeout(triggerMetaTimer)
      triggerMetaTimer = setTimeout(() => {
        triggerMetaTimer = null
        const reqScope = scopeRef.current; const reqKey = scopeKeyOf(deviceId, reqScope, resolvedBotId)
        void connection.hostAgent.listTriggers?.(deviceId, { scope: reqScope, status: 'all' }).then(res => {
          if (activeKeyRef.current !== reqKey || res === undefined || !Array.isArray(res.triggers)) return
          setTriggers(res.triggers); setTriggerRecentRuns(Array.isArray(res.recentRuns) ? res.recentRuns : []); setTriggerTaskMeta(res.taskMeta ?? {}); setTriggersLoaded(true)
          setBoard(prev => (prev ? { ...prev, activeTriggersCount: countActiveTriggers(res.triggers) } : prev))
        }).catch(() => undefined)
      }, 250)
    }
    const unsub = connection.subscribe(ev => {
      if (ev.type === 'state' && ev.state === 'open') {
        void reloadAll({ clearStream: true })
        return
      }
      if (ev.type !== 'host-agent-event') return
      if (ev.deviceId !== deviceId) return
      const expectedHostId = hostIdRef.current ?? resolvedBotId ?? null
      const matches =
        expectedHostId !== null
          ? ev.hostId === expectedHostId
          : sameHostScope(ev.scope, scopeRef.current)
      if (!matches) return
      const payload = ev.event
      switch (payload.type) {
        case 'turn_start':
          turnStateRef.current = 'running'
          setSummary(prev => (prev ? { ...prev, turnState: 'running' } : prev))
          setErrorMsg(null); resetStreamUi()
          break
        case 'text_delta':
          deltaBatcherRef.current?.appendText(payload.delta)
          break
        case 'reasoning_delta':
          deltaBatcherRef.current?.appendReasoning(payload.delta)
          break
        case 'tool_start':
          deltaBatcherRef.current?.flush()
          setLiveTools(prev => appendLiveToolStart(prev, payload))
          setRetryStatus(null)
          break
        case 'tool_end':
          setLiveTools(prev => markLiveToolEnded(prev, payload))
          break
        case 'entry_appended': {
          deltaBatcherRef.current?.flush()
          if (initializedKeyRef.current !== activeKeyRef.current || appendContiguousEntry(payload.entry) === 'gap') scheduleGapReload()
          if (payload.entry.kind === 'assistant' || payload.entry.kind === 'error') resetStreamUi()
          break
        }
        case 'context_cleared':
          deltaBatcherRef.current?.flush()
          applyClearedSnapshot(payload.contextStartSeq, payload.summary)
          break
        case 'state_board':
          setBoard(payload.board)
          setSummary(prev => applyBoardToSummary(prev, payload.board))
          break
        case 'summary_updated':
          turnStateRef.current = payload.summary.turnState
          summaryLastSeqRef.current = payload.summary.lastSeq
          setSummary(payload.summary)
          if (payload.summary.turnState !== 'running') {
            abortingRef.current = false
            setAborting(false)
          }
          break
        case 'triggers_changed': {
          const nextTriggers = Array.isArray(payload.triggers) ? payload.triggers : []
          setTriggers(nextTriggers); setTriggersLoaded(true)
          setBoard(prev => (prev ? { ...prev, activeTriggersCount: countActiveTriggers(nextTriggers) } : prev))
          scheduleRefreshTriggerMeta()
          break
        }
        case 'queue':
          queueEventSeqRef.current += 1
          setQueue(payload.items)
          break
        case 'turn_end':
          deltaBatcherRef.current?.flush()
          turnStateRef.current = 'idle'; abortingRef.current = false; setAborting(false)
          setSummary(prev => (prev ? { ...prev, turnState: 'idle' } : prev))
          resetStreamUi()
          break
        case 'error':
          deltaBatcherRef.current?.flush()
          setErrorMsg(payload.message)
          setRetryStatus(null)
          break
        case 'turn_retrying':
          deltaBatcherRef.current?.flush()
          setRetryStatus({ attempt: payload.attempt, maxRetries: payload.maxRetries, message: payload.message })
          setStreamingReasoning('')
          setStreamingText(prev => (payload.discardChars > 0 ? prev.slice(0, Math.max(0, prev.length - payload.discardChars)) : prev))
          break
      }
    })
    return () => { if (triggerMetaTimer !== null) clearTimeout(triggerMetaTimer); if (gapReloadTimer !== null) clearTimeout(gapReloadTimer); unsub() }
  }, [enabled, connection, deviceId, scopeKey, resolvedBotId, reloadAll])

  const runAction = useCallback(
    async (
      fn: (isStillCurrent: () => boolean) => Promise<void>,
      successToast?: string,
      options?: { onError?: (err: unknown) => boolean; reportToBanner?: boolean },
    ): Promise<boolean> => {
      const originKey = activeKeyRef.current
      const isStillCurrent = (): boolean => activeKeyRef.current === originKey
      const reportToBanner = options?.reportToBanner === true
      busyCountRef.current += 1
      setBusyAction(true)
      if (reportToBanner) setErrorMsg(null)
      try {
        await fn(isStillCurrent)
        if (successToast && isStillCurrent()) onToast(successToast)
        return true
      } catch (err) {
        if (isStillCurrent()) {
          if (options?.onError?.(err) === true) return false
          const rawMsg = err instanceof Error ? err.message : String(err)
          const friendly = humanizeInplaceLockedError(rawMsg, { concise: true })
          if (reportToBanner) setErrorMsg(friendly)
          onToast(friendly === rawMsg ? `操作失败：${friendly}` : friendly)
        }
        return false
      } finally {
        busyCountRef.current = Math.max(0, busyCountRef.current - 1)
        setBusyAction(busyCountRef.current > 0)
      }
    },
    [onToast],
  )

  const loadHistoryAround = useCallback(async (seq: number): Promise<boolean> => {
    if (!enabled || !connection?.hostAgent || !deviceId) return false
    if (entriesRef.current.some(item => item.seq === seq)) return true
    const reqScope = scopeRef.current; const reqKey = scopeKeyOf(deviceId, reqScope, resolvedBotId)
    const reqLoadSeq = loadSeqRef.current; const reqStartSeq = contextStartSeqRef.current
    try {
      const res = await connection.hostAgent.history(deviceId, reqScope, { aroundSeq: seq, limit: 60 })
      if (activeKeyRef.current !== reqKey || loadSeqRef.current !== reqLoadSeq || contextStartSeqRef.current !== reqStartSeq) return false
      const valid = res.entries.filter(item => item.seq > reqStartSeq)
      setEntries(prev => mergeEntriesBySeq(prev, valid))
      return valid.some(item => item.seq === seq)
    } catch (err) {
      if (activeKeyRef.current === reqKey) onToast(`定位历史消息失败：${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }, [enabled, connection, deviceId, resolvedBotId, onToast])

  const setProjectMemoryDraft = useCallback((projectPath: string, next: string): void => {
    setProjectMemories(prev => ({ ...prev, [normalizeHostPath(projectPath)]: next }))
  }, [])

  const abortTurn = useCallback(async (): Promise<void> => {
    if (!connection?.hostAgent || !deviceId || abortingRef.current) return
    const originKey = activeKeyRef.current
    abortingRef.current = true; setAborting(true); setErrorMsg(null)
    try {
      await connection.hostAgent.abort(deviceId, scopeRef.current)
      if (activeKeyRef.current !== originKey) return
      if (turnStateRef.current === 'running') {
        await reloadAll({ clearStream: true })
        if (activeKeyRef.current !== originKey) return
      }
      onToast(turnStateRef.current !== 'running' ? '已中止' : '已发送中止指令，等待当前步骤结束')
    } catch (err) {
      if (activeKeyRef.current === originKey) {
        const msg = err instanceof Error ? err.message : String(err)
        setErrorMsg(msg); onToast(`中止失败：${msg}`)
      }
    } finally {
      if (activeKeyRef.current === originKey) { abortingRef.current = false; setAborting(false) }
    }
  }, [connection, deviceId, onToast, reloadAll])

  const clearContext = useCallback(async (): Promise<boolean> => {
    if (!connection?.hostAgent?.clear || !deviceId || clearingRef.current) return false
    const originKey = activeKeyRef.current
    clearingRef.current = true; setClearing(true); setErrorMsg(null)
    try {
      const res = await connection.hostAgent.clear(deviceId, scopeRef.current)
      if (activeKeyRef.current !== originKey) return false
      applyClearedSnapshot(res.contextStartSeq, res.summary)
      return true
    } catch (err) {
      if (activeKeyRef.current === originKey) {
        const msg = err instanceof Error ? err.message : String(err)
        setErrorMsg(msg); onToast(`清空上下文失败：${msg}`)
      }
      return false
    } finally {
      if (activeKeyRef.current === originKey) { clearingRef.current = false; setClearing(false) }
    }
  }, [applyClearedSnapshot, connection, deviceId, onToast])

  const retryFailedTurn = useCallback(async (): Promise<void> => {
    if (!connection?.hostAgent || !deviceId || retryingFailedRef.current) return
    const originKey = activeKeyRef.current
    retryingFailedRef.current = true; setRetryingFailedTurn(true); setRetryFailedTurnError(null); setErrorMsg(null)
    try {
      await connection.hostAgent.retry(deviceId, scopeRef.current)
    } catch (err) {
      if (activeKeyRef.current === originKey) setRetryFailedTurnError(resolveRetryFailedTurnMessage(err))
    } finally {
      if (activeKeyRef.current === originKey) { retryingFailedRef.current = false; setRetryingFailedTurn(false) }
    }
  }, [connection, deviceId])

  const dismissConfirmation = useCallback(async (chatId: string, targetDeviceId?: string): Promise<boolean> => {
    if (!connection?.hostAgent || !deviceId) return false
    return runAction(async () => {
      await connection.hostAgent.dismissConfirmation(deviceId, chatId, targetDeviceId)
      await reloadAll()
    }, '已标记已阅')
  }, [connection, deviceId, reloadAll, runAction])

  const queueEdit = useCallback(async (
    clientMessageId: string, version: number, op: 'cancel' | 'steer' | 'replace', text?: string,
  ): Promise<boolean> => {
    if (!connection?.hostAgent || !deviceId) return false
    try {
      // 队列以 broker 推送的 `queue` 事件为准，避免迟到的响应快照覆盖更新的队列状态。
      await connection.hostAgent.queueEdit(deviceId, { scope: scopeRef.current, clientMessageId, version, op, ...(text !== undefined ? { text } : {}) })
      return true
    } catch {
      onToast(op === 'cancel' ? CHAT_UI.queueCancelFailed : op === 'steer' ? CHAT_UI.queueSteerFailed : CHAT_UI.queueEditFailed)
      return false
    }
  }, [connection, deviceId, onToast])

  const cancelTriggersBatch = useCallback(async (triggerIds: readonly string[], reason?: string): Promise<boolean> => {
    if (!connection?.hostAgent?.cancelTrigger || !deviceId || triggerIds.length === 0) return false
    const toastMsg = triggerIds.length > 1 ? `已取消 ${triggerIds.length} 条触发器` : '已取消触发器'
    return runAction(async isStillCurrent => {
      const cancelledIds: string[] = []
      for (const triggerId of triggerIds) {
        const res = await connection.hostAgent.cancelTrigger(deviceId, { scope: scopeRef.current, triggerId, ...(reason !== undefined ? { reason } : {}) })
        cancelledIds.push(...res.cancelledIds)
      }
      if (!isStillCurrent() || cancelledIds.length === 0) return
      setTriggers(prev => {
        const next = applyCancelledTriggers(prev, cancelledIds, reason)
        setBoard(cur => (cur ? { ...cur, activeTriggersCount: countActiveTriggers(next) } : cur))
        return next
      })
    }, toastMsg)
  }, [connection, deviceId, runAction])

  const cancelTrigger = useCallback((triggerId: string, reason?: string): Promise<boolean> => cancelTriggersBatch([triggerId], reason), [cancelTriggersBatch])
  const sw = stateOwnerKey !== scopeKey
  const swr = sw ? pickOwnedCachedSnapshot(readCachedHostAgent(connection, scopeKey), resolvedBotId).snapshot : undefined
  const view = pickHostAgentSessionView(sw, swr, {
    summary, board, models, entries, hasMore,
    triggers, triggerRecentRuns, triggerTaskMeta, memoryDraft, projectMemories, queue, queueSupported,
  })
  const effTriggersLoaded = sw ? swr?.triggers !== undefined : triggersLoaded
  const activeTriggersCount = useMemo(
    () => (effTriggersLoaded ? countActiveTriggers(view.triggers ?? []) : (view.board?.activeTriggersCount ?? 0)),
    [effTriggersLoaded, view.triggers, view.board?.activeTriggersCount],
  )
  const clearError = useCallback(() => setErrorMsg(null), [])
  const recordSendReceipt = useCallback((receipt: Omit<HostAgentSendReceiptInput, 'connection' | 'scopeKey' | 'resolvedBotId'> & { connection?: BotAdaptedConnection | null; scopeKey?: string; resolvedBotId?: string }) => {
    const targetKey = receipt.scopeKey ?? scopeKey
    const written = recordHostAgentSendReceipt({ ...receipt, connection: receipt.connection ?? connection, scopeKey: targetKey, resolvedBotId: receipt.resolvedBotId ?? resolvedBotId })
    if (activeKeyRef.current !== targetKey) return
    if (written.entry !== undefined && appendContiguousEntry(written.entry) !== 'gap') return
    if (written.needsReload === true || written.entry !== undefined) void reloadAll({ clearStream: false })
  }, [appendContiguousEntry, connection, reloadAll, resolvedBotId, scopeKey])
  return {
    scopeKey, summary: view.summary, setSummary, board: view.board, models: view.models, entries: view.entries,
    hasMore: view.hasMore, loadingOlder: sw ? false : loadingOlder, loadOlderHistory, loadHistoryAround,
    triggers: view.triggers ?? [],
    triggerRecentRuns: view.triggerRecentRuns ?? [], triggerTaskMeta: view.triggerTaskMeta ?? {},
    activeTriggersCount, cancelTrigger, cancelTriggersBatch, memoryDraft: view.memoryDraft, setMemoryDraft,
    projectMemories: view.projectMemories, setProjectMemoryDraft, dismissConfirmation,
    streamingText: sw ? '' : streamingText, streamingReasoning: sw ? '' : streamingReasoning,
    retryStatus: sw ? null : retryStatus, liveTools: sw ? [] : liveTools,
    queue: view.queue ?? [], setQueue, queueSupported: view.queueSupported ?? false, queueEdit,
    loading: sw ? false : loading, busyAction, aborting: sw ? false : aborting, abortTurn,
    clearing: sw ? false : clearing, clearContext, retryingFailedTurn: sw ? false : retryingFailedTurn,
    retryFailedTurnError: sw ? null : retryFailedTurnError, retryFailedTurn,
    errorMsg: sw ? null : errorMsg, clearError, unsupported: sw ? false : unsupported, reloadAll, runAction, recordSendReceipt,
  }
}

export type HostAgentSessionState = ReturnType<typeof useHostAgentSession>
