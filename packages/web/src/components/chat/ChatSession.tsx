import type { ChatAttachment, ChatEngine, ChatSummary } from '@starhive/protocol'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { readCachedChildChat, writeCachedChildChat } from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { humanError } from '../../lib/errors'
import type { AgentRuntimeSnapshot } from '../../state/chat/types'
import { invokePromoteWorkspaceFromDecision, type InlinePromotionActions } from '../hostAgent/promotionDecisionActions'
import { chatTitle, type ChatItem, type ChatUserItem } from '../../state/chatStore'
import {
  buildAgentRuntimeSnapshot,
  sameAgentRuntimeSnapshot,
} from './buildAgentRuntimeSnapshot'
import type { CatalogSheetKind, ChangesDiffData } from './CatalogSheet'
import { createSessionBlobLoader } from './chatBlobCache'
import { CHILD_LIVE_REFRESH_MS, describeChildHistoryError, loadChildItems } from './chatCache'
import { downloadRemoteAttachment, useChatAttachments } from './chatAttachments'
import { loadChatImagePreview } from './chatImages'
import type { FileAttachmentCardTarget } from './FileAttachmentCard'
import { ChatView } from './ChatView'
import type { DelegationTaskTarget } from './DelegationToolCard'
import type { PlanDecision } from './PlanCard'
import type { BlobLoader } from './ToolBlobOutput'
import { useChatSessionActions } from './useChatSessionActions'
import { useChatSubscription } from './useChatSubscription'

export interface ChatSessionHandle {
  openChildSession: (childRef: string, title: string) => void
  focusTool: (toolId: string) => void
  stopTask: (toolId: string, childRef?: string) => void
  decidePlan: (requestId: string, decision: PlanDecision) => void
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
  onOpenTask?: (target: DelegationTaskTarget) => void
  onOpenProject?: (projectPath: string, nodeId?: string) => void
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
  const {
    state,
    dispatch,
    lastSeq,
    synced,
    reconnected,
    catalog,
    setCatalog,
    catalogStatus,
    loadCatalog,
    loadingOlderHistory,
    loadOlderHistory,
    controller,
  } = useChatSubscription({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.chatId,
    engine: props.engine,
    summary: props.summary,
    connectionOpen: props.connectionOpen,
    deviceOnline: props.deviceOnline,
    kind: props.subtaskReadOnly !== undefined ? 'subtask' : 'task',
    interactive: props.subtaskReadOnly === undefined && props.summary.retiredEngine === undefined,
    onNotice: props.onNotice,
  })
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
  const images = useChatAttachments({
    connection: props.connection,
    deviceId: props.deviceId,
    chatId: props.chatId,
    home: props.deviceHome,
    onNotice: props.onNotice,
  })
  const titleRef = useRef<string>('')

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

  const activeChatKey = `${props.deviceId}:${props.chatId}`
  const activeChatKeyRef = useRef(activeChatKey)
  activeChatKeyRef.current = activeChatKey
  const changesDiffReqSeqRef = useRef(0)
  const childViewReqSeqRef = useRef(0)

  useEffect(() => {
    changesDiffReqSeqRef.current += 1
    childViewReqSeqRef.current += 1
    setChildView(null)
  }, [activeChatKey])

