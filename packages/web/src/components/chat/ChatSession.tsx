import type {
  ChatAttachment,
  ChatCatalogResponse,
  ChatEngine,
  ChatStreamEvent,
  ChatSummary,
} from '@starhive/protocol'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useReducer,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { ConnectionError, type UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, KIND_LABEL } from '../../copy'
import {
  chatReducer,
  chatTitle,
  createChatState,
  type ChatItem,
  type ChatToolItem,
  type ChatUserItem,
} from '../../state/chatStore'
import type { AgentRuntimeSnapshot } from '../editor/AgentInspectorPanel'
import { extractAgentPlan } from '../editor/agentPlan'
import { isExplicitBackgroundTool, isSubagentTool } from './BackgroundTasksBar'
import { summarizeSubagentChildren, type SubagentActivityStats } from './toolKind'
import type { CatalogSheetKind, ChangesDiffData } from './CatalogSheet'
import { ChatView, type ChatCatalogStatus } from './ChatView'
import { EFFORT_LABEL, GROUPED_EFFORT_LABEL, groupModelCatalog } from './composerUtils'
import {
  CHILD_LIVE_REFRESH_MS,
  describeChildHistoryError,
  loadChildItems,
  readCachedChatState,
  writeCachedChatState,
  writeChatSeenSeq,
} from './chatCache'
import { loadChatImagePreview, useChatImages } from './chatImages'
import { createSessionBlobLoader } from './chatBlobCache'
import type { BlobLoader } from './ToolBlobOutput'
import { useChatSessionActions } from './useChatSessionActions'

export interface ChatSessionHandle {
  openChildSession: (childRef: string, title: string) => void
  focusTool: (toolId: string) => void
  stopTask: (toolId: string, childRef?: string) => void
}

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
  onOpenFile?: (path: string, line?: number) => void
  /** 外部接管子会话查看（例如在右侧展示区打开），避免覆盖左侧主对话列。 */
  onOpenChildSession?: (info: {
    chatId: string
    childRef: string
    title: string
    engine: ChatEngine
  }) => void
  onOpenEngineSettings: () => void
  onNotice: (message: string) => void
  mentionFiles?: readonly string[]
  sheet?: CatalogSheetKind | null
  onSetSheet?: (sheet: CatalogSheetKind | null) => void
  prefill?: { seq: number; text: string } | null
  onPrefill?: (text: string) => void
  onSelectChat?: (chatId: string, restoredInput?: string) => void
  onAgentRuntime?: (snapshot: AgentRuntimeSnapshot | null) => void
  subtaskReadOnly?: {
    parentProjectName: string
    goal: string
    onOpenParent?: () => void
  }
}

