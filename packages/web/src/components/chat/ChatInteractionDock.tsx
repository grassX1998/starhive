import type {
  ChatApprovalDecision,
  ChatCatalogFeature,
  ChatEngine,
  ChatTodoState,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import type {
  ChatApprovalState,
  ChatItem,
  ChatQuestionState,
  ChatToolItem,
} from '../../state/chatStore'
import { ApprovalBar } from './ApprovalBar'
import { BackgroundTasksBar } from './BackgroundTasksBar'
import { PlanCard, type PlanCardDualTrack, type PlanDecision } from './PlanCard'
import { ProposalCard, type ProposalDecision } from './ProposalCard'
import { QuestionCard } from './QuestionCard'
import { TodoBar } from './TodoBar'
import type { BlobLoader } from './ToolBlobOutput'

export interface ChatInteractionDockProps {
  visible: boolean
  engine: ChatEngine
  v3: boolean
  offline: boolean
  synced: boolean
  reconnected: boolean
  features: ReadonlySet<ChatCatalogFeature>
  bgTasks: readonly ChatToolItem[]
  allItems?: readonly ChatItem[]
  expectedRunningSubagents?: number
  todo?: ChatTodoState
  question?: ChatQuestionState
  proposal?: ChatApprovalState
  expiredProposal?: ChatApprovalState
  plan?: ChatApprovalState
  expiredPlan?: ChatApprovalState
  pendingApprovals: ChatApprovalState[]
  expiredApproval?: ChatApprovalState
  submittingApproval: string | null
  submittingQuestion?: string | null
  submittingProposal?: string | null
  submittingPlan?: string | null
  loadBlob?: BlobLoader
  canStopTask?: boolean
  stoppingToolIds?: ReadonlySet<string>
  onOpenChildSession?: (childRef: string, summary: string) => void
  onFocusTool: (toolId: string) => void
  onStopTask?: (toolId: string, childRef?: string) => void
  onAnswer?: (requestId: string, answers: Record<string, string[]>) => void
  onCancelQuestion?: (requestId: string) => void
  onDecideProposal?: (requestId: string, decision: ProposalDecision) => void
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
  planDualTrack?: PlanCardDualTrack
  onDecide: (requestId: string, decision: ChatApprovalDecision) => void
  onOpenDiff: (path: string) => void
}

/** 对话输入区上方的交互停靠区（后台任务、待办、问答、提案、计划与审批条）。 */
export function ChatInteractionDock({
  visible,
  engine,
  v3,
  offline,
  synced,
  reconnected,
  features,
  bgTasks,
  allItems,
  expectedRunningSubagents = 0,
  todo,
  question,
  proposal,
  expiredProposal,
  plan,
  expiredPlan,
  pendingApprovals,
  expiredApproval,
  submittingApproval,
  submittingQuestion,
  submittingProposal,
  submittingPlan,
  loadBlob,
  canStopTask = false,
  stoppingToolIds,
  onOpenChildSession,
  onFocusTool,
  onStopTask,
  onAnswer,
  onCancelQuestion,
  onDecideProposal,
  onDecidePlan,
  planDualTrack,
  onDecide,
  onOpenDiff,
}: ChatInteractionDockProps): ReactNode {
  const [selectedSlot, setSelectedSlot] = useState<'question' | 'plan' | 'proposal' | 'approval' | null>(null)

  if (!visible) return null

  type FocusSlot = {
    kind: 'question' | 'plan' | 'proposal' | 'approval'
    label: string
  }
  const activeSlots: FocusSlot[] = []
  if (question !== undefined) activeSlots.push({ kind: 'question', label: '待回答提问' })
  if (plan !== undefined) activeSlots.push({ kind: 'plan', label: '计划审阅' })
  if (proposal !== undefined) activeSlots.push({ kind: 'proposal', label: '变更提案' })
  if (pendingApprovals.length > 0) {
    activeSlots.push({
      kind: 'approval',
      label: pendingApprovals.length > 1 ? `操作审批 (${pendingApprovals.length})` : '操作审批',
    })
  }

  const activeIndex =
    selectedSlot !== null ? activeSlots.findIndex(slot => slot.kind === selectedSlot) : -1
  const resolvedIndex = activeIndex >= 0 ? activeIndex : 0
  const focusedSlot = activeSlots[resolvedIndex]

  return (
    <>
      {bgTasks.length > 0 || expectedRunningSubagents > 0 ? (
        <BackgroundTasksBar
          tasks={bgTasks}
          {...(allItems === undefined ? {} : { allItems })}
          expectedRunningSubagents={expectedRunningSubagents}
          v3={v3}
          canStopTask={canStopTask && !offline && synced}
          {...(stoppingToolIds === undefined ? {} : { stoppingToolIds })}
          {...(onOpenChildSession === undefined ? {} : { onOpenChildSession })}
          onFocusTool={onFocusTool}
          {...(onStopTask === undefined ? {} : { onStopTask })}
        />
      ) : null}
      {features.has('todo') && todo !== undefined ? <TodoBar todo={todo} /> : null}
      {activeSlots.length > 1 ? (
        <div className="cdock">
          <div
            className="cdock-stack-bar"
            role="tablist"
            aria-label="待处理决策卡片切换"
            data-testid="interaction-dock-stack-bar"
          >
            <span className="cdock-stack-count">
              待决策 {resolvedIndex + 1}/{activeSlots.length}
            </span>
            <div className="cdock-stack-tabs">
              {activeSlots.map(slot => {
                const selected = focusedSlot?.kind === slot.kind
                return (
                  <button
                    key={slot.kind}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`cdock-stack-tab${selected ? ' on' : ''}`}
                    data-testid={`interaction-dock-tab-${slot.kind}`}
                    onClick={() => setSelectedSlot(slot.kind)}
                  >
                    {slot.label}
                  </button>
                )
              })}
            </div>
          </div>
        </div>
      ) : null}
      {focusedSlot?.kind === 'question' && question !== undefined ? (
        <div className="cdock">
          <QuestionCard
            key={question.request.requestId}
            request={question.request}
            engineLabel={KIND_LABEL[engine]}
            disabled={offline || !synced}
            submitting={submittingQuestion === question.request.requestId}
            onAnswer={answers => onAnswer?.(question.request.requestId, answers)}
            onCancel={() => onCancelQuestion?.(question.request.requestId)}
          />
        </div>
      ) : null}
      {focusedSlot?.kind === 'plan' && plan !== undefined ? (
        <div className="cdock">
          <PlanCard
            request={plan.request}
            disabled={offline || !synced}
            submitting={submittingPlan === plan.request.requestId}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            {...(planDualTrack === undefined ? {} : { dualTrack: planDualTrack })}
            onDecide={decision => onDecidePlan?.(plan.request.requestId, decision)}
          />
        </div>
      ) : null}
      {focusedSlot?.kind === 'proposal' && proposal !== undefined ? (
        <div className="cdock">
          <ProposalCard
            request={proposal.request}
            engineLabel={KIND_LABEL[engine]}
            features={features}
            disabled={offline || !synced}
            submitting={submittingProposal === proposal.request.requestId}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            onDecide={decision => onDecideProposal?.(proposal.request.requestId, decision)}
            onOpenDiff={onOpenDiff}
          />
        </div>
      ) : null}
      {focusedSlot?.kind === 'approval' ? (
        <ApprovalBar
          approvals={pendingApprovals}
          disabled={offline || !synced}
          reconnected={reconnected && synced}
          submittingRequestId={submittingApproval}
          onDecide={onDecide}
        />
      ) : null}
      {focusedSlot === undefined ? (
        expiredProposal !== undefined ? (
          <div className="cdock">
            <div className="capprove expired" role="status" aria-live="polite">
              <Icon name="warn" />
              <span className="grow">{CHAT_UI.proposalExpiredHint}</span>
              <span className="badge">{CHAT_UI.approvalExpired}</span>
            </div>
          </div>
        ) : expiredPlan !== undefined ? (
          <div className="cdock">
            <div className="capprove expired" role="status" aria-live="polite">
              <Icon name="warn" />
              <span className="grow">{CHAT_UI.planExpiredHint}</span>
              <span className="badge">{CHAT_UI.approvalExpired}</span>
            </div>
          </div>
        ) : expiredApproval !== undefined ? (
          <ApprovalBar
            approvals={[]}
            expired={expiredApproval}
            disabled={offline || !synced}
            reconnected={reconnected && synced}
            submittingRequestId={submittingApproval}
            onDecide={onDecide}
          />
        ) : null
      ) : null}
    </>
  )
}
