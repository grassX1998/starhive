import {
  NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES,
  type ChatApprovalDecision,
  type HostAgentPendingDecision,
  type HostAgentReplyContext,
  type HostAgentTaskConfirmation,
  type TaskConfirmationCategory,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import {
  DecisionQuestionForm,
  resolveDecisionQuestions,
} from '../components/hostAgent/DecisionQuestionForm'
import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
} from '../components/hostAgent/HostAgentConfirmationActions'
import { basename } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'
import type { HostAttentionBatchClassification } from './mobileShellHelpers'

const CATEGORY_LABELS: Record<TaskConfirmationCategory, string> = {
  decision_needed: '待拍板',
  review_result: '待验收',
  plan_approval: '方案待审',
  pr_merge: 'PR 待确认',
  ci_or_error: 'CI / 异常',
  recycle_confirm: '待回收',
}

function blockedReasonOf(item: HostAgentTaskConfirmation): string {
  if (item.tainted === true) return '含外部污点内容，禁止一键直发，请查看任务或引用回复'
  if (
    item.category === 'plan_approval' &&
    (item.severity === 'high' || item.severity === 'critical')
  ) {
    return '高危方案待审，禁止一键直发，请审阅后手动回复'
  }
  if (NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES.has(item.category)) {
    return `${CATEGORY_LABELS[item.category]}项需人工审阅，禁止一键直发`
  }
  return '该待确认项需人工审阅后手动回复'
}

export interface MobileBotDecisionDockProps {
  pendingDecisions: readonly HostAgentPendingDecision[]
  confirmations: readonly HostAgentTaskConfirmation[]
  confirmBatch: HostAttentionBatchClassification
  pendingConfirmCount: number
  canWrite: boolean
  online: boolean
  isRunning: boolean
  queueSupported?: boolean
  queuedIds?: ReadonlySet<string>
  confirmBusy: boolean
  confirmingItemId: string | null
  busyDecisionKey: string | null
  onApproveDecision: (
    item: HostAgentPendingDecision,
    decision: ChatApprovalDecision,
  ) => Promise<void>
  onAnswerDecision: (
    item: HostAgentPendingDecision,
    answers: Record<string, string[]>,
  ) => Promise<void>
  onCancelDecision: (item: HostAgentPendingDecision) => Promise<void>
  onConfirmSingle: (item: HostAgentTaskConfirmation) => Promise<void>
  onConfirmRecommendedAll: () => void
  onPrefillConfirm: (prompt: string, replyTo?: HostAgentReplyContext) => void
  onReplyConfirm: (replyTo: HostAgentReplyContext) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
}

/**
 * 移动端 Bot 对话吸底决策与待确认工作台：
 * - 默认渲染紧凑吸底条（展示总数与首条任务标题/文案，绝不裸奔仅显计数）；
 * - 点击「展开处理」打开可滚动 MobileBottomSheet，支持在 Bot Chat 内直接提交审批与提问，
 *   并逐条展示 pendingConfirmations 明细、安全项单条/批量确认、高危/污点 Fail-Closed 阻断、
 *   isRunning 禁用直发与未绑定 reportSeq 提示。
 */
