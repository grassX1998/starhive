import type { ChatApprovalDecision } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatApprovalState } from '../../state/chatStore'

export interface ApprovalBarProps {
  approvals: readonly ChatApprovalState[]
  /** 最近一条已失效的请求；显示「已失效」而不是「拒绝」。 */
  expired?: ChatApprovalState
  /** 连接/设备任一不可用都禁用按钮，但审批条保持可见。 */
  disabled: boolean
  /** 刚重连上来的提示：审批仍挂起，等用户明确表态。 */
  reconnected?: boolean
  submittingRequestId?: string | null
  onDecide: (requestId: string, decision: ChatApprovalDecision) => void
}

const DECISION_CLASS: Record<ChatApprovalDecision, string> = {
  once: 'btn sm pri',
  session: 'btn sm',
  reject: 'btn sm danger',
}

/** 权限审批条：锚定在消息流底部、输入区上方；断线时保持可见但整体禁用。 */
export function ApprovalBar(props: ApprovalBarProps): ReactNode {
  const current = props.approvals[0]
  if (current === undefined) {
    if (props.expired === undefined) return null
    return (
      <div className="capprove expired" role="status" aria-live="polite">
        <Icon name="warn" />
        <span className="grow">{CHAT_UI.approvalExpiredHint}</span>
        <span className="badge">{CHAT_UI.approvalExpired}</span>
      </div>
    )
  }
  const request = current.request
  const submitting = props.submittingRequestId === request.requestId
  return (
    <div className="capprove" role="region" aria-live="polite" aria-label={CHAT_UI.approvalTitle}>
      <div className="capprove-title">
        <Icon name="warn" />
        <b>{CHAT_UI.approvalTitle}</b>
        <span className="tag">{CHAT_UI.approvalKinds[request.kind]}</span>
        {props.reconnected ? <span className="tag">{CHAT_UI.approvalReconnected}</span> : null}
        {props.approvals.length > 1 ? (
          <span className="capprove-count">+{props.approvals.length - 1}</span>
        ) : null}
      </div>
      <div className="capprove-summary">{request.summary}</div>
      {request.command === undefined ? null : <pre className="capprove-pre">{request.command}</pre>}
      {request.command === undefined && request.target !== undefined ? (
        <pre className="capprove-pre">{request.target}</pre>
      ) : null}
      <div className="capprove-actions">
        {request.choices.map(choice => (
          <button
            key={choice}
            type="button"
            className={DECISION_CLASS[choice]}
            disabled={props.disabled || submitting}
            onClick={() => props.onDecide(request.requestId, choice)}
          >
            {CHAT_UI.approvalChoices[choice]}
          </button>
        ))}
        <span className="grow" />
        {props.disabled ? <span className="capprove-hint">{CHAT_UI.approvalOffline}</span> : null}
      </div>
    </div>
  )
}
