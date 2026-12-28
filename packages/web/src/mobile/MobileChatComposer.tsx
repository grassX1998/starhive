import {
  CHAT_IMAGE_MIME_TYPES,
  type ChatQueueItem,
  type HostAgentReplyContext,
} from '@starhive/protocol'
import { useCallback, useRef, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react'

import type { PendingChatImage } from '../components/chat/chatImages'
import { ComposerQueueBar } from '../components/chat/ComposerQueueBar'
import { newClientMessageId } from '../components/chat/composerUtils'
import { useAutoResizeTextarea } from '../components/chat/useAutoResizeTextarea'
import { basename, CHAT_UI } from '../copy'
import { Button } from '../ui'

const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export type MobileComposerDelivery = 'steer' | 'queue'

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
    images,
    onAddImages,
    onRemoveImage,
    onSend,
    onAbort,
    onInterceptEnter,
  } = props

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

      {replyTo !== undefined && replyTo !== null ? (
        <div className="m-reply-bar" data-testid={`${testIdPrefix}-reply-bar`}>
          <div className="m-reply-bar-body">
            <div className="m-reply-bar-head">
              <span>↩ 回复 #{replyTo.replyToSeq}</span>
              {replyTo.taskRef !== undefined ? (
                <span className="m-reply-task-pill">
                  {basename(replyTo.taskRef.projectPath)} · {replyTo.taskRef.title}
                </span>
              ) : null}
            </div>
            <div className="m-reply-bar-excerpt">{replyTo.quotedExcerpt}</div>
          </div>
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
      ) : null}

      {images.length > 0 ? (
        <div className="m-attach-strip" data-testid={`${testIdPrefix}-attach-strip`}>
          {images.map(img => (
            <div key={img.id} className="m-attach-chip">
              <span>{img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}</span>
              <span className="m-attach-name">{img.name}</span>
              <button type="button" aria-label="移除附件" onClick={() => onRemoveImage(img.id)}>
                ×
              </button>
            </div>
          ))}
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
          placeholder={placeholder}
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
    </>
  )
}
