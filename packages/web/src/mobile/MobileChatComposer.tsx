import type {
  ChatQueueItem,
  HostAgentReplyContext,
  HostAgentTaskDigest,
  HostAgentTaskRef,
} from '@starhive/protocol'
import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type MutableRefObject, type ReactNode } from 'react'

import type { PendingChatAttachment } from '../components/chat/chatAttachments'
import { ComposerQueueBar } from '../components/chat/ComposerQueueBar'
import { newClientMessageId } from '../components/chat/composerUtils'
import { FileAttachmentCard } from '../components/chat/FileAttachmentCard'
import { useAutoResizeTextarea } from '../components/chat/useAutoResizeTextarea'
import { basename, CHAT_UI } from '../copy'
import { Icon } from '../icons'
import { getClientBridge } from '../lib/clientBridge'
import { MobileBottomSheet } from './MobileBottomSheet'
import { MobileChatLightbox } from './MobileChatMessageItem'
import { MobileComposerConfigBar, type MobileComposerConfigProps } from './MobileComposerConfigBar'
import { usePullUpToSendPref } from './mobileGesturePrefs'
import { useMobileTextareaMaxHeight } from './useMobileViewportHeight'
import { usePullUpToSend } from './usePullUpToSend'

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
  images: readonly PendingChatAttachment[]
  onAddImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onSend: (delivery?: MobileComposerDelivery, clientMessageId?: string) => Promise<boolean> | boolean
  onAbort: () => void
  onInterceptEnter?: () => boolean
  /** Task 对话模式/模型/思考强度轻量化切换条（通过底部 ActionSheet 切换）。 */
  configBar?: MobileComposerConfigProps
}

