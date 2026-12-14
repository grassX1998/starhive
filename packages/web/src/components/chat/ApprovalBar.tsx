import type { ChatApprovalDecision } from '@starhive/protocol'
import { useEffect, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatApprovalState } from '../../state/chatStore'

export type ApprovalRiskLevel = 'high' | 'medium' | 'low'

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

export const DECISION_HOTKEY: Record<ChatApprovalDecision, string> = {
  once: 'Y',
  session: 'A',
  reject: 'N',
}

export const RISK_LABEL: Record<ApprovalRiskLevel, string> = {
  high: '高风险',
  medium: '中风险',
  low: '低风险',
}

const HIGH_RISK_CMD_RE =
  /\b(rm\s+-[^\s]*[rf]|sudo\b|mkfs\b|dd\s+if=|chmod\s+777\b|chown\b|kill\s+-9\b|shutdown\b|reboot\b|git\s+push\s+[^\n]*(--force|-f)\b|git\s+reset\s+--hard\b|drop\s+(table|database)\b|delete\s+from\b)\b|(\bcurl\b|\bwget\b)[^\n]*\|\s*(ba|z)?sh\b/i

export interface ApprovalRiskInput {
  kind?: string
  command?: string | undefined
  target?: string | undefined
  summary: string
}

/** 根据审批类型与命令/目标评估风险等级，辅助用户快速决策。 */
export function classifyApprovalRisk(request: ApprovalRiskInput): ApprovalRiskLevel {
  const haystack = `${request.command ?? ''}\n${request.target ?? ''}\n${request.summary}`
  if (HIGH_RISK_CMD_RE.test(haystack)) return 'high'
  if ((request.kind === 'other' || request.kind === undefined) && request.command === undefined) {
    return 'low'
  }
  return 'medium'
}

export function isEditableOrTerminalTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.terminal-pane') !== null) return true
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

/** 权限审批条：锚定在消息流底部、输入区上方；支持风险分级与 Y/A/N 快捷键快速决策。 */
export function ApprovalBar(props: ApprovalBarProps): ReactNode {
  const current = props.approvals[0]
  const request = current?.request
  const risk: ApprovalRiskLevel | null = request !== undefined ? classifyApprovalRisk(request) : null
  const submitting = request !== undefined && props.submittingRequestId === request.requestId
  const canHotkey = request !== undefined && !props.disabled && !submitting

  useEffect(() => {
    if (!canHotkey || request === undefined) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (isEditableOrTerminalTarget(event.target)) return
      let decision: ChatApprovalDecision | null = null
      if (risk !== 'high' && event.code === 'KeyY' && request.choices.includes('once')) {
        decision = 'once'
      } else if (risk !== 'high' && event.code === 'KeyA' && request.choices.includes('session')) {
        decision = 'session'
      } else if (event.code === 'KeyN' && request.choices.includes('reject')) {
        decision = 'reject'
      }
      if (decision === null) return
      event.preventDefault()
      props.onDecide(request.requestId, decision)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [canHotkey, props.onDecide, request, risk])

  if (current === undefined || request === undefined || risk === null) {
    if (props.expired === undefined) return null
    return (
      <div className="capprove expired" role="status" aria-live="polite">
        <Icon name="warn" />
        <span className="grow">{CHAT_UI.approvalExpiredHint}</span>
        <span className="badge">{CHAT_UI.approvalExpired}</span>
      </div>
    )
  }

  const kbdHint =
    risk === 'high'
      ? `高风险已禁用 Y/A 快捷放行${request.choices.includes('reject') ? ` · ${DECISION_HOTKEY.reject} ${CHAT_UI.approvalChoices.reject}` : ''}`
      : request.choices
          .map(choice => `${DECISION_HOTKEY[choice]} ${CHAT_UI.approvalChoices[choice]}`)
          .join(' · ')

  return (
    <div
      className={`capprove risk-${risk}`}
      data-risk={risk}
      role="region"
      aria-live="polite"
      aria-label={CHAT_UI.approvalTitle}
    >
      <div className="capprove-title">
        <Icon name="warn" />
        <b>{CHAT_UI.approvalTitle}</b>
        <span className={`capprove-risk ${risk}`}>{RISK_LABEL[risk]}</span>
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
            title={
              risk === 'high' && choice !== 'reject'
                ? `${CHAT_UI.approvalChoices[choice]}（高风险操作请手动点击确认）`
                : `${CHAT_UI.approvalChoices[choice]}（快捷键 ${DECISION_HOTKEY[choice]}）`
            }
            disabled={props.disabled || submitting}
            onClick={() => props.onDecide(request.requestId, choice)}
          >
            {CHAT_UI.approvalChoices[choice]}
          </button>
        ))}
        <span className="grow" />
        {props.disabled ? (
          <span className="capprove-hint">{CHAT_UI.approvalOffline}</span>
        ) : (
          <span className="capprove-kbd-hint">快捷键：{kbdHint}</span>
        )}
      </div>
    </div>
  )
}
