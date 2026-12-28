import type { HostAgentReplyContext } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { PendingChatImage } from '../components/chat/chatImages'
import { basename } from '../copy'
import { Button, StatusDot } from '../ui'
import type { HostAttentionBatchClassification } from './MobileInboxView'

export interface MobileBotComposerDockProps {
  pendingConfirmCount: number
  confirmBatch: HostAttentionBatchClassification
  canWrite: boolean
  online: boolean
  confirmBusy: boolean
  replyTo: HostAgentReplyContext | null
  images: readonly PendingChatImage[]
  onConfirmRecommendedAll: () => void
  onPrefillConfirm: (prompt: string) => void
  onCancelReply: () => void
  onRemoveImage: (id: string) => void
}

/** 移动端 Bot 输入区上方的待确认停靠条、引用回复条与待发图片附件条。 */
export function MobileBotComposerDock({
  pendingConfirmCount,
  confirmBatch,
  canWrite,
  online,
  confirmBusy,
  replyTo,
  images,
  onConfirmRecommendedAll,
  onPrefillConfirm,
  onCancelReply,
  onRemoveImage,
}: MobileBotComposerDockProps): ReactNode {
  return (
    <>
      {pendingConfirmCount > 0 ? (
        <div className="m-interaction-dock" data-testid="mobile-bot-confirm-dock">
          <div className="m-card-row" style={{ marginBottom: 6 }}>
            <StatusDot tone="warn" />
            <strong style={{ fontSize: 13, flex: 1 }}>
              待确认事项 ({pendingConfirmCount})
            </strong>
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
                onClick={onConfirmRecommendedAll}
              >
                ✓ 全部按推荐确认
                {confirmBatch.explicit.length > 1 ? ` (${confirmBatch.explicit.length})` : ''}
              </Button>
            ) : null}
            {confirmBatch.prefill.length > 0 ? (
              <Button
                size="sm"
                data-testid="mobile-bot-confirm-prefill-btn"
                onClick={() => onPrefillConfirm(confirmBatch.prefill[0]!.action.prompt)}
              >
                预填确认草稿
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}

      {replyTo !== null ? (
        <div className="m-reply-bar" data-testid="mobile-bot-reply-bar">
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
          <button
            type="button"
            className="m-icon-btn"
            aria-label="取消引用回复"
            data-testid="mobile-bot-reply-cancel"
            onClick={onCancelReply}
          >
            ×
          </button>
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
                onClick={() => onRemoveImage(img.id)}
              >
                ×
              </button>
            </div>
          ))}
        </div>
      ) : null}
    </>
  )
}
