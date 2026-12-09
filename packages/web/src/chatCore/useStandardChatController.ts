import type { ChatCatalogResponse, ChatEngine, ChatSummary } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { ConnectionError } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { createChatState, type ChatAction, type ChatState } from '../state/chatStore'
import { readCachedStandardChat, standardChatCacheKey } from './cache'
import { acquireSharedChatChannel, type SharedChatChannel, type SharedChatSnapshot } from './subscriptionHub'
import type { ChatSourceKind, UnifiedChatController, UnifiedChatError } from './types'

export type StandardCatalogStatus =
  | 'loading'
  | 'ready'
  | 'host-unsupported'
  | 'device-unsupported'
  | 'error'

export interface UseStandardChatControllerParams {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  kind?: Exclude<ChatSourceKind, 'child' | 'hostAgent'>
  interactive?: boolean
  /** 仅读取历史时是否跳过 chat.catalog 请求（如只读 Subtask）。 */
  fetchCatalog?: boolean
  onNotice?: (message: string) => void
  onSeenSeq?: (chatId: string, seq: number) => void
}

function makeFallbackSnapshot(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  engine: ChatEngine,
  summary: ChatSummary,
  connectionOpen: boolean,
  deviceOnline: boolean,
): SharedChatSnapshot {
  const cached = readCachedStandardChat(connection, deviceId, chatId, engine)
  const state = cached ?? createChatState({ deviceId, chatId, engine, summary })
  return {
    state,
    synced: false,
    reconnected: false,
    loadPhase: !connectionOpen || !deviceOnline ? 'offline' : state.items.length > 0 ? 'stale-revalidating' : 'loading',
    subscribeError: null,
    loadingOlderHistory: false,
  }
}

/**
 * 统一标准会话控制器（Task / Session / Subtask / 设备总控任务预览共用）：
 * - 基于引用计数的 SharedChatChannel 订阅流，消除多视图并发打开同一任务时的退订撞车；
 * - 内置 SWR 缓存秒开、冷启动尾部快路径、渐进回放、超时看门狗与显式重试；
 * - 输出标准 UnifiedChatController 供 UnifiedChatSurface 直接消费。
 */
export function useStandardChatController({
  connection,
  deviceId,
  chatId,
  engine,
  summary,
  connectionOpen,
  deviceOnline,
  kind = 'task',
  interactive = true,
  fetchCatalog = true,
  onNotice,
  onSeenSeq,
}: UseStandardChatControllerParams) {
  const [snapshot, setSnapshot] = useState<SharedChatSnapshot>(() =>
    makeFallbackSnapshot(connection, deviceId, chatId, engine, summary, connectionOpen, deviceOnline),
  )
  const [catalog, setCatalog] = useState<ChatCatalogResponse | null>(null)
  const [catalogStatus, setCatalogStatus] = useState<StandardCatalogStatus>('loading')
  const channelRef = useRef<SharedChatChannel | null>(null)
  const catalogGenRef = useRef(0)
  const lastSeqRef = useRef(snapshot.state.lastSeq)
  lastSeqRef.current = snapshot.state.lastSeq
  const onNoticeRef = useRef(onNotice)
  onNoticeRef.current = onNotice
  const onSeenSeqRef = useRef(onSeenSeq)
  onSeenSeqRef.current = onSeenSeq
  const summaryRef = useRef(summary)
  summaryRef.current = summary

  const loadCatalog = useCallback((): void => {
    if (!fetchCatalog) {
      setCatalogStatus('device-unsupported')
      return
    }
    if (connection === null || !connectionOpen || !deviceOnline) {
      setCatalogStatus('loading')
      return
    }
    if (typeof connection.catalogChat !== 'function') {
      setCatalogStatus('device-unsupported')
      return
    }
    const gen = ++catalogGenRef.current
    void connection.catalogChat(deviceId, chatId).then(
      response => {
        if (catalogGenRef.current !== gen) return
        setCatalog(response)
        setCatalogStatus('ready')
      },
      (error: unknown) => {
        if (catalogGenRef.current !== gen) return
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
  }, [fetchCatalog, connection, connectionOpen, deviceOnline, deviceId, chatId])

  useEffect(() => {
    loadCatalog()
  }, [loadCatalog])

  const loadCatalogRef = useRef(loadCatalog)
  loadCatalogRef.current = loadCatalog

  useEffect(() => {
    if (connection === null) {
      channelRef.current = null
      setSnapshot(makeFallbackSnapshot(null, deviceId, chatId, engine, summaryRef.current, connectionOpen, deviceOnline))
      return
    }
    const channel = acquireSharedChatChannel(connection, deviceId, chatId, engine, summaryRef.current)
    channelRef.current = channel
    setSnapshot(channel.getSnapshot())
    const detach = channel.attach(
      {
        onUpdate: next => setSnapshot(next),
        onCatalogChanged: () => loadCatalogRef.current(),
        onNotice: msg => onNoticeRef.current?.(msg),
      },
      { connectionOpen, deviceOnline, summary: summaryRef.current },
    )
    return () => {
      detach()
      if (channelRef.current === channel) channelRef.current = null
    }
  }, [connection, deviceId, chatId, engine])

  useEffect(() => {
    const channel = channelRef.current
    if (channel === null) return
    channel.updateConnectivity(connectionOpen, deviceOnline, summary)
  }, [connectionOpen, deviceOnline, summary])

  useEffect(() => {
    if (snapshot.state.lastSeq > 0) {
      onSeenSeqRef.current?.(chatId, snapshot.state.lastSeq)
    }
  }, [chatId, snapshot.state.lastSeq])

  const dispatch = useCallback((action: ChatAction): void => {
    const channel = channelRef.current
    if (channel !== null) {
      channel.dispatch(action)
    }
  }, [])

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const channel = channelRef.current
    if (channel !== null) {
      await channel.loadOlderHistory()
    }
  }, [])

  const retrySync = useCallback((): void => {
    const channel = channelRef.current
    if (channel !== null) {
      channel.retrySync()
    }
  }, [])

  const controller = useMemo<UnifiedChatController>(() => {
    const state: ChatState = snapshot.state
    const err: UnifiedChatError | undefined = snapshot.subscribeError ?? undefined
    return {
      key: standardChatCacheKey(deviceId, chatId),
      kind,
      loadPhase: snapshot.loadPhase,
      synced: snapshot.synced,
      reconnected: snapshot.reconnected,
      hasData: state.items.length > 0,
      turnState: state.turnState,
      ...(err === undefined ? {} : { error: err }),
      history: {
        hasMore: state.historyBeforeSeq !== undefined,
        loadingOlder: snapshot.loadingOlderHistory,
        loadOlder: loadOlderHistory,
      },
      capabilities: {
        interactive,
        supportsQueue: interactive,
        supportsAttachments: interactive,
        supportsChildDrilldown: true,
        supportsReplyQuote: false,
      },
      retrySync,
    }
  }, [chatId, deviceId, interactive, kind, loadOlderHistory, retrySync, snapshot])

  return {
    state: snapshot.state,
    dispatch,
    lastSeq: lastSeqRef,
    synced: snapshot.synced,
    reconnected: snapshot.reconnected,
    loadPhase: snapshot.loadPhase,
    subscribeError: snapshot.subscribeError,
    retrySync,
    catalog,
    setCatalog,
    catalogStatus,
    loadCatalog,
    loadingOlderHistory: snapshot.loadingOlderHistory,
    loadOlderHistory,
    controller,
  }
}
