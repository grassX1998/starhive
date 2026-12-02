import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'

import { basename } from '../../copy'
import { parseProjectKey } from '../../state/projects'
import type { DeviceGroups } from '../../state/workspaceState'
import { readChatSeenSeqRecord } from '../chat/chatCache'
import { resolveSubtasksForParent, type ParentSubtaskRollup } from '../../state/subtaskGraph'

export type TaskQueueScope = 'tasks' | 'all'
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

export interface TaskQueueResult {
  items: TaskQueueItem[]
  sections: TaskQueueSection[]
  attentionCount: number
  unreadCount: number
  totalCount: number
  hasAnyTask: boolean
  hasAnySession: boolean
}

export const SIDEBAR_TASK_OPEN_KEY = 'starhive.v2.sidebarTaskOpen'
export const SIDEBAR_TASK_SCOPE_KEY = 'starhive.v2.sidebarTaskScope'
export const SIDEBAR_TASK_HEIGHT_KEY = 'starhive.v2.sidebarTaskHeight'
export const SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY = 'starhive.v2.sidebarTaskSubtasksExpanded'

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

export function readSidebarTaskOpen(): boolean {
  try {
    const raw = localStorage.getItem(SIDEBAR_TASK_OPEN_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

export function writeSidebarTaskOpen(open: boolean): void {
  try {
    localStorage.setItem(SIDEBAR_TASK_OPEN_KEY, open ? '1' : '0')
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readSidebarTaskScope(): TaskQueueScope {
  try {
    return localStorage.getItem(SIDEBAR_TASK_SCOPE_KEY) === 'all' ? 'all' : 'tasks'
  } catch {
    return 'tasks'
  }
}

export function writeSidebarTaskScope(scope: TaskQueueScope): void {
  try {
    localStorage.setItem(SIDEBAR_TASK_SCOPE_KEY, scope)
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readSidebarTaskHeight(): number | null {
  try {
    const raw = localStorage.getItem(SIDEBAR_TASK_HEIGHT_KEY)
    if (raw === null || raw === '') return null
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed >= 88 ? Math.round(parsed) : null
  } catch {
    return null
  }
}

export function writeSidebarTaskHeight(height: number | null): void {
  try {
    if (height === null) localStorage.removeItem(SIDEBAR_TASK_HEIGHT_KEY)
    else localStorage.setItem(SIDEBAR_TASK_HEIGHT_KEY, String(Math.round(height)))
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

export function readSidebarTaskSubtasksExpanded(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY)
    if (raw === null || raw === '') return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (value === true) result[key] = true
    }
    return result
  } catch {
    return {}
  }
}

export function writeSidebarTaskSubtasksExpanded(map: Record<string, boolean>): void {
  try {
    const compacted: Record<string, true> = {}
    for (const [key, value] of Object.entries(map)) {
      if (value) compacted[key] = true
    }
    if (Object.keys(compacted).length === 0) {
      localStorage.removeItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY)
    } else {
      localStorage.setItem(SIDEBAR_TASK_SUBTASKS_EXPANDED_KEY, JSON.stringify(compacted))
    }
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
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
  if (rollup !== undefined && rollup.attention > 0) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'subtask_attention', merged, unread: false }
  }
  const activeRun =
    chat.turnState === 'running' ||
    (chat.runningSubagents ?? 0) > 0 ||
    (chat.runningBgTasks ?? 0) > 0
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
}): TaskQueueResult {
  const {
    groups,
    projectChats,
    deviceChats,
    loadedChatDevices,
    scope,
    activeChatKey = null,
    readSeenSeq = readChatSeenSeqRecord,
  } = options
  if (projectChats === undefined) {
    return {
      items: [],
      sections: [],
      attentionCount: 0,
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

  // 预索引所有入边父坐标，避免对毫无子任务关联的普通会话做多余全量扫描。
  const incomingParentCoords = new Set<string>()
  for (const [pKey, list] of Object.entries(projectChats)) {
    if (parseProjectKey(pKey) === undefined) continue
    for (const candidate of list) {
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
        // 严格只读跨项目 Subtask 收敛在父对话下追踪，不作为顶层队列独立刷屏。
        if (isSubtaskSummary(chat)) continue
        const isTask = chat.kind === 'task'
        if (isTask) hasAnyTask = true
        else hasAnySession = true

        const hasPotentialSubtasks =
          (chat.subtasks !== undefined && chat.subtasks.length > 0) ||
          incomingParentCoords.has(`${group.device.deviceId}\u0000${chat.chatId}`)
        const rollup = hasPotentialSubtasks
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

  const attentionCount = items.filter(item => item.bucket === 'attention').length
  const unreadCount = items.filter(item => item.unread).length
  return {
    items,
    sections,
    attentionCount,
    unreadCount,
    totalCount: items.length,
    hasAnyTask,
    hasAnySession,
  }
}
