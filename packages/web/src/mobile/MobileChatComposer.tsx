import {
  CHAT_IMAGE_MIME_TYPES,
  type ChatQueueItem,
  type HostAgentReplyContext,
  type HostAgentTaskDigest,
  type HostAgentTaskRef,
} from '@starhive/protocol'
import { useCallback, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react'

import type { PendingChatImage } from '../components/chat/chatImages'
import { ComposerQueueBar } from '../components/chat/ComposerQueueBar'
import { newClientMessageId } from '../components/chat/composerUtils'
import { useAutoResizeTextarea } from '../components/chat/useAutoResizeTextarea'
import { basename, CHAT_UI } from '../copy'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileChatLightbox } from './MobileChatMessageItem'

const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export type MobileComposerDelivery = 'steer' | 'queue'

/**
 * 计算移动端输入栏实际展示的 placeholder：
 * - 离线、无写权限或空闲时保留调用方传入的 `placeholder`；
 * - 运行中且支持插话/排队时给出明确引导，避免仅见「停止」按钮时误以为无法发消息。
 */
export function resolveMobileComposerPlaceholder(params: {
  placeholder: string
  online: boolean
  canWrite?: boolean
  isRunning: boolean
  canSteer: boolean
  canQueue: boolean
}): string {
  const { placeholder, online, canWrite = true, isRunning, canSteer, canQueue } = params
  if (!online || !canWrite || !isRunning) return placeholder
  if (canSteer && canQueue) return '运行中，输入后可插话或排队…'
  if (canSteer) return '运行中，输入后可插话…'
  if (canQueue) return '运行中，输入后可排队…'
  return placeholder
}

export interface MobileChatComposerProps {
  testIdPrefix: 'mobile-bot' | 'mobile-chat'
  draft: string
  onDraftChange: (value: string) => void
  placeholder: string
  textareaAriaLabel: string
  textareaRef?: MutableRefObject<HTMLTextAreaElement | null>
  fileInputRef?: MutableRefObject<HTMLInputElement | null>
  online: boolean
  canWrite?: boolean
  /** 离线时是否禁用输入框（Bot 允许离线写草稿；运行中绝不禁用输入）。 */
  disableInputWhenOffline?: boolean
  isRunning: boolean
  sending?: boolean
  aborting?: boolean
  canSteer: boolean
  canQueue: boolean
  queue?: readonly ChatQueueItem[]
  onQueueEdit?: (
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ) => Promise<boolean>
  replyTo?: HostAgentReplyContext | null
  onCancelReply?: () => void
  onJumpToReplySeq?: (seq: number) => void
  availableTasks?: readonly HostAgentTaskDigest[]
  onChangeReplyTask?: (taskRef: HostAgentTaskRef | undefined) => void
  images: readonly PendingChatImage[]
  onAddImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onSend: (delivery?: MobileComposerDelivery, clientMessageId?: string) => Promise<boolean> | boolean
  onAbort: () => void
  onInterceptEnter?: () => boolean
}

/**
 * 移动端 Bot & Task 共享输入栏：
 * 复用 `ComposerQueueBar` 管理排队/插话消息，并实现运行中动态切换（空输入显示「停止」，
 * 有文本或已就绪图片且支持时切换「插话」「排队」+ 紧凑「⏹」）。
 */
