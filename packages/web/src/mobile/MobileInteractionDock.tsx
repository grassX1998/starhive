import { useState, type ReactNode } from 'react'

import type { ChatApprovalState, ChatQuestionState } from '../state/chat/types'
import { Button } from '../ui'

export interface MobileInteractionDockProps {
  approvals: readonly ChatApprovalState[]
  questions?: readonly ChatQuestionState[]
  busy: boolean
  onApprove: (requestId: string, decision: 'once' | 'session' | 'reject') => void
  onAnswer: (
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ) => void
}

/**
 * 移动端 Chat 吸底待办交互停靠区：
 * - 固定停靠在底部输入框正上方，所有按钮满足 ≥ 44dp 触控热区；
 * - 完整支持多问题提问（逐题点选预设选项或自由文本输入后一并提交）。
 */
export function MobileInteractionDock(props: MobileInteractionDockProps): ReactNode {
  const [selectedByReq, setSelectedByReq] = useState<Record<string, Record<string, string>>>({})

  const pendingApprovals = props.approvals.filter(item => item.status === 'pending')
  const pendingQuestions = (props.questions ?? []).filter(item => item.status === 'pending')

  if (pendingApprovals.length === 0 && pendingQuestions.length === 0) return null

  const setAnswerVal = (reqId: string, questionText: string, value: string): void => {
    setSelectedByReq(prev => ({
      ...prev,
      [reqId]: { ...(prev[reqId] ?? {}), [questionText]: value },
    }))
  }

  return (
    <div
      className="m-interaction-dock"
      data-testid="mobile-interaction-dock"
      role="region"
      aria-label="待处理审批与提问"
    >
      {pendingApprovals.map(item => (
        <div key={item.request.requestId} style={{ marginBottom: 10 }}>
          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
            待审批 · {item.request.tool || '工具执行'}
          </div>
          {item.request.summary ? (
            <div className="muted small" style={{ marginBottom: 8, wordBreak: 'break-word' }}>
              {item.request.summary}
            </div>
          ) : null}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button
              variant="primary"
              style={{ minHeight: 44, flex: 1 }}
              disabled={props.busy}
              onClick={() => props.onApprove(item.request.requestId, 'once')}
            >
              允许本次
            </Button>
            <Button
              style={{ minHeight: 44, flex: 1 }}
              disabled={props.busy}
              onClick={() => props.onApprove(item.request.requestId, 'session')}
            >
              本会话允许
            </Button>
            <Button
              style={{ minHeight: 44 }}
              disabled={props.busy}
              onClick={() => props.onApprove(item.request.requestId, 'reject')}
            >
              拒绝
            </Button>
          </div>
        </div>
      ))}

      {pendingQuestions.map(q => {
        const reqId = q.request.requestId
        const currentMap = selectedByReq[reqId] ?? {}
        const canSubmit = q.request.questions.every(
          item => (currentMap[item.question] ?? '').trim().length > 0,
        )
        return (
          <div key={reqId} style={{ marginBottom: 10 }}>
            {q.request.questions.map((item, idx) => {
              const chosen = currentMap[item.question] ?? ''
              return (
                <div key={idx} style={{ marginBottom: 8 }}>
                  <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 4 }}>
                    {q.request.questions.length > 1 ? `(${idx + 1}/${q.request.questions.length}) ` : 'Agent 提问：'}
                    {item.question}
                  </div>
                  {item.options.length > 0 ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
                      {item.options.map(opt => (
                        <Button
                          key={opt.label}
                          variant={chosen === opt.label ? 'primary' : 'default'}
                          style={{ minHeight: 44 }}
                          disabled={props.busy}
                          onClick={() => {
                            if (q.request.questions.length === 1) {
                              props.onAnswer(reqId, { answers: { [item.question]: [opt.label] } })
                            } else {
                              setAnswerVal(reqId, item.question, opt.label)
                            }
                          }}
                        >
                          {opt.label}
                        </Button>
                      ))}
                    </div>
                  ) : null}
                  <input
                    aria-label={item.question}
                    type="text"
                    value={chosen}
                    onChange={e => setAnswerVal(reqId, item.question, e.target.value)}
                    placeholder="或输入自定义回答…"
                    style={{ width: '100%', minHeight: 38, padding: '0 10px', borderRadius: 8 }}
                  />
                </div>
              )
            })}
            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                variant="primary"
                style={{ minHeight: 44, flex: 1 }}
                disabled={props.busy || !canSubmit}
                onClick={() => {
                  const answers: Record<string, string[]> = {}
                  for (const item of q.request.questions) {
                    answers[item.question] = [(currentMap[item.question] ?? '').trim()]
                  }
                  props.onAnswer(reqId, { answers })
                }}
              >
                提交回答
              </Button>
              <Button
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
