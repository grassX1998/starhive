import type { ChatApprovalDecision, ChatQuestion } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { classifyApprovalRisk, RISK_LABEL } from '../components/chat/approvalRisk'
import { MarkdownView } from '../components/chat/MarkdownView'
import type { PlanDecision } from '../components/chat/PlanCard'
import type { BlobLoader } from '../components/chat/ToolBlobOutput'
import type { ChatApprovalState, ChatQuestionState } from '../state/chat/types'
import { Button } from '../ui'

export interface MobileInteractionDockProps {
  approvals: readonly ChatApprovalState[]
  questions?: readonly ChatQuestionState[]
  busy: boolean
  loadBlob?: BlobLoader
  onApprove: (requestId: string, decision: ChatApprovalDecision) => void
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  onPreviewPlanText?: (title: string, content: string) => void
  onAnswer: (
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ) => void
}

interface ReqQuestionDraft {
  step: number
  selected: Record<string, string[]>
  otherText: Record<string, string>
}

const EMPTY_DRAFT: ReqQuestionDraft = { step: 0, selected: {}, otherText: {} }

function collectQuestionValues(item: ChatQuestion, draft: ReqQuestionDraft): string[] {
  const picked = draft.selected[item.key] ?? []
  const allowOther = item.allowOther || item.options.length === 0
  const custom = allowOther ? (draft.otherText[item.key] ?? '').trim() : ''
  if (!item.multiSelect) {
    if (custom.length > 0) return [custom]
    return picked.slice(0, 1)
  }
  const merged = [...picked]
  if (custom.length > 0 && !merged.includes(custom)) merged.push(custom)
  return merged
}

function isQuestionAnswered(item: ChatQuestion, draft: ReqQuestionDraft): boolean {
  return collectQuestionValues(item, draft).length > 0
}

