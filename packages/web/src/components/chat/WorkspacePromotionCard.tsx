import { useRef, useState, type ReactNode } from 'react'

import type { ChatWorkspacePromotionRequestItem } from '../../state/chat/types'
import { Icon } from '../../icons'
import {
  formatPromotionTargetModeLabel,
  type InlinePromotionActions,
  type PromotionApproveOptions,
  type PromotionDirtyBlockedInfo,
} from '../hostAgent/promotionDecisionActions'

export interface WorkspacePromotionCardProps {
  item: ChatWorkspacePromotionRequestItem
  actions?: InlinePromotionActions
}

/** 子任务详情页消息流中的内联工作区晋升确认卡（支持一键晋升、仅关闭或附带意见退回修改）。 */
export function WorkspacePromotionCard({ item, actions }: WorkspacePromotionCardProps): ReactNode {
  const [busy, setBusy] = useState(false)
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectNote, setRejectNote] = useState('')
  const [dirtyBlocked, setDirtyBlocked] = useState<PromotionDirtyBlockedInfo | null>(null)
  const rejectInputRef = useRef<HTMLInputElement>(null)

  const modeLabel = formatPromotionTargetModeLabel(item.targetMode)
  const isPending = item.status === 'pending'
  const disabled = busy || actions?.disabled === true

  const statusPill =
    item.status === 'promoted'
      ? { label: '已晋升', tone: 'ok' }
      : item.status === 'rejected'
        ? { label: '已退回修改', tone: 'warn' }
        : item.status === 'dismissed'
          ? { label: '已关闭', tone: '' }
          : { label: '待确认', tone: 'warn' }

  const handleApprove = async (options?: PromotionApproveOptions): Promise<void> => {
    if (actions === undefined || disabled) return
    setBusy(true)
    try {
      const res = await actions.onApprove(
        {
          requestId: item.requestId,
          targetMode: item.targetMode,
          ...(item.baseRef !== undefined ? { baseRef: item.baseRef } : {}),
          ...(item.branch !== undefined ? { branch: item.branch } : {}),
          ...(item.suggestedMessage !== undefined
            ? { suggestedMessage: item.suggestedMessage }
            : {}),
        },
        options,
      )
      if (res.dirtyBlocked !== undefined) {
        setDirtyBlocked(res.dirtyBlocked)
      } else if (res.ok) {
        setDirtyBlocked(null)
      }
    } finally {
      setBusy(false)
    }
  }

  const handleRespond = async (action: 'dismiss' | 'reject', note?: string): Promise<void> => {
    if (actions === undefined || disabled) return
    setBusy(true)
    try {
      const ok = await actions.onRespond(item.requestId, action, note)
      if (ok) {
        setRejectOpen(false)
        setRejectNote('')
        setDirtyBlocked(null)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className="cworkspace-milestone"
      role="region"
      aria-label={`工作区晋升确认卡 ${item.requestId}`}
      data-testid={`workspace-promotion-req-card-${item.requestId}`}
      data-promotion-status={item.status}
    >
      <div className="cworkspace-milestone-card">
        <div className="cworkspace-milestone-head">
          <Icon name={item.targetMode === 'copy' ? 'layers' : 'branch'} />
          <strong>申请晋升至{modeLabel}</strong>
          <span className={`cworkspace-milestone-pill${statusPill.tone ? ` ${statusPill.tone}` : ''}`}>
            {statusPill.label}
          </span>
        </div>
        <div className="cworkspace-milestone-meta">
          <span className="cworkspace-milestone-item">{item.reason}</span>
          {item.branch !== undefined ? (
            <span className="cworkspace-milestone-item">
              建议分支 <code>{item.branch}</code>
              {item.baseRef !== undefined ? <> · 基准 <code>{item.baseRef}</code></> : null}
            </span>
          ) : null}
          {item.suggestedMessage !== undefined && item.suggestedMessage.length > 0 ? (
            <span className="cworkspace-milestone-item">交接说明：{item.suggestedMessage}</span>
          ) : null}
          {item.responseNote !== undefined && item.responseNote.length > 0 ? (
            <span className="cworkspace-milestone-item">处理意见：{item.responseNote}</span>
          ) : null}
        </div>
        {isPending && dirtyBlocked !== null ? (
          <div className="cnotice warn" role="alert" style={{ marginTop: '8px' }}>
            <div>
              {dirtyBlocked.message ??
                `主目录存在 ${dirtyBlocked.dirtyFiles} 个未提交改动，请选择处理方式：`}
            </div>
            <div style={{ display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn sm"
                disabled={disabled}
                onClick={() => void handleApprove({ carryUncommitted: 'none' })}
              >
                基于干净 HEAD 新建
              </button>
              <button
                type="button"
                className="btn sm pri"
                disabled={disabled}
                onClick={() => void handleApprove({ carryUncommitted: 'patch' })}
              >
                携带未提交改动迁移 (patch)
              </button>
            </div>
          </div>
        ) : null}
        {isPending && rejectOpen ? (
          <div style={{ marginTop: '8px' }}>
            <input
              ref={rejectInputRef}
              aria-label={`驳回晋升意见 ${item.requestId}`}
              className="inp"
              style={{ width: '100%' }}
              placeholder="可选：填写修改意见，提交后将转发子任务继续完善方案…"
              value={rejectNote}
              disabled={disabled}
              data-testid={`inline-promotion-reject-input-${item.requestId}`}
              onChange={e => setRejectNote(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  const trimmed = rejectNote.trim()
                  void handleRespond('reject', trimmed.length > 0 ? trimmed : undefined)
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  setRejectOpen(false)
                }
              }}
            />
          </div>
        ) : null}
        {isPending && actions !== undefined ? (
          <div style={{ display: 'flex', gap: '8px', marginTop: '10px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className="btn sm"
              disabled={disabled}
              data-testid={`inline-promotion-reject-btn-${item.requestId}`}
              onClick={() => {
                if (!rejectOpen) {
                  setRejectOpen(true)
                  window.setTimeout(() => rejectInputRef.current?.focus(), 10)
                  return
                }
                const trimmed = rejectNote.trim()
                void handleRespond('reject', trimmed.length > 0 ? trimmed : undefined)
              }}
            >
              {rejectOpen ? '提交修改意见' : '退回修改'}
            </button>
            <button
              type="button"
              className="btn sm ghost"
              disabled={disabled}
              data-testid={`inline-promotion-dismiss-btn-${item.requestId}`}
              onClick={() => void handleRespond('dismiss')}
            >
              仅关闭
            </button>
            <button
              type="button"
              className="btn sm pri"
              disabled={disabled}
              data-testid={`inline-promotion-approve-btn-${item.requestId}`}
              onClick={() => void handleApprove()}
            >
              {busy ? '处理中…' : `确认晋升至${modeLabel}`}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}
