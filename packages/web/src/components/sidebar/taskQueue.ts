import {
  isMissionTaskLike,
  isSubtaskSummary,
  scopedTaskKey,
  type ChatSummary,
  type DeviceSummary,
  type TaskFindingSeverity,
} from '@starhive/protocol'

import { basename } from '../../copy'
import { parseProjectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import { readChatSeenSeqRecord } from '../chat/chatCache'
import {
  indexSidebarTaskRelations,
  resolveMissionStageChildren,
  resolveSubtasksForParent,
  type ParentSubtaskRollup,
} from '../../state/subtaskGraph'
import {
  classifyPlanMissionComposite, indexActivePlanMissionPairs, resolveCompositeApprovalChatId,
} from './planMissionComposite'
export {
  formatChatApprovalSummary, resolveAttentionChatTarget, waitingBannerLabel, waitingKindLabel,
  type AttentionChatTarget, type InboxChatApprovalPreview,
} from './planMissionComposite'
import type { TaskQueueScope } from './taskQueueStorage'

export {
  DEFAULT_ATTENTION_INBOX_RATIO, MAX_ATTENTION_INBOX_RATIO, MIN_ATTENTION_INBOX_RATIO,
  SIDEBAR_ATTENTION_COLLAPSED_KEY, SIDEBAR_ATTENTION_RATIO_KEY, SIDEBAR_TAB_KEY,
  SIDEBAR_TASK_SCOPE_KEY, SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY,
  clampAttentionInboxRatio, readAttentionInboxCollapsed, readAttentionInboxRatio,
  readSidebarTab, readSidebarTaskScope, readSidebarTaskSubtasksExpanded,
  writeAttentionInboxCollapsed, writeAttentionInboxRatio, writeSidebarTab,
  writeSidebarTaskScope, writeSidebarTaskSubtasksExpanded,
  type SidebarTab, type TaskQueueScope,
} from './taskQueueStorage'

export type TaskQueueBucket = 'attention' | 'review' | 'finished' | 'running' | 'idle' | 'offline'
export type TaskAttentionKind = 'waiting' | 'mission_attention' | 'subtask_attention' | 'ci_failed' | 'pr_closed_unmerged' | 'recycle_stalled'
export const resolveApprovalChatId = resolveCompositeApprovalChatId

export interface TaskQueueItem {
  hotkeyId: string
  projectKey: string
  projectName: string
  projectPath: string
  duplicateProject: boolean
  device: DeviceSummary
  offline: boolean
  chat: ChatSummary
  bucket: TaskQueueBucket
  attentionKind?: TaskAttentionKind
  merged: boolean
  /** 纯基于 `missionProgress.phase === 'completed'` 派生的已完成待验收 Mission 标记。 */
  completedMission?: boolean
  /** 后台已完成且包含高于本地已读游标的新输出（点开即消除）。 */
  unread: boolean
  /** 普通主目录会话因待处理提问/审批而临时浮入「待处理」分区。 */
  promotedSession: boolean
  /** 若当前父 Task 存在跨项目 Subtask，聚合其运行与待处理计数。 */
  subtaskRollup?: ParentSubtaskRollup
  /** 方案 1 复合条目：当 Plan Task 绑定活跃 Mission 时，合并后的 Mission 摘要。 */
  boundMission?: ChatSummary
}

export interface TaskQueueSection {
  bucket: TaskQueueBucket
  label: string
  items: TaskQueueItem[]
}

export interface InboxJoinRequestItem {
  requestId: string
  deviceId: string
  hostname: string
  os: string
  arch: string
  deviceKind?: 'node' | 'client'
  sasCode: string
  createdAt: number
}

export interface InboxPendingDecisionRef {
  deviceId?: string
  chatId: string
  requestId?: string
}

export interface InboxHostAttentionItem {
  id: string
  sourceKind: 'host' | 'bot'
  targetId: string
  /** 承载该 Host/Bot 的宿主设备 ID（sourceKind === 'host' 时等同 targetId，bot 时为 bot.hostDeviceId）。 */
  hostDeviceId?: string
  label: string
  pendingDecisionsCount: number
  /** 可选：待拍板决策坐标列表，用于按 (deviceId, chatId, requestId) 精确去重。 */
  pendingDecisions?: readonly InboxPendingDecisionRef[]
  unconfirmedTasksCount: number
  updatedAtMs: number
  projectKey?: string
  coveredChatKeys?: readonly string[]
  clusterScope?: boolean
}

export type UnifiedAttentionItem =
  | {
      kind: 'chat'
      id: string
      priority: number
      updatedAtMs: number
      item: TaskQueueItem
    }
  | {
      kind: 'host_attention'
      id: string
      priority: number
      updatedAtMs: number
      attention: InboxHostAttentionItem
    }
  | {
      kind: 'join_request'
      id: string
      priority: number
      updatedAtMs: number
      request: InboxJoinRequestItem
    }
  | {
      kind: 'plan_approval'
      id: string
      priority: number
      updatedAtMs: number
      item: TaskQueueItem
      severity: TaskFindingSeverity
    }

/** 判断 CI 失败是否处于自动修复阶段（fixing_ci），自动修复期间降级静默不计入红点与桌面通知。 */
export function isAutoFixingCi(chat: ChatSummary): boolean {
  return chat.remoteStatus?.delivery?.phase === 'fixing_ci'
}

/**
 * 判断统一待处理条目是否计入红点、标题计数与 Dock 角标（4A 策略）：
 * 仅阻塞审批/提问、高危/紧急巡检方案（critical / high `plan_approval`）、入域 SAS 核验与非自动修复中的 CI 失败计入；
 * medium/low `plan_approval`、fixing_ci 与无待拍板决策的 Host 提醒降级静默。
 */
export function isBadgeAttentionItem(entry: UnifiedAttentionItem): boolean {
  if (entry.kind === 'plan_approval') {
    return entry.severity === 'critical' || entry.severity === 'high'
  }
  if (entry.kind === 'host_attention') {
    return entry.attention.pendingDecisionsCount > 0
  }
  if (entry.kind === 'chat') {
    if (entry.item.attentionKind === 'ci_failed' && isAutoFixingCi(entry.item.chat)) {
      return false
    }
    return true
  }
  return true
}

export function countBadgeAttentionItems(items: readonly UnifiedAttentionItem[]): number {
  let count = 0
  for (const item of items) {
    if (isBadgeAttentionItem(item)) count += 1
  }
  return count
}

export interface TaskQueueResult {
  items: TaskQueueItem[]
  sections: TaskQueueSection[]
  /** 统一待处理收件箱条目：聚合 Chat 审批/CI 失败、入域 SAS 审批与巡检 Plan Task（plan_approval）并按优先级排序。 */
  unifiedAttention: UnifiedAttentionItem[]
  attentionCount: number
  unreadCount: number
  totalCount: number
  hasAnyTask: boolean
  hasAnySession: boolean
}

export const TASK_QUEUE_BUCKET_LABELS: Record<TaskQueueBucket, string> = {
  attention: '待处理', review: '待确认 / 方案待拍板', finished: '已完成未归档',
  running: '运行中', idle: '进行中 / 空闲', offline: '离线',
}

const BUCKET_RANK: Record<TaskQueueBucket, number> = {
  attention: 0, review: 1, finished: 2, running: 3, idle: 4, offline: 5,
}

export function hotkeyIdForChat(projectKey: string, chatId: string): string {
  return `chat:${projectKey}\u0000${chatId}`
}

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 将 Chat 待处理、工作区入域 SAS 审批与巡检 Plan Task（plan_approval）合并为统一待处理收件箱并按优先级排序：
 * 0. Chat 审批/提问（waiting）
 * 1. 工作区入域 SAS 审批（join_request）
 * 2. 高危/紧急巡检方案待审（critical / high `plan_approval`）
 * 3. 子任务待处理（subtask_attention）
 * 4. CI 失败（ci_failed）
 * 5. 中/低风险巡检方案待审（medium / low `plan_approval`）
 * 同优先级按更新时间倒序，ID 字典序兜底。
 */
export function selectUnifiedAttentionItems(options: {
  chatItems: readonly TaskQueueItem[]
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
}): UnifiedAttentionItem[] {
  const entries: UnifiedAttentionItem[] = []
  const seenChatCoords = new Set<string>()
  const coveredChatCoords = new Set<string>()
  const coveredChatIds = new Set<string>()
  const waitingChats: Array<{
    coord: string
    deviceId: string
    projectKey: string
    botId?: string
    weight: number
  }> = []

  for (const item of options.chatItems) {
    if (item.bucket === 'attention') {
      const coord = `${item.device.deviceId}\u0000${item.chat.chatId}`
      if (seenChatCoords.has(coord)) continue
      seenChatCoords.add(coord)
      const priority =
        item.attentionKind === 'waiting'
          ? 0
          : item.attentionKind === 'mission_attention'
            ? 1
            : item.attentionKind === 'subtask_attention'
              ? 3
              : 4
      entries.push({
        kind: 'chat',
        id: `chat:${item.projectKey}\u0000${item.chat.chatId}`,
        priority,
        updatedAtMs: parseIsoMs(item.chat.updatedAt),
        item,
      })
      if (item.attentionKind === 'waiting') {
        const botId = item.chat.orchestrator?.botId
        coveredChatCoords.add(coord)
        coveredChatIds.add(item.chat.chatId)
        if (item.boundMission !== undefined && item.boundMission.pendingApprovals > 0) {
          coveredChatCoords.add(`${item.device.deviceId}\u0000${item.boundMission.chatId}`)
          coveredChatIds.add(item.boundMission.chatId)
        }
        const approvalWeight =
          item.chat.pendingApprovals + (item.boundMission?.pendingApprovals ?? 0)
        waitingChats.push({
          coord,
          deviceId: item.device.deviceId,
          projectKey: item.projectKey,
          ...(botId !== undefined && botId.length > 0 ? { botId } : {}),
          weight: Math.max(1, approvalWeight),
        })
      }
      continue
    }
    if (
      !item.offline &&
      item.chat.kind === 'task' &&
      item.chat.taskIntent === 'plan' &&
      item.chat.findingMeta !== undefined &&
      item.chat.findingMeta.adoptedAt === undefined
    ) {
      const coord = `${item.device.deviceId}\u0000${item.chat.chatId}`
      if (seenChatCoords.has(coord)) continue
      seenChatCoords.add(coord)
      const severity = item.chat.findingMeta.severity
      entries.push({
        kind: 'plan_approval',
        id: `plan_approval:${item.projectKey}\u0000${item.chat.chatId}`,
        priority: severity === 'critical' || severity === 'high' ? 2 : 5,
        updatedAtMs: parseIsoMs(item.chat.updatedAt),
        item,
        severity,
      })
    }
  }

  const seenDecisionKeys = new Set<string>()
  for (const hostAtt of options.pendingHostAttention ?? []) {
    if (hostAtt.pendingDecisionsCount <= 0 && hostAtt.unconfirmedTasksCount <= 0) continue
    let remainingDecisions = hostAtt.pendingDecisionsCount
    if (hostAtt.pendingDecisions !== undefined) {
      let deduped = 0
      const fallbackDeviceId =
        hostAtt.hostDeviceId ?? (hostAtt.sourceKind === 'host' ? hostAtt.targetId : '')
      for (const decision of hostAtt.pendingDecisions) {
        const devId = decision.deviceId ?? fallbackDeviceId
        if (
          (devId.length > 0 && coveredChatCoords.has(`${devId}\u0000${decision.chatId}`)) ||
          (devId.length === 0 && coveredChatIds.has(decision.chatId))
        ) {
          continue
        }
        const decisionKey =
          decision.requestId !== undefined && decision.requestId.length > 0
            ? `${devId}\u0000${decision.chatId}\u0000${decision.requestId}`
            : `${devId}\u0000${decision.chatId}`
        if (seenDecisionKeys.has(decisionKey)) continue
        seenDecisionKeys.add(decisionKey)
        deduped += 1
      }
      remainingDecisions = deduped
    } else if (remainingDecisions > 0 && waitingChats.length > 0) {
      let coveredDecisions = 0
      const hasExplicitBotScope = hostAtt.clusterScope !== undefined
      for (const w of waitingChats) {
        const matched =
          hostAtt.coveredChatKeys !== undefined
            ? hostAtt.coveredChatKeys.includes(w.coord)
            : hostAtt.sourceKind === 'host'
              ? hostAtt.projectKey !== undefined
                ? w.projectKey === hostAtt.projectKey
                : w.deviceId === hostAtt.targetId
              : hasExplicitBotScope
                ? hostAtt.clusterScope === true || w.botId === hostAtt.targetId
                : w.botId === hostAtt.targetId ||
                  (hostAtt.hostDeviceId !== undefined ? w.deviceId === hostAtt.hostDeviceId : true)
        if (matched) coveredDecisions += w.weight
      }
      remainingDecisions = Math.max(0, remainingDecisions - coveredDecisions)
    }

    if (remainingDecisions <= 0 && hostAtt.unconfirmedTasksCount <= 0) continue
    entries.push({
      kind: 'host_attention',
      id: `host_att:${hostAtt.id}`,
      priority: remainingDecisions > 0 ? 0 : 3,
      updatedAtMs: hostAtt.updatedAtMs,
      attention:
        remainingDecisions === hostAtt.pendingDecisionsCount
          ? hostAtt
          : { ...hostAtt, pendingDecisionsCount: remainingDecisions },
    })
  }

  for (const request of options.pendingJoinRequests ?? []) {
    entries.push({
      kind: 'join_request',
      id: `join:${request.requestId}`,
      priority: 1,
      updatedAtMs: request.createdAt,
      request,
    })
  }

  entries.sort((left, right) => {
    if (left.priority !== right.priority) return left.priority - right.priority
    if (right.updatedAtMs !== left.updatedAtMs) return right.updatedAtMs - left.updatedAtMs
    return left.id.localeCompare(right.id)
  })
  return entries
}

function isMergedTask(chat: ChatSummary): boolean {
  return (
    chat.remoteStatus?.mergedIntoBase === true ||
    chat.remoteStatus?.pr?.state === 'merged' ||
    (chat.workspace?.mode === 'copy' && chat.workspace.appliedCopyAt !== undefined)
  )
}

function isCompletedMissionTask(chat: ChatSummary): boolean {
  return chat.taskKind === 'orchestrator' && chat.missionProgress?.phase === 'completed'
}

function hasOpenPrCiFailure(chat: ChatSummary): boolean {
  const pr = chat.remoteStatus?.pr
  return pr !== undefined && pr.state === 'open' && chat.remoteStatus?.ci.state === 'failed'
}

function isPrClosedUnmerged(chat: ChatSummary): boolean {
  return chat.remoteStatus?.pr?.state === 'closed' && chat.remoteStatus?.mergedIntoBase !== true
}

function classifyChat(
  chat: ChatSummary,
  offline: boolean,
  unreadCandidate: boolean,
  rollup?: ParentSubtaskRollup,
): {
  bucket: TaskQueueBucket
  subRank: number
  attentionKind?: TaskAttentionKind
  merged: boolean
  completedMission: boolean
  unread: boolean
} {
  const merged = isMergedTask(chat)
  const completedMission = isCompletedMissionTask(chat)
  if (offline) return { bucket: 'offline', subRank: 0, merged, completedMission, unread: false }
  if (chat.pendingApprovals > 0) {
    return { bucket: 'attention', subRank: 0, attentionKind: 'waiting', merged, completedMission, unread: false }
  }
  const mp = chat.taskKind === 'orchestrator' ? chat.missionProgress : undefined
  if (mp !== undefined && (mp.phase === 'paused' || mp.phase === 'waiting_decision' || (mp.failedStages ?? 0) > 0)) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'mission_attention', merged, completedMission, unread: false }
  }
  if (rollup !== undefined && rollup.attention > 0) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'subtask_attention', merged, completedMission, unread: false }
  }
  const activeRun =
    chat.turnState === 'running' ||
    (chat.runningSubagents ?? 0) > 0 ||
    (chat.runningBgTasks ?? 0) > 0 ||
    (mp !== undefined && (mp.phase === 'running' || mp.phase === 'waiting_trigger' || (mp.runningStages ?? 0) > 0))
  if (activeRun) {
    return { bucket: 'running', subRank: chat.turnState === 'running' ? 0 : 1, merged, completedMission, unread: false }
  }
  if (rollup !== undefined && rollup.running > 0) {
    return { bucket: 'running', subRank: 2, merged, completedMission, unread: false }
  }
  if (hasOpenPrCiFailure(chat)) {
    return { bucket: 'attention', subRank: 2, attentionKind: 'ci_failed', merged, completedMission, unread: false }
  }
  if (isPrClosedUnmerged(chat)) {
    return { bucket: 'attention', subRank: 3, attentionKind: 'pr_closed_unmerged', merged, completedMission, unread: false }
  }
  if (chat.recycleStalled === true) {
    return { bucket: 'attention', subRank: 4, attentionKind: 'recycle_stalled', merged, completedMission, unread: false }
  }
  const unread = unreadCandidate
  if (merged || completedMission || chat.taskIntent === 'ops' || chat.autoRecycleAt !== undefined) {
    return {
      bucket: 'finished',
      subRank: completedMission ? 0 : merged && unread ? 1 : merged ? 2 : unread ? 3 : 4,
      merged,
      completedMission,
      unread,
    }
  }
  if (chat.taskIntent === 'plan' || chat.taskIntent === 'explore') {
    return { bucket: 'review', subRank: unread ? 0 : 1, merged, completedMission, unread }
  }
  return { bucket: 'idle', subRank: unread ? 0 : 1, merged, completedMission, unread }
}

