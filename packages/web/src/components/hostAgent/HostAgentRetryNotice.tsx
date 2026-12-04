import type { ReactNode } from 'react'

import styles from './HostAgentView.module.css'
import type { HostAgentRetryStatus } from './useHostAgentSession'

const MAX_REASON_CHARS = 96

function truncateMessage(message: string): string {
  const compact = message.replace(/\s+/g, ' ').trim()
  if (compact.length <= MAX_REASON_CHARS) return compact
  return `${compact.slice(0, MAX_REASON_CHARS)}…`
}

/**
 * hostAgent.retry.v1：轮次自动重试中的轻量状态提示。
 * 完整原因挂在 title 上，行内仅展示截断后的次要文本。
 */
export function HostAgentRetryNotice({ status }: { status: HostAgentRetryStatus }): ReactNode {
  return (
    <div className={styles.retryNotice} data-testid="host-agent-retry-notice" title={status.message}>
      <span className={styles.retryDot} aria-hidden="true" />
      <span className={styles.retryLabel}>
        正在自动重试 ({status.attempt}/{status.maxRetries})
      </span>
      {status.message.trim() ? (
        <span className={styles.retryReason}>{truncateMessage(status.message)}</span>
      ) : null}
    </div>
  )
}
