import { CHAT_UI } from '../../copy'
import type { ChatApprovalState, ChatQuestionState, ChatState } from './types'

/** 待确认请求（按收到顺序）；审批条只展示这些。 */
export function pendingApprovals(state: ChatState): ChatApprovalState[] {
  return state.approvals.filter(entry => entry.status === 'pending')
}

/** 最近一条审批的失效提示（只在它仍是最后一条时显示，避免旧提示常驻）。 */
export function recentlyExpiredApproval(state: ChatState): ChatApprovalState | undefined {
  const entry = state.approvals[state.approvals.length - 1]
  return entry !== undefined && entry.status === 'expired' ? entry : undefined
}

/** 待回答的问题请求（按收到顺序）。 */
export function pendingQuestions(state: ChatState): ChatQuestionState[] {
  return (state.questions ?? []).filter(entry => entry.status === 'pending')
}

/** 待审阅的单次提案（approval_req.kind === 'edit'）。 */
export function pendingProposals(state: ChatState): ChatApprovalState[] {
  return pendingApprovals(state).filter(entry => entry.request.kind === 'edit')
}

/** 最近一条已失效的提案：底稿变化时提示「文件已变化」。 */
export function recentlyExpiredProposal(state: ChatState): ChatApprovalState | undefined {
  const entry = recentlyExpiredApproval(state)
  return entry !== undefined && entry.request.kind === 'edit' ? entry : undefined
}

/** 待审阅的计划请求（approval_req.kind === 'plan'）。 */
export function pendingPlans(state: ChatState): ChatApprovalState[] {
  return pendingApprovals(state).filter(entry => entry.request.kind === 'plan')
}

/** 最近一条已失效的计划审阅。 */
export function recentlyExpiredPlan(state: ChatState): ChatApprovalState | undefined {
  const entry = recentlyExpiredApproval(state)
  return entry !== undefined && entry.request.kind === 'plan' ? entry : undefined
}

/** 对话标题：优先摘要标题，其次首条用户消息，最后回退到「新对话」。 */
export function chatTitle(state: Pick<ChatState, 'items' | 'summary'>): string {
  const titled = state.summary?.title
  if (titled !== undefined && titled !== '') return titled
  const firstUser = state.items.find(item => item.kind === 'user')
  if (firstUser !== undefined && firstUser.kind === 'user') {
    const line = firstUser.text.split('\n')[0]?.trim() ?? ''
    if (line !== '') return line.length > 32 ? `${line.slice(0, 32)}…` : line
  }
  return CHAT_UI.untitled
}
