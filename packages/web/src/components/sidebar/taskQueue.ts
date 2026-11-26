import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'

import { basename } from '../../copy'
import type { DeviceGroups } from '../../state/workspaceState'
import { resolveSubtasksForParent, type ParentSubtaskRollup } from './subtaskGraph'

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
  totalCount: number
  hasAnyTask: boolean
  hasAnySession: boolean
}

export const SIDEBAR_TASK_OPEN_KEY = 'starhive.v2.sidebarTaskOpen'
export const SIDEBAR_TASK_SCOPE_KEY = 'starhive.v2.sidebarTaskScope'
export const SIDEBAR_TASK_HEIGHT_KEY = 'starhive.v2.sidebarTaskHeight'

export const TASK_QUEUE_BUCKET_LABELS: Record<TaskQueueBucket, string> = {
  attention: '待处理',
  finished: '已完成',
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

function isMergedTask(chat: ChatSummary): boolean {
  return chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'
}

function classifyChat(
  chat: ChatSummary,
  offline: boolean,
  rollup?: ParentSubtaskRollup,
): { bucket: TaskQueueBucket; subRank: number; attentionKind?: TaskAttentionKind; merged: boolean } {
  const merged = isMergedTask(chat)
  if (offline) {
    return { bucket: 'offline', subRank: 0, merged }
  }
  if (chat.pendingApprovals > 0) {
    return { bucket: 'attention', subRank: 0, attentionKind: 'waiting', merged }
  }
  if (rollup !== undefined && rollup.attention > 0) {
    return { bucket: 'attention', subRank: 1, attentionKind: 'subtask_attention', merged }
  }
  const activeRun =
    chat.turnState === 'running' ||
    (chat.runningSubagents ?? 0) > 0 ||
    (chat.runningBgTasks ?? 0) > 0
  if (!activeRun && chat.remoteStatus?.ci.state === 'failed') {
    return { bucket: 'attention', subRank: 2, attentionKind: 'ci_failed', merged }
  }
  if (activeRun) {
    return {
      bucket: 'running',
      subRank: chat.turnState === 'running' ? 0 : 1,
      merged,
    }
  }
  if (rollup !== undefined && rollup.running > 0) {
    return {
      bucket: 'running',
      subRank: 2,
      merged,
    }
  }
  return {
    bucket: 'finished',
    subRank: merged ? 0 : 1,
    merged,
  }
}

/**
 * 汇总跨设备、跨项目的任务优先队列：
 * - 优先级：待处理（提问/审批 > CI 失败） > 已完成（可回收优先） > 进行中 > 离线；
 * - 同优先级内按 `updatedAt` 倒序；
 * - 默认仅包含 Task，但普通主目录 Session 一旦出现待处理提问/审批会自动临时浮入「待处理」。
 */
export function selectSidebarTaskQueue(options: {
  groups: readonly DeviceGroups[]
  projectChats?: Record<string, ChatSummary[]>
  scope: TaskQueueScope
}): TaskQueueResult {
  const { groups, projectChats, scope } = options
  if (projectChats === undefined) {
    return {
      items: [],
      sections: [],
      attentionCount: 0,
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

  const allDevices = groups.map(group => group.device)
  for (const group of groups) {
    const offline = group.device.status !== 'online'
    for (const projectItem of group.groups) {
      const chats = projectChats[projectItem.key] ?? []
      const projectName = basename(projectItem.path)
      const duplicateProject = (projectNameCounts.get(projectName) ?? 0) > 1
      for (const chat of chats) {
        if (chat.archived === true) continue
        // 严格只读跨项目 Subtask 收敛在父 Task 下追踪，不作为顶层队列独立刷屏。
        if (isSubtaskSummary(chat)) continue
        const isTask = chat.kind === 'task'
        if (isTask) hasAnyTask = true
        else hasAnySession = true

        const urgentSession = !isTask && !offline && chat.pendingApprovals > 0
        if (scope === 'tasks' && !isTask && !urgentSession) continue

        const rollup = isTask
          ? resolveSubtasksForParent({
              parentNodeId: group.device.deviceId,
              parentChat: chat,
              allProjectChats: projectChats,
              devices: allDevices,
            })
          : undefined
        const classified = classifyChat(chat, offline, rollup)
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
  return {
    items,
    sections,
    attentionCount,
    totalCount: items.length,
    hasAnyTask,
    hasAnySession,
  }
}