/**
 * 移动端 Bot & Task 共享输入栏：
 * 复用 `ComposerQueueBar` 管理排队/插话消息，并实现一体化圆角输入壳与运行中双行动态切换
 * （空输入显示「停止」，有文本或已就绪图片且支持时展开双行操作栏「插话」「排队」+ 圆形停止钮）。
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

  const bridge = useMemo(() => getClientBridge(), [])
  const [pullPrefEnabled] = usePullUpToSendPref()
  const [previewLightbox, setPreviewLightbox] = useState<{ url: string; path: string } | null>(null)
  const [replyTaskSheetOpen, setReplyTaskSheetOpen] = useState(false)
  const shellRef = useRef<HTMLDivElement | null>(null)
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

  const textareaMaxHeight = useMobileTextareaMaxHeight()
  useAutoResizeTextarea(innerTextareaRef, draft, { minHeight: 36, maxHeight: textareaMaxHeight })

  const ready = online && canWrite
  const uploading = images.some(img => img.status === 'uploading')
  const readyImageCount = images.filter(img => img.status === 'ready').length
  const hasContent = draft.trim().length > 0 || readyImageCount > 0
  const canSend = ready && !sending && !uploading && hasContent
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

  const pullDelivery: MobileComposerDelivery | undefined = !isRunning
    ? undefined
    : canSteer
      ? 'steer'
      : canQueue
        ? 'queue'
        : undefined
  const pullSendEnabled = pullPrefEnabled && canSend && (!isRunning || pullDelivery !== undefined)
  const pullActionLabel =
    pullDelivery === 'steer'
      ? CHAT_UI.sendSteer
      : pullDelivery === 'queue'
        ? CHAT_UI.sendQueue
        : '发送'

  const pull = usePullUpToSend({
    enabled: pullSendEnabled,
    shellRef,
    textareaRef: innerTextareaRef,
    onTriggerSend: () => void submit(pullDelivery),
    onArmedChange: isArmed => {
      if (isArmed) bridge.haptic('medium')
    },
  })

  const pullHintLabel = pull.armed ? `松手${pullActionLabel}` : `上拉${pullActionLabel}`

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' && !event.shiftKey && onInterceptEnter?.() === true) {
      event.preventDefault()
    }
  }

  const attachButton = (
    <button
      type="button"
      className="m-composer-attach-btn"
      aria-label={CHAT_UI.uploadFileBtn}
      title={CHAT_UI.uploadFileHint}
      data-testid={`${testIdPrefix}-attach-btn`}
      disabled={!ready}
      onClick={() => fileInputRef.current?.click()}
    >
      <Icon name="clip" className="m-composer-attach-icon" />
    </button>
  )

  const textareaEl = (
    <textarea
      ref={setTextareaNode}
      rows={1}
      aria-label={textareaAriaLabel}
      data-testid={`${testIdPrefix}-composer-input`}
      placeholder={effectivePlaceholder}
      value={draft}
      disabled={disableInputWhenOffline && !online}
      style={{ maxHeight: `min(${textareaMaxHeight}px, 100%)` }}
      onChange={event => {
        pendingSendRef.current = null
        onDraftChange(event.target.value)
      }}
      onKeyDown={handleKeyDown}
    />
  )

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

        <div className="m-composer-shell-wrap">
          {pull.pulling ? (
            <div
              className={`m-composer-pull-hint${pull.armed ? ' is-armed' : ''}`}
              role="status"
              aria-live="polite"
              data-testid={`${testIdPrefix}-pull-send-hint`}
              data-pull-armed={pull.armed ? 'true' : 'false'}
            >
              <Icon name="arrowUp" className="m-composer-pull-hint-icon" />
              <span>{pullHintLabel}</span>
            </div>
          ) : null}

          <div
            ref={shellRef}
            className={`m-composer-shell${canDynamicRunning ? ' is-running-split' : ''}${!ready ? ' is-disabled' : ''}${pull.armed ? ' is-pull-armed' : ''}`}
            data-testid={`${testIdPrefix}-composer-shell`}
            data-pull-send-enabled={pullSendEnabled ? 'true' : 'false'}
            data-pull-send-active={pull.pulling ? 'true' : undefined}
            {...pull.bind}
          >
            {pullSendEnabled ? (
              <div
                className="m-composer-pull-handle"
                data-pull-send-handle="true"
                data-testid={`${testIdPrefix}-pull-send-handle`}
                aria-hidden="true"
              >
                <span className="m-composer-pull-handle-bar" />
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
                      className="m-reply-cancel-btn"
                      aria-label="取消引用回复"
                      data-testid={`${testIdPrefix}-reply-cancel`}
                      onClick={onCancelReply}
                    >
                      <Icon name="x" />
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })() : null}

          {images.length > 0 ? (
            <div className="m-attach-strip" data-testid={`${testIdPrefix}-attach-strip`}>
              {images.map(img =>
                img.kind === 'attachment' ? (
                  <FileAttachmentCard
                    key={img.id}
                    name={img.name}
                    {...(img.attachment?.path !== undefined ? { path: img.attachment.path } : {})}
                    {...(img.sizeBytes !== undefined ? { sizeBytes: img.sizeBytes } : {})}
                    {...(img.mimeType !== undefined ? { mimeType: img.mimeType } : {})}
                    status={img.status}
                    {...(img.progress !== undefined ? { progress: img.progress } : {})}
                    {...(img.error !== undefined ? { error: img.error } : {})}
                    compact
                    onRemove={() => onRemoveImage(img.id)}
                  />
                ) : img.previewUrl !== undefined ? (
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
                          <span className="m-attach-spinner" aria-hidden="true" />
                        </span>
                      ) : img.status === 'error' ? (
                        <span className="m-attach-thumb-status err" aria-label="上传失败">
                          <Icon name="warn" />
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      className="m-attach-thumb-remove"
                      aria-label="移除附件"
                      onClick={() => onRemoveImage(img.id)}
                    >
                      <Icon name="x" />
                    </button>
                  </div>
                ) : (
                  <div key={img.id} className={`m-attach-chip${img.status === 'error' ? ' error' : ''}`}>
                    <span className="m-attach-chip-icon" aria-hidden="true">
                      {img.status === 'uploading' ? (
                        <span className="m-attach-spinner small" />
                      ) : img.status === 'error' ? (
                        <Icon name="warn" />
                      ) : (
                        <Icon name="image" />
                      )}
                    </span>
                    <span className="m-attach-name">{img.name}</span>
                    <button type="button" className="m-attach-chip-remove" aria-label="移除附件" onClick={() => onRemoveImage(img.id)}>
                      <Icon name="x" />
                    </button>
                  </div>
                ),
              )}
            </div>
          ) : null}

          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            data-testid={`${testIdPrefix}-image-input`}
            onChange={event => {
              const files = Array.from(event.target.files ?? [])
              if (files.length > 0) onAddImages(files)
              event.target.value = ''
            }}
          />

          {props.configBar !== undefined ? (
            <MobileComposerConfigBar
              {...props.configBar}
              testIdPrefix={testIdPrefix}
              busy={isRunning}
              disabled={!ready}
            />
          ) : null}

          <div className={`m-composer-body${canDynamicRunning ? ' is-split' : ''}`}>
            {textareaEl}
            {canDynamicRunning ? (
              <div className="m-composer-split-bar" data-testid={`${testIdPrefix}-split-bar`}>
                {attachButton}
                <div className="m-composer-running-actions" data-testid={`${testIdPrefix}-running-actions`}>
                  <button
                    type="button"
                    className="m-composer-circle-btn m-composer-stop-icon"
                    aria-label="停止"
                    title="停止"
                    data-testid={`${testIdPrefix}-stop-icon-btn`}
                    disabled={!ready || aborting}
                    onClick={onAbort}
                  >
                    {aborting ? <span className="m-btn-spinner" aria-hidden="true" /> : <Icon name="stopSolid" />}
                  </button>
                  {canQueue ? (
                    <button
                      type="button"
                      className="m-composer-pill-btn"
                      data-testid={`${testIdPrefix}-queue-btn`}
                      disabled={!ready || sending || uploading}
                      onClick={() => void submit('queue')}
                    >
                      {CHAT_UI.sendQueue}
                    </button>
                  ) : null}
                  {canSteer ? (
                    <button
                      type="button"
                      className="m-composer-pill-btn is-primary"
                      data-testid={`${testIdPrefix}-steer-btn`}
                      disabled={!ready || sending || uploading}
                      onClick={() => void submit('steer')}
                    >
                      {CHAT_UI.sendSteer}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : (
              <>
                {attachButton}
                {!isRunning ? (
                  <button
                    type="button"
                    className={`m-composer-circle-btn m-composer-send-btn${canSend ? ' is-ready' : ''}`}
                    aria-label="发送"
                    title="发送"
                    data-testid={`${testIdPrefix}-send-btn`}
                    disabled={!canSend}
                    onClick={() => void submit()}
                  >
                    {sending ? <span className="m-btn-spinner" aria-hidden="true" /> : <Icon name="arrowUp" />}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="m-composer-stop-pill"
                    aria-label="停止"
                    title="停止"
                    data-testid={`${testIdPrefix}-stop-btn`}
                    disabled={!ready || aborting}
                    onClick={onAbort}
                  >
                    {aborting ? <span className="m-btn-spinner" aria-hidden="true" /> : <Icon name="stopSolid" />}
                    <span>停止</span>
                  </button>
                )}
              </>
            )}
          </div>
          </div>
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