function MobilePlanApprovalCard(props: {
  approval: ChatApprovalState
  busy: boolean
  loadBlob?: BlobLoader
  onApprove: (requestId: string, decision: ChatApprovalDecision) => void
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  onPreviewPlanText?: (title: string, content: string) => void
}): ReactNode {
  const { approval, busy, loadBlob, onApprove, onDecidePlan, onPreviewPlanText } = props
  const req = approval.request
  const plan = req.kind === 'plan' ? req.plan : undefined
  const [fullText, setFullText] = useState<string | null>(null)
  const [loadingFull, setLoadingFull] = useState(false)
  const [nextMode, setNextMode] = useState<'acceptEdits' | 'default'>('acceptEdits')
  const [revising, setRevising] = useState(false)
  const [reviseNote, setReviseNote] = useState('')
  const controllerRef = useRef<AbortController | null>(null)

  const planRef = plan?.ref
  useEffect(() => {
    setFullText(null)
    if (planRef === undefined || loadBlob === undefined) return
    controllerRef.current?.abort()
    const controller = new AbortController()
    controllerRef.current = controller
    setLoadingFull(true)
    void loadBlob(planRef, () => undefined, controller.signal).then(
      loaded => {
        if (!controller.signal.aborted) {
          setFullText(loaded)
          setLoadingFull(false)
        }
      },
      () => {
        if (!controller.signal.aborted) setLoadingFull(false)
      },
    )
    return () => {
      controller.abort()
      controllerRef.current = null
    }
  }, [loadBlob, planRef])

  if (plan === undefined) return null
  const displayText = fullText ?? plan.text

  const submitApprove = (): void => {
    if (onDecidePlan !== undefined) {
      onDecidePlan(req.requestId, { decision: 'once', nextMode })
    } else {
      onApprove(req.requestId, 'once')
    }
  }

  const submitRevise = (): void => {
    const trimmed = reviseNote.trim()
    if (onDecidePlan !== undefined) {
      onDecidePlan(req.requestId, {
        decision: 'reject',
        ...(trimmed !== '' ? { message: trimmed } : {}),
      })
    } else {
      onApprove(req.requestId, 'reject')
    }
    setRevising(false)
    setReviseNote('')
  }

  return (
    <div
      className="m-interaction-card"
      data-testid={`mobile-plan-approval-${req.requestId}`}
    >
      <div className="m-interaction-card-head m-card-row">
        <span style={{ fontWeight: 600, fontSize: 13, flex: 1, minWidth: 0 }}>
          📋 审阅执行计划
        </span>
        {onPreviewPlanText !== undefined ? (
          <button
            type="button"
            className="m-preview-pill"
            data-testid={`mobile-plan-approval-fullscreen-${req.requestId}`}
            onClick={() => onPreviewPlanText('待审阅计划', displayText)}
          >
            全屏阅读
          </button>
        ) : null}
      </div>

      <div className="m-interaction-card-body">
        <div
          className="m-plan-approval-preview m-md"
          data-testid={`mobile-plan-approval-body-${req.requestId}`}
        >
          <MarkdownView text={displayText} />
          {loadingFull ? <div className="muted small">正在加载完整计划…</div> : null}
        </div>
      </div>

      <div className="m-interaction-card-foot">
        {revising ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <textarea
              rows={2}
              value={reviseNote}
              disabled={busy}
              placeholder="告诉 Agent 需要调整哪些部分…"
              data-testid={`mobile-plan-revise-input-${req.requestId}`}
              style={{ width: '100%', padding: 8, borderRadius: 8, fontSize: 13 }}
              onChange={e => setReviseNote(e.target.value)}
            />
            <div style={{ display: 'flex', gap: 8 }}>
              <Button style={{ minHeight: 44 }} disabled={busy} onClick={() => setRevising(false)}>
                返回
              </Button>
              <Button
                variant="primary"
                style={{ minHeight: 44, flex: 1 }}
                disabled={busy}
                data-testid={`mobile-plan-revise-submit-${req.requestId}`}
                onClick={submitRevise}
              >
                退回修改
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="m-chips" style={{ padding: '0 0 6px' }}>
              <button
                type="button"
                className={`m-chip${nextMode === 'acceptEdits' ? ' active' : ''}`}
                style={{ minHeight: 30, fontSize: 12 }}
                disabled={busy}
                data-testid={`mobile-plan-mode-accept-${req.requestId}`}
                onClick={() => setNextMode('acceptEdits')}
              >
                自动编辑（推荐）
              </button>
              <button
                type="button"
                className={`m-chip${nextMode === 'default' ? ' active' : ''}`}
                style={{ minHeight: 30, fontSize: 12 }}
                disabled={busy}
                data-testid={`mobile-plan-mode-default-${req.requestId}`}
                onClick={() => setNextMode('default')}
              >
                逐步确认
              </button>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button
                variant="primary"
                style={{ minHeight: 44, flex: 1 }}
                disabled={busy}
                data-testid={`mobile-plan-approve-${req.requestId}`}
                onClick={submitApprove}
              >
                批准进入编辑模式
              </Button>
              <Button
                style={{ minHeight: 44 }}
                disabled={busy}
                data-testid={`mobile-plan-revise-${req.requestId}`}
                onClick={() => setRevising(true)}
              >
                退回修改
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/**
 * 移动端 Chat 吸底待办交互停靠区：
 * - 审批卡接入 `classifyApprovalRisk` 展示风险分级与参数摘要，所有按钮保持 ≥44dp 触控热区；
 * - 提问卡严格以 `question.key` 为键、`option.value` 为值提交 `chat.answer`，完整支持多选、选答跳过、受控 `allowOther`、选项描述与单题防误触确认。
 */
export function MobileInteractionDock(props: MobileInteractionDockProps): ReactNode {
  const [draftsByReq, setDraftsByReq] = useState<Record<string, ReqQuestionDraft>>({})

  const pendingApprovals = props.approvals.filter(item => item.status === 'pending')
  const pendingQuestions = (props.questions ?? []).filter(item => item.status === 'pending')

  if (pendingApprovals.length === 0 && pendingQuestions.length === 0) return null

  const updateDraft = (
    reqId: string,
    updater: (cur: ReqQuestionDraft) => ReqQuestionDraft,
  ): void => {
    setDraftsByReq(prev => ({
      ...prev,
      [reqId]: updater(prev[reqId] ?? EMPTY_DRAFT),
    }))
  }

  const totalCards = pendingApprovals.length + pendingQuestions.length

  return (
    <div
      className={`m-interaction-dock${totalCards === 1 ? ' is-single' : ''}`}
      data-testid="mobile-interaction-dock"
      role="region"
      aria-label="待处理审批与提问"
    >
      {pendingApprovals.map(item => {
        const req = item.request
        if (req.kind === 'plan' && req.plan !== undefined) {
          return (
            <MobilePlanApprovalCard
              key={req.requestId}
              approval={item}
              busy={props.busy}
              {...(props.loadBlob !== undefined ? { loadBlob: props.loadBlob } : {})}
              onApprove={props.onApprove}
              {...(props.onDecidePlan !== undefined ? { onDecidePlan: props.onDecidePlan } : {})}
              {...(props.onPreviewPlanText !== undefined
                ? { onPreviewPlanText: props.onPreviewPlanText }
                : {})}
            />
          )
        }
        const risk = classifyApprovalRisk({
          kind: req.kind,
          command: req.command,
          target: req.target,
          summary: req.summary,
        })
        const choices = req.choices ?? (['once', 'session', 'reject'] as const)
        return (
          <div
            key={req.requestId}
            className="m-interaction-card"
            data-testid={`mobile-approval-card-${req.requestId}`}
          >
            <div className="m-interaction-card-head m-card-row">
              <span style={{ fontWeight: 600, fontSize: 13, flex: 1, minWidth: 0 }}>
                待审批 · {req.tool || '工具执行'}
              </span>
              <span
                className={`m-risk-badge ${risk}`}
                data-testid={`mobile-approval-risk-${req.requestId}`}
              >
                {RISK_LABEL[risk]}
              </span>
            </div>
            <div className="m-interaction-card-body">
              {req.summary ? (
                <div className="muted small" style={{ marginBottom: 6, wordBreak: 'break-word' }}>
                  {req.summary}
                </div>
              ) : null}
              {req.command ? (
                <pre
                  className="m-decision-code"
                  data-testid={`mobile-approval-command-${req.requestId}`}
                >
                  {req.command}
                </pre>
              ) : req.target ? (
                <div
                  className="m-decision-code"
                  data-testid={`mobile-approval-target-${req.requestId}`}
                >
                  {req.target}
                </div>
              ) : null}
            </div>
            <div className="m-interaction-card-foot" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {choices.includes('once') ? (
                <Button
                  variant={risk === 'high' ? 'danger' : 'primary'}
                  style={{ minHeight: 44, flex: 1 }}
                  disabled={props.busy}
                  onClick={() => props.onApprove(req.requestId, 'once')}
                >
                  允许本次
                </Button>
              ) : null}
              {choices.includes('session') ? (
                <Button
                  style={{ minHeight: 44, flex: 1 }}
                  disabled={props.busy}
                  onClick={() => props.onApprove(req.requestId, 'session')}
                >
                  本会话允许
                </Button>
              ) : null}
              {choices.includes('reject') ? (
                <Button
                  style={{ minHeight: 44 }}
                  disabled={props.busy}
                  onClick={() => props.onApprove(req.requestId, 'reject')}
                >
                  拒绝
                </Button>
              ) : null}
            </div>
          </div>
        )
      })}

      {pendingQuestions.map(q => {
        const reqId = q.request.requestId
        const questions = q.request.questions
        if (questions.length === 0) return null
        const draft = draftsByReq[reqId] ?? EMPTY_DRAFT
        const safeStep = Math.min(draft.step, questions.length - 1)
        const current = questions[safeStep]!
        const chosen = draft.selected[current.key] ?? []
        const customText = draft.otherText[current.key] ?? ''
        const showOther = current.allowOther || current.options.length === 0
        const requiredLeft = questions.filter(
          item => item.required && !isQuestionAnswered(item, draft),
        ).length
        const answeredCount = questions.filter(item => isQuestionAnswered(item, draft)).length
        const canSubmit = requiredLeft === 0 && !props.busy

        const toggleOption = (value: string): void => {
          updateDraft(reqId, cur => {
            const list = cur.selected[current.key] ?? []
            if (current.multiSelect) {
              const next = list.includes(value)
                ? list.filter(v => v !== value)
                : [...list, value]
              return { ...cur, selected: { ...cur.selected, [current.key]: next } }
            }
            return {
              ...cur,
              selected: { ...cur.selected, [current.key]: [value] },
              otherText: { ...cur.otherText, [current.key]: '' },
            }
          })
        }

        const handleSubmit = (): void => {
          if (!canSubmit) return
          const answers: Record<string, string[]> = {}
          for (const item of questions) {
            const vals = collectQuestionValues(item, draft)
            if (vals.length > 0) answers[item.key] = vals
          }
          props.onAnswer(reqId, { answers })
        }

        return (
          <div
            key={reqId}
            className="m-interaction-card"
            data-testid={`mobile-question-card-${reqId}`}
          >
            {questions.length > 1 ? (
              <div className="m-interaction-card-head m-chips" style={{ paddingBottom: 4 }}>
                {questions.map((item, idx) => {
                  const done = isQuestionAnswered(item, draft)
                  return (
                    <button
                      key={item.key}
                      type="button"
                      className={`m-chip${idx === safeStep ? ' active' : ''}`}
                      data-testid={`mobile-question-step-${item.key}`}
                      style={{ minHeight: 32, fontSize: 12 }}
                      disabled={props.busy}
                      onClick={() => updateDraft(reqId, cur => ({ ...cur, step: idx }))}
                    >
                      {done ? '✓' : idx + 1} · {item.header ?? `问题 ${idx + 1}`}
                    </button>
                  )
                })}
                <span className="muted small" style={{ alignSelf: 'center', flexShrink: 0 }}>
                  已答 {answeredCount}/{questions.length}
                </span>
              </div>
            ) : null}

            <div
              className="m-interaction-card-body"
              data-testid={`mobile-question-body-${reqId}`}
            >
              <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>
                {questions.length > 1 ? `(${safeStep + 1}/${questions.length}) ` : 'Agent 提问：'}
                {current.question}
              </div>
              <div className="muted small" style={{ marginBottom: 6 }}>
                {current.multiSelect ? '可多选' : '单选'} · {current.required ? '必答' : '选答（可跳过）'}
              </div>

              {current.options.length > 0 ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 6 }}>
                  {current.options.map(opt => {
                    const isSelected = chosen.includes(opt.value)
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        className={`m-question-opt${isSelected ? ' selected' : ''}`}
                        data-testid={`mobile-question-opt-${current.key}-${opt.value}`}
                        aria-pressed={isSelected}
                        disabled={props.busy}
                        onClick={() => toggleOption(opt.value)}
                      >
                        <span style={{ flexShrink: 0, fontWeight: 700, marginTop: 1 }}>
                          {current.multiSelect
                            ? isSelected
                              ? '☑'
                              : '☐'
                            : isSelected
                              ? '●'
                              : '○'}
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, fontWeight: 500 }}>{opt.label}</div>
                          {opt.description ? (
                            <div className="m-question-opt-desc">{opt.description}</div>
                          ) : null}
                        </span>
                      </button>
                    )
                  })}
                </div>
              ) : null}

              {showOther ? (
                <input
                  aria-label={current.question}
                  data-testid={`mobile-question-other-${current.key}`}
                  type="text"
                  value={customText}
                  disabled={props.busy}
                  onChange={e => {
                    const val = e.target.value
                    updateDraft(reqId, cur => ({
                      ...cur,
                      otherText: { ...cur.otherText, [current.key]: val },
                      ...(!current.multiSelect && val.trim().length > 0
                        ? { selected: { ...cur.selected, [current.key]: [] } }
                        : {}),
                    }))
                  }}
                  placeholder={
                    current.options.length > 0 ? '或输入自定义回答…' : '请输入回答…'
                  }
                  style={{ width: '100%', minHeight: 40, padding: '0 10px', borderRadius: 8 }}
                />
              ) : null}
            </div>

            <div className="m-interaction-card-foot" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {questions.length > 1 && safeStep > 0 ? (
                <Button
                  style={{ minHeight: 44 }}
                  disabled={props.busy}
                  onClick={() =>
                    updateDraft(reqId, cur => ({ ...cur, step: Math.max(0, safeStep - 1) }))
                  }
                >
                  上一题
                </Button>
              ) : null}
              {questions.length > 1 && safeStep < questions.length - 1 ? (
                <Button
                  style={{ minHeight: 44 }}
                  disabled={props.busy}
                  onClick={() =>
                    updateDraft(reqId, cur => ({
                      ...cur,
                      step: Math.min(questions.length - 1, safeStep + 1),
                    }))
                  }
                >
                  下一题
                </Button>
              ) : null}
              <Button
                variant="primary"
                data-testid={`mobile-question-submit-${reqId}`}
                style={{ minHeight: 44, flex: 1 }}
                disabled={!canSubmit}
                onClick={handleSubmit}
              >
                {questions.length > 1 ? `提交 ${questions.length} 项回答` : '提交回答'}
              </Button>
              <Button
                data-testid={`mobile-question-cancel-${reqId}`}
                style={{ minHeight: 44 }}
                disabled={props.busy}
                onClick={() => props.onAnswer(reqId, { cancel: true })}
              >
                跳过
              </Button>
            </div>
          </div>
        )
      })}
    </div>
  )
}
