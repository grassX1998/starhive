import type { ChatSummary } from '@starhive/protocol'

import type { ParentSubtaskRollup } from '../../state/subtaskGraph'

export type CompositeQueueBucket = 'attention' | 'review' | 'finished' | 'running' | 'idle' | 'offline'
export type CompositeAttentionKind =
  | 'waiting'
  | 'mission_attention'
  | 'subtask_attention'
  | 'ci_failed'
  | 'pr_closed_unmerged'
  | 'recycle_stalled'

export interface InboxChatApprovalPreview {
  requestId: string
  kind: 'approval' | 'question'
  summary: string
  tool?: string
  command?: string
  target?: string
}

export function formatChatApprovalSummary(preview: InboxChatApprovalPreview): string {
  const detail = preview.command?.trim() || preview.target?.trim() || preview.summary.trim()
  if (preview.tool && !detail.startsWith(preview.tool)) {
    return `${preview.tool}: ${detail}`
  }
  return detail
}

export function waitingKindLabel(kind?: 'approval' | 'question'): string {
  return kind === 'question' ? '待回答' : '待审批'
}

export function waitingBannerLabel(kind: 'approval' | 'question' | undefined, count: number): string {
  return kind === 'question' ? `等待回答 (${count})` : `等待审批 (${count})`
}

export interface AttentionChatTarget {
  chatId: string
  chat: ChatSummary
  preferredFace?: 'plan' | 'mission'
}

export interface SidebarPlanMissionIndex {
  /** missionChatId -> active owner Plan ChatSummary */
  ownerPlanByMissionId: ReadonlyMap<string, ChatSummary>
  /** planChatId -> active managed Mission ChatSummary */
  managedMissionByPlanId: ReadonlyMap<string, ChatSummary>
}

/**
 * 扫描活跃项目会话，构建 Plan Task ↔ Mission 双向绑定索引（仅配对双方均未归档的活跃条目）。
 */
export function resolveCompositeApprovalChatId(item: {
  chat: Pick<ChatSummary, 'chatId' | 'pendingApprovals'>
  boundMission?: Pick<ChatSummary, 'chatId' | 'pendingApprovals'>
}): string | undefined {
  if (item.chat.pendingApprovals > 0) return item.chat.chatId
  if (item.boundMission !== undefined && item.boundMission.pendingApprovals > 0) {
    return item.boundMission.chatId
  }
  return undefined
}

/**
 * 统一解析注意力条目对应的目标会话与默认视图面（Plan / Mission），供五端入口共享：
 * - `waiting`：优先落到真正待审批的 chat（Plan 或 boundMission）；
 * - `mission_attention`：落到 boundMission；
 * - 其余（含 `plan_approval`）：落到主 chat（Plan）。
 */
export function resolveAttentionChatTarget(item: {
  chat: ChatSummary
  boundMission?: ChatSummary
  attentionKind?: CompositeAttentionKind
}): AttentionChatTarget {
  if (item.attentionKind === 'waiting') {
    const approvalChatId = resolveCompositeApprovalChatId(item)
    if (
      approvalChatId !== undefined &&
      item.boundMission !== undefined &&
      approvalChatId === item.boundMission.chatId
    ) {
      return { chatId: item.boundMission.chatId, chat: item.boundMission, preferredFace: 'mission' }
    }
    return { chatId: item.chat.chatId, chat: item.chat, preferredFace: 'plan' }
  }
  if (item.attentionKind === 'mission_attention' && item.boundMission !== undefined) {
    return { chatId: item.boundMission.chatId, chat: item.boundMission, preferredFace: 'mission' }
  }
  return { chatId: item.chat.chatId, chat: item.chat, preferredFace: 'plan' }
}

export function indexActivePlanMissionPairs(
  projectChats: Record<string, ChatSummary[]>,
): SidebarPlanMissionIndex {
  const activeById = new Map<string, ChatSummary>()
  for (const list of Object.values(projectChats)) {
    for (const chat of list) {
      if (chat.archived !== true) activeById.set(chat.chatId, chat)
    }
  }
  const ownerPlanByMissionId = new Map<string, ChatSummary>()
  const managedMissionByPlanId = new Map<string, ChatSummary>()
  for (const chat of activeById.values()) {
    const missionId = chat.managedMissionId
    if (missionId === undefined || missionId === chat.chatId) continue
    const mission = activeById.get(missionId)
    if (mission === undefined) continue
    ownerPlanByMissionId.set(missionId, chat)
    managedMissionByPlanId.set(chat.chatId, mission)
  }
  return { ownerPlanByMissionId, managedMissionByPlanId }
}

/**
 * 合并 Plan Task 与其托管 Mission 的侧栏分区分类结果：
 * - Plan 或 Mission 有真实待审批（`pendingApprovals > 0`）→ `attention`（`waiting`）
 * - Mission `paused` / `waiting_decision` / `failedStages > 0` → `attention`（`mission_attention`）
 * - Mission `running` / `waiting_trigger` / `planning`（伴随 Plan 运行中）或 Plan 运行中 → `running`
 * - Mission `completed` → `finished`（标记 `completedMission: true`）
 */
export function classifyPlanMissionComposite(params: {
  planChat: ChatSummary
  missionChat: ChatSummary
  offline: boolean
  unreadCandidate: boolean
  rollup?: ParentSubtaskRollup
}): {
  bucket: CompositeQueueBucket
  subRank: number
  attentionKind?: CompositeAttentionKind
  merged: boolean
  completedMission: boolean
  unread: boolean
} {
  const { planChat, missionChat, offline, unreadCandidate, rollup } = params
  const mp = missionChat.missionProgress
  const completedMission = mp?.phase === 'completed'
  if (offline) {
    return { bucket: 'offline', subRank: 0, merged: false, completedMission, unread: false }
  }
  if (planChat.pendingApprovals > 0 || missionChat.pendingApprovals > 0) {
    return { bucket: 'attention', subRank: 0, attentionKind: 'waiting', merged: false, completedMission, unread: false }
  }
  if (
    mp !== undefined &&
    (mp.phase === 'paused' ||
      mp.phase === 'waiting_decision' ||
      (mp.failedStages ?? 0) > 0)
  ) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'mission_attention', merged: false, completedMission, unread: false }
  }
  if (rollup !== undefined && rollup.attention > 0) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'subtask_attention', merged: false, completedMission, unread: false }
  }
  const activeRun =
    planChat.turnState === 'running' ||
    (planChat.runningSubagents ?? 0) > 0 ||
    (planChat.runningBgTasks ?? 0) > 0 ||
    (mp !== undefined &&
      (mp.phase === 'running' || mp.phase === 'waiting_trigger' || (mp.runningStages ?? 0) > 0)) ||
    (rollup !== undefined && rollup.running > 0)
  if (activeRun) {
    return { bucket: 'running', subRank: 0, merged: false, completedMission, unread: false }
  }
  return {
    bucket: completedMission ? 'finished' : 'idle',
    subRank: completedMission ? 0 : unreadCandidate ? 3 : 4,
    merged: false,
    completedMission,
    unread: unreadCandidate,
  }
}
