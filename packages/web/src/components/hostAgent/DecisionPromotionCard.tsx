import type { HostAgentPendingDecision } from '@starhive/protocol'
import { useRef, useState, type ReactNode } from 'react'

import styles from './DecisionDeck.module.css'
import {
  formatPromotionTargetModeLabel,
  type PromotionApproveOptions,
  type PromotionApproveResult,
  type PromotionDirtyBlockedInfo,
} from './promotionDecisionActions'

export interface DecisionPromotionCardBodyProps {
  item: HostAgentPendingDecision
  isBusy: boolean
  onApprovePromotion?: (options?: PromotionApproveOptions) => Promise<PromotionApproveResult>
  onRespondPromotion?: (action: 'dismiss' | 'reject', note?: string) => Promise<boolean>
}

/** `DecisionCardItem` 中 `kind === 'promotion'` 的工作区晋升确认卡主体与操作栏。 */
export function DecisionPromotionCardBody(props: DecisionPromotionCardBodyProps): ReactNode {
  const { item, isBusy } = props
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectNote, setRejectNote] = useState('')
  const [dirtyBlocked, setDirtyBlocked] = useState<PromotionDirtyBlockedInfo | null>(null)
  const rejectInputRef = useRef<HTMLInputElement>(null)
  const modeLabel = formatPromotionTargetModeLabel(item.promotionTargetMode)

  const handleApprove = async (options?: PromotionApproveOptions): Promise<void> => {
    if (!props.onApprovePromotion) return
    const res = await props.onApprovePromotion(options)
    if (res.dirtyBlocked !== undefined) {
      setDirtyBlocked(res.dirtyBlocked)
    } else if (res.ok) {
      setDirtyBlocked(null)
    }
  }

  const handleRejectSubmit = async (): Promise<void> => {
    if (!props.onRespondPromotion) return
    const note = rejectNote.trim()
    const ok = await props.onRespondPromotion('reject', note.length > 0 ? note : undefined)
    if (ok) {
      setRejectOpen(false)
      setRejectNote('')
    }
  }

  return (
    <>
      <div className={styles.body}>
        <div>
          <div className={styles.qTitle}>{item.summary}</div>
          <div className={styles.qSub}>
            目标模式：{modeLabel}
            {item.promotionBranch !== undefined ? ` · 建议分支：${item.promotionBranch}` : ''}
            {item.promotionBaseRef !== undefined ? ` · 基准：${item.promotionBaseRef}` : ''}
          </div>
        </div>
        {item.promotionSuggestedMessage !== undefined && item.promotionSuggestedMessage.length > 0 ? (
          <div className={styles.qSub}>交接说明：{item.promotionSuggestedMessage}</div>
        ) : null}
        {dirtyBlocked !== null ? (
          <div className={styles.legacyHint} role="alert" data-testid={`promotion-dirty-warning-${item.requestId}`}>
            <div>
              {dirtyBlocked.message ??
                `主目录存在 ${dirtyBlocked.dirtyFiles} 个未提交改动，请选择处理方式：`}
            </div>
            <div style={{ display: 'flex', gap: '8px', marginTop: '6px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className={styles.btn}
                disabled={isBusy}
                data-testid={`promotion-dirty-clean-${item.requestId}`}
                onClick={() => void handleApprove({ carryUncommitted: 'none' })}
              >
                基于干净 HEAD 新建
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                disabled={isBusy}
                data-testid={`promotion-dirty-patch-${item.requestId}`}
                onClick={() => void handleApprove({ carryUncommitted: 'patch' })}
              >
                携带未提交改动迁移 (patch)
              </button>
            </div>
          </div>
        ) : null}
        {rejectOpen ? (
          <input
            ref={rejectInputRef}
            aria-label={`驳回晋升意见 ${item.taskTitle}`}
            className={styles.textInput}
            placeholder="可选：填写修改意见，提交后将转发子任务继续完善方案…"
            value={rejectNote}
            disabled={isBusy}
            data-testid={`promotion-reject-input-${item.requestId}`}
            onChange={e => setRejectNote(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleRejectSubmit()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setRejectOpen(false)
              }
            }}
          />
        ) : null}
      </div>
      <div className={styles.foot}>
        {props.onRespondPromotion !== undefined ? (
          <>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              disabled={isBusy}
              data-testid={`promotion-reject-btn-${item.requestId}`}
              onClick={() => {
                if (!rejectOpen) {
                  setRejectOpen(true)
                  window.setTimeout(() => rejectInputRef.current?.focus(), 10)
                  return
                }
                void handleRejectSubmit()
              }}
            >
              {rejectOpen ? '提交修改意见' : '退回修改'}
            </button>
            <button
              type="button"
              className={styles.btn}
              disabled={isBusy}
              data-testid={`promotion-dismiss-btn-${item.requestId}`}
              onClick={() => void props.onRespondPromotion?.('dismiss')}
            >
              仅关闭
            </button>
          </>
        ) : null}
        <span className={styles.footHint} />
        {props.onApprovePromotion !== undefined ? (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPri}`}
            disabled={isBusy}
            data-testid={`promotion-approve-btn-${item.requestId}`}
            onClick={() => void handleApprove()}
          >
            确认晋升至{modeLabel}
          </button>
        ) : null}
      </div>
    </>
  )
}