export const ChatSession = forwardRef<ChatSessionHandle, ChatSessionProps>(function ChatSession(
  props,
  ref,
): ReactNode {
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
  const [loadingOlderHistory, setLoadingOlderHistory] = useState(false)
  const loadingOlderHistoryRef = useRef(false)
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
    error?: string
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

  const title =
    props.summary.title !== undefined && props.summary.title !== ''
      ? props.summary.title
      : chatTitle(state)
  useEffect(() => {
    if (titleRef.current === title) return
    titleRef.current = title
    props.onTitle(title)
  }, [title, props.onTitle])

  const actions = useChatSessionActions({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.chatId,
    state,
    dispatch,
    lastSeq,
    catalogStatus,
    setCatalog,
    loadCatalog,
    attachments: props.attachments,
    onClearAttachments: props.onClearAttachments,
    images,
    onNotice: props.onNotice,
    ...(props.onPrefill === undefined ? {} : { onPrefill: props.onPrefill }),
    ...(props.onSelectChat === undefined ? {} : { onSelectChat: props.onSelectChat }),
  })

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

  const handleOpenChildSession = (childRef: string, summaryText: string): void => {
    if (props.onOpenChildSession !== undefined) {
      props.onOpenChildSession({
        chatId: props.chatId,
        childRef,
        title: summaryText,
        engine: props.engine,
      })
      return
    }
    const connection = props.connection
    if (connection === null) return
    setChildView({
      childRef,
      title: summaryText,
      items: [],
      loading: true,
    })
    void loadChildItems(connection, props.deviceId, props.chatId, childRef, props.engine)
      .then(items => {
        setChildView({
          childRef,
          title: summaryText,
          items,
          loading: false,
        })
      })
      .catch((error: unknown) => {
        setChildView({
          childRef,
          title: summaryText,
          items: [],
          loading: false,
          error: describeChildHistoryError(error),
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
      loadChildItems(connection, props.deviceId, props.chatId, childRef, props.engine)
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

  const loadBlob: BlobLoader = useMemo(
    () => createSessionBlobLoader(props.connection, props.deviceId, props.chatId),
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

  const [externalFocusTool, setExternalFocusTool] = useState<{ toolId: string; seq: number } | undefined>(
    undefined,
  )
  const [stoppingToolIds, setStoppingToolIds] = useState<ReadonlySet<string>>(() => new Set())
  const v3Ready = catalogStatus === 'ready'

  const handleStopTask = useCallback(
    (toolId: string, childRef?: string): void => {
      const conn = props.connection
      if (conn === null || !props.connectionOpen || !props.deviceOnline) return
      setStoppingToolIds(current => {
        if (current.has(toolId)) return current
        const next = new Set(current)
        next.add(toolId)
        return next
      })
      void conn
        .stopChatTask(props.deviceId, props.chatId, toolId, childRef)
        .catch(() => {
          props.onNotice(CHAT_UI.bgTaskStopFailed)
        })
        .finally(() => {
          setStoppingToolIds(current => {
            if (!current.has(toolId)) return current
            const next = new Set(current)
            next.delete(toolId)
            return next
          })
        })
    },
    [props.chatId, props.connection, props.connectionOpen, props.deviceId, props.deviceOnline, props.onNotice],
  )

  useImperativeHandle(
    ref,
    () => ({
      openChildSession: (targetRef, title) => handleOpenChildSession(targetRef, title),
      focusTool: toolId => {
        setChildView(null)
        setExternalFocusTool(prev => ({ toolId, seq: (prev?.seq ?? 0) + 1 }))
      },
      stopTask: (toolId, childRef) => handleStopTask(toolId, childRef),
    }),
    [handleOpenChildSession, handleStopTask],
  )

  const runtimeSnapshot = useMemo<AgentRuntimeSnapshot>(() => {
    const subagents: ChatToolItem[] = []
    const bgTasks: ChatToolItem[] = []
    const childrenByParent = new Map<string, ChatToolItem[]>()
    let runningSubagents = 0
    let runningBgTasks = 0
    for (const item of state.items) {
      if (item.kind !== 'tool') continue
      if (item.parentId !== undefined) {
        const list = childrenByParent.get(item.parentId)
        if (list === undefined) childrenByParent.set(item.parentId, [item])
        else list.push(item)
        continue
      }
      const lowerName = item.name.toLowerCase()
      if (
        lowerName === 'ask_question' ||
        lowerName === 'askuserquestion' ||
        lowerName === 'request_user_input'
      ) {
        continue
      }
      const isRunning = item.status === 'running' || item.status === 'started'
      if (isSubagentTool(item, v3Ready)) {
        subagents.push(item)
        if (isRunning) runningSubagents += 1
      } else if (isExplicitBackgroundTool(item) || (isRunning && state.turnState !== 'running')) {
        bgTasks.push(item)
        if (isRunning) runningBgTasks += 1
      }
    }
    const subagentStats: Record<string, SubagentActivityStats> = {}
    for (const [parentId, children] of childrenByParent) {
      subagentStats[parentId] = summarizeSubagentChildren(children)
    }
    const models = catalog?.models ?? []
    const { byModelId } = groupModelCatalog(models)
    const activeModelId = state.model?.model ?? catalog?.current.model
    const modelMeta = activeModelId === undefined ? undefined : models.find(m => m.id === activeModelId)
    const grouped = activeModelId === undefined ? undefined : byModelId.get(activeModelId)
    const modelLabel = grouped?.group.label ?? modelMeta?.label ?? activeModelId
    const effortRaw = grouped?.effort ?? state.model?.effort ?? state.model?.variant
    const effortLabel =
      effortRaw === undefined
        ? undefined
        : grouped?.effort !== undefined
          ? (GROUPED_EFFORT_LABEL[effortRaw] ?? effortRaw)
          : (EFFORT_LABEL[effortRaw] ?? effortRaw)
    const title = props.summary.title ?? chatTitle(state) ?? KIND_LABEL[props.engine]
    const pendingApprovals = state.approvals.filter(a => a.status === 'pending')
    const pendingQuestionsCount = (state.questions ?? []).filter(q => q.status === 'pending').length
    const contextLimit = modelMeta?.contextWindow
    const tailOnly = state.historyBeforeSeq !== undefined
    const effectiveRunningSubagents =
      synced && !tailOnly
        ? runningSubagents
        : Math.max(runningSubagents, props.summary.runningSubagents ?? 0)
    const effectiveRunningBgTasks =
      synced && !tailOnly
        ? runningBgTasks
        : Math.max(runningBgTasks, props.summary.runningBgTasks ?? 0)
    const { latestPlan, artifacts: planArtifacts } = extractAgentPlan(state.items, {
      turnState: state.turnState,
    })
    return {
      deviceId: props.deviceId,
      chatId: props.chatId,
      engine: props.engine,
      title,
      turnState: state.turnState,
      mode: state.mode ?? props.summary.mode,
      ...(modelLabel === undefined ? {} : { modelLabel }),
      ...(effortLabel === undefined ? {} : { effortLabel }),
      ...(state.usage === undefined ? {} : { usage: state.usage }),
      ...(contextLimit === undefined ? {} : { contextLimit }),
      pendingApprovals,
      pendingQuestionsCount,
      ...(state.todo === undefined ? {} : { todo: state.todo }),
      ...(state.plan === undefined ? {} : { planState: state.plan }),
      ...(latestPlan === undefined ? {} : { latestPlan }),
      ...(planArtifacts.length === 0 ? {} : { planArtifacts }),
      subagents,
      ...(Object.keys(subagentStats).length === 0 ? {} : { subagentStats }),
      bgTasks,
      runningSubagents: effectiveRunningSubagents,
      runningBgTasks: effectiveRunningBgTasks,
      canStopTask:
        v3Ready &&
        (catalog?.features.includes('stopTask') ?? false) &&
        props.subtaskReadOnly === undefined &&
        props.connectionOpen &&
        props.deviceOnline &&
        synced,
      ...(stoppingToolIds.size === 0 ? {} : { stoppingToolIds: [...stoppingToolIds] }),
    }
  }, [
    catalog,
    props.chatId,
    props.connectionOpen,
    props.deviceId,
    props.deviceOnline,
    props.engine,
    props.subtaskReadOnly,
    props.summary.mode,
    props.summary.runningBgTasks,
    props.summary.runningSubagents,
    props.summary.title,
    state,
    stoppingToolIds,
    synced,
    v3Ready,
  ])

  const onAgentRuntimeRef = useRef(props.onAgentRuntime)
  onAgentRuntimeRef.current = props.onAgentRuntime

  useEffect(() => {
    onAgentRuntimeRef.current?.(runtimeSnapshot)
  }, [runtimeSnapshot])

  useEffect(
    () => () => {
      onAgentRuntimeRef.current?.(null)
    },
    [],
  )

  return (
    <ChatView
      state={state}
      cwd={state.summary?.cwd ?? props.summary.cwd}
      {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
      connectionOpen={props.connectionOpen}
      deviceOnline={props.deviceOnline}
      synced={synced}
      reconnected={wasDisconnected.current}
      v3={v3Ready}
      catalog={catalog}
      catalogStatus={catalogStatus}
      loadBlob={loadBlob}
      attachments={props.attachments}
      images={images.images}
      onPasteImages={images.add}
      onRemoveImage={images.remove}
      loadImage={loadImage}
      submittingApproval={actions.submittingApproval}
      submittingQuestion={actions.submittingQuestion}
      submittingProposal={actions.submittingProposal}
      submittingPlan={actions.submittingPlan}
      {...(props.mentionFiles === undefined ? {} : { mentionFiles: props.mentionFiles })}
      onAttach={props.onAttach}
      onRemoveAttachment={props.onRemoveAttachment}
      onSend={actions.send}
      {...(v3Ready ? { onSendV3: actions.sendV3 } : {})}
      onInterrupt={actions.interrupt}
      onStopTask={handleStopTask}
      stoppingToolIds={stoppingToolIds}
      onDecide={actions.decide}
      onAnswer={actions.answerQuestion}
      onCancelQuestion={actions.cancelQuestion}
      onDecideProposal={actions.decideProposal}
      onDecidePlan={actions.decidePlan}
      onUserAction={actions.handleUserAction}
      onRevertClear={actions.handleRevertClear}
      rewindFailedFiles={actions.rewindFailedFiles}
      onDismissRewindFiles={actions.dismissRewindFiles}
      {...(props.prefill === undefined ? {} : { prefill: props.prefill })}
      compacting={actions.compacting}
      onCompact={actions.handleCompact}
      onMcpAction={actions.handleMcpAction}
      {...(props.sheet === undefined ? {} : { sheet: props.sheet })}
      {...(props.onSetSheet === undefined ? {} : { onSetSheet: props.onSetSheet })}
      changesScope={changesScope}
      changesDiff={changesDiff}
      onChangesScope={scope => setChangesScope(scope)}
      onExport={actions.handleExport}
      childView={childView}
      onOpenChildSession={handleOpenChildSession}
      onCloseChildSession={() => setChildView(null)}
      onSetModel={actions.setModel}
      onQueueEdit={actions.queueEdit}
      onSetMode={actions.setMode}
      onOpenDiff={props.onOpenDiff}
      {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
      {...(externalFocusTool === undefined ? {} : { externalFocusTool })}
      hasMoreHistory={state.historyBeforeSeq !== undefined}
      loadingOlderHistory={loadingOlderHistory}
      onLoadOlderHistory={loadOlderHistory}
      expectedRunningSubagents={runtimeSnapshot.runningSubagents}
      {...(props.subtaskReadOnly === undefined ? {} : { subtaskReadOnly: props.subtaskReadOnly })}
    />
  )
})
