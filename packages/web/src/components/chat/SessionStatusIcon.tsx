import type { ChatSummary, TaskRemoteStatus } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'

export type SessionWorkStatus = 'waiting' | 'running' | 'subrunning' | 'automerge' | 'done'

export type SessionStatusInput = Pick<
  ChatSummary,
  'turnState' | 'pendingApprovals' | 'runningSubagents' | 'runningBgTasks' | 'remoteStatus' | 'worktree'
>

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
 * 统一会话五态（优先级：待人工介入/确认 > 主 Agent 运行中 > 子 Agent/后台运行中 > 托管自动合并等 CI > 已完成）。
 * 供左侧栏 Session 行、折叠项目状态点与 Agent 运行态面板共用。
 */
export function sessionStatusOf(chat: SessionStatusInput): SessionWorkStatus {
  if (chat.pendingApprovals > 0) return 'waiting'
  if (chat.turnState === 'running') return 'running'
  if ((chat.runningSubagents ?? 0) > 0 || (chat.runningBgTasks ?? 0) > 0) return 'subrunning'
  if (chat.worktree?.cleanedAt === undefined && isAutoMergeWaitingCi(chat.remoteStatus)) {
    return 'automerge'
  }
  return 'done'
}

export const SESSION_STATUS_LABEL: Record<SessionWorkStatus, string> = {
  waiting: '等待确认或回答问题',
  running: '主 Agent 正在工作',
  subrunning: '子 Agent / 后台任务运行中',
  automerge: '托管自动合并 · 等待 CI',
  done: '已完成',
}

export function sessionStatusDetail(chat: SessionStatusInput): string {
  const status = sessionStatusOf(chat)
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

export function SessionStatusIcon({ chat }: { chat: SessionStatusInput }): ReactNode {
  const status = sessionStatusOf(chat)
  const label = sessionStatusDetail(chat)
  if (status === 'waiting') {
    return (
      <span className="sst wait" title={label} aria-label={label}>
        <Icon name="alert" />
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
  return (
    <span className="sst done" title={label} aria-label={label}>
      <Icon name="check" />
    </span>
  )
}
