import {
  foldPlanMissionTasks,
  scopedTaskKey,
  type ChatSummary,
} from '@starhive/protocol'

import { parseProjectKey } from '../../state/projects'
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
  kind: 'approval' | 'question' | 'promotion'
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

export function waitingKindLabel(kind?: 'approval' | 'question' | 'promotion'): string {
  if (kind === 'question') return '待回答'
  if (kind === 'promotion') return '待晋升'
  return '待审批'
}

export function waitingBannerLabel(
  kind: 'approval' | 'question' | 'promotion' | undefined,
  count: number,
): string {
  if (kind === 'question') return `等待回答 (${count})`
  if (kind === 'promotion') return `等待晋升 (${count})`
  return `等待审批 (${count})`
}

export interface AttentionChatTarget {
  chatId: string
  chat: ChatSummary
  preferredFace?: 'plan' | 'mission'
}

export interface SidebarPlanMissionIndex {
  /** missionChatId（及跨设备复合键）-> active owner Plan ChatSummary */
  ownerPlanByMissionId: ReadonlyMap<string, ChatSummary>
  /** planChatId（及跨设备复合键）-> active managed Mission ChatSummary */
  managedMissionByPlanId: ReadonlyMap<string, ChatSummary>
  /** 已被收拢到活跃 Mission 下的阶段子任务标识集合（含跨设备复合键）。 */
  foldedChildIds: ReadonlySet<string>
}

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

/**
 * 复用 `@starhive/protocol` 唯一折叠器 `foldPlanMissionTasks` 构建跨项目、跨设备的
 * Plan Task ↔ Mission 双向绑定与阶段子任务索引（支持 `managedMissionId` 与 `ownerPlanChatId` 双向配对）。
 */
export function indexActivePlanMissionPairs(
  projectChats: Record<string, ChatSummary[]>,
  deviceChats?: Record<string, ChatSummary[]>,
): SidebarPlanMissionIndex {
  const pool: ChatSummary[] = []
  const deviceByRef = new WeakMap<ChatSummary, string>()
  const seen = new Set<string>()
  const add = (list: readonly ChatSummary[], deviceId?: string): void => {
    for (const chat of list) {
      if (chat.archived === true) continue
      const key = scopedTaskKey(deviceId, chat.chatId)
      if (seen.has(key)) continue
      seen.add(key)
      if (deviceId !== undefined) deviceByRef.set(chat, deviceId)
      pool.push(chat)
    }
  }
  for (const [pKey, list] of Object.entries(projectChats)) {
    add(list, parseProjectKey(pKey)?.deviceId)
  }
  if (deviceChats !== undefined) {
    for (const [devId, list] of Object.entries(deviceChats)) {
      add(list, devId)
    }
  }
  const folded = foldPlanMissionTasks(pool, {
    skipArchived: true,
    getDeviceId: chat => deviceByRef.get(chat),
  })
  return {
    ownerPlanByMissionId: folded.boundPlanByMissionId,
    managedMissionByPlanId: folded.boundMissionByPlanId,
    foldedChildIds: folded.foldedChildIds,
  }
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
