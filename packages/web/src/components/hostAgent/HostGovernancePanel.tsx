import {
  MAX_HOST_MEMORY_CHARS,
  type HostAgentCompressionStats,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostWorkspace.module.css'

export interface HostGovernancePanelProps {
  memoryDraft: string
  projectMemories?: Readonly<Record<string, string>>
  focusedProjectPath?: string | null
  compression: HostAgentCompressionStats | undefined
  disabled: boolean
  isRunning: boolean
  onOpenMemoryEditor: (projectPath?: string) => void
  onCompressContext: () => Promise<void>
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

export function HostGovernancePanel(props: HostGovernancePanelProps): ReactNode {
  const normFocus = props.focusedProjectPath?.replace(/[\\/]+$/, '') ?? null
  const configuredProjMems = Object.entries(props.projectMemories ?? {}).filter(
    ([, content]) => content.trim().length > 0,
  )
  const used = props.compression?.estimatedTokens ?? 0
  const budget = props.compression?.hardBudgetTokens ?? 32000
  const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0
  const archives = props.compression?.archiveDigestCount ?? 0

  return (
    <>
      <div className={styles.sideHead}>
        <span>长期记忆与上下文</span>
      </div>

      <div className={styles.sideScroll} data-testid="host-governance-panel">
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>长期记忆（分层）</span>
            <span className={styles.cardHint}>
              全局 {props.memoryDraft.length}/{MAX_HOST_MEMORY_CHARS}
              {configuredProjMems.length > 0 ? ` · ${configuredProjMems.length} 项目` : ''}
            </span>
          </div>
          <div className={styles.memPreview}>
            {props.memoryDraft.trim().length > 0 ? (
              <MarkdownView text={props.memoryDraft} />
            ) : (
              '尚未配置设备全局长期记忆。可记录跨项目协作偏好与代码规范红线，并为指定项目单独配置专属记忆。'
            )}
          </div>
          <div style={{ padding: '8px 10px', display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
              onClick={() => props.onOpenMemoryEditor(normFocus ?? undefined)}
            >
              在画布编辑记忆
            </button>
          </div>
        </div>

        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>上下文预算</span>
            <span className={styles.cardHint}>{pct}%</span>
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
                {formatCompactTokens(used)} / {formatCompactTokens(budget)}
              </strong>
            </div>
            <div className={styles.meterTrack}>
              <div className={styles.meterFill} style={{ width: `${pct}%` }} />
            </div>
            <div className={styles.cardHint} style={{ marginBottom: 8, whiteSpace: 'normal' }}>
              已归档 {archives} 条里程碑 · 自动命中缓存
            </div>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              style={{ width: '100%' }}
              disabled={props.disabled || props.isRunning}
              onClick={() => void props.onCompressContext()}
            >
              立即压缩上下文
            </button>
          </div>
        </div>
      </div>
    </>
  )
}
