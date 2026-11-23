import type { ChatSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { Icon } from '../../icons'

export type SessionWorkStatus = 'waiting' | 'running' | 'done'

/**
 * 统一会话三态（优先级：待人工介入/确认 > 正在工作 > 已完成）。
 * 供左侧栏 Session 行、对话顶栏与精简历史菜单共用。
 */
export function sessionStatusOf(
  chat: Pick<ChatSummary, 'turnState' | 'pendingApprovals'>,
): SessionWorkStatus {
  if (chat.pendingApprovals > 0) return 'waiting'
  if (chat.turnState === 'running') return 'running'
  return 'done'
}

export const SESSION_STATUS_LABEL: Record<SessionWorkStatus, string> = {
  waiting: '等待确认或回答问题',
  running: '正在工作',
  done: '已完成',
}

export function SessionStatusIcon({
  chat,
}: {
  chat: Pick<ChatSummary, 'turnState' | 'pendingApprovals'>
}): ReactNode {
  const status = sessionStatusOf(chat)
  const label = SESSION_STATUS_LABEL[status]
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
  return (
    <span className="sst done" title={label} aria-label={label}>
      <Icon name="check" />
    </span>
  )
}
