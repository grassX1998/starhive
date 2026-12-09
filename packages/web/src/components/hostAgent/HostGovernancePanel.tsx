import {
  MAX_HOST_MEMORY_CHARS,
  type CronJob,
  type CronRunRecord,
  type HostAgentCompressionStats,
  type HostAgentTaskDigest,
  type HostProposal,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { basename } from '../../copy'
import { MarkdownView } from '../chat/MarkdownView'
import { resolveCronActiveTasks } from './HostCronDetailView'
import type { HostCanvasTabId } from './HostOverviewPanel'
import styles from './HostWorkspace.module.css'

export interface HostGovernancePanelProps {
  jobs: readonly CronJob[]
  tasks?: readonly HostAgentTaskDigest[]
  proposals?: readonly HostProposal[]
  recentRuns?: readonly CronRunRecord[]
  activeCanvasId?: HostCanvasTabId
  memoryDraft: string
  projectMemories?: Readonly<Record<string, string>>
  focusedProjectPath?: string | null
  compression: HostAgentCompressionStats | undefined
  disabled: boolean
  isRunning: boolean
  onInspectCron?: (jobId: string) => void
  onToggleCron: (jobId: string, enabled: boolean) => Promise<void>
  onRunCronNow: (jobId: string) => Promise<void>
  onManageCrons: () => void
  onOpenMemoryEditor: (projectPath?: string) => void
  onCompressContext: () => Promise<void>
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(1)}k`
  return String(tokens)
}

export function HostGovernancePanel(props: HostGovernancePanelProps): ReactNode {
  const normFocus = props.focusedProjectPath?.replace(/[\\/]+$/, '') ?? null
  const visibleJobs =
    normFocus === null
      ? props.jobs
      : props.jobs.filter(
          j => j.scope.kind === 'project' && j.scope.projectPath.replace(/[\\/]+$/, '') === normFocus,
        )
  const enabledCount = visibleJobs.filter(j => j.enabled).length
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
        <span>定时任务与记忆</span>
      </div>

      <div className={styles.sideScroll} data-testid="host-governance-panel">
        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>
              定时任务（{enabledCount}/{visibleJobs.length}）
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
          {visibleJobs.length === 0 ? (
            <div className={styles.emptyCard}>
              尚未配置定时或事件触发任务。点击右上角「管理」可为任意项目或本机创建定时任务。
            </div>
          ) : (
            <div>
              {visibleJobs.map(job => {
                const triggerText =
                  job.trigger.kind === 'schedule'
                    ? job.trigger.expr
                    : `事件: ${job.trigger.on}`
                const activeCount = resolveCronActiveTasks(
                  job.id,
                  props.proposals ?? [],
                  props.tasks ?? [],
                  props.recentRuns ?? [],
                ).length
                const selected = props.activeCanvasId === `cron:${job.id}`
                const clickable = props.onInspectCron !== undefined
                return (
                  <div
                    key={job.id}
                    data-testid={`governance-cron-card-${job.id}`}
                    role={clickable ? 'button' : undefined}
                    tabIndex={clickable ? 0 : undefined}
                    className={`${styles.taskRow} ${clickable ? styles.taskRowInteractive : ''} ${
                      selected ? styles.taskRowSel : ''
                    }`}
                    onClick={clickable ? () => props.onInspectCron?.(job.id) : undefined}
                    onKeyDown={
                      clickable
                        ? e => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault()
                              props.onInspectCron?.(job.id)
                            }
                          }
                        : undefined
                    }
                  >
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={job.name}>
                        {job.name}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={job.enabled}
                        aria-label={`切换定时任务 ${job.name}`}
                        className={`${styles.tog} ${job.enabled ? styles.togOn : ''}`}
                        disabled={props.disabled}
                        onClick={e => {
                          e.stopPropagation()
                          void props.onToggleCron(job.id, !job.enabled)
                        }}
                      />
                    </div>
                    <div className={styles.rowMeta}>
                      <span className={styles.pill}>
                        {job.scope.kind === 'project' ? basename(job.scope.projectPath) : '设备'}
                      </span>
                      <span className={styles.branchTag}>{triggerText}</span>
                      <span className={styles.pill}>
                        {job.action.mode === 'task'
                          ? '直接执行'
                          : job.action.mode === 'proposal'
                            ? '提案先行'
                            : '仅汇报'}
                      </span>
                      {activeCount > 0 ? (
                        <span className={`${styles.pill} ${styles.pillRun}`}>
                          {activeCount} 个未归档任务
                        </span>
                      ) : null}
                    </div>
                    <div className={styles.rowActs} style={{ justifyContent: 'space-between' }}>
                      <span className={styles.cardHint}>
                        {job.lastStatus !== undefined ? `上次：${job.lastStatus}` : '尚未运行'}
                      </span>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                        disabled={props.disabled}
                        onClick={e => {
                          e.stopPropagation()
                          void props.onRunCronNow(job.id)
                        }}
                      >
                        立即运行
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
