import type { ReactNode } from 'react'

import { clearContextConfirmCopy } from '../components/hostAgent/ClearContextConfirmModal'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobileBotActionSheetsProps {
  menuOpen: boolean
  clearConfirmOpen: boolean
  isRunning: boolean
  clearing: boolean
  onCloseMenu: () => void
  onRequestClear: () => void
  onCloseClearConfirm: () => void
  onConfirmClear: () => void
}

/** 移动端 Bot 顶栏操作菜单与清空上下文二次确认抽屉。 */
export function MobileBotActionSheets({
  menuOpen,
  clearConfirmOpen,
  isRunning,
  clearing,
  onCloseMenu,
  onRequestClear,
  onCloseClearConfirm,
  onConfirmClear,
}: MobileBotActionSheetsProps): ReactNode {
  const clearCopy = clearContextConfirmCopy(isRunning)
  return (
    <>
      <MobileBottomSheet open={menuOpen} title="Bot 操作" onClose={onCloseMenu}>
        <div data-testid="mobile-bot-menu-sheet">
          <button
            type="button"
            className="m-card"
            data-testid="mobile-bot-clear-context-btn"
            disabled={clearing}
            onClick={onRequestClear}
          >
            <div className="m-card-row">
              <span>🧹</span>
              <span className="m-card-title">清空上下文</span>
            </div>
            <div className="m-card-meta">
              <span>重置当前对话上下文，保留长期记忆与活跃任务</span>
            </div>
          </button>
        </div>
      </MobileBottomSheet>

      <MobileBottomSheet
        open={clearConfirmOpen}
        title={clearCopy.title}
        onClose={() => { if (!clearing) onCloseClearConfirm() }}
      >
        <div data-testid="mobile-bot-clear-confirm-sheet">
          <p className="muted" style={{ margin: '0 0 14px', fontSize: 13, lineHeight: 1.6 }}>
            {clearCopy.body}
          </p>
          <div className="m-inline-actions" style={{ justifyContent: 'flex-end' }}>
            <Button
              size="sm"
              data-testid="mobile-bot-clear-cancel-btn"
              disabled={clearing}
              onClick={onCloseClearConfirm}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant={isRunning ? 'danger' : 'primary'}
              data-testid="mobile-bot-clear-confirm-btn"
              loading={clearing}
              disabled={clearing}
              onClick={onConfirmClear}
            >
              {clearCopy.confirmLabel}
            </Button>
          </div>
        </div>
      </MobileBottomSheet>
    </>
  )
}
