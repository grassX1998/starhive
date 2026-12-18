import type { ReactNode } from 'react'

import { APP_UI } from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'

export function isClearCommand(text: string): boolean {
  return text.trim() === '/clear'
}

export function clearContextConfirmCopy(isRunning: boolean): {
  title: string
  body: string
  confirmLabel: string
} {
  if (isRunning) {
    return {
      title: '中止并清空上下文',
      body: '当前 Bot 正在输出中。确认后将先中止当前输出并清空排队消息，然后重置本轮之前的会话上下文；长期记忆、活跃任务、定时任务/流程与自定义页面均不受影响。',
      confirmLabel: '中止并清空',
    }
  }
  return {
    title: '清空会话上下文',
    body: '确定清空当前会话上下文吗？清空后对话面板将回到初始空态，后续对话不再携带此前上下文；长期记忆、活跃任务、定时任务/流程与自定义页面均不受影响。',
    confirmLabel: '确认清空',
  }
}

export interface ClearContextConfirmModalProps {
  open: boolean
  isRunning: boolean
  clearing?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/** 清空 Bot Agent 会话上下文二次确认弹窗（防误触，运行中明示中止当前输出并清空排队消息）。 */
export function ClearContextConfirmModal({
  open,
  isRunning,
  clearing = false,
  onConfirm,
  onCancel,
}: ClearContextConfirmModalProps): ReactNode {
  if (!open) return null
  const copy = clearContextConfirmCopy(isRunning)
  return (
    <Modal label={copy.title} onClose={() => { if (!clearing) onCancel() }}>
      <div className="dh" data-testid="clear-context-confirm-modal">
        <h2>{copy.title}</h2>
        <button
          type="button"
          className="ib"
          aria-label="关闭"
          disabled={clearing}
          onClick={onCancel}
        >
          <Icon name="x" />
        </button>
      </div>
      <div className="db">
        <p style={{ margin: 0, lineHeight: 1.6 }}>{copy.body}</p>
      </div>
      <div className="df">
        <button
          type="button"
          className="btn"
          data-testid="clear-context-cancel-btn"
          disabled={clearing}
          onClick={onCancel}
        >
          {APP_UI.cancel}
        </button>
        <button
          type="button"
          className={isRunning ? 'btn danger' : 'btn pri'}
          data-testid="clear-context-confirm-btn"
          data-autofocus
          disabled={clearing}
          onClick={onConfirm}
        >
          {clearing ? '清空中…' : copy.confirmLabel}
        </button>
      </div>
    </Modal>
  )
}