export function MobileBotDecisionDock(props: MobileBotDecisionDockProps): ReactNode {
  const {
    pendingDecisions,
    confirmations,
    confirmBatch,
    pendingConfirmCount,
    canWrite,
    online,
    isRunning,
    queueSupported,
    queuedIds,
    confirmBusy,
    confirmingItemId,
    busyDecisionKey,
  } = props
  const [sheetOpen, setSheetOpen] = useState(false)

  const activeConfirmations = confirmations.filter(item => item.state === 'pending')
  const totalCount = pendingDecisions.length + pendingConfirmCount

  useEffect(() => {
    if (totalCount === 0 && sheetOpen) setSheetOpen(false)
  }, [sheetOpen, totalCount])

  if (totalCount <= 0) return null

  const firstDecision = pendingDecisions[0]
  const firstConfirm = activeConfirmations[0]
  const previewTitle =
    firstDecision !== undefined
      ? `${firstDecision.kind === 'approval' ? '审批' : '提问'} · ${firstDecision.taskTitle}`
      : firstConfirm !== undefined
        ? `${CATEGORY_LABELS[firstConfirm.category]} · ${firstConfirm.taskRef.title}`
        : ''
  const previewSummary =
    firstDecision !== undefined
      ? firstDecision.summary
      : firstConfirm !== undefined
        ? firstConfirm.summary
        : ''

  const headingText =
    pendingDecisions.length > 0 && pendingConfirmCount > 0
      ? `待拍板 ${pendingDecisions.length} · 待确认 ${pendingConfirmCount}`
      : pendingDecisions.length > 0
        ? `待拍板决策 (${pendingDecisions.length})`
        : `待确认事项 (${pendingConfirmCount})`

  const directSendDisabled =
    confirmBusy || (isRunning && queueSupported !== true) || !canWrite || !online
  const unqueuedExplicitCount = confirmBatch.explicit.filter(
    ({ item }) => queuedIds?.has(item.id) !== true,
  ).length
  const allExplicitQueued = confirmBatch.explicit.length > 0 && unqueuedExplicitCount === 0

  return (
    <>
      <div
        className="m-decision-compact"
        data-testid="mobile-bot-decision-dock"
        role="region"
        aria-label="待处理决策与确认"
      >
        <button
          type="button"
          className="m-decision-compact-main"
          data-testid="mobile-bot-decision-summary-btn"
          onClick={() => setSheetOpen(true)}
        >
          <span className="m-decision-compact-head">
            <StatusDot tone="warn" />
            <span>{headingText}</span>
          </span>
          <span
            className="m-decision-compact-preview"
            data-testid="mobile-bot-decision-preview"
          >
            {previewTitle}
            {previewSummary ? `：${previewSummary}` : ''}
          </span>
          {pendingDecisions.length === 0 &&
          confirmBatch.blockedCount > 0 &&
          confirmBatch.explicit.length === 0 ? (
            <span
              className="m-urgent-banner"
              data-testid="mobile-bot-confirm-blocked"
            >
              含污点或高危待确认项，禁止一键直发
            </span>
          ) : null}
        </button>

        {pendingDecisions.length === 0 &&
        confirmBatch.explicit.length > 0 &&
        canWrite &&
        online ? (
          <Button
            variant="primary"
            size="sm"
            data-testid="mobile-bot-confirm-all-btn"
            data-queued={allExplicitQueued ? 'true' : undefined}
            loading={confirmBusy}
            disabled={directSendDisabled || allExplicitQueued}
            onClick={props.onConfirmRecommendedAll}
          >
            {allExplicitQueued
              ? '已排队'
              : `✓ 确认${unqueuedExplicitCount > 1 ? ` (${unqueuedExplicitCount})` : ''}`}
          </Button>
        ) : null}

        <Button
          size="sm"
          variant={pendingDecisions.length > 0 ? 'primary' : 'default'}
          data-testid="mobile-bot-decision-expand-btn"
          onClick={() => setSheetOpen(true)}
        >
          展开处理
        </Button>
      </div>

      <MobileBottomSheet
        open={sheetOpen}
        title={`待处理工作台 (${totalCount})`}
        onClose={() => setSheetOpen(false)}
      >
        <div data-testid="mobile-bot-decision-sheet">
          {pendingDecisions.length > 0 ? (
            <section style={{ marginBottom: 14 }}>
              <div className="muted small" style={{ marginBottom: 8, fontWeight: 600 }}>
                待拍板决策 ({pendingDecisions.length})
              </div>
              {pendingDecisions.map(item => {
                const key = `${item.chatId}:${item.requestId}`
                const itemBusy = busyDecisionKey !== null
                const isSubmitting = busyDecisionKey === key
                const risk =
                  item.kind === 'approval'
                    ? classifyApprovalRisk({
                        kind: item.approvalKind ?? 'other',
                        command: item.command,
                        target: item.target,
                        summary: item.summary,
                      })
                    : null
                const choices = item.choices ?? (['once', 'session', 'reject'] as const)
                const questions =
                  item.kind === 'question' ? resolveDecisionQuestions(item) : null
                return (
                  <div
                    key={key}
                    className="m-decision-card"
                    data-testid={`mobile-bot-decision-item-${item.requestId}`}
                  >
                    <div className="m-card-row" style={{ flexWrap: 'wrap' }}>
                      <span className="m-badge">
                        {item.kind === 'approval' ? '审批' : '提问'}
                      </span>
                      {risk !== null ? (
                        <span
                          className={`m-risk-badge ${risk}`}
                          data-testid={`mobile-bot-decision-risk-${item.requestId}`}
                        >
                          {RISK_LABEL[risk]}
                        </span>
                      ) : null}
                      <strong className="m-card-title">{item.taskTitle}</strong>
                      <Button
                        size="sm"
                        onClick={() => {
                          setSheetOpen(false)
                          props.onOpenTask(item.chatId, item.projectPath, item.deviceId)
                        }}
                      >
                        查看任务
                      </Button>
                    </div>
                    <div className="m-card-meta">
                      <span>{basename(item.projectPath)}</span>
                      {item.branch ? <span>· {item.branch}</span> : null}
                    </div>

                    {item.kind === 'approval' ? (
                      <>
                        <div
                          style={{
                            fontSize: 13,
                            lineHeight: 1.45,
                            overflowWrap: 'anywhere',
                            wordBreak: 'break-word',
                          }}
                        >
                          {item.summary}
                        </div>
                        {item.command ? (
                          <pre className="m-decision-code">{item.command}</pre>
                        ) : item.target ? (
                          <div className="m-decision-code">{item.target}</div>
                        ) : null}
                        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                          {choices.includes('once') ? (
                            <Button
                              variant={risk === 'high' ? 'danger' : 'primary'}
                              style={{ minHeight: 44, flex: 1 }}
                              data-testid={`mobile-bot-approve-once-${item.requestId}`}
                              disabled={itemBusy || !canWrite || !online}
                              loading={isSubmitting}
                              onClick={() => void props.onApproveDecision(item, 'once')}
                            >
                              允许本次
                            </Button>
                          ) : null}
                          {choices.includes('session') ? (
                            <Button
                              style={{ minHeight: 44, flex: 1 }}
                              data-testid={`mobile-bot-approve-session-${item.requestId}`}
                              disabled={itemBusy || !canWrite || !online}
                              onClick={() => void props.onApproveDecision(item, 'session')}
                            >
                              本会话允许
                            </Button>
                          ) : null}
                          {choices.includes('reject') ? (
                            <Button
                              style={{ minHeight: 44 }}
                              data-testid={`mobile-bot-approve-reject-${item.requestId}`}
                              disabled={itemBusy || !canWrite || !online}
                              onClick={() => void props.onApproveDecision(item, 'reject')}
                            >
                              拒绝
                            </Button>
                          ) : null}
                        </div>
                      </>
                    ) : questions !== null ? (
                      <div className="m-decision-qform">
                        <DecisionQuestionForm
                          item={item}
                          questions={questions}
                          busy={itemBusy || !canWrite || !online}
                          onSubmit={answers => props.onAnswerDecision(item, answers)}
                          onCancel={() => props.onCancelDecision(item)}
                        />
                      </div>
                    ) : null}
                  </div>
                )
              })}
            </section>
          ) : null}

          {activeConfirmations.length > 0 ? (
            <section>
              <div
                className="m-card-row"
                style={{ marginBottom: 8, justifyContent: 'space-between' }}
              >
                <span className="muted small" style={{ fontWeight: 600 }}>
                  待确认事项 ({activeConfirmations.length})
                </span>
                {confirmBatch.explicit.length > 1 && canWrite && online ? (
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="mobile-bot-sheet-confirm-all-btn"
                    data-queued={allExplicitQueued ? 'true' : undefined}
                    loading={confirmBusy && confirmingItemId === null}
                    disabled={directSendDisabled || allExplicitQueued}
                    onClick={props.onConfirmRecommendedAll}
                  >
                    {allExplicitQueued
                      ? '已全部排队'
                      : `✓ 全部按推荐确认 (${unqueuedExplicitCount})`}
                  </Button>
                ) : null}
              </div>

              {isRunning ? (
                <div
                  className="muted small"
                  data-testid="mobile-bot-confirm-running-hint"
                  style={{ marginBottom: 8 }}
                >
                  {queueSupported === true
                    ? '助手正在运行中，点击确认将自动加入排队，当前轮结束后按序执行。'
                    : '助手正在运行中，已暂时禁用一键直发，可先编辑预填或等待当前轮次完成。'}
                </div>
              ) : null}

              {activeConfirmations.map(item => {
                const quick = classifyConfirmationQuickAction(item)
                const isBlocked = quick.kind === 'none'
                const replyTo = buildConfirmationReplyContext(item)
                const reportPending = item.reportSeq === undefined
                return (
                  <div
                    key={item.id}
                    className={`m-decision-card${isBlocked ? ' blocked' : ''}`}
                    data-testid={`mobile-bot-confirm-item-${item.taskRef.chatId}`}
                  >
                    <div className="m-card-row" style={{ flexWrap: 'wrap' }}>
                      <span className="m-badge subtle">{CATEGORY_LABELS[item.category]}</span>
                      {item.tainted === true ? (
                        <span className="m-risk-badge high">污点来源</span>
                      ) : item.severity === 'high' || item.severity === 'critical' ? (
                        <span className="m-risk-badge high">高危</span>
                      ) : null}
                      <strong className="m-card-title">{item.taskRef.title}</strong>
                    </div>

                    <div className="m-card-meta">
                      <span>{basename(item.taskRef.projectPath)}</span>
                      {reportPending ? (
                        <span
                          className="m-urgent-banner"
                          data-testid={`mobile-bot-confirm-report-pending-${item.taskRef.chatId}`}
                        >
                          汇报生成中，请稍候
                        </span>
                      ) : (
                        <span>· 汇报 #{item.reportSeq}</span>
                      )}
                    </div>

                    <div
                      style={{
                        fontSize: 13,
                        lineHeight: 1.45,
                        overflowWrap: 'anywhere',
                        wordBreak: 'break-word',
                      }}
                    >
                      {item.summary}
                    </div>

                    {isBlocked ? (
                      <>
                        <div
                          className="muted small"
                          data-testid={`mobile-bot-confirm-blocked-${item.taskRef.chatId}`}
                        >
                          {blockedReasonOf(item)}
                        </div>
                        <div className="m-inline-actions">
                          <Button
                            size="sm"
                            data-testid={`mobile-bot-confirm-view-${item.taskRef.chatId}`}
                            onClick={() => {
                              setSheetOpen(false)
                              props.onOpenTask(
                                item.taskRef.chatId,
                                item.taskRef.projectPath,
                                item.taskRef.deviceId,
                              )
                            }}
                          >
                            查看任务
                          </Button>
                          <Button
                            size="sm"
                            data-testid={`mobile-bot-confirm-reply-${item.taskRef.chatId}`}
                            onClick={() => {
                              setSheetOpen(false)
                              props.onReplyConfirm(replyTo)
                            }}
                          >
                            引用回复
                          </Button>
                        </div>
                      </>
                    ) : quick.kind === 'explicit' ? (
                      <div className="m-inline-actions">
                        {canWrite && online ? (() => {
                          const isQueued = queuedIds?.has(item.id) === true
                          return (
                            <Button
                              variant="primary"
                              size="sm"
                              data-testid={`mobile-bot-confirm-single-${item.taskRef.chatId}`}
                              data-queued={isQueued ? 'true' : undefined}
                              loading={confirmingItemId === item.id}
                              disabled={directSendDisabled || isQueued}
                              onClick={() => void props.onConfirmSingle(item)}
                            >
                              {isQueued ? '已排队' : `✓ ${quick.label}`}
                            </Button>
                          )
                        })() : null}
                        <Button
                          size="sm"
                          data-testid={`mobile-bot-confirm-edit-${item.taskRef.chatId}`}
                          onClick={() => {
                            setSheetOpen(false)
                            props.onPrefillConfirm(quick.prompt, replyTo)
                          }}
                        >
                          编辑
                        </Button>
                      </div>
                    ) : (
                      <div className="m-inline-actions">
                        <Button
                          size="sm"
                          data-testid={`mobile-bot-confirm-prefill-${item.taskRef.chatId}`}
                          onClick={() => {
                            setSheetOpen(false)
                            props.onPrefillConfirm(quick.prompt, replyTo)
                          }}
                        >
                          {quick.label}
                        </Button>
                      </div>
                    )}
                  </div>
                )
              })}
            </section>
          ) : null}
        </div>
      </MobileBottomSheet>
    </>
  )
}
