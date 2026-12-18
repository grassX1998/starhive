import type { ChatSummary, TaskRemoteStatus } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'
import { formatStallTooltip, isStallWarning } from './stallFormat'

export type SessionWorkStatus = 'waiting' | 'stalled' | 'running' | 'subrunning' | 'automerge' | 'done' | 'ready'

export type SessionStatusInput = Pick<
  ChatSummary,
  | 'turnState'
  | 'pendingApprovals'
  | 'runningSubagents'
  | 'runningBgTasks'
  | 'remoteStatus'
  | 'worktree'
  | 'stallLevel'
  | 'runningSince'
  | 'lastActivityAt'
  | 'stalledSince'
  | 'activeToolSummary'
>

/** 判定 Task 是否已真正合并入目标主分支。 */
export function isMergedSession(remoteStatus?: TaskRemoteStatus): boolean {
  return remoteStatus?.mergedIntoBase === true || remoteStatus?.pr?.state === 'merged'
}

/**
 * 判定 Task 是否正处于「托管自动合并且等待 CI 完成」状态。
 * 仅在 PR 处于开放非草稿、托管处于 watching 且开启 autoMerge、CI 正在运行或排队时返回 true。
 */
export function isAutoMergeWaitingCi(remoteStatus?: TaskRemoteStatus): boolean {
  if (remoteStatus === undefined || remoteStatus.mergedIntoBase) return false
  const { pr, ci, delivery } = remoteStatus
  if (pr === undefined || pr.state !== 'open' || pr.draft) return false
  if (delivery === undefined || delivery.phase !== 'watching' || !delivery.policy.autoMerge) {
    return false
  }
  return ci.state === 'running' || ci.state === 'pending'
}

/**
 * 统一会话六态（优先级：待人工介入/确认 > 主 Agent 运行中 > 子 Agent/后台运行中 > 托管自动合并等 CI > 已合并完成 > 本轮就绪/待命）。
 * 供左侧栏 Session 行、折叠项目状态点与 Agent 运行态面板共用。
 */
export function sessionStatusOf(chat: SessionStatusInput): SessionWorkStatus {
  if (chat.pendingApprovals > 0) return 'waiting'
  if (chat.turnState === 'running') return isStallWarning(chat) ? 'stalled' : 'running'
  if ((chat.runningSubagents ?? 0) > 0 || (chat.runningBgTasks ?? 0) > 0) return 'subrunning'
  if (chat.worktree?.cleanedAt === undefined && isAutoMergeWaitingCi(chat.remoteStatus)) {
    return 'automerge'
  }
  if (isMergedSession(chat.remoteStatus)) return 'done'
  return 'ready'
}

export const SESSION_STATUS_LABEL: Record<SessionWorkStatus, string> = {
  waiting: '等待确认或回答问题',
  stalled: '疑似卡死 · 长时间无活跃输出',
  running: '主 Agent 正在工作',
  subrunning: '子 Agent / 后台任务运行中',
  automerge: '托管自动合并 · 等待 CI',
  done: '已合并 · 已完成',
  ready: '空闲 · 等待指令',
}

export function sessionStatusDetail(chat: SessionStatusInput): string {
  const status = sessionStatusOf(chat)
  if (status === 'stalled') {
    return formatStallTooltip(chat)
  }
  if (status === 'automerge') {
    const ci = chat.remoteStatus?.ci
    if (ci?.state === 'running' && ci.total > 0) {
      return `托管自动合并 · 等待 CI (${ci.passed + ci.failed}/${ci.total})`
    }
    if (ci?.state === 'pending') {
      return '托管自动合并 · 等待 CI 排队'
    }
    return SESSION_STATUS_LABEL.automerge
  }
  if (status !== 'subrunning') return SESSION_STATUS_LABEL[status]
  const sub = chat.runningSubagents ?? 0
  const bg = chat.runningBgTasks ?? 0
  const parts: string[] = []
  if (sub > 0) parts.push(`${sub} 个子 Agent`)
  if (bg > 0) parts.push(`${bg} 个后台任务`)
  return parts.length > 0 ? `${parts.join(' · ')}运行中` : SESSION_STATUS_LABEL.subrunning
}

export function SessionStatusIcon({
  chat,
  unread = false,
}: {
  chat: SessionStatusInput
  /** 后台刚完成一轮且尚未点开查看时，静止待命环切换为亮核双环。 */
  unread?: boolean
}): ReactNode {
  const status = sessionStatusOf(chat)
  const label = sessionStatusDetail(chat)
  if (status === 'waiting') {
    return (
      <span className="sst wait" title={label} aria-label={label}>
        <Icon name="alert" />
      </span>
    )
  }
  if (status === 'stalled') {
    const cls = chat.stallLevel === 'critical' ? 'sst stalled critical' : 'sst stalled'
    return (
      <span className={cls} data-stall-level={chat.stallLevel} title={label} aria-label={label}>
        <Icon name="clock" />
      </span>
    )
  }
  if (status === 'running') {
    return (
      <span className="sst run" title={label} aria-label={label}>
        <span className="ring" aria-hidden="true" />
      </span>
    )
  }
  if (status === 'subrunning') {
    return (
      <span className="sst subrun" title={label} aria-label={label}>
        <span className="ring" aria-hidden="true" />
        <span className="core" aria-hidden="true" />
      </span>
    )
  }
  if (status === 'automerge') {
    return (
      <span className="sst automerge" title={label} aria-label={label}>
        <Icon name="autoMergeCi" />
      </span>
    )
  }
  if (status === 'done') {
    return (
      <span className="sst done" title={label} aria-label={label}>
        <Icon name="check" />
      </span>
    )
  }
  if (unread) {
    const unreadLabel = '有新回复，点击查看'
    return (
      <span className="sst ready unread" title={unreadLabel} aria-label={unreadLabel}>
        <Icon name="standbyUnread" />
      </span>
    )
  }
  // 空闲静默态：不常驻占位图标，降低侧栏与标题栏视觉噪音
  return null
}
