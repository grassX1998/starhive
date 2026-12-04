import {
  MAX_HOST_MEMORY_CHARS,
  type CronJob,
  type HostAgentCompressionStats,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostWorkspace.module.css'

export interface HostGovernancePanelProps {
  jobs: readonly CronJob[]
  memoryDraft: string
  compression: HostAgentCompressionStats | undefined
  disabled: boolean
  isRunning: boolean
  onToggleCron: (jobId: string, enabled: boolean) => Promise<void>
  onRunCronNow: (jobId: string) => Promise<void>
  onManageCrons: () => void
  onOpenMemoryEditor: () => void
  onCompressContext: () => Promise<void>
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

export function HostGovernancePanel(props: HostGovernancePanelProps): ReactNode {
  const enabledCount = props.jobs.filter(j => j.enabled).length
  const used = props.compression?.estimatedTokens ?? 0
  const budget = props.compression?.hardBudgetTokens ?? 24000
  const pct = budget > 0 ? Math.min(100, Math.round((used / budget) * 100)) : 0
  const archives = props.compression?.archiveDigestCount ?? 0

  return (
    <>
      <div className={styles.sideHead}>
        <span>巡检与记忆</span>
      </div>

      <div className={styles.sideScroll} data-testid="host-governance-panel">
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>
              巡检任务（{enabledCount}/{props.jobs.length}）
            </span>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              disabled={props.disabled}
              onClick={props.onManageCrons}
            >
              管理
            </button>
          </div>
          {props.jobs.length === 0 ? (
            <div className={styles.emptyCard}>
              尚未配置定时或事件触发巡检。点击右上角「管理 / 新建」可创建夜间提案巡检。
            </div>
          ) : (
            <div>
              {props.jobs.map(job => {
                const triggerText =
                  job.trigger.kind === 'schedule'
                    ? job.trigger.expr
                    : `事件: ${job.trigger.on}`
                return (
                  <div key={job.id} className={styles.taskRow}>
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={job.name}>
                        {job.name}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={job.enabled}
                        aria-label={`切换巡检 ${job.name}`}
                        className={`${styles.tog} ${job.enabled ? styles.togOn : ''}`}
                        disabled={props.disabled}
                        onClick={() => void props.onToggleCron(job.id, !job.enabled)}
                      />
                    </div>
                    <div className={styles.rowMeta}>
                      <span className={styles.branchTag}>{triggerText}</span>
                      <span className={styles.pill}>
                        {job.action.mode === 'proposal' ? '提案先行' : '仅汇报'}
                      </span>
                    </div>
                    <div className={styles.rowActs} style={{ justifyContent: 'space-between' }}>
                      <span className={styles.cardHint}>
                        {job.lastStatus !== undefined ? `上次：${job.lastStatus}` : '尚未运行'}
                      </span>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                        disabled={props.disabled}
                        onClick={() => void props.onRunCronNow(job.id)}
                      >
                        立即巡检
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>长期记忆</span>
            <span className={styles.cardHint}>
              {props.memoryDraft.length}/{MAX_HOST_MEMORY_CHARS}
            </span>
          </div>
          <div className={styles.memPreview}>
            {props.memoryDraft.trim().length > 0 ? (
              <MarkdownView text={props.memoryDraft} />
            ) : (
              '尚未配置项目长期记忆。可记录架构约定、代码规范红线与协作偏好。'
            )}
          </div>
          <div style={{ padding: '8px 10px', display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
              onClick={props.onOpenMemoryEditor}
            >
              在右侧编辑器打开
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
