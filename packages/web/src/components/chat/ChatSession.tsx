import type {
  ChatAttachment,
  ChatApprovalDecision,
  ChatCatalogResponse,
  ChatEngine,
  ChatMessageAction,
  ChatMode,
  ChatSendV3Input,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'
import { useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from 'react'

import { ConnectionError, type UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import {
  chatReducer,
  chatTitle,
  createChatState,
  type ChatItem,
  type ChatUserItem,
} from '../../state/chatStore'
import type { CatalogSheetKind, ChangesDiffData } from './CatalogSheet'
import { newClientMessageId, type ComposerSendOptions } from './ChatComposer'
import { ChatView, type ChatCatalogStatus } from './ChatView'
import {
  CHILD_LIVE_REFRESH_MS,
  loadChildItems,
  readCachedChatState,
  writeCachedChatState,
  writeChatSeenSeq,
} from './chatCache'
import { loadChatImagePreview, useChatImages } from './chatImages'
import type { PlanDecision } from './PlanCard'
import type { ProposalDecision } from './ProposalCard'
import type { BlobLoader } from './ToolBlobOutput'

export interface ChatSessionProps {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  /** 设备 home（DeviceSummary.home）；用于图片上传路径，旧 broker 省略时退回 `~/`。 */
  deviceHome: string | undefined
  attachments: readonly ChatAttachment[]
  onClearAttachments: () => void
  onRemoveAttachment: (index: number) => void
  onAttach: () => void
  onTitle: (title: string) => void
  onOpenDiff: (path: string) => void
  onOpenEngineSettings: () => void
  onNotice: (message: string) => void
  mentionFiles?: readonly string[]
  sheet?: CatalogSheetKind | null
  onSetSheet?: (sheet: CatalogSheetKind | null) => void
  prefill?: { seq: number; text: string } | null
  onPrefill?: (text: string) => void
  onSelectChat?: (chatId: string, restoredInput?: string) => void
}

export function ChatSession(props: ChatSessionProps): ReactNode {
  const [state, dispatch] = useReducer(
    chatReducer,
    undefined,
    () =>
      readCachedChatState(props.connection, props.deviceId, props.chatId, props.engine) ??
      createChatState({
        deviceId: props.deviceId,
        chatId: props.chatId,
        engine: props.engine,
        summary: props.summary,
      }),
  )
  const [submittingApproval, setSubmittingApproval] = useState<string | null>(null)
  const [submittingQuestion, setSubmittingQuestion] = useState<string | null>(null)
  const [submittingProposal, setSubmittingProposal] = useState<string | null>(null)
  const [submittingPlan, setSubmittingPlan] = useState<string | null>(null)
  const [compacting, setCompacting] = useState(false)
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false)
  const loadingOlderHistoryRef = useRef(false)
  const [rewindFailedFiles, setRewindFailedFiles] = useState<string[]>([])
  const [changesScope, setChangesScope] = useState<'turn' | 'chat'>('chat')
  const [changesDiff, setChangesDiff] = useState<ChangesDiffData>({
    patch: '',
    added: 0,
    removed: 0,
    loading: false,
  })
  const [childView, setChildView] = useState<{
    childRef: string
    title: string
    items: readonly ChatItem[]
    loading: boolean
    error?: boolean
  } | null>(null)
  const [synced, setSynced] = useState(false)
  const [catalog, setCatalog] = useState<ChatCatalogResponse | null>(null)
  const [catalogStatus, setCatalogStatus] = useState<ChatCatalogStatus>('loading')
  const catalogGen = useRef(0)
  const images = useChatImages({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.chatId,
    home: props.deviceHome,
    onNotice: props.onNotice,
  })
  const wasDisconnected = useRef(false)
  const lastSeq = useRef(state.lastSeq)
  lastSeq.current = state.lastSeq
  const titleRef = useRef<string>('')
  const replayingRef = useRef(false)
  const replayBufferRef = useRef<Array<{ seq: number; event: ChatStreamEvent }>>([])
  const replayCatalogChangedRef = useRef(false)

  useEffect(() => {
    writeCachedChatState(props.connection, state)
  }, [props.connection, state])

  useEffect(() => {
    if (state.lastSeq > 0) {
      writeChatSeenSeq(props.chatId, state.lastSeq)
    }
  }, [props.chatId, state.lastSeq])

  useEffect(() => {
    if (props.connectionOpen && props.deviceOnline) return
    wasDisconnected.current = true
    setSynced(false)
  }, [props.connectionOpen, props.deviceOnline])

  const loadCatalog = useCallback((): void => {
    const connection = props.connection
    if (connection === null || !props.connectionOpen || !props.deviceOnline) {
      setCatalogStatus('loading')
      return
    }
    if (typeof connection.catalogChat !== 'function') {
      setCatalogStatus('device-unsupported')
      return
    }
    const gen = ++catalogGen.current
    void connection.catalogChat(props.deviceId, props.chatId).then(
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
  }, [
    props.connection,
    props.connectionOpen,
    props.deviceOnline,
    props.deviceId,
    props.chatId,
  ])

  useEffect(() => {
    loadCatalog()
  }, [loadCatalog])

  useEffect(() => {
    const connection = props.connection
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
      if (
        event.type === 'chat-event' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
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
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        dispatch({ type: 'summary', summary: event.summary })
        const needsReplay = event.replayTo > lastSeq.current
        replayingRef.current = needsReplay
        replayBufferRef.current = []
        replayCatalogChangedRef.current = false
        setSynced(false)
        return
      }
      if (
        event.type === 'chat-live' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        flushReplay()
        setSynced(true)
        return
      }
      if (
        event.type === 'chat-subscribe-failed' &&
        event.deviceId === props.deviceId &&
        event.chatId === props.chatId
      ) {
        flushReplay()
        props.onNotice(CHAT_UI.listFailed)
      }
    })
    return () => {
      replayingRef.current = false
      replayBufferRef.current = []
      replayCatalogChangedRef.current = false
      unsub()
    }
  }, [props.connection, props.deviceId, props.chatId, props.onNotice, loadCatalog])

  useEffect(() => {
    if (props.connection === null || !props.connectionOpen || !props.deviceOnline) return
    const connection = props.connection
    setSynced(false)
    void connection
      .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
      .catch(() => props.onNotice(CHAT_UI.listFailed))
    return () => {
      void connection.unsubscribeChat(props.deviceId, props.chatId).catch(() => undefined)
    }
  }, [
    props.connection,
    props.connectionOpen,
    props.deviceOnline,
    props.deviceId,
    props.chatId,
    props.onNotice,
  ])

  const title = chatTitle(state)
  useEffect(() => {
    if (titleRef.current === title) return
    titleRef.current = title
    props.onTitle(title)
  }, [title, props.onTitle])

  const send = (text: string): void => {
    const connection = props.connection
    if (connection === null) return
    if (images.uploading) {
      props.onNotice(CHAT_UI.imageWaitUpload)
      return
    }
    const imageAttachments = images.attachments
    const attachments = [...props.attachments, ...imageAttachments]
    if (text === '' && imageAttachments.length === 0) return
    dispatch({
      type: 'send',
      text,
      at: new Date().toISOString(),
      ...(attachments.length > 0 ? { attachments } : {}),
    })
    props.onClearAttachments()
    images.clear()
    void connection.sendChat(props.deviceId, props.chatId, text, attachments).catch((error: unknown) => {
      const message =
        imageAttachments.length > 0 &&
        error instanceof ConnectionError &&
        error.code === 'UNSUPPORTED_BY_DEVICE'
          ? CHAT_UI.imageUnsupportedDevice
          : CHAT_UI.sendFailed
      dispatch({ type: 'local-notice', tone: 'error', text: message })
      props.onNotice(message)
    })
  }

  const sendV3 = async (
    input: ChatSendV3Input,
    options: ComposerSendOptions,
  ): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    if (images.uploading) {
      props.onNotice(CHAT_UI.imageWaitUpload)
      return false
    }
    const imageAttachments = images.attachments
    const attachments = [...props.attachments, ...imageAttachments]
    if (
      input.kind === 'prompt' &&
      input.text === '' &&
      imageAttachments.length === 0 &&
      (input.mentions?.length ?? 0) === 0
    ) {
      return false
    }
    const clientMessageId = newClientMessageId()
    const promptInput: ChatSendV3Input =
      input.kind === 'prompt' && attachments.length > 0
        ? { ...input, attachments }
        : input
    if (options.delivery === undefined && promptInput.kind === 'prompt') {
      dispatch({
        type: 'send',
        text: promptInput.text,
        at: new Date().toISOString(),
        clientMessageId,
        ...(attachments.length > 0 ? { attachments } : {}),
      })
    }
    try {
      await connection.sendChatV3(props.deviceId, props.chatId, {
        clientMessageId,
        input: promptInput,
        ...(options.delivery === undefined ? {} : { delivery: options.delivery }),
        ...(state.revert?.staged === true ? { revertVersion: state.revert.version } : {}),
      })
      props.onClearAttachments()
      images.clear()
      if (options.delivery === 'queue') props.onNotice(CHAT_UI.sendQueued)
      if (options.delivery === 'steer') props.onNotice(CHAT_UI.sendSteerQueued)
      if (options.delivery === 'interrupt') props.onNotice(CHAT_UI.sendNowStarted)
      return true
    } catch (error: unknown) {
      if (error instanceof ConnectionError && error.code === 'REVERT_STAGED') {
        dispatch({ type: 'local-notice', tone: 'warn', text: CHAT_UI.revertStagedError })
        props.onNotice(CHAT_UI.revertStagedError)
        void connection
          .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
          .catch(() => undefined)
        return false
      }
      dispatch({ type: 'local-notice', tone: 'error', text: CHAT_UI.sendFailed })
      props.onNotice(CHAT_UI.sendFailed)
      return false
    }
  }

  const refreshAfterStale = (): void => {
    const connection = props.connection
    if (connection === null) return
    props.onNotice(CHAT_UI.approvalStale)
    void connection
      .subscribeChat(props.deviceId, props.chatId, lastSeq.current)
      .catch(() => undefined)
    loadCatalog()
  }

  const answerQuestion = (requestId: string, answers: Record<string, string[]>): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(props.deviceId, props.chatId, requestId, { answers })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const cancelQuestion = (requestId: string): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingQuestion(requestId)
    void connection
      .chatAnswer(props.deviceId, props.chatId, requestId, { cancel: true })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingQuestion(null))
  }

  const decideProposal = (requestId: string, decision: ProposalDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingProposal(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision.decision, {
        ...(decision.proposalId === undefined ? {} : { proposalId: decision.proposalId }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingProposal(null))
  }

  const decidePlan = (requestId: string, decision: PlanDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingPlan(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision.decision, {
        ...(decision.nextMode === undefined ? {} : { nextMode: decision.nextMode }),
        ...(decision.message === undefined ? {} : { message: decision.message }),
        ...(decision.edited === undefined ? {} : { edited: decision.edited }),
      })
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          refreshAfterStale()
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingPlan(null))
  }

  const handleUserAction = (item: ChatUserItem, action: ChatMessageAction): void => {
    const connection = props.connection
    if (connection === null) return
    if (action === 'fork' || action === 'forkAndRewind') {
      void connection
        .chatFork(props.deviceId, props.chatId, {
          messageId: item.id,
          ...(action === 'forkAndRewind' ? { rewindFiles: true } : {}),
        })
        .then(result => {
          props.onNotice(CHAT_UI.msgForked)
          if (result.files !== undefined) {
            if ((result.files.failed?.length ?? 0) > 0) {
              setRewindFailedFiles(result.files.failed ?? [])
            } else {
              props.onNotice(CHAT_UI.msgRewound(0))
            }
          }
          if (result.child !== undefined) {
            props.onSelectChat?.(result.child.chatId, result.restoredInput)
          }
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'rewindFiles') {
      void connection
        .chatRewindFiles(props.deviceId, props.chatId, item.id)
        .then(result => {
          const failed = result.failed ?? []
          const restoredCount = result.filesChanged?.length ?? 0
          setRewindFailedFiles(failed)
          dispatch({
            type: 'local-notice',
            tone: failed.length > 0 ? 'warn' : 'info',
            text: CHAT_UI.msgRewound(restoredCount),
          })
          props.onNotice(CHAT_UI.msgRewound(restoredCount))
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
      return
    }
    if (action === 'revert') {
      void connection
        .chatRevert(props.deviceId, props.chatId, { op: 'stage', messageId: item.id })
        .then(() => {
          props.onPrefill?.(item.text)
          props.onNotice(CHAT_UI.msgReverted)
        })
        .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
    }
  }

  const handleRevertClear = (): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatRevert(props.deviceId, props.chatId, {
        op: 'clear',
        ...(state.revert?.version === undefined ? {} : { version: state.revert.version }),
      })
      .then(() => props.onNotice(CHAT_UI.revertRestored))
      .catch(() => props.onNotice(CHAT_UI.msgActionFailed))
  }

  const handleCompact = (): void => {
    const connection = props.connection
    if (connection === null) return
    setCompacting(true)
    void connection
      .chatCompact(props.deviceId, props.chatId)
      .catch(() => props.onNotice(CHAT_UI.contextCompactFailed))
      .finally(() => setCompacting(false))
  }

  const handleMcpAction = (
    op: 'toggle' | 'reconnect',
    name: string,
    enabled?: boolean,
  ): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatMcp(props.deviceId, props.chatId, {
        op,
        name,
        ...(enabled === undefined ? {} : { enabled }),
      })
      .then(result => {
        setCatalog(prev => (prev === null ? prev : { ...prev, mcp: result.servers }))
      })
      .catch(() => props.onNotice(CHAT_UI.mcpControlFailed))
  }

  const loadChangesDiff = useCallback(
    (scope: 'turn' | 'chat'): void => {
      const connection = props.connection
      if (connection === null || typeof connection.chatDiff !== 'function') return
      const lastUser = [...state.items]
        .reverse()
        .find((it): it is ChatUserItem => it.kind === 'user')
      setChangesDiff(prev => ({ ...prev, loading: true, error: false }))
      void connection
        .chatDiff(props.deviceId, props.chatId, {
          scope,
          ...(scope === 'turn' && lastUser !== undefined ? { messageId: lastUser.id } : {}),
        })
        .then(result => {
          setChangesDiff({
            patch: result.patch,
            added: result.added,
            removed: result.removed,
            loading: false,
          })
        })
        .catch(() => {
          setChangesDiff({
            patch: '',
            added: 0,
            removed: 0,
            loading: false,
            error: true,
          })
        })
    },
    [props.connection, props.deviceId, props.chatId, state.items],
  )

  useEffect(() => {
    if (props.sheet === 'changes') {
      loadChangesDiff(changesScope)
    }
  }, [props.sheet, changesScope, loadChangesDiff])

  const handleExport = (format: 'markdown' | 'json'): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .chatExport(props.deviceId, props.chatId, format)
      .then(async result => {
        const content = await connection.fetchChatBlobText(
          props.deviceId,
          props.chatId,
          result.blob,
        )
        if (typeof document !== 'undefined' && typeof URL.createObjectURL === 'function') {
          const blob = new Blob([content], { type: result.blob.mime })
          const url = URL.createObjectURL(blob)
          const link = document.createElement('a')
          link.href = url
          link.download = `chat-${props.chatId}.${format === 'json' ? 'json' : 'md'}`
          document.body.appendChild(link)
          link.click()
          link.remove()
          URL.revokeObjectURL(url)
        }
        props.onNotice(CHAT_UI.exportDone)
      })
      .catch(() => props.onNotice(CHAT_UI.exportFailed))
  }

  const handleOpenChildSession = (childRef: string, summaryText: string): void => {
    const connection = props.connection
    if (connection === null) return
    setChildView({
      childRef,
      title: summaryText,
      items: [],
      loading: true,
    })
    void loadChildItems(connection, props.deviceId, props.chatId, childRef)
      .then(items => {
        setChildView({
          childRef,
          title: summaryText,
          items,
          loading: false,
        })
      })
      .catch(() => {
        setChildView({
          childRef,
          title: summaryText,
          items: [],
          loading: false,
          error: true,
        })
      })
  }

  const childRef = childView?.childRef
  const childParentRunning =
    childRef !== undefined &&
    state.items.some(
      item =>
        item.kind === 'tool' &&
        item.childRef === childRef &&
        (item.status === 'running' || item.status === 'started'),
    )
  const childLiveRef = useRef<string | null>(null)
  useEffect(() => {
    const connection = props.connection
    if (childRef === undefined || connection === null) {
      childLiveRef.current = null
      return
    }
    let cancelled = false
    const refresh = (): Promise<void> =>
      loadChildItems(connection, props.deviceId, props.chatId, childRef)
        .then(items => {
          if (cancelled) return
          setChildView(prev =>
            prev === null || prev.childRef !== childRef
              ? prev
              : { childRef, title: prev.title, items, loading: false },
          )
        })
        .catch(() => undefined)
    if (!childParentRunning) {
      if (childLiveRef.current === childRef) {
        childLiveRef.current = null
        void refresh()
      }
      return () => {
        cancelled = true
      }
    }
    childLiveRef.current = childRef
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        void refresh().finally(() => {
          if (!cancelled) schedule()
        })
      }, CHILD_LIVE_REFRESH_MS)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [childRef, childParentRunning, props.connection, props.deviceId, props.chatId])

  const setModel = async (patch: {
    model: string
    variant?: string
    effort?: string
    thinking?: boolean
  }): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    try {
      await connection.chatSetModel(props.deviceId, props.chatId, patch)
      return true
    } catch {
      props.onNotice(CHAT_UI.modelFailed)
      return false
    }
  }

  const queueEdit = async (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<boolean> => {
    const connection = props.connection
    if (connection === null) return false
    try {
      await connection.chatQueueEdit(
        props.deviceId,
        props.chatId,
        clientMessageId,
        version,
        op,
        text,
      )
      return true
    } catch {
      props.onNotice(op === 'cancel' ? CHAT_UI.queueCancelFailed : CHAT_UI.queueSteerFailed)
      return false
    }
  }

  const loadOlderHistory = useCallback(async (): Promise<void> => {
    const beforeSeq = state.historyBeforeSeq
    const connection = props.connection
    if (
      beforeSeq === undefined ||
      connection === null ||
      !props.connectionOpen ||
      !props.deviceOnline ||
      loadingOlderHistoryRef.current ||
      typeof connection.chatHistory !== 'function'
    ) {
      return
    }
    loadingOlderHistoryRef.current = true
    setLoadingOlderHistory(true)
    try {
      const page = await connection.chatHistory(props.deviceId, props.chatId, { beforeSeq })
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
        props.onNotice(CHAT_UI.historyLoadFailed)
      }
    } finally {
      loadingOlderHistoryRef.current = false
      setLoadingOlderHistory(false)
    }
  }, [
    state.historyBeforeSeq,
    props.connection,
    props.connectionOpen,
    props.deviceOnline,
    props.deviceId,
    props.chatId,
    props.onNotice,
  ])

  const loadBlob: BlobLoader = useCallback(
    (blobRef, onProgress, signal) => {
      const connection = props.connection
      if (connection === null) return Promise.reject(new Error('not connected'))
      return connection.fetchChatBlobText(props.deviceId, props.chatId, blobRef, {
        onProgress,
        signal,
      })
    },
    [props.connection, props.deviceId, props.chatId],
  )

  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      const connection = props.connection
      if (connection === null) return Promise.reject(new Error('not connected'))
      return loadChatImagePreview(connection, props.deviceId, path, mimeType)
    },
    [props.connection, props.deviceId],
  )

  const interrupt = (): void => {
    const connection = props.connection
    if (connection === null) return
    void connection
      .interruptChat(props.deviceId, props.chatId)
      .catch(() => props.onNotice(CHAT_UI.interruptFailed))
  }

  const decide = (requestId: string, decision: ChatApprovalDecision): void => {
    const connection = props.connection
    if (connection === null) return
    setSubmittingApproval(requestId)
    void connection
      .approveChat(props.deviceId, props.chatId, requestId, decision)
      .catch((error: unknown) => {
        if (error instanceof ConnectionError && error.code === 'APPROVAL_STALE') {
          props.onNotice(CHAT_UI.approvalStale)
          return
        }
        props.onNotice(CHAT_UI.approveFailed)
      })
      .finally(() => setSubmittingApproval(null))
  }

  const setMode = (mode: ChatMode): void => {
    const connection = props.connection
    if (connection === null) return
    if (catalogStatus !== 'ready' && state.turnState !== 'idle') {
      props.onNotice(CHAT_UI.modeBusy)
      return
    }
    void connection.setChatMode(props.deviceId, props.chatId, mode).catch((error: unknown) => {
      if (error instanceof ConnectionError && error.code === 'CHAT_BUSY') {
        props.onNotice(CHAT_UI.modeBusy)
        return
      }
      props.onNotice(CHAT_UI.modeFailed)
    })
  }

  return (
    <ChatView
      state={state}
      connectionOpen={props.connectionOpen}
      deviceOnline={props.deviceOnline}
      synced={synced}
      reconnected={wasDisconnected.current}
      v3={catalogStatus === 'ready'}
      catalog={catalog}
      catalogStatus={catalogStatus}
      loadBlob={loadBlob}
      attachments={props.attachments}
      images={images.images}
      onPasteImages={images.add}
      onRemoveImage={images.remove}
      loadImage={loadImage}
      submittingApproval={submittingApproval}
      submittingQuestion={submittingQuestion}
      submittingProposal={submittingProposal}
      submittingPlan={submittingPlan}
      {...(props.mentionFiles === undefined ? {} : { mentionFiles: props.mentionFiles })}
      onAttach={props.onAttach}
      onRemoveAttachment={props.onRemoveAttachment}
      onSend={send}
      {...(catalogStatus === 'ready' ? { onSendV3: sendV3 } : {})}
      onInterrupt={interrupt}
      onDecide={decide}
      onAnswer={answerQuestion}
      onCancelQuestion={cancelQuestion}
      onDecideProposal={decideProposal}
      onDecidePlan={decidePlan}
      onUserAction={handleUserAction}
      onRevertClear={handleRevertClear}
      rewindFailedFiles={rewindFailedFiles}
      onDismissRewindFiles={() => setRewindFailedFiles([])}
      {...(props.prefill === undefined ? {} : { prefill: props.prefill })}
      compacting={compacting}
      onCompact={handleCompact}
      onMcpAction={handleMcpAction}
      {...(props.sheet === undefined ? {} : { sheet: props.sheet })}
      {...(props.onSetSheet === undefined ? {} : { onSetSheet: props.onSetSheet })}
      changesScope={changesScope}
      changesDiff={changesDiff}
      onChangesScope={scope => setChangesScope(scope)}
      onExport={handleExport}
      childView={childView}
      onOpenChildSession={handleOpenChildSession}
      onCloseChildSession={() => setChildView(null)}
      onSetModel={setModel}
      onQueueEdit={queueEdit}
      onSetMode={setMode}
      onOpenDiff={props.onOpenDiff}
      hasMoreHistory={state.historyBeforeSeq !== undefined}
      loadingOlderHistory={loadingOlderHistory}
      onLoadOlderHistory={loadOlderHistory}
    />
  )
}
