import type { ChatSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'

export type SessionWorkStatus = 'waiting' | 'running' | 'subrunning' | 'done'

export type SessionStatusInput = Pick<
  ChatSummary,
  'turnState' | 'pendingApprovals' | 'runningSubagents' | 'runningBgTasks'
>

/**
 * 统一会话四态（优先级：待人工介入/确认 > 主 Agent 运行中 > 子 Agent/后台运行中 > 已完成）。
 * 供左侧栏 Session 行、折叠项目状态点与 Agent 运行态面板共用。
 */
export function sessionStatusOf(chat: SessionStatusInput): SessionWorkStatus {
  if (chat.pendingApprovals > 0) return 'waiting'
  if (chat.turnState === 'running') return 'running'
  if ((chat.runningSubagents ?? 0) > 0 || (chat.runningBgTasks ?? 0) > 0) return 'subrunning'
  return 'done'
}

export const SESSION_STATUS_LABEL: Record<SessionWorkStatus, string> = {
  waiting: '等待确认或回答问题',
  running: '主 Agent 正在工作',
  subrunning: '子 Agent / 后台任务运行中',
  done: '已完成',
}

export function sessionStatusDetail(chat: SessionStatusInput): string {
  const status = sessionStatusOf(chat)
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
  return (
    <span className="sst done" title={label} aria-label={label}>
      <Icon name="check" />
    </span>
  )
}
