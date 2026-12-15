import type { HostAgentCompressionStats } from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './HostWorkspace.module.css'

export interface HostGovernancePanelProps {
  compression: HostAgentCompressionStats | undefined
  disabled: boolean
  isRunning: boolean
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

export function HostGovernancePanel(props: HostGovernancePanelProps): ReactNode {
  const used = props.compression?.estimatedTokens ?? 0
  const budget =
    props.compression !== undefined && props.compression.hardBudgetTokens > 0
      ? props.compression.hardBudgetTokens
      : undefined
  const pct = budget !== undefined ? Math.min(100, Math.round((used / budget) * 100)) : undefined
  const archives = props.compression?.archiveDigestCount ?? 0

  return (
    <>
      <div className={styles.sideHead}>
        <span>上下文预算</span>
      </div>

      <div className={styles.sideScroll} data-testid="host-governance-panel">
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>上下文预算</span>
            <span className={styles.cardHint}>{pct !== undefined ? `${pct}%` : '只读'}</span>
          </div>
          <div style={{ padding: 10 }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                gap: 6,
                fontSize: 11.5,
                color: 'var(--muted)',
                whiteSpace: 'nowrap',
              }}
            >
              <span>估算占用</span>
              <strong style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums' }}>
                {budget !== undefined
                  ? `${formatCompactTokens(used)} / ${formatCompactTokens(budget)}`
                  : `${formatCompactTokens(used)} tokens`}
              </strong>
            </div>
            {pct !== undefined ? (
              <div className={styles.meterTrack}>
                <div className={styles.meterFill} style={{ width: `${pct}%` }} />
              </div>
            ) : null}
            <div className={styles.cardHint} style={{ whiteSpace: 'normal' }}>
              已归档 {archives} 条里程碑 · 自动命中缓存（手动压缩请点击底部上下文环）
            </div>
          </div>
        </div>
      </div>
    </>
  )
}
