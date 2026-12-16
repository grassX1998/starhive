import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatApprovalState } from '../../state/chatStore'
import type { PlanDecision } from '../chat/PlanCard'

export interface AgentInspectorPendingPlanProps {
  pendingPlan: ChatApprovalState
  submittingPlan?: string | null
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
}

/** 右侧 Plan 面板的待审阅计划原地批准/退回卡片。 */
export function AgentInspectorPendingPlan({
  pendingPlan,
  submittingPlan,
  onDecidePlan,
}: AgentInspectorPendingPlanProps): ReactNode {
  const [revisingPlanId, setRevisingPlanId] = useState<string | null>(null)
  const [reviseNote, setReviseNote] = useState('')
  const requestId = pendingPlan.request.requestId
  const submitting = submittingPlan === requestId

  return (
    <div className="ai-plan-wait" data-testid="inspector-pending-plan">
      <div className="ai-plan-wait-head">
        <Icon name="alert" />
        <span>
          {onDecidePlan !== undefined
            ? '存在待审阅的计划提案，可直接批准或退回修改'
            : '存在待审阅的计划提案，请在对话中确认'}
        </span>
      </div>
      {onDecidePlan !== undefined ? (
        revisingPlanId === requestId ? (
          <div className="ai-plan-revise">
            <textarea
              rows={2}
              value={reviseNote}
              placeholder={CHAT_UI.planRevisePlaceholder}
              data-testid="inspector-plan-revise-input"
              disabled={submitting}
              onChange={event => setReviseNote(event.target.value)}
            />
            <div className="ai-plan-wait-acts">
              <button
                type="button"
                className="btn sm"
                disabled={submitting}
                onClick={() => {
                  setRevisingPlanId(null)
                  setReviseNote('')
                }}
              >
                {CHAT_UI.proposalCancel}
              </button>
              <button
                type="button"
                className="btn sm pri"
                data-testid="inspector-plan-revise-submit"
                disabled={submitting}
                onClick={() => {
                  const trimmed = reviseNote.trim()
                  onDecidePlan(requestId, {
                    decision: 'reject',
                    ...(trimmed !== '' ? { message: trimmed } : {}),
                  })
                  setRevisingPlanId(null)
                  setReviseNote('')
                }}
              >
                {CHAT_UI.planReviseSend}
              </button>
            </div>
          </div>
        ) : (
          <div className="ai-plan-wait-acts">
            <button
              type="button"
              className="btn sm pri"
              data-testid="inspector-plan-approve"
              disabled={submitting}
              onClick={() =>
                onDecidePlan(requestId, {
                  decision: 'once',
                  nextMode: 'acceptEdits',
                })
              }
            >
              <Icon name="check" />
              {submitting ? CHAT_UI.approvalSubmitting : CHAT_UI.planApprove}
            </button>
            <button
              type="button"
              className="btn sm"
              data-testid="inspector-plan-reject"
              disabled={submitting}
              onClick={() => {
                setRevisingPlanId(requestId)
                setReviseNote('')
              }}
            >
              {CHAT_UI.planRevise}
            </button>
          </div>
        )
      ) : null}
    </div>
  )
}