export function MobileChatComposer(props: MobileChatComposerProps): ReactNode {
  const {
    testIdPrefix,
    draft,
    onDraftChange,
    placeholder,
    textareaAriaLabel,
    online,
    canWrite = true,
    disableInputWhenOffline = false,
    isRunning,
    sending = false,
    aborting = false,
    canSteer,
    canQueue,
    queue,
    onQueueEdit,
    replyTo,
    onCancelReply,
    onJumpToReplySeq,
    availableTasks,
    onChangeReplyTask,
    images,
    onAddImages,
    onRemoveImage,
    onSend,
    onAbort,
    onInterceptEnter,
  } = props

  const [previewLightbox, setPreviewLightbox] = useState<{ url: string; path: string } | null>(null)
  const [replyTaskSheetOpen, setReplyTaskSheetOpen] = useState(false)
  const innerTextareaRef = useRef<HTMLTextAreaElement | null>(null)
  const innerFileInputRef = useRef<HTMLInputElement | null>(null)
  const fileInputRef = props.fileInputRef ?? innerFileInputRef
  /** 失败重试复用同一 clientMessageId，防止 broker 重复入队；内容变更或成功后重置。 */
  const pendingSendRef = useRef<{ key: string; clientMessageId: string } | null>(null)

  const setTextareaNode = useCallback(
    (node: HTMLTextAreaElement | null): void => {
      innerTextareaRef.current = node
      if (props.textareaRef !== undefined) props.textareaRef.current = node
    },
    [props.textareaRef],
  )

  useAutoResizeTextarea(innerTextareaRef, draft, { minHeight: 40, maxHeight: 112 })

  const ready = online && canWrite
  const uploading = images.some(img => img.status === 'uploading')
  const readyImageCount = images.filter(img => img.status === 'ready').length
  const hasContent = draft.trim().length > 0 || readyImageCount > 0
  const visibleQueue = (queue ?? []).filter(item => item.state === 'queued' || item.state === 'sending')
  const canDynamicRunning = isRunning && hasContent && (canSteer || canQueue)
  const effectivePlaceholder = resolveMobileComposerPlaceholder({
    placeholder,
    online,
    canWrite,
    isRunning,
    canSteer,
    canQueue,
  })

  const submit = async (delivery?: MobileComposerDelivery): Promise<void> => {
    if (!ready || sending || uploading || !hasContent) return
    const key = `${draft.trim()}\0${readyImageCount}\0${replyTo?.replyToSeq ?? ''}\0${delivery ?? ''}`
    const pending = pendingSendRef.current
    const clientMessageId =
      pending !== null && pending.key === key ? pending.clientMessageId : newClientMessageId()
    pendingSendRef.current = { key, clientMessageId }
    const ok = await onSend(delivery, clientMessageId)
    if (ok) pendingSendRef.current = null
  }

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey && onInterceptEnter?.() === true) {
      event.preventDefault()
    }
  }

  return (
    <>
      <div className="m-composer-root" data-swipe-ignore="true">
      {visibleQueue.length > 0 ? (
        <div className="m-queue-wrap" data-testid={`${testIdPrefix}-queue-bar`}>
          <ComposerQueueBar
            queue={visibleQueue}
            busy={isRunning}
            offline={!ready}
            {...(onQueueEdit !== undefined ? { onQueueEdit } : {})}
          />
        </div>
      ) : null}

      {replyTo !== undefined && replyTo !== null ? (() => {
        const canJump = replyTo.replyToSeq !== undefined && onJumpToReplySeq !== undefined
        const canSwitchTask =
          onChangeReplyTask !== undefined &&
          ((availableTasks?.length ?? 0) > 0 || replyTo.taskRef !== undefined)
        const replyInner = (
          <>
            <div className="m-reply-bar-head">
              <span>{replyTo.replyToSeq !== undefined ? `↩ 回复 #${replyTo.replyToSeq}` : '↩ 引用任务'}</span>
              {replyTo.taskRef !== undefined ? (
                <span className="m-reply-task-pill">
                  {basename(replyTo.taskRef.projectPath)} · {replyTo.taskRef.title}
                </span>
              ) : null}
            </div>
            <div className="m-reply-bar-excerpt">{replyTo.quotedExcerpt}</div>
          </>
        )
        return (
          <div className="m-reply-bar" data-testid={`${testIdPrefix}-reply-bar`}>
            {canJump ? (
              <button
                type="button"
                className="m-reply-bar-body m-reply-bar-jump"
                data-testid={`${testIdPrefix}-reply-jump`}
                title={`点击跳回并高亮消息 #${replyTo.replyToSeq}`}
                onClick={() => onJumpToReplySeq(replyTo.replyToSeq!)}
              >
                {replyInner}
              </button>
            ) : (
              <div className="m-reply-bar-body">{replyInner}</div>
            )}
            <div className="m-reply-bar-actions">
              {canSwitchTask ? (
                <button
                  type="button"
                  className="m-reply-task-btn"
                  data-testid={`${testIdPrefix}-reply-task-btn`}
                  aria-label="切换关联任务"
                  onClick={() => setReplyTaskSheetOpen(true)}
                >
                  {replyTo.taskRef !== undefined ? '换任务' : '+ 任务'}
                </button>
              ) : null}
              {onCancelReply !== undefined ? (
                <button
                  type="button"
                  className="m-icon-btn"
                  aria-label="取消引用回复"
                  data-testid={`${testIdPrefix}-reply-cancel`}
                  onClick={onCancelReply}
                >
                  ×
                </button>
              ) : null}
            </div>
          </div>
        )
      })() : null}

      {images.length > 0 ? (
        <div className="m-attach-strip" data-testid={`${testIdPrefix}-attach-strip`}>
          {images.map(img =>
            img.previewUrl !== undefined ? (
              <div
                key={img.id}
                className={`m-attach-thumb-card${img.status === 'error' ? ' error' : ''}`}
                data-testid={`${testIdPrefix}-attach-thumb`}
                data-image-status={img.status}
              >
                <button
                  type="button"
                  className="m-attach-thumb-btn"
                  aria-label={`预览附件 ${img.name}`}
                  title={`预览附件：${img.name}`}
                  data-testid={`${testIdPrefix}-attach-preview-${img.id}`}
                  onClick={() => setPreviewLightbox({ url: img.previewUrl!, path: img.name })}
                >
                  <img src={img.previewUrl} alt={img.name} className="m-attach-thumb-img" />
                  {img.status === 'uploading' ? (
                    <span className="m-attach-thumb-status" aria-label="上传中">
                      ⏳
                    </span>
                  ) : img.status === 'error' ? (
                    <span className="m-attach-thumb-status err" aria-label="上传失败">
                      ⚠️
                    </span>
                  ) : null}
                </button>
                <button
                  type="button"
                  className="m-attach-thumb-remove"
                  aria-label="移除附件"
                  onClick={() => onRemoveImage(img.id)}
                >
                  ×
                </button>
              </div>
            ) : (
              <div key={img.id} className="m-attach-chip">
                <span>{img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}</span>
                <span className="m-attach-name">{img.name}</span>
                <button type="button" aria-label="移除附件" onClick={() => onRemoveImage(img.id)}>
                  ×
                </button>
              </div>
            ),
          )}
        </div>
      ) : null}

      <div className="m-composer">
        <input
          ref={fileInputRef}
          type="file"
          accept={IMAGE_ACCEPT}
          multiple
          style={{ display: 'none' }}
          data-testid={`${testIdPrefix}-image-input`}
          onChange={event => {
            const files = Array.from(event.target.files ?? [])
            if (files.length > 0) onAddImages(files)
            event.target.value = ''
          }}
        />
        <button
          type="button"
          className="m-icon-btn"
          aria-label="添加图片附件"
          data-testid={`${testIdPrefix}-attach-btn`}
          disabled={!ready}
          onClick={() => fileInputRef.current?.click()}
        >
          📷
        </button>
        <textarea
          ref={setTextareaNode}
          rows={1}
          aria-label={textareaAriaLabel}
          data-testid={`${testIdPrefix}-composer-input`}
          placeholder={effectivePlaceholder}
          value={draft}
          disabled={disableInputWhenOffline && !online}
          onChange={event => {
            pendingSendRef.current = null
            onDraftChange(event.target.value)
          }}
          onKeyDown={handleKeyDown}
        />
        {!isRunning ? (
          <Button
            size="sm"
            variant="primary"
            data-testid={`${testIdPrefix}-send-btn`}
            loading={sending}
            disabled={!ready || sending || uploading || !hasContent}
            onClick={() => void submit()}
          >
            发送
          </Button>
        ) : canDynamicRunning ? (
          <div className="m-composer-running-actions" data-testid={`${testIdPrefix}-running-actions`}>
            {canSteer ? (
              <Button
                size="sm"
                variant="primary"
                data-testid={`${testIdPrefix}-steer-btn`}
                disabled={!ready || sending || uploading}
                onClick={() => void submit('steer')}
              >
                {CHAT_UI.sendSteer}
              </Button>
            ) : null}
            {canQueue ? (
              <Button
                size="sm"
                data-testid={`${testIdPrefix}-queue-btn`}
                disabled={!ready || sending || uploading}
                onClick={() => void submit('queue')}
              >
                {CHAT_UI.sendQueue}
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              className="m-composer-stop-icon"
              aria-label="停止"
              title="停止"
              data-testid={`${testIdPrefix}-stop-icon-btn`}
              loading={aborting}
              disabled={!ready || aborting}
              onClick={onAbort}
            >
              ⏹
            </Button>
          </div>
        ) : (
          <Button
            size="sm"
            variant="danger"
            data-testid={`${testIdPrefix}-stop-btn`}
            loading={aborting}
            disabled={!ready || aborting}
            onClick={onAbort}
          >
            停止
          </Button>
        )}
      </div>
      </div>

      {replyTo !== undefined && replyTo !== null && onChangeReplyTask !== undefined ? (
        <MobileBottomSheet
          open={replyTaskSheetOpen}
          title="关联目标任务"
          onClose={() => setReplyTaskSheetOpen(false)}
        >
          <div data-testid={`${testIdPrefix}-reply-task-sheet`}>
            {replyTo.replyToSeq !== undefined ? (
              <button
                type="button"
                className={`m-card${replyTo.taskRef === undefined ? ' active-outline' : ''}`}
                data-testid={`${testIdPrefix}-reply-task-unbind`}
                onClick={() => {
                  onChangeReplyTask(undefined)
                  setReplyTaskSheetOpen(false)
                }}
              >
                <div className="m-card-row">
                  <span className="m-card-title">不关联特定任务（仅引用消息）</span>
                  {replyTo.taskRef === undefined ? <span className="muted small">当前</span> : null}
                </div>
              </button>
            ) : null}
            {(availableTasks ?? []).map(t => {
              const selected = replyTo.taskRef?.chatId === t.chatId
              return (
                <button
                  key={t.chatId}
                  type="button"
                  className={`m-card${selected ? ' active-outline' : ''}`}
                  data-testid={`${testIdPrefix}-reply-task-opt-${t.chatId}`}
                  onClick={() => {
                    onChangeReplyTask({
                      chatId: t.chatId,
                      title: t.title,
                      projectPath: t.projectPath,
                      ...(t.branch !== undefined ? { branch: t.branch } : {}),
                      ...(t.deviceId !== undefined ? { deviceId: t.deviceId } : {}),
                      ...(t.deviceHostname !== undefined ? { deviceHostname: t.deviceHostname } : {}),
                    })
                    setReplyTaskSheetOpen(false)
                  }}
                >
                  <div className="m-card-row">
                    <span className="m-card-title">
                      {t.isRemote === true || t.deviceHostname !== undefined
                        ? `[${t.deviceHostname ?? t.deviceId}] `
                        : ''}
                      {basename(t.projectPath)} · {t.title}
                    </span>
                    {selected ? <span className="muted small">当前</span> : null}
                  </div>
                </button>
              )
            })}
          </div>
        </MobileBottomSheet>
      ) : null}

      <MobileChatLightbox lightbox={previewLightbox} onClose={() => setPreviewLightbox(null)} />
    </>
  )
}
