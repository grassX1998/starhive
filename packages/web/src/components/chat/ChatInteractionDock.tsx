import type {
  ChatApprovalDecision,
  ChatCatalogFeature,
  ChatEngine,
  ChatTodoState,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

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
import { PlanCard, type PlanDecision } from './PlanCard'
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
  onDecide,
  onOpenDiff,
}: ChatInteractionDockProps): ReactNode {
  if (!visible) return null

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
      {question !== undefined ? (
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
      {proposal !== undefined ? (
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
      {expiredProposal !== undefined && proposal === undefined ? (
        <div className="cdock">
          <div className="capprove expired" role="status" aria-live="polite">
            <Icon name="warn" />
            <span className="grow">{CHAT_UI.proposalExpiredHint}</span>
            <span className="badge">{CHAT_UI.approvalExpired}</span>
          </div>
        </div>
      ) : null}
      {plan !== undefined ? (
        <div className="cdock">
          <PlanCard
            request={plan.request}
            disabled={offline || !synced}
            submitting={submittingPlan === plan.request.requestId}
            {...(loadBlob === undefined ? {} : { loadBlob })}
            onDecide={decision => onDecidePlan?.(plan.request.requestId, decision)}
          />
        </div>
      ) : null}
      {expiredPlan !== undefined && plan === undefined ? (
        <div className="cdock">
          <div className="capprove expired" role="status" aria-live="polite">
            <Icon name="warn" />
            <span className="grow">{CHAT_UI.planExpiredHint}</span>
            <span className="badge">{CHAT_UI.approvalExpired}</span>
          </div>
        </div>
      ) : null}
      <ApprovalBar
        approvals={pendingApprovals}
        expired={expiredApproval}
        disabled={offline || !synced}
        reconnected={reconnected && synced}
        submittingRequestId={submittingApproval}
        onDecide={onDecide}
      />
    </>
  )
}
