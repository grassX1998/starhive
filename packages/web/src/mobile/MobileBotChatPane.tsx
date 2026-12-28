import {
  CHAT_IMAGE_MIME_TYPES,
  type DeviceSummary,
  type HostAgentReplyContext,
  type HostAgentStopKind,
} from '@starhive/protocol'
import type { MutableRefObject, ReactNode, RefObject } from 'react'

import { loadChatImagePreview, type PendingChatImage } from '../components/chat/chatImages'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import {
  HostAgentMessageList,
  type HostAgentMessageListProps,
} from '../components/hostAgent/HostAgentMessageList'
import type { HostAgentTriggerContext } from '../components/hostAgent/HostAgentToolCalls'
import { buildTriggerTaskTitleMap } from '../components/hostAgent/taskTriggerFormat'
import type { HostAgentSessionState } from '../components/hostAgent/useHostAgentSession'
import type { UiConnection } from '../conn/UiConnection'
import { MAX_PREVIEW_IMAGE_BYTES } from '../lib/filePreviewUtils'
import { Button } from '../ui'
import { MobileBotComposerDock } from './MobileBotComposerDock'
import type { HostAttentionBatchClassification } from './mobileShellHelpers'

const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export function buildMobileBotTriggerContext(params: {
  session: HostAgentSessionState
  actionDisabled: boolean
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onToast: (message: string) => void
}): HostAgentTriggerContext {
  const { session, actionDisabled, onOpenTask, onToast } = params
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
        onOpenTask(chatId, digest.projectPath, targetDeviceId ?? digest.deviceId)
        return
      }
      onToast('该目标任务已归档或不在当前活跃列表中')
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
  onSend: () => void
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
        confirmBusy={confirmBusy}
        replyTo={replyTo}
        images={images}
        onConfirmRecommendedAll={props.onConfirmRecommendedAll}
        onPrefillConfirm={props.onPrefillConfirm}
        onCancelReply={props.onCancelReply}
        onRemoveImage={props.onRemoveImage}
      />

      <div className="m-composer">
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          style={{ display: 'none' }}
          data-testid="mobile-bot-image-input"
          onChange={e => {
            const files = Array.from(e.target.files ?? [])
            if (files.length > 0) props.onAddImages(files)
            e.target.value = ''
          }}
        />
        <button
          type="button"
          className="m-icon-btn"
          aria-label="添加图片附件"
          data-testid="mobile-bot-attach-btn"
          disabled={!online || !canWrite}
          onClick={() => fileInputRef.current?.click()}
        >
          📷
        </button>
        <textarea
          ref={composerRef}
          rows={1}
          aria-label="Bot 对话输入框"
          data-testid="mobile-bot-composer-input"
          placeholder={offline ? '宿主离线，可先编写草稿…' : `向 ${botLabel} 发送指令…`}
          value={draft}
          onChange={e => props.onDraftChange(e.target.value)}
          onKeyDown={e => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter' && !e.shiftKey && !hasAttachments && isClearCommand(draft)) {
              e.preventDefault()
              props.onRequestClear()
            }
          }}
        />
        {isRunning ? (
          <Button size="sm" variant="danger" loading={aborting} onClick={props.onAbortTurn}>
            停止
          </Button>
        ) : (
          <Button
            size="sm"
            variant="primary"
            data-testid="mobile-bot-send-btn"
            loading={sending}
            disabled={!online || !canWrite || (draft.trim() === '' && !hasAttachments)}
            onClick={props.onSend}
          >
            发送
          </Button>
        )}
      </div>
    </div>
  )
}
