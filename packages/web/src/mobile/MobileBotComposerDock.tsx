import type { ReactNode } from 'react'

import { Button, StatusDot } from '../ui'
import type { HostAttentionBatchClassification } from './MobileInboxView'

export interface MobileBotComposerDockProps {
  pendingConfirmCount: number
  confirmBatch: HostAttentionBatchClassification
  canWrite: boolean
  online: boolean
  isRunning?: boolean
  confirmBusy: boolean
  onConfirmRecommendedAll: () => void
  onPrefillConfirm: (prompt: string) => void
}

/** 移动端 Bot 输入区上方的待确认停靠条。 */
export function MobileBotComposerDock({
  pendingConfirmCount,
  confirmBatch,
  canWrite,
  online,
  isRunning,
  confirmBusy,
  onConfirmRecommendedAll,
  onPrefillConfirm,
}: MobileBotComposerDockProps): ReactNode {
  if (pendingConfirmCount <= 0) return null
  const actionDisabled = confirmBusy || isRunning === true
  return (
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
            disabled={actionDisabled}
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
  )
}