  const loadChangesDiff = useCallback(
    (scope: 'turn' | 'chat'): void => {
      const connection = props.connection
      if (connection === null || typeof connection.chatDiff !== 'function') return
      const reqSeq = ++changesDiffReqSeqRef.current
      const reqKey = activeChatKey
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
          if (changesDiffReqSeqRef.current !== reqSeq || activeChatKeyRef.current !== reqKey) return
          setChangesDiff({
            patch: result.patch,
            added: result.added,
            removed: result.removed,
            loading: false,
          })
        })
        .catch(() => {
          if (changesDiffReqSeqRef.current !== reqSeq || activeChatKeyRef.current !== reqKey) return
          setChangesDiff({
            patch: '',
            added: 0,
            removed: 0,
            loading: false,
            error: true,
          })
        })
    },
    [activeChatKey, props.connection, props.deviceId, props.chatId, state.items],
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
    const reqSeq = ++childViewReqSeqRef.current
    const reqKey = activeChatKey
    const cached = readCachedChildChat(connection, props.deviceId, props.chatId, childRef)
    setChildView({
      childRef,
      title: summaryText,
      items: cached ?? [],
      loading: cached === undefined,
    })
    void loadChildItems(connection, props.deviceId, props.chatId, childRef, props.engine)
      .then(items => {
        if (childViewReqSeqRef.current !== reqSeq || activeChatKeyRef.current !== reqKey) return
        writeCachedChildChat(connection, props.deviceId, props.chatId, childRef, items)
        setChildView({
          childRef,
          title: summaryText,
          items,
          loading: false,
        })
      })
      .catch((error: unknown) => {
        if (childViewReqSeqRef.current !== reqSeq || activeChatKeyRef.current !== reqKey) return
        setChildView(prev => ({
          childRef,
          title: summaryText,
          items: prev?.childRef === childRef ? prev.items : [],
          loading: false,
          error: describeChildHistoryError(error),
        }))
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

  const handleDownloadAttachment = useCallback(
    (target: FileAttachmentCardTarget): Promise<void> =>
      downloadRemoteAttachment(props.connection, props.deviceId, target, props.onNotice),
    [props.connection, props.deviceId, props.onNotice],
  )

  const [externalFocusTool, setExternalFocusTool] = useState<{ toolId: string; seq: number } | undefined>(
    undefined,
  )
  const [stoppingToolIds, setStoppingToolIds] = useState<ReadonlySet<string>>(() => new Set())
  const [locallyMutedTurnKey, setLocallyMutedTurnKey] = useState<string | null>(null)
  const v3Ready = catalogStatus === 'ready'

  const stallTurnKey = `${props.deviceId}:${props.chatId}:${props.summary.runningSince ?? props.summary.stalledSince ?? ''}`
  const stallLocallyMuted =
    locallyMutedTurnKey !== null &&
    props.summary.turnState === 'running' &&
    locallyMutedTurnKey === stallTurnKey
  const handleMuteStall = useCallback((): void => {
    void actions.muteStall().then(muted => {
      if (muted) setLocallyMutedTurnKey(stallTurnKey)
    })
  }, [actions, stallTurnKey])
  const handleRestartEngine = useCallback((): void => {
    void actions.restartEngine()
  }, [actions])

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
        childViewReqSeqRef.current += 1
        setChildView(null)
        setExternalFocusTool(prev => ({ toolId, seq: (prev?.seq ?? 0) + 1 }))
      },
      stopTask: (toolId, childRef) => handleStopTask(toolId, childRef),
      decidePlan: (requestId, decision) => {
        void actions.decidePlan(requestId, decision)
      },
    }),
    [actions, handleOpenChildSession, handleStopTask],
  )

  const runtimeSnapshot = useMemo<AgentRuntimeSnapshot>(
    () =>
      buildAgentRuntimeSnapshot({
        deviceId: props.deviceId,
        chatId: props.chatId,
        engine: props.engine,
        summary: props.summary,
        state,
        catalog,
        v3Ready,
        synced,
        connectionOpen: props.connectionOpen,
        deviceOnline: props.deviceOnline,
        readOnly: props.subtaskReadOnly !== undefined,
        stoppingToolIds,
      }),
    [
      catalog,
      props.chatId,
      props.connectionOpen,
      props.deviceId,
      props.deviceOnline,
      props.engine,
      props.subtaskReadOnly,
      props.summary,
      state,
      stoppingToolIds,
      synced,
      v3Ready,
    ],
  )

  const onAgentRuntimeRef = useRef(props.onAgentRuntime)
  onAgentRuntimeRef.current = props.onAgentRuntime
  const lastReportedSnapshotRef = useRef<AgentRuntimeSnapshot | null>(null)

  useEffect(() => {
    if (sameAgentRuntimeSnapshot(lastReportedSnapshotRef.current, runtimeSnapshot)) return
    lastReportedSnapshotRef.current = runtimeSnapshot
    onAgentRuntimeRef.current?.(runtimeSnapshot)
  }, [runtimeSnapshot])

  useEffect(
    () => () => {
      lastReportedSnapshotRef.current = null
      onAgentRuntimeRef.current?.(null)
    },
    [],
  )

  const promotionActions = useMemo<InlinePromotionActions | undefined>(() => {
    if (props.connection === null || props.subtaskReadOnly !== undefined) return undefined
    const conn = props.connection
    return {
      disabled: !props.connectionOpen || !props.deviceOnline || !synced,
      onApprove: async (item, options) => {
        try {
          const res = await invokePromoteWorkspaceFromDecision(
            conn,
            props.deviceId,
            {
              chatId: props.chatId,
              requestId: item.requestId,
              promotionTargetMode: item.targetMode,
              ...(item.baseRef !== undefined ? { promotionBaseRef: item.baseRef } : {}),
              ...(item.branch !== undefined ? { promotionBranch: item.branch } : {}),
              ...(item.suggestedMessage !== undefined
                ? { promotionSuggestedMessage: item.suggestedMessage }
                : {}),
            },
            options,
          )
          if (res.ok) props.onNotice('工作区已晋升并切换到隔离环境')
          return res
        } catch (error) {
          props.onNotice(humanError(error))
          return { ok: false }
        }
      },
      onRespond: async (requestId, action, note) => {
        try {
          await conn.respondTaskPromotion(props.deviceId, {
            chatId: props.chatId,
            requestId,
            action,
            ...(note !== undefined ? { note } : {}),
          })
          props.onNotice(action === 'reject' ? '已退回修改意见至任务' : '已关闭晋升确认卡')
          return true
        } catch (error) {
          props.onNotice(humanError(error))
          return false
        }
      },
    }
  }, [
    props.chatId,
    props.connection,
    props.connectionOpen,
    props.deviceId,
    props.deviceOnline,
    props.onNotice,
    props.subtaskReadOnly,
    synced,
  ])

  return (
    <ChatView
      controller={controller}
      state={state}
      cwd={state.summary?.cwd ?? props.summary.cwd}
      {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
      connectionOpen={props.connectionOpen}
      deviceOnline={props.deviceOnline}
      synced={synced}
      reconnected={reconnected}
      v3={v3Ready}
      catalog={catalog}
      catalogStatus={catalogStatus}
      loadBlob={loadBlob}
      attachments={props.attachments}
      images={images.images}
      onPasteImages={images.add}
      onRemoveImage={images.remove}
      loadImage={loadImage}
      onDownloadAttachment={handleDownloadAttachment}
      submittingApproval={actions.submittingApproval}
      submittingQuestion={actions.submittingQuestion}
      submittingProposal={actions.submittingProposal}
      submittingPlan={actions.submittingPlan}
      {...(props.mentionFiles === undefined ? {} : { mentionFiles: props.mentionFiles })}
      onAttach={props.onAttach}
      onRemoveAttachment={props.onRemoveAttachment}
      onSend={actions.send}
      {...(v3Ready ? { onSendV3: actions.sendV3 } : {})}
      onRetryMessage={actions.retryMessage}
      onInterrupt={actions.interrupt}
      onStopTask={handleStopTask}
      stoppingToolIds={stoppingToolIds}
      onDecide={actions.decide}
      onAnswer={actions.answerQuestion}
      onCancelQuestion={actions.cancelQuestion}
      onDecideProposal={actions.decideProposal}
      onDecidePlan={actions.decidePlan}
      {...(promotionActions === undefined ? {} : { promotionActions })}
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
      onCloseChildSession={() => {
        childViewReqSeqRef.current += 1
        setChildView(null)
      }}
      {...(props.onOpenTask === undefined ? {} : { onOpenTask: props.onOpenTask })}
      {...(props.onOpenProject === undefined ? {} : { onOpenProject: props.onOpenProject })}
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
      stallControl={{
        summary: { ...props.summary, turnState: state.turnState },
        locallyMuted: stallLocallyMuted,
        muting: actions.mutingStall,
        restarting: actions.restartingEngine,
        onMute: handleMuteStall,
        onStop: actions.interrupt,
        onRestartEngine: handleRestartEngine,
      }}
      {...(props.subtaskReadOnly === undefined ? {} : { subtaskReadOnly: props.subtaskReadOnly })}
    />
  )
})