/**
 * 汇总跨设备、跨项目的任务优先队列：
 * - 优先级：待处理（提问/审批 > 子任务待处理 > CI 失败） > 已完成（可回收 > 未读完成 > 已读） > 进行中 > 离线；
 * - 同优先级内按 `updatedAt` 倒序；
 * - 默认仅包含 Task，但普通主目录 Session 一旦出现待处理提问/审批会自动临时浮入「待处理」。
 */
export function selectSidebarTaskQueue(options: {
  groups: readonly DeviceGroups[]
  projectChats?: Record<string, ChatSummary[]>
  deviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  scope: TaskQueueScope
  /** 当前正在查看的对话标识（`${projectKey}\u0000${chatId}`），永远视为已读。 */
  activeChatKey?: string | null
  /** 可选自定义已读游标读取器（默认读取本地 localStorage 持久化记录）。 */
  readSeenSeq?: (chatId: string) => number | null
  /** 全局 Host / Bot 待确认汇总（并入统一待处理收件箱）。 */
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  /** 全局待审批工作区入域 SAS 请求（并入统一待处理收件箱）。 */
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
}): TaskQueueResult {
  const {
    groups, projectChats, deviceChats, loadedChatDevices, scope,
    activeChatKey = null, readSeenSeq = readChatSeenSeqRecord,
    pendingHostAttention, pendingJoinRequests,
  } = options
  if (projectChats === undefined) {
    const unifiedAttention = selectUnifiedAttentionItems({
      chatItems: [],
      ...(pendingHostAttention !== undefined ? { pendingHostAttention } : {}),
      ...(pendingJoinRequests !== undefined ? { pendingJoinRequests } : {}),
    })
    return {
      items: [], sections: [], unifiedAttention,
      attentionCount: countBadgeAttentionItems(unifiedAttention),
      unreadCount: 0, totalCount: 0, hasAnyTask: false, hasAnySession: false,
    }
  }

  const projectNameCounts = new Map<string, number>()
  for (const group of groups) {
    for (const item of group.groups) {
      const name = basename(item.path)
      projectNameCounts.set(name, (projectNameCounts.get(name) ?? 0) + 1)
    }
  }

  let hasAnyTask = false
  let hasAnySession = false
  const ranked: Array<{ item: TaskQueueItem; subRank: number }> = []

  const { incomingParentCoords, activeMissionIds } = indexSidebarTaskRelations(projectChats, deviceChats)
  const { ownerPlanByMissionId, managedMissionByPlanId, foldedChildIds } = indexActivePlanMissionPairs(projectChats, deviceChats)

  const allDevices = groups.map(group => group.device)
  for (const group of groups) {
    const offline = group.device.status !== 'online'
    for (const projectItem of group.groups) {
      const chats = projectChats[projectItem.key] ?? []
      const projectName = basename(projectItem.path)
      const duplicateProject = (projectNameCounts.get(projectName) ?? 0) > 1
      for (const chat of chats) {
        if (chat.archived === true) continue
        // 严格只读跨项目 Subtask、归属活跃 Mission 的阶段子任务及已合并至来源 Plan Task 的 Mission 不作为独立顶层条目刷屏。
        if (isSubtaskSummary(chat)) continue
        const scopedKey = scopedTaskKey(group.device.deviceId, chat.chatId)
        if (ownerPlanByMissionId.has(scopedKey) || ownerPlanByMissionId.has(chat.chatId)) continue
        const parentMissionId = chat.orchestrator?.parentTaskId
        if (
          foldedChildIds.has(scopedKey) ||
          (parentMissionId !== undefined &&
            parentMissionId !== chat.chatId &&
            activeMissionIds.has(parentMissionId))
        ) {
          continue
        }
        const isTask = chat.kind === 'task'
        if (isTask) hasAnyTask = true
        else hasAnySession = true

        const boundMission = managedMissionByPlanId.get(scopedKey) ?? managedMissionByPlanId.get(chat.chatId)
        const isMission = isMissionTaskLike(chat)
        const hasPotentialSubtasks =
          (chat.subtasks !== undefined && chat.subtasks.length > 0) ||
          incomingParentCoords.has(`${group.device.deviceId}\u0000${chat.chatId}`)
        const rollup =
          boundMission !== undefined
            ? resolveMissionStageChildren({
                missionChatId: boundMission.chatId,
                allProjectChats: projectChats,
                devices: allDevices,
              })
            : isMission
              ? resolveMissionStageChildren({
                  missionChatId: chat.chatId,
                  allProjectChats: projectChats,
                  devices: allDevices,
                })
              : hasPotentialSubtasks
                ? resolveSubtasksForParent({
                    parentNodeId: group.device.deviceId,
                    parentChat: chat,
                    allProjectChats: projectChats,
                    ...(deviceChats === undefined ? {} : { allDeviceChats: deviceChats }),
                    ...(loadedChatDevices === undefined ? {} : { loadedDeviceIds: loadedChatDevices }),
                    devices: allDevices,
                  })
                : undefined
        const hasVisibleSubtasks =
          rollup !== undefined && rollup.items.some(subtask => !subtask.archived)

        const urgentSession = !isTask && !offline && chat.pendingApprovals > 0
        if (scope === 'tasks' && !isTask && !urgentSession && !hasVisibleSubtasks) continue

        const chatKey = `${projectItem.key}\u0000${chat.chatId}`
        const seenSeq = readSeenSeq(chat.chatId)
        const unreadCandidate =
          !offline &&
          chatKey !== activeChatKey &&
          chat.lastSeq > 0 &&
          seenSeq !== null &&
          chat.lastSeq > seenSeq
        const classified =
          boundMission !== undefined
            ? classifyPlanMissionComposite({
                planChat: chat,
                missionChat: boundMission,
                offline,
                unreadCandidate,
                ...(rollup !== undefined ? { rollup } : {}),
              })
            : classifyChat(chat, offline, unreadCandidate, rollup)
        ranked.push({
          subRank: classified.subRank,
          item: {
            hotkeyId: hotkeyIdForChat(projectItem.key, chat.chatId),
            projectKey: projectItem.key,
            projectName,
            projectPath: projectItem.path,
            duplicateProject,
            device: group.device,
            offline,
            chat,
            bucket: classified.bucket,
            ...(classified.attentionKind !== undefined ? { attentionKind: classified.attentionKind } : {}),
            merged: classified.merged,
            completedMission: classified.completedMission,
            unread: classified.unread,
            promotedSession: scope === 'tasks' && urgentSession,
            ...(rollup !== undefined && rollup.total > 0 ? { subtaskRollup: rollup } : {}),
            ...(boundMission !== undefined ? { boundMission } : {}),
          },
        })
      }
    }
  }

  ranked.sort((left, right) => {
    const bucketDiff = BUCKET_RANK[left.item.bucket] - BUCKET_RANK[right.item.bucket]
    if (bucketDiff !== 0) return bucketDiff
    if (left.subRank !== right.subRank) return left.subRank - right.subRank
    const updatedDiff = right.item.chat.updatedAt.localeCompare(left.item.chat.updatedAt)
    if (updatedDiff !== 0) return updatedDiff
    return left.item.chat.chatId.localeCompare(right.item.chat.chatId)
  })

  const items = ranked.map(entry => entry.item)
  const bucketOrder: readonly TaskQueueBucket[] = ['attention', 'review', 'finished', 'running', 'idle', 'offline']
  const sections: TaskQueueSection[] = []
  for (const bucket of bucketOrder) {
    const bucketItems = items.filter(item => item.bucket === bucket)
    if (bucketItems.length > 0) {
      sections.push({
        bucket,
        label: TASK_QUEUE_BUCKET_LABELS[bucket],
        items: bucketItems,
      })
    }
  }

  const unifiedAttention = selectUnifiedAttentionItems({
    chatItems: items,
    ...(pendingHostAttention !== undefined ? { pendingHostAttention } : {}),
    ...(pendingJoinRequests !== undefined ? { pendingJoinRequests } : {}),
  })
  const attentionCount = countBadgeAttentionItems(unifiedAttention)
  const unreadCount = items.filter(item => item.unread).length
  return {
    items,
    sections,
    unifiedAttention,
    attentionCount,
    unreadCount,
    totalCount: items.length,
    hasAnyTask,
    hasAnySession,
  }
}
