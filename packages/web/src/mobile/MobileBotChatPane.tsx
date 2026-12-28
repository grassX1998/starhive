import { CHAT_IMAGE_MIME_TYPES } from '@starhive/protocol'
import type { MutableRefObject, ReactNode } from 'react'

import { MarkdownView } from '../components/chat/MarkdownView'
import { isClearCommand } from '../components/hostAgent/ClearContextConfirmModal'
import { Button, StatusDot } from '../ui'
import type { HostAttentionBatchClassification } from './mobileShellHelpers'

const IMAGE_ACCEPT = CHAT_IMAGE_MIME_TYPES.join(',')

export interface MobileBotChatEntry {
  seq: number
  kind: string
  text?: string
}

export interface MobileBotChatImage {
  id: string
  name: string
  status: string
}

export interface MobileBotChatPaneProps {
  visible: boolean
  botLabel: string
  hostName: string
  offline: boolean
  online: boolean
  canWrite: boolean
  loading: boolean
  hasMore: boolean
  loadingOlder: boolean
  isRunning: boolean
  aborting: boolean
  sending: boolean
  confirmBusy: boolean
  entries: readonly MobileBotChatEntry[]
  streamingText: string
  draft: string
  images: readonly MobileBotChatImage[]
  hasAttachments: boolean
  pendingConfirmCount: number
  confirmBatch: HostAttentionBatchClassification
  scrollRef: MutableRefObject<HTMLDivElement | null>
  fileInputRef: MutableRefObject<HTMLInputElement | null>
  composerRef: MutableRefObject<HTMLTextAreaElement | null>
  onLoadOlderHistory: () => void
  onConfirmRecommendedAll: () => void
  onPrefillConfirm: (prompt: string) => void
  onAddImages: (files: File[]) => void
  onRemoveImage: (id: string) => void
  onDraftChange: (value: string) => void
  onRequestClear: () => void
  onAbortTurn: () => void
  onSend: () => void
}

/** 移动端 Bot 工作区「💬 对话」分栏（配合 CSS `display: none` 保活滚动位置与草稿）。 */
export function MobileBotChatPane(props: MobileBotChatPaneProps): ReactNode {
  const {
    visible,
    botLabel,
    hostName,
    offline,
    online,
    canWrite,
    loading,
    hasMore,
    loadingOlder,
    isRunning,
    aborting,
    sending,
    confirmBusy,
    entries,
    streamingText,
    draft,
    images,
    hasAttachments,
    pendingConfirmCount,
    confirmBatch,
    scrollRef,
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
      <div ref={scrollRef} className="m-scroll" data-testid="mobile-bot-chat-scroll">
        {hasMore ? (
          <div style={{ textAlign: 'center', marginBottom: 10 }}>
            <Button size="sm" loading={loadingOlder} onClick={props.onLoadOlderHistory}>
              加载更早消息
            </Button>
          </div>
        ) : null}

        {entries.length === 0 && !streamingText ? (
          <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
            {offline
              ? `宿主节点（${hostName}）当前离线，可预填草稿待上线后发送。`
              : loading
                ? '正在同步 Bot 会话…'
                : `与「${botLabel}」开始对话。`}
          </div>
        ) : (
          entries.map(entry => {
            if (entry.kind === 'user') {
              return (
                <div key={entry.seq} className="m-msg-user">
                  <div className="m-msg-bubble user">{entry.text ?? ''}</div>
                </div>
              )
            }
            if (entry.kind === 'assistant') {
              return (
                <div key={entry.seq} className="m-msg-assistant">
                  <div className="m-msg-bubble assistant m-md">
                    <MarkdownView text={entry.text ?? ''} />
                  </div>
                </div>
              )
            }
            return null
          })
        )}

        {streamingText ? (
          <div className="m-msg-assistant">
            <div className="m-msg-bubble assistant m-md">
              <MarkdownView text={streamingText} />
            </div>
          </div>
        ) : null}
      </div>

      {pendingConfirmCount > 0 ? (
        <div className="m-interaction-dock" data-testid="mobile-bot-confirm-dock">
          <div className="m-card-row" style={{ marginBottom: 6 }}>
            <StatusDot tone="warn" />
            <strong style={{ fontSize: 13, flex: 1 }}>待确认事项 ({pendingConfirmCount})</strong>
          </div>
          {confirmBatch.blockedCount > 0 && confirmBatch.explicit.length === 0 ? (
            <div className="muted small" data-testid="mobile-bot-confirm-blocked">
              含污点或高危待确认项，禁止一键直发，请审阅后在下方手动回复。
            </div>
          ) : null}
          <div className="m-inline-actions">
            {confirmBatch.explicit.length > 0 && canWrite && online ? (
              <Button
                variant="primary"
                size="sm"
                data-testid="mobile-bot-confirm-all-btn"
                loading={confirmBusy}
                disabled={confirmBusy}
                onClick={props.onConfirmRecommendedAll}
              >
                ✓ 全部按推荐确认
                {confirmBatch.explicit.length > 1 ? ` (${confirmBatch.explicit.length})` : ''}
              </Button>
            ) : null}
            {confirmBatch.prefill.length > 0 ? (
              <Button
                size="sm"
                data-testid="mobile-bot-confirm-prefill-btn"
                onClick={() => props.onPrefillConfirm(confirmBatch.prefill[0]!.action.prompt)}
              >
                预填确认草稿
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {images.length > 0 ? (
        <div className="m-attach-strip" data-testid="mobile-bot-attach-strip">
          {images.map(img => (
            <div key={img.id} className="m-attach-chip">
              <span>{img.status === 'uploading' ? '⏳' : img.status === 'error' ? '⚠️' : '🖼️'}</span>
              <span className="m-attach-name">{img.name}</span>
              <button
                type="button"
                aria-label="移除附件"
                onClick={() => props.onRemoveImage(img.id)}
              >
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
