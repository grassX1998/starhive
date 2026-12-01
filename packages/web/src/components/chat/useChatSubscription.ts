import type {
  ChatCatalogResponse,
  ChatEngine,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'

import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { chatReducer, createChatState } from '../../state/chatStore'
import { readCachedChatState, writeCachedChatState, writeChatSeenSeq } from './chatCache'
import type { ChatCatalogStatus } from './ChatView'

export interface UseChatSubscriptionParams {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  onNotice: (message: string) => void
}

/** 管理单个对话的 reducer 状态、本地缓存、WS 订阅回放屏障、v3 Catalog 协商与向前分页加载历史。 */
export function useChatSubscription({
  connection,
  deviceId,
  chatId,
  engine,
  summary,
  connectionOpen,
  deviceOnline,
  onNotice,
}: UseChatSubscriptionParams) {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    () =>
      readCachedChatState(connection, deviceId, chatId, engine) ??
      createChatState({ deviceId, chatId, engine, summary }),
  )
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false)
  const loadingOlderHistoryRef = useRef(false)
  const [synced, setSynced] = useState(false)
  const [catalog, setCatalog] = useState<ChatCatalogResponse | null>(null)
  const [catalogStatus, setCatalogStatus] = useState<ChatCatalogStatus>('loading')
  const catalogGen = useRef(0)
  const wasDisconnected = useRef(false)
  const lastSeq = useRef(state.lastSeq)
  lastSeq.current = state.lastSeq
  const replayingRef = useRef(false)
  const replayBufferRef = useRef<Array<{ seq: number; event: ChatStreamEvent }>>([])
  const replayCatalogChangedRef = useRef(false)

  useEffect(() => {
    writeCachedChatState(connection, state)
  }, [connection, state])

  useEffect(() => {
    if (state.lastSeq > 0) {
      writeChatSeenSeq(chatId, state.lastSeq)
    }
  }, [chatId, state.lastSeq])

  useEffect(() => {
    if (connectionOpen && deviceOnline) return
    wasDisconnected.current = true
    setSynced(false)
  }, [connectionOpen, deviceOnline])

  const loadCatalog = useCallback((): void => {
    if (connection === null || !connectionOpen || !deviceOnline) {
      setCatalogStatus('loading')
      return
    }
    if (typeof connection.catalogChat !== 'function') {
      setCatalogStatus('device-unsupported')
      return
    }
    const gen = ++catalogGen.current
    void connection.catalogChat(deviceId, chatId).then(
      response => {
        if (catalogGen.current !== gen) return
        setCatalog(response)
        setCatalogStatus('ready')
      },
      (error: unknown) => {
        if (catalogGen.current !== gen) return
        if (!(error instanceof ConnectionError)) {
          setCatalogStatus('error')
          return
        }
        if (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'BAD_REQUEST') {
          setCatalogStatus('device-unsupported')
          return
        }
        if (error.code === 'PROTOCOL_UNSUPPORTED') {
          setCatalogStatus('host-unsupported')
          return
        }
        setCatalogStatus('error')
      },
    )
  }, [connection, connectionOpen, deviceOnline, deviceId, chatId])

  useEffect(() => {
    loadCatalog()
  }, [loadCatalog])

  useEffect(() => {
    if (connection === null) return
    const flushReplay = (): void => {
      replayingRef.current = false
      const buffered = replayBufferRef.current
      if (buffered.length > 0) {
        replayBufferRef.current = []
        dispatch({ type: 'batch-events', events: buffered })
      }
      if (replayCatalogChangedRef.current) {
        replayCatalogChangedRef.current = false
        loadCatalog()
      }
    }
    const unsub = connection.subscribe(event => {
      if (event.type === 'chat-event' && event.deviceId === deviceId && event.chatId === chatId) {
        if (replayingRef.current) {
          replayBufferRef.current.push({ seq: event.seq, event: event.event })
          if (event.event.type === 'catalog_changed') replayCatalogChangedRef.current = true
          return
        }
        dispatch({ type: 'event', seq: event.seq, event: event.event })
        if (event.event.type === 'catalog_changed') loadCatalog()
        return
      }
      if (
        event.type === 'chat-subscribed' &&
        event.deviceId === deviceId &&
        event.chatId === chatId
      ) {
        dispatch({ type: 'summary', summary: event.summary })
        const needsReplay = event.replayTo > lastSeq.current
        replayingRef.current = needsReplay
        replayBufferRef.current = []
        replayCatalogChangedRef.current = false
        setSynced(false)
        return
      }
      if (event.type === 'chat-live' && event.deviceId === deviceId && event.chatId === chatId) {
        flushReplay()
        setSynced(true)
        return
      }
      if (
        event.type === 'chat-subscribe-failed' &&
        event.deviceId === deviceId &&
        event.chatId === chatId
      ) {
        flushReplay()
        onNotice(CHAT_UI.listFailed)
      }
    })
    return () => {
      replayingRef.current = false
      replayBufferRef.current = []
      replayCatalogChangedRef.current = false
      unsub()
    }
  }, [connection, deviceId, chatId, onNotice, loadCatalog])

  useEffect(() => {
    if (connection === null || !connectionOpen || !deviceOnline) return
    setSynced(false)
    void connection
      .subscribeChat(deviceId, chatId, lastSeq.current)
      .catch(() => onNotice(CHAT_UI.listFailed))
    return () => {
      void connection.unsubscribeChat(deviceId, chatId).catch(() => undefined)
    }
  }, [connection, connectionOpen, deviceOnline, deviceId, chatId, onNotice])

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const beforeSeq = state.historyBeforeSeq
    if (
      beforeSeq === undefined ||
      connection === null ||
      !connectionOpen ||
      !deviceOnline ||
      loadingOlderHistoryRef.current ||
      typeof connection.chatHistory !== 'function'
    ) {
      return
    }
    loadingOlderHistoryRef.current = true
    setLoadingOlderHistory(true)
    try {
      const page = await connection.chatHistory(deviceId, chatId, { beforeSeq })
      dispatch({
        type: 'prepend-history',
        events: page.events,
        hasMore: page.hasMore,
        ...(page.nextBeforeSeq === undefined ? {} : { nextBeforeSeq: page.nextBeforeSeq }),
      })
    } catch (error) {
      if (
        error instanceof ConnectionError &&
        (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED')
      ) {
        dispatch({ type: 'prepend-history', events: [], hasMore: false })
      } else {
        onNotice(CHAT_UI.historyLoadFailed)
      }
    } finally {
      loadingOlderHistoryRef.current = false
      setLoadingOlderHistory(false)
    }
  }, [state.historyBeforeSeq, connection, connectionOpen, deviceOnline, deviceId, chatId, onNotice])

  return {
    state,
    dispatch,
    lastSeq,
    synced,
    reconnected: wasDisconnected.current,
    catalog,
    setCatalog,
    catalogStatus,
    loadCatalog,
    loadingOlderHistory,
    loadOlderHistory,
  }
}
