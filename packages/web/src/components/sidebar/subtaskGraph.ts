import {
  isSubtaskSummary,
  type ChatSummary,
  type DeviceSummary,
  type LinkedSubtaskRef,
  type ParentTaskLink,
  type TaskPrInfo,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { basename } from '../../copy'
import { parseProjectKey, projectKey } from '../../state/projects'

export type ResolvedSubtaskStatus = 'waiting' | 'ci_failed' | 'running' | 'finished' | 'offline'

export interface ResolvedSubtask {
  linkId: string
  targetNodeId: string
  targetChatId: string
  targetProjectKey: string
  targetProjectPath: string
  targetProjectName: string
  hostname: string
  online: boolean
  relation: 'subtask' | 'blocks'
  goal: string
  title: string
  branch?: string
  baseBranch?: string
  createdAt: string
  updatedAt: string
  status: ResolvedSubtaskStatus
  merged: boolean
  archived: boolean
  pendingApprovals: number
  pr?: TaskPrInfo
  ci?: TaskRemoteStatus['ci']
  liveSummary?: ChatSummary
}

export interface ParentSubtaskRollup {
  total: number
  attention: number
  running: number
  finished: number
  merged: number
  offline: number
  items: ResolvedSubtask[]
}

export interface ResolvedParentTask {
  link: ParentTaskLink
  parentProjectKey: string
  parentProjectName: string
  hostname: string
  online: boolean
  liveSummary?: ChatSummary
}

const SUBTASK_STATUS_RANK: Record<ResolvedSubtaskStatus, number> = {
  waiting: 0,
  ci_failed: 1,
  finished: 2,
  running: 3,
  offline: 4,
}

function classifySubtask(summary: ChatSummary | undefined, online: boolean): ResolvedSubtaskStatus {
  if (!online || summary === undefined) return 'offline'
  if (summary.pendingApprovals > 0) return 'waiting'
  const activeRun =
    summary.turnState === 'running' ||
    (summary.runningSubagents ?? 0) > 0 ||
    (summary.runningBgTasks ?? 0) > 0
  if (!activeRun && summary.remoteStatus?.ci.state === 'failed') return 'ci_failed'
  if (activeRun) return 'running'
  return 'finished'
}

/**
 * 去中心化本地 Join：合并「父 Task 的 subtasks 出边 ∪ 各在线节点子 Task 的 parentTask 入边」，
 * 无需中心 Gateway 关系表即可实时聚合跨项目 Subtask 状态与离线兜底快照。
 */
export function resolveSubtasksForParent(options: {
  parentNodeId: string
  parentChat: ChatSummary
  allProjectChats?: Record<string, ChatSummary[]>
  devices?: readonly DeviceSummary[]
}): ParentSubtaskRollup {
  const { parentNodeId, parentChat, allProjectChats, devices } = options
  const deviceById = new Map((devices ?? []).map(device => [device.deviceId, device]))
  const chatByCoord = new Map<string, { projectKey: string; chat: ChatSummary }>()

  if (allProjectChats !== undefined) {
    for (const [pKey, list] of Object.entries(allProjectChats)) {
      const parsed = parseProjectKey(pKey)
      if (parsed === undefined) continue
      for (const chat of list) {
        chatByCoord.set(`${parsed.deviceId}\u0000${chat.chatId}`, { projectKey: pKey, chat })
      }
    }
  }

  const byCoord = new Map<string, ResolvedSubtask>()

  const buildFromEdge = (edge: LinkedSubtaskRef): ResolvedSubtask => {
    const coord = `${edge.target.nodeId}\u0000${edge.target.chatId}`
    const live = chatByCoord.get(coord)
    const device = deviceById.get(edge.target.nodeId)
    const online = device === undefined ? live !== undefined : device.status === 'online'
    const liveSummary = live?.chat
    const targetProjectKey =
      live?.projectKey ?? projectKey(edge.target.nodeId, edge.target.projectPath)
    const merged =
      liveSummary !== undefined
        ? liveSummary.remoteStatus?.mergedIntoBase === true ||
          liveSummary.remoteStatus?.pr?.state === 'merged'
        : edge.snapshot?.merged === true
    const status = classifySubtask(liveSummary, online)
    const branch = liveSummary?.worktree?.branch ?? edge.snapshot?.branch
    const baseBranch = liveSummary?.worktree?.baseBranch ?? edge.snapshot?.baseBranch
    const pr = liveSummary?.remoteStatus?.pr
    const ci = liveSummary?.remoteStatus?.ci
    return {
      linkId: edge.linkId,
      targetNodeId: edge.target.nodeId,
      targetChatId: edge.target.chatId,
      targetProjectKey,
      targetProjectPath: edge.target.projectPath,
      targetProjectName: basename(edge.target.projectPath),
      hostname: device?.hostname ?? edge.target.nodeId,
      online,
      relation: edge.relation,
      goal: edge.goal,
      title: liveSummary?.title ?? edge.snapshot?.title ?? edge.goal,
      ...(branch !== undefined ? { branch } : {}),
      ...(baseBranch !== undefined ? { baseBranch } : {}),
      createdAt: edge.createdAt,
      updatedAt: liveSummary?.updatedAt ?? edge.snapshot?.updatedAt ?? edge.createdAt,
      status,
      merged,
      archived: liveSummary?.archived === true || edge.snapshot?.archived === true,
      pendingApprovals: liveSummary?.pendingApprovals ?? 0,
      ...(pr !== undefined ? { pr } : {}),
      ...(ci !== undefined ? { ci } : {}),
      ...(liveSummary !== undefined ? { liveSummary } : {}),
    }
  }

  for (const edge of parentChat.subtasks ?? []) {
    byCoord.set(`${edge.target.nodeId}\u0000${edge.target.chatId}`, buildFromEdge(edge))
  }

  // 反熵补全：扫描所有在线节点的入边，即使父侧曾单边落盘失败也能自动还原关联。
  if (allProjectChats !== undefined) {
    for (const [pKey, list] of Object.entries(allProjectChats)) {
      const parsed = parseProjectKey(pKey)
      if (parsed === undefined) continue
      const targetNodeId = parsed.deviceId
      const targetProjectPath = parsed.path
      for (const chat of list) {
        if (!isSubtaskSummary(chat) || chat.parentTask === undefined) continue
        if (
          chat.parentTask.parent.nodeId !== parentNodeId ||
          chat.parentTask.parent.chatId !== parentChat.chatId
        ) {
          continue
        }
        const coord = `${targetNodeId}\u0000${chat.chatId}`
        if (byCoord.has(coord)) continue
        const edge: LinkedSubtaskRef = {
          linkId: chat.parentTask.linkId,
          target: {
            nodeId: targetNodeId,
            chatId: chat.chatId,
            projectPath: chat.projectPath ?? targetProjectPath,
          },
          relation: chat.parentTask.relation,
          goal: chat.parentTask.goal,
          idempotencyKey: chat.parentTask.idempotencyKey,
          createdAt: chat.parentTask.createdAt,
        }
        byCoord.set(coord, buildFromEdge(edge))
      }
    }
  }

  const items = [...byCoord.values()].sort((left, right) => {
    const rankDiff = SUBTASK_STATUS_RANK[left.status] - SUBTASK_STATUS_RANK[right.status]
    if (rankDiff !== 0) return rankDiff
    return right.updatedAt.localeCompare(left.updatedAt)
  })

  let attention = 0
  let running = 0
  let finished = 0
  let merged = 0
  let offline = 0
  for (const item of items) {
    if (item.merged) merged += 1
    if (item.status === 'waiting' || item.status === 'ci_failed') attention += 1
    else if (item.status === 'running') running += 1
    else if (item.status === 'finished') finished += 1
    else offline += 1
  }

  return {
    total: items.length,
    attention,
    running,
    finished,
    merged,
    offline,
    items,
  }
}

export function resolveParentForSubtask(options: {
  subtask: ChatSummary
  allProjectChats?: Record<string, ChatSummary[]>
  devices?: readonly DeviceSummary[]
}): ResolvedParentTask | null {
  const link = options.subtask.parentTask
  if (link === undefined) return null
  const parentProjectKey = projectKey(link.parent.nodeId, link.parent.projectPath)
  const device = options.devices?.find(item => item.deviceId === link.parent.nodeId)
  const liveSummary = options.allProjectChats?.[parentProjectKey]?.find(
    chat => chat.chatId === link.parent.chatId,
  )
  return {
    link,
    parentProjectKey,
    parentProjectName: basename(link.parent.projectPath),
    hostname: device?.hostname ?? link.parent.nodeId,
    online: device === undefined ? liveSummary !== undefined : device.status === 'online',
    ...(liveSummary !== undefined ? { liveSummary } : {}),
  }
}
