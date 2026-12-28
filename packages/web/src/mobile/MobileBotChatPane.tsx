import type {
  DeviceSummary,
  HostAgentQueueItem,
  HostAgentReplyContext,
  HostAgentStopKind,
  HostAgentTaskConfirmation,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { useEffect, useRef, type MutableRefObject, type ReactNode, type RefObject } from 'react'

import { loadChatImagePreview, type PendingChatImage } from '../components/chat/chatImages'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import type { HostAgentConfirmationActionsBundle } from '../components/hostAgent/HostAgentConfirmationActions'
import {
  HostAgentMessageList,
  type HostAgentMessageListProps,
} from '../components/hostAgent/HostAgentMessageList'
import type { HostAgentTriggerContext } from '../components/hostAgent/HostAgentToolCalls'
import { buildTriggerTaskTitleMap } from '../components/hostAgent/taskTriggerFormat'
import { resolveLatestTaskReportSeq } from '../components/hostAgent/useHostAgentReply'
import type { HostAgentSessionState } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { MAX_PREVIEW_IMAGE_BYTES } from '../lib/filePreviewUtils'
import type { BotWorkspacePane } from './MobileBotActionSheets'
import { MobileBotComposerDock } from './MobileBotComposerDock'
import { MobileChatComposer, type MobileComposerDelivery } from './MobileChatComposer'
import type { HostAttentionBatchClassification } from './mobileShellHelpers'

/**
 * 移动端通知点击进入/恢复 Bot 工作区时的 3-Tab 定位控制器：
 * - 立刻切回 `chat` 对话分栏（覆盖当前在 `tasks`/`display` 分栏的热恢复场景）；
 * - 等待冷启动历史消息加载就绪后调用 `jumpToSeq(reportSeq)` 平滑滚动并高亮对应汇报。
 */
export function useMobileBotNotificationFocus(params: {
  focusReportSeq?: number
  focusConfirmationId?: string
  focusNonce?: number
  loading: boolean
  entries: readonly HostAgentTranscriptEntry[]
  confirmations: readonly HostAgentTaskConfirmation[]
  onOpenChatPane: () => void
  onJumpToSeq: (seq: number) => Promise<void>
}): void {
  const {
    focusReportSeq,
    focusConfirmationId,
    focusNonce,
    loading,
    entries,
    confirmations,
    onOpenChatPane,
    onJumpToSeq,
  } = params
  const handledNonceRef = useRef<number>(0)

  useEffect(() => {
    if (focusNonce === undefined || focusNonce === handledNonceRef.current) return
    onOpenChatPane()

    let targetSeq = focusReportSeq
    if (targetSeq === undefined && focusConfirmationId !== undefined) {
      const matched = confirmations.find(c => c.id === focusConfirmationId)
      if (matched !== undefined) {
        targetSeq = matched.reportSeq ?? resolveLatestTaskReportSeq(entries, matched.taskRef.chatId)
      }
    }

    if (focusReportSeq === undefined && focusConfirmationId === undefined) {
      handledNonceRef.current = focusNonce
      return
    }
    if (loading || targetSeq === undefined || entries.length === 0) return

    const seqToJump = targetSeq
    const nonceToMark = focusNonce
    const timer = window.setTimeout(() => {
      handledNonceRef.current = nonceToMark
      void onJumpToSeq(seqToJump)
    }, 20)
    return () => window.clearTimeout(timer)
  }, [
    confirmations,
    entries,
    focusConfirmationId,
    focusNonce,
    focusReportSeq,
    loading,
    onJumpToSeq,
    onOpenChatPane,
  ])
}

export type { BotWorkspacePane }

export function buildMobileBotTriggerContext(params: {
  session: HostAgentSessionState
  hostDeviceId?: string
  actionDisabled: boolean
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onToast: (message: string) => void
}): HostAgentTriggerContext {
  const { session, hostDeviceId, actionDisabled, onOpenTask, onToast } = params
  const activeTasks = session.board?.activeTasks ?? []
  return {
    triggers: session.triggers,
    recentRuns: session.triggerRecentRuns,
    taskTitles: buildTriggerTaskTitleMap(activeTasks),
    taskMeta: session.triggerTaskMeta,
    disabled: actionDisabled,
    onCancelTrigger: session.cancelTrigger,
    onOpenTask: (chatId, targetDeviceId) => {
      const digest = activeTasks.find(t => t.chatId === chatId)
      if (digest !== undefined) {
        onOpenTask(
          chatId,
          digest.projectPath,
          targetDeviceId ?? digest.deviceId ?? (hostDeviceId || undefined),
        )
        return
      }
      onToast('该目标任务已归档或不在当前活跃列表中')
    },
  }
}

export function buildMobileBotConfirmationActions(params: {
  items: readonly import('@starhive/protocol').HostAgentTaskConfirmation[]
  online: boolean
  isRunning: boolean
  sending: boolean
  setSending: (value: boolean) => void
  pinToBottom: () => void
  sendConfirm: (prompt: string, replyTo: HostAgentReplyContext) => Promise<unknown>
  onHaptic: () => void
  onToast: (message: string) => void
  startReply: (replyTo: HostAgentReplyContext) => void
  setDraft: (value: string) => void
  openChatPane: () => void
  focusComposer: () => void
}): HostAgentConfirmationActionsBundle {
  return {
    items: params.items,
    onSend: async (prompt, replyTo) => {
      if (!params.online || params.sending || params.isRunning) return false
      params.setSending(true)
      params.pinToBottom()
      try {
        await params.sendConfirm(prompt, replyTo)
        params.onHaptic()
        return true
      } catch (err) {
        params.onToast(err instanceof Error ? err.message : '发送失败')
        return false
      } finally {
        params.setSending(false)
      }
    },
    onPrefill: (prompt, replyTo) => {
      params.startReply(replyTo)
      params.setDraft(prompt)
      params.openChatPane()
      params.focusComposer()
    },
  }
}

export function buildMobileBotMessageListProps(params: {
  title: string
  hostDevice: DeviceSummary | undefined
  hostDeviceId: string
  online: boolean
  ready: boolean
  isRunning: boolean
  connection: UiConnection | null
  session: HostAgentSessionState
  olderSentinelRef: RefObject<HTMLDivElement>
  onTriggerLoadOlder: () => void
  activeTaskIds: ReadonlySet<string> | undefined
  triggerContext: HostAgentTriggerContext
  confirmationActions?: HostAgentConfirmationActionsBundle
  highlightedSeq: number | null
  onReplyToEntry: HostAgentMessageListProps['onReplyToEntry']
  onJumpToSeq: (seq: number) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onStopTask: (chatId: string, targetDeviceId?: string) => Promise<void>
  onContinueTurn: (stopKind: HostAgentStopKind) => Promise<void>
  loadImage: (path: string, mimeType: string) => Promise<string>
}): HostAgentMessageListProps {
  const {
    title,
    hostDevice,
    hostDeviceId,
    online,
    ready,
    isRunning,
    connection,
    session,
    olderSentinelRef,
    onTriggerLoadOlder,
    activeTaskIds,
    triggerContext,
    confirmationActions,
    highlightedSeq,
    onReplyToEntry,
    onJumpToSeq,
    onOpenTask,
    onStopTask,
    onContinueTurn,
    loadImage,
  } = params
  return {
    title,
    scopeKind: 'device',
    ...(hostDevice?.home !== undefined ? { baseDir: hostDevice.home } : {}),
    online,
    ...(hostDevice?.hostname !== undefined ? { hostname: hostDevice.hostname } : {}),
    deviceId: hostDeviceId,
    unsupported: session.unsupported,
    loading: session.loading,
    errorMsg: session.errorMsg,
    hasMore: session.hasMore,
    loadingOlder: session.loadingOlder,
    entries: session.entries,
    isRunning,
    ready,
    streamingText: session.streamingText,
    streamingReasoning: session.streamingReasoning,
    retryStatus: session.retryStatus,
    liveTools: session.liveTools,
    olderSentinelRef,
    onTriggerLoadOlder,
    loadImage,
    onRetryFailedTurn: () => {
      if (ready) void session.retryFailedTurn()
    },
    retryingFailedTurn: session.retryingFailedTurn,
    retryFailedTurnError: session.retryFailedTurnError,
    onDismissError: session.clearError,
    onOpenTask: (chatId, projectPath, targetDeviceId) => onOpenTask(chatId, projectPath, targetDeviceId),
    ...(connection !== null ? { onStopTask } : {}),
    ...(activeTaskIds !== undefined ? { activeTaskIds } : {}),
    ...(session.board != null ? { activeTasks: session.board.activeTasks } : {}),
    triggerContext,
    ...(confirmationActions !== undefined ? { confirmationActions } : {}),
    highlightedSeq,
    ...(onReplyToEntry !== undefined ? { onReplyToEntry } : {}),
    onJumpToSeq,
    ...(!isRunning && ready ? { onContinueTurn: stopKind => void onContinueTurn(stopKind) } : {}),
  }
}

export function createMobileBotImageLoader(
  connection: UiConnection | null,
  hostDeviceId: string,
): (path: string, mimeType: string) => Promise<string> {
  return (path: string, mimeType: string): Promise<string> => {
    if (connection === null) return Promise.reject(new Error('not connected'))
    return loadChatImagePreview(connection, hostDeviceId, path, mimeType, MAX_PREVIEW_IMAGE_BYTES)
  }
}

export interface MobileBotChatPaneProps {
  visible: boolean
  botLabel: string
  offline: boolean
  online: boolean
  canWrite: boolean
  isRunning: boolean
  aborting: boolean
  sending: boolean
  confirmBusy: boolean
  messageListProps: HostAgentMessageListProps
  scrollRef: RefObject<HTMLDivElement>
  onScroll: () => void
  showJumpBottom: boolean
  unreadCount: number
  onJumpToBottom: () => void
  draft: string
  replyTo: HostAgentReplyContext | null
  images: readonly PendingChatImage[]
  hasAttachments: boolean
  queue: readonly HostAgentQueueItem[]
  queueSupported: boolean
  pendingConfirmCount: number
  confirmBatch: HostAttentionBatchClassification
  fileInputRef: MutableRefObject<HTMLInputElement | null>
  composerRef: MutableRefObject<HTMLTextAreaElement | null>
  onConfirmRecommendedAll: () => void
  onPrefillConfirm: (prompt: string) => void
  onCancelReply: () => void
  onAddImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onDraftChange: (value: string) => void
  onRequestClear: () => void
  onAbortTurn: () => void
  onSend: (
    delivery?: MobileComposerDelivery,
    clientMessageId?: string,
  ) => Promise<boolean>
  onQueueEdit: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
}

/** 移动端 Bot 工作区「💬 对话」分栏（复用桌面端 `HostAgentMessageList` 并配合 CSS `display: none` 保活滚动位置与草稿）。 */
export function MobileBotChatPane(props: MobileBotChatPaneProps): ReactNode {
  const {
    visible,
    botLabel,
    offline,
    online,
    canWrite,
    isRunning,
    aborting,
    sending,
    confirmBusy,
    messageListProps,
    scrollRef,
    onScroll,
    showJumpBottom,
    unreadCount,
    onJumpToBottom,
    draft,
    replyTo,
    images,
    hasAttachments,
    queue,
    queueSupported,
    pendingConfirmCount,
    confirmBatch,
    fileInputRef,
    composerRef,
  } = props

  return (
    <div
      style={{
        display: visible ? 'flex' : 'none',
        flexDirection: 'column',
        flex: 1,
        minHeight: 0,
      }}
      data-testid="mobile-bot-pane-chat"
    >
      <div
        ref={scrollRef}
        className="m-scroll"
        data-testid="mobile-bot-chat-scroll"
        onScroll={onScroll}
      >
        <HostAgentMessageList {...messageListProps} />
      </div>

      {showJumpBottom ? (
        <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0', flexShrink: 0 }}>
          <button
            type="button"
            className="m-chip"
            data-testid="mobile-bot-scroll-bottom-btn"
            style={{ minHeight: 30, fontSize: 12 }}
            onClick={onJumpToBottom}
          >
            ↓ {unreadCount > 0 ? `${unreadCount} 条新消息` : '回到底部'}
          </button>
        </div>
      ) : null}

      <MobileBotComposerDock
        pendingConfirmCount={pendingConfirmCount}
        confirmBatch={confirmBatch}
        canWrite={canWrite}
        online={online}
        isRunning={isRunning}
        confirmBusy={confirmBusy}
        onConfirmRecommendedAll={props.onConfirmRecommendedAll}
        onPrefillConfirm={props.onPrefillConfirm}
      />

      <MobileChatComposer
        testIdPrefix="mobile-bot"
        draft={draft}
        onDraftChange={props.onDraftChange}
        placeholder={offline ? '宿主离线，可先编写草稿…' : `向 ${botLabel} 发送指令…`}
        textareaAriaLabel="Bot 对话输入框"
        textareaRef={composerRef}
        fileInputRef={fileInputRef}
        online={online}
        canWrite={canWrite}
        isRunning={isRunning}
        sending={sending}
        aborting={aborting}
        canSteer={queueSupported}
        canQueue={queueSupported}
        queue={queue}
        onQueueEdit={props.onQueueEdit}
        replyTo={replyTo}
        onCancelReply={props.onCancelReply}
        images={images}
        onAddImages={props.onAddImages}
        onRemoveImage={props.onRemoveImage}
        onSend={props.onSend}
        onAbort={props.onAbortTurn}
        onInterceptEnter={() => {
          if (!hasAttachments && isClearCommand(draft)) {
            props.onRequestClear()
            return true
          }
          return false
        }}
      />
    </div>
  )
}
