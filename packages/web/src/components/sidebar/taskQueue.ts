import {
  isSubtaskSummary,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentScope,
  type HostProposal,
} from '@starhive/protocol'

import { basename } from '../../copy'
import { parseProjectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import { readChatSeenSeqRecord } from '../chat/chatCache'
import {
  resolveMissionStageChildren,
  resolveSubtasksForParent,
  type ParentSubtaskRollup,
} from '../../state/subtaskGraph'
import type { TaskQueueScope } from './taskQueueStorage'

export {
  DEFAULT_ATTENTION_INBOX_RATIO,
  MAX_ATTENTION_INBOX_RATIO,
  MIN_ATTENTION_INBOX_RATIO,
  SIDEBAR_ATTENTION_COLLAPSED_KEY,
  SIDEBAR_ATTENTION_RATIO_KEY,
  SIDEBAR_TAB_KEY,
  SIDEBAR_TASK_SCOPE_KEY,
  SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY,
  clampAttentionInboxRatio,
  readAttentionInboxCollapsed,
  readAttentionInboxRatio,
  readSidebarTab,
  readSidebarTaskScope,
  readSidebarTaskSubtasksExpanded,
  writeAttentionInboxCollapsed,
  writeAttentionInboxRatio,
  writeSidebarTab,
  writeSidebarTaskScope,
  writeSidebarTaskSubtasksExpanded,
  type SidebarTab,
  type TaskQueueScope,
} from './taskQueueStorage'

export type TaskQueueBucket = 'attention' | 'finished' | 'running' | 'offline'
export type TaskAttentionKind = 'waiting' | 'subtask_attention' | 'ci_failed'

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
  /** 后台已完成且包含高于本地已读游标的新输出（点开即消除）。 */
  unread: boolean
  /** 普通主目录会话因待处理提问/审批而临时浮入「待处理」分区。 */
  promotedSession: boolean
  /** 若当前父 Task 存在跨项目 Subtask，聚合其运行与待处理计数。 */
  subtaskRollup?: ParentSubtaskRollup
}

export interface TaskQueueSection {
  bucket: TaskQueueBucket
  label: string
  items: TaskQueueItem[]
}

export interface InboxProposalItem {
  id: string
  deviceId: string
  hostname: string
  hostId: string
  scope: HostAgentScope
  projectKey?: string
  projectPath?: string
  proposal: HostProposal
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
  scopeDeviceIds?: readonly string[]
  scopeProjectKeys?: readonly string[]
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
      kind: 'proposal'
      id: string
      priority: number
      updatedAtMs: number
      proposal: InboxProposalItem
    }

/** 低危巡检提案仅在收件箱静默展示，不计入红点与 Dock 角标。 */
export function isBadgeAttentionItem(entry: UnifiedAttentionItem): boolean {
  if (entry.kind === 'proposal' && entry.proposal.proposal.severity === 'low') return false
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
  /** 统一待处理收件箱条目：聚合 Chat 审批/CI 失败、入域 SAS 审批与 Host 提案并按优先级排序。 */
  unifiedAttention: UnifiedAttentionItem[]
  attentionCount: number
  unreadCount: number
  totalCount: number
  hasAnyTask: boolean
  hasAnySession: boolean
}

export const TASK_QUEUE_BUCKET_LABELS: Record<TaskQueueBucket, string> = {
  attention: '待处理',
  finished: '待查看 / 就绪',
  running: '进行中',
  offline: '离线',
}

const BUCKET_RANK: Record<TaskQueueBucket, number> = {
  attention: 0,
  finished: 1,
  running: 2,
  offline: 3,
}

export function hotkeyIdForChat(projectKey: string, chatId: string): string {
  return `chat:${projectKey}\u0000${chatId}`
}

