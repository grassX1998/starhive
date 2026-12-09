import type { ChatEngine } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type { UiConnection } from '../conn/UiConnection'
import type { ChatItem } from '../state/chatStore'
import { childChatCacheKey, readCachedChildChat, writeCachedChildChat } from './cache'
import { CHILD_LIVE_REFRESH_MS, describeChildHistoryError, loadChildItems } from './childHistory'
import type { ChatLoadPhase, UnifiedChatController } from './types'

export interface UseChildChatControllerParams {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  chatId: string
  childRef: string
  engine: ChatEngine
  running: boolean
  refreshSeq?: number
}

/**
 * 子 Agent 只读会话控制器（ChildSessionViewer 与内联子会话共用）：
 * - 接入统一 SWR 缓存：再次打开同一子 Agent 秒开上次结果并后台静默刷新；
 * - 运行中自动增量轮询，结束时补拉最终结论；
 * - 暴露统一 UnifiedChatController 接口供 UnifiedChatSurface 直接渲染。
 */
export function useChildChatController({
  connection,
  connectionOpen,
  deviceId,
  chatId,
  childRef,
  engine,
  running,
  refreshSeq = 0,
}: UseChildChatControllerParams) {
  const sessionKey = childChatCacheKey(deviceId, chatId, childRef)
  const [items, setItems] = useState<readonly ChatItem[]>(
    () => readCachedChildChat(connection, deviceId, chatId, childRef) ?? [],
  )
  const [loading, setLoading] = useState(
    () => readCachedChildChat(connection, deviceId, chatId, childRef) === undefined,
  )
  const [error, setError] = useState<string | null>(null)
  const [synced, setSynced] = useState(false)
  const itemsCountRef = useRef(items.length)
  itemsCountRef.current = items.length
  const wasRunningRef = useRef(false)
  const prevKeyRef = useRef(sessionKey)
  const activeKeyRef = useRef(sessionKey)
  activeKeyRef.current = sessionKey
  const reqSeqRef = useRef(0)

  const fetchHistory = useCallback(
    async (silent: boolean): Promise<boolean> => {
      const reqSeq = ++reqSeqRef.current
      const reqKey = sessionKey
      if (connection === null || !connectionOpen) {
        if (!silent) {
          setLoading(false)
          setError('连接已断开，重连后可刷新查看子会话')
        }
        return false
      }
      if (!silent) {
        setLoading(true)
        setError(null)
      }
      try {
        const next = await loadChildItems(connection, deviceId, chatId, childRef, engine)
        if (reqSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return false
        writeCachedChildChat(connection, deviceId, chatId, childRef, next)
        setItems(next)
        setLoading(false)
        setError(null)
        setSynced(true)
        return true
      } catch (err: unknown) {
        if (reqSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return false
        if (!silent) {
          setLoading(false)
          setError(describeChildHistoryError(err))
        }
        return false
      }
    },
    [chatId, childRef, connection, connectionOpen, deviceId, engine, sessionKey],
  )

  useEffect(() => {
    let active = true
    const reqSeq = ++reqSeqRef.current
    const reqKey = sessionKey
    const keyChanged = prevKeyRef.current !== sessionKey
    const cached = readCachedChildChat(connection, deviceId, chatId, childRef)
    if (keyChanged) {
      prevKeyRef.current = sessionKey
      setItems(cached ?? [])
      setSynced(false)
    }
    if (connection === null || !connectionOpen) {
      setLoading(false)
      setError('连接已断开，重连后可刷新查看子会话')
      return () => {
        active = false
        reqSeqRef.current += 1
      }
    }
    const hasSeed = (keyChanged ? (cached?.length ?? 0) : itemsCountRef.current) > 0
    setLoading(!hasSeed)
    setError(null)
    void loadChildItems(connection, deviceId, chatId, childRef, engine)
      .then(next => {
        if (!active || reqSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        writeCachedChildChat(connection, deviceId, chatId, childRef, next)
        setItems(next)
        setLoading(false)
        setError(null)
        setSynced(true)
      })
      .catch((err: unknown) => {
        if (!active || reqSeqRef.current !== reqSeq || activeKeyRef.current !== reqKey) return
        if (keyChanged && !hasSeed) setItems([])
        setLoading(false)
        setError(describeChildHistoryError(err))
      })
    return () => {
      active = false
      reqSeqRef.current += 1
    }
  }, [chatId, childRef, connection, connectionOpen, deviceId, engine, refreshSeq, sessionKey])

  const hasActiveTail = items.some(
    item =>
      (item.kind === 'tool' && (item.status === 'running' || item.status === 'started')) ||
      ((item.kind === 'assistant' || item.kind === 'reasoning') && item.draft),
  )
  const effectiveRunning = running || hasActiveTail

  useEffect(() => {
    if (connection === null || !connectionOpen) return
    let cancelled = false
    if (!effectiveRunning) {
      if (wasRunningRef.current) {
        wasRunningRef.current = false
        void fetchHistory(true)
      }
      return () => {
        cancelled = true
      }
    }
    wasRunningRef.current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        void fetchHistory(true).finally(() => {
          if (!cancelled) schedule()
        })
      }, CHILD_LIVE_REFRESH_MS)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [connection, connectionOpen, fetchHistory, effectiveRunning])

  const loadOlderNoop = useCallback(async (): Promise<void> => undefined, [])
  const retrySync = useCallback((): void => {
    void fetchHistory(false)
  }, [fetchHistory])

  const loadPhase: ChatLoadPhase = !connectionOpen
    ? 'offline'
    : error !== null && items.length === 0
      ? 'error'
      : loading && items.length === 0
        ? 'loading'
        : synced
          ? 'live'
          : 'stale-revalidating'

  const controller = useMemo<UnifiedChatController>(
    () => ({
      key: sessionKey,
      kind: 'child',
      loadPhase,
      synced,
      reconnected: false,
      hasData: items.length > 0,
      turnState: effectiveRunning ? 'running' : 'idle',
      ...(error === null ? {} : { error: { message: error, retryable: true } }),
      history: {
        hasMore: false,
        loadingOlder: false,
        loadOlder: loadOlderNoop,
      },
      capabilities: {
        interactive: false,
        supportsQueue: false,
        supportsAttachments: false,
        supportsChildDrilldown: true,
        supportsReplyQuote: false,
      },
      retrySync,
    }),
    [effectiveRunning, error, items.length, loadOlderNoop, loadPhase, retrySync, sessionKey, synced],
  )

  return {
    sessionKey,
    items,
    loading,
    error,
    synced,
    hasActiveTail,
    effectiveRunning,
    fetchHistory,
    controller,
  }
}