function parseIsoMs(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

/**
 * 将 Chat 待处理、工作区入域 SAS 审批与 Host 提案合并为统一待处理收件箱并按优先级排序：
 * 0. Chat 审批/提问（waiting）
 * 1. 工作区入域 SAS 审批（join_request）
 * 2. 高危/紧急 Host 提案（critical / high）
 * 3. 子任务待处理（subtask_attention）
 * 4. CI 失败（ci_failed）
 * 5. 中/低风险 Host 提案（medium / low）
 * 同优先级按更新时间倒序，ID 字典序兜底。
 */
export function selectUnifiedAttentionItems(options: {
  chatItems: readonly TaskQueueItem[]
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  pendingProposals?: readonly InboxProposalItem[]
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
    if (item.bucket !== 'attention') continue
    const coord = `${item.device.deviceId}\u0000${item.chat.chatId}`
    if (seenChatCoords.has(coord)) continue
    seenChatCoords.add(coord)
    const priority =
      item.attentionKind === 'waiting'
        ? 0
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
      waitingChats.push({
        coord,
        deviceId: item.device.deviceId,
        projectKey: item.projectKey,
        ...(botId !== undefined && botId.length > 0 ? { botId } : {}),
        weight: Math.max(1, item.chat.pendingApprovals),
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
      const hasExplicitBotScope =
        hostAtt.clusterScope !== undefined ||
        hostAtt.scopeProjectKeys !== undefined ||
        hostAtt.scopeDeviceIds !== undefined
      for (const w of waitingChats) {
        const matched =
          hostAtt.coveredChatKeys !== undefined
            ? hostAtt.coveredChatKeys.includes(w.coord)
            : hostAtt.sourceKind === 'host'
              ? hostAtt.projectKey !== undefined
                ? w.projectKey === hostAtt.projectKey
                : w.deviceId === hostAtt.targetId
              : hasExplicitBotScope
                ? hostAtt.clusterScope === true ||
                  hostAtt.scopeProjectKeys?.includes(w.projectKey) === true ||
                  hostAtt.scopeDeviceIds?.includes(w.deviceId) === true ||
                  w.botId === hostAtt.targetId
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

  for (const proposalItem of options.pendingProposals ?? []) {
    if (proposalItem.proposal.status !== 'pending') continue
    const sev = proposalItem.proposal.severity
    const priority = sev === 'critical' || sev === 'high' ? 2 : 5
    entries.push({
      kind: 'proposal',
      id: `proposal:${proposalItem.id}`,
      priority,
      updatedAtMs: parseIsoMs(proposalItem.proposal.updatedAt),
      proposal: proposalItem,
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
  return chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'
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
  unread: boolean
} {
  const merged = isMergedTask(chat)
  if (offline) {
    return { bucket: 'offline', subRank: 0, merged, unread: false }
  }
  if (chat.pendingApprovals > 0) {
    return { bucket: 'attention', subRank: 0, attentionKind: 'waiting', merged, unread: false }
  }
  const mp = chat.taskKind === 'orchestrator' ? chat.missionProgress : undefined
  if (mp !== undefined && (mp.phase === 'paused' || (mp.failedStages ?? 0) > 0)) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'waiting', merged, unread: false }
  }
  if (rollup !== undefined && rollup.attention > 0) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'subtask_attention', merged, unread: false }
  }
  const activeRun =
    chat.turnState === 'running' ||
    (chat.runningSubagents ?? 0) > 0 ||
    (chat.runningBgTasks ?? 0) > 0 ||
    (mp !== undefined &&
      (mp.phase === 'running' || mp.phase === 'waiting_trigger' || (mp.runningStages ?? 0) > 0))
  if (!activeRun && chat.remoteStatus?.ci.state === 'failed') {
    return { bucket: 'attention', subRank: 2, attentionKind: 'ci_failed', merged, unread: false }
  }
  if (activeRun) {
    return {
      bucket: 'running',
      subRank: chat.turnState === 'running' ? 0 : 1,
      merged,
      unread: false,
    }
  }
  if (rollup !== undefined && rollup.running > 0) {
    return {
      bucket: 'running',
      subRank: 2,
      merged,
      unread: false,
    }
  }
  const unread = unreadCandidate
  return {
    bucket: 'finished',
    subRank: merged && unread ? 0 : merged ? 1 : unread ? 2 : 3,
    merged,
    unread,
  }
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
  /** 全局待审批 Host 提案（并入统一待处理收件箱）。 */
  pendingProposals?: readonly InboxProposalItem[]
  /** 全局待审批工作区入域 SAS 请求（并入统一待处理收件箱）。 */
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
}): TaskQueueResult {
  const {
    groups,
    projectChats,
    deviceChats,
    loadedChatDevices,
    scope,
    activeChatKey = null,
    readSeenSeq = readChatSeenSeqRecord,
    pendingHostAttention,
    pendingProposals,
    pendingJoinRequests,
  } = options
  if (projectChats === undefined) {
    const unifiedAttention = selectUnifiedAttentionItems({
      chatItems: [],
      ...(pendingHostAttention !== undefined ? { pendingHostAttention } : {}),
      ...(pendingProposals !== undefined ? { pendingProposals } : {}),
      ...(pendingJoinRequests !== undefined ? { pendingJoinRequests } : {}),
    })
    return {
      items: [],
      sections: [],
      unifiedAttention,
      attentionCount: countBadgeAttentionItems(unifiedAttention),
      unreadCount: 0,
      totalCount: 0,
      hasAnyTask: false,
      hasAnySession: false,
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

  // 预索引所有入边父坐标与活跃 Mission ID，避免对普通会话做多余全量扫描并收拢 Mission 阶段子任务。
  const incomingParentCoords = new Set<string>()
  const activeMissionIds = new Set<string>()
  for (const [pKey, list] of Object.entries(projectChats)) {
    if (parseProjectKey(pKey) === undefined) continue
    for (const candidate of list) {
      if (
        candidate.archived !== true &&
        (candidate.taskKind === 'orchestrator' || candidate.missionProgress !== undefined)
      ) {
        activeMissionIds.add(candidate.chatId)
      }
      if (isSubtaskSummary(candidate) && candidate.parentTask !== undefined) {
        incomingParentCoords.add(
          `${candidate.parentTask.parent.nodeId}\u0000${candidate.parentTask.parent.chatId}`,
        )
      }
    }
  }
  if (deviceChats !== undefined) {
    for (const list of Object.values(deviceChats)) {
      for (const candidate of list) {
        if (isSubtaskSummary(candidate) && candidate.parentTask !== undefined) {
          incomingParentCoords.add(
            `${candidate.parentTask.parent.nodeId}\u0000${candidate.parentTask.parent.chatId}`,
          )
        }
      }
    }
  }

  const allDevices = groups.map(group => group.device)
  for (const group of groups) {
    const offline = group.device.status !== 'online'
    for (const projectItem of group.groups) {
      const chats = projectChats[projectItem.key] ?? []
      const projectName = basename(projectItem.path)
      const duplicateProject = (projectNameCounts.get(projectName) ?? 0) > 1
      for (const chat of chats) {
        if (chat.archived === true) continue
        // 严格只读跨项目 Subtask 与归属活跃 Mission 的阶段子任务收敛在父条目下追踪，不作为顶层队列刷屏。
        if (isSubtaskSummary(chat)) continue
        const parentMissionId = chat.orchestrator?.parentTaskId
        if (
          parentMissionId !== undefined &&
          parentMissionId !== chat.chatId &&
          activeMissionIds.has(parentMissionId)
        ) {
          continue
        }
        const isTask = chat.kind === 'task'
        if (isTask) hasAnyTask = true
        else hasAnySession = true

        const isMission = chat.taskKind === 'orchestrator' || chat.missionProgress !== undefined
        const hasPotentialSubtasks =
          (chat.subtasks !== undefined && chat.subtasks.length > 0) ||
          incomingParentCoords.has(`${group.device.deviceId}\u0000${chat.chatId}`)
        const rollup = isMission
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
        const classified = classifyChat(chat, offline, unreadCandidate, rollup)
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
            ...(classified.attentionKind !== undefined
              ? { attentionKind: classified.attentionKind }
              : {}),
            merged: classified.merged,
            unread: classified.unread,
            promotedSession: scope === 'tasks' && urgentSession,
            ...(rollup !== undefined && rollup.total > 0 ? { subtaskRollup: rollup } : {}),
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
  const bucketOrder: readonly TaskQueueBucket[] = ['attention', 'finished', 'running', 'offline']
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
    ...(pendingProposals !== undefined ? { pendingProposals } : {}),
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
