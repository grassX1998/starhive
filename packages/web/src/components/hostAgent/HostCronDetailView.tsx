import {
  humanizeInplaceLockedError,
  type CronJob,
  type CronRunRecord,
  type CronRunStatus,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import styles from './HostWorkspace.module.css'
import {
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  taskPrimaryStatus,
  type HostTaskPrimaryStatus,
} from './taskDigestStatus'

export interface ResolvedCronActiveTask {
  task: HostAgentTaskDigest
  proposalTitle?: string
}

/**
 * 关联指定定时任务触发的所有未归档活跃任务：
 * 1. 通过该定时任务产出的提案（sourceCronJobId === jobId）批准派发的执行任务（dispatchedTaskChatId）；
 * 2. 通过该定时任务最近运行记录关联的活跃调研会话（scoutChatId，若未归档且处于活跃列表）。
 */
export function resolveCronActiveTasks(
  jobId: string,
  proposals: readonly HostProposal[],
  tasks: readonly HostAgentTaskDigest[],
  recentRuns: readonly CronRunRecord[],
): ResolvedCronActiveTask[] {
  const proposalByChatId = new Map<string, HostProposal>()
  const relatedChatIds = new Set<string>()

  for (const prop of proposals) {
    if (prop.sourceCronJobId === jobId && prop.dispatchedTaskChatId !== undefined) {
      relatedChatIds.add(prop.dispatchedTaskChatId)
      if (!proposalByChatId.has(prop.dispatchedTaskChatId)) {
        proposalByChatId.set(prop.dispatchedTaskChatId, prop)
      }
    }
  }

  for (const run of recentRuns) {
    if (run.jobId === jobId && run.scoutChatId !== undefined) {
      relatedChatIds.add(run.scoutChatId)
    }
  }

  if (relatedChatIds.size === 0) return []

  const matched: ResolvedCronActiveTask[] = []
  for (const task of tasks) {
    if (!relatedChatIds.has(task.chatId)) continue
    const prop = proposalByChatId.get(task.chatId)
    matched.push({
      task,
      ...(prop !== undefined ? { proposalTitle: prop.title } : {}),
    })
  }
  matched.sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt))
  return matched
}

const RUN_STATUS_LABEL: Record<CronRunStatus, string> = {
  running: '运行中',
  skipped: '已跳过',
  scouted: '已产出提案',
  reported: '已汇报',
  completed: '已完成',
  failed: '执行失败',
  timed_out: '已超时',
}

const TRIGGER_SOURCE_LABEL: Record<CronRunRecord['triggerSource'], string> = {
  schedule: '定时触发',
  event: '事件触发',
  manual: '手动运行',
}

function formatDateTime(iso?: string): string {
  if (!iso) return '—'
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return iso
  return new Date(ts).toLocaleString('zh-CN', { hour12: false })
}

function formatDurationMs(ms?: number): string {
  if (ms === undefined) return '—'
  if (ms < 1000) return `${ms}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `${min}m ${rem}s` : `${min}m`
}

function statusPillClass(status: HostTaskPrimaryStatus): string {
  switch (status) {
    case 'blocked':
    case 'unconfirmed':
      return `${styles.pill} ${styles.pillWarn}`
    case 'running':
    case 'subrunning':
    case 'auto_merging':
      return `${styles.pill} ${styles.pillRun}`
    case 'merged':
      return `${styles.pill} ${styles.pillOk}`
    default:
      return styles.pill ?? ''
  }
}

function describeGate(job: CronJob): string {
  const parts: string[] = []
  const gate = job.gate
  if (gate?.requireGitChangesSinceLastRun !== false && job.scope.kind === 'project') {
    parts.push('仅 Git 有新提交时触发')
  }
  if (gate?.requireDirChangesSinceLastRun === true) {
    parts.push('目录内容有变更时触发')
  }
  if (gate?.command) {
    const mode = gate.commandTriggerOn === 'zero' ? '退出码 0 触发' : '退出码非 0 触发'
    parts.push(`预检命令：${gate.command}（${mode}）`)
  }
  return parts.length > 0 ? parts.join('；') : '无前置门控（每次均触发）'
}

export interface HostCronDetailViewProps {
  job: CronJob
  tasks: readonly HostAgentTaskDigest[]
  confirmations: readonly HostAgentTaskConfirmation[]
  proposals: readonly HostProposal[]
  recentRuns: readonly CronRunRecord[]
  disabled: boolean
  onToggle: (jobId: string, enabled: boolean) => Promise<boolean>
  onRunNow: (jobId: string) => Promise<boolean>
  onManageCrons: () => void
  onPreviewTask: (chatId: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onInspectProposal: (proposalId: string) => void
  onToast?: (message: string) => void
}

export function HostCronDetailView(props: HostCronDetailViewProps): ReactNode {
  const { job } = props
  const [busyAction, setBusyAction] = useState<'run' | 'toggle' | null>(null)

  const activeTasks = resolveCronActiveTasks(job.id, props.proposals, props.tasks, props.recentRuns)
  const pendingProposals = props.proposals.filter(
    p => p.sourceCronJobId === job.id && p.status === 'pending',
  )
  const jobRuns = props.recentRuns.filter(r => r.jobId === job.id).slice(0, 5)
  const pendingConfByChat = new Map<string, HostAgentTaskConfirmation>()
  for (const conf of props.confirmations) {
    if (conf.state === 'pending' && !pendingConfByChat.has(conf.taskRef.chatId)) {
      pendingConfByChat.set(conf.taskRef.chatId, conf)
    }
  }

  const triggerText =
    job.trigger.kind === 'schedule'
      ? `${job.trigger.expr}${job.trigger.timezone ? ` (${job.trigger.timezone})` : ''}`
      : `事件：${job.trigger.on}`
  const scopeText =
    job.scope.kind === 'project'
      ? `${basename(job.scope.projectPath)}（${job.scope.projectPath}）`
      : '设备全局'
  const engineText = job.action.model
    ? `${job.action.engine} / ${job.action.model}`
    : job.action.engine
  const actionDisabled = props.disabled || busyAction !== null

  const handleCopyPrompt = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(job.action.promptTemplate)
      props.onToast?.('已复制定时任务 Prompt')
    } catch {
      props.onToast?.('复制失败，请手动选中复制')
    }
  }

  return (
    <div className={styles.docShell} data-testid="host-canvas-cron-detail">
      <div className={styles.docHead}>
        <div style={{ minWidth: 0, flex: '1 1 280px' }}>
          <h2 className={styles.docTitle}>{job.name}</h2>
          <div className={styles.docSub}>
            <span
              className={`${styles.pill} ${
                job.pausedReason ? styles.pillWarn : job.enabled ? styles.pillOk : ''
              }`}
            >
              {job.pausedReason ? '已熔断暂停' : job.enabled ? '启用中' : '已暂停'}
            </span>
            <span className={styles.pill}>
              {job.scope.kind === 'project' ? basename(job.scope.projectPath) : '设备全局'}
            </span>
            <span className={styles.branchTag}>{triggerText}</span>
            <span className={styles.pill}>{engineText}</span>
            <span className={styles.pill}>
              {job.action.mode === 'task'
                ? '直接执行'
                : job.action.mode === 'plan'
                  ? '方案先行'
                  : '仅汇报'}
            </span>
          </div>
        </div>
        <div className={styles.actionRow}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
            disabled={actionDisabled}
            onClick={async () => {
              setBusyAction('run')
              try {
                await props.onRunNow(job.id)
              } finally {
                setBusyAction(null)
              }
            }}
          >
            {busyAction === 'run' ? '运行中…' : '立即运行'}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs}`}
            disabled={actionDisabled}
            onClick={async () => {
              setBusyAction('toggle')
              try {
                await props.onToggle(job.id, !job.enabled)
              } finally {
                setBusyAction(null)
              }
            }}
          >
            {job.enabled ? '暂停' : '启用'}
          </button>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            disabled={props.disabled}
            onClick={props.onManageCrons}
          >
            管理配置
          </button>
        </div>
      </div>

      {job.pausedReason ? (
        <div className={styles.cronWarnBanner} role="status">
          <strong>暂停原因：</strong>
          {job.pausedReason}
        </div>
      ) : null}

      {job.description ? (
        <div className={styles.docSec}>
          <h4 className={styles.docSecTitle}>任务说明</h4>
          <p className={styles.docText}>{job.description}</p>
        </div>
      ) : null}

      <div className={styles.docSec} data-testid="cron-detail-config">
        <h4 className={styles.docSecTitle}>关键配置与运行状态</h4>
        <div className={styles.cronMetaGrid}>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>作用范围</span>
            <span className={styles.cronMetaVal}>{scopeText}</span>
          </div>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>触发规则</span>
            <span className={styles.cronMetaVal}>{triggerText}</span>
          </div>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>前置门控</span>
            <span className={styles.cronMetaVal}>{describeGate(job)}</span>
          </div>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>安全护栏</span>
            <span className={styles.cronMetaVal}>
              超时 {formatDurationMs(job.guardrails.timeoutMs)} · 连续失败{' '}
              {job.consecutiveFailures}/{job.guardrails.maxConsecutiveFailures} 次熔断
            </span>
          </div>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>上次运行</span>
            <span className={styles.cronMetaVal}>
              {job.lastRunAt
                ? `${formatDateTime(job.lastRunAt)}（${
                    job.lastStatus ? RUN_STATUS_LABEL[job.lastStatus] : '未知'
                  }）`
                : '尚未运行'}
            </span>
          </div>
          <div className={styles.cronMetaItem}>
            <span className={styles.cronMetaLabel}>下次预计运行</span>
            <span className={styles.cronMetaVal}>
              {job.enabled ? formatDateTime(job.nextRunAt) : '已暂停'}
            </span>
          </div>
        </div>
        {job.lastSummary ? (
          <div className={styles.docDivider}>
            <span className={styles.cronMetaLabel}>上次结果摘要</span>
            <p className={styles.docText} style={{ marginTop: 4 }}>
              {job.lastSummary}
            </p>
          </div>
        ) : null}
      </div>

      <div className={styles.docSec} data-testid="cron-detail-prompt">
        <div className={styles.cronSecHead}>
          <h4 className={styles.docSecTitle}>Prompt 模板（promptTemplate）</h4>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
            onClick={() => void handleCopyPrompt()}
          >
            复制 Prompt
          </button>
        </div>
        <pre className={styles.cronPromptPre}>{job.action.promptTemplate}</pre>
      </div>

      <div className={styles.docSec} data-testid="cron-detail-active-tasks">
        <div className={styles.cronSecHead}>
          <h4 className={styles.docSecTitle}>触发的未归档任务（{activeTasks.length}）</h4>
        </div>
        {activeTasks.length === 0 ? (
          <div className={styles.emptyCard} style={{ padding: '4px 0' }}>
            暂无由该定时任务触发的未归档任务。
          </div>
        ) : (
          <div className={styles.cronList}>
            {activeTasks.map(({ task, proposalTitle }) => {
              const conf = pendingConfByChat.get(task.chatId)
              const primary = taskPrimaryStatus(task, conf !== undefined)
              const ciBadge = secondaryCiBadgeOf(task)
              return (
                <div
                  key={task.chatId}
                  role="button"
                  tabIndex={0}
                  data-testid={`cron-active-task-${task.chatId}`}
                  className={`${styles.cronListItem} ${styles.cronListItemClickable}`}
                  onClick={() => props.onPreviewTask(task.chatId)}
                  onKeyDown={e => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault()
                      props.onPreviewTask(task.chatId)
                    }
                  }}
                >
                  <div className={styles.rowTop}>
                    <span className={styles.rowTitle} title={task.title}>
                      {task.title}
                    </span>
                    <div className={styles.rowBadges}>
                      <span className={statusPillClass(primary)}>
                        {primaryBadgeLabel(task, primary, conf)}
                      </span>
                      {ciBadge !== null ? (
                        <span
                          className={`${styles.pill} ${
                            ciBadge.tone === 'err'
                              ? styles.pillErr
                              : ciBadge.tone === 'ok'
                                ? styles.pillOk
                                : ciBadge.tone === 'run'
                                  ? styles.pillRun
                                  : ''
                          }`}
                        >
                          {ciBadge.label}
                        </span>
                      ) : null}
                    </div>
                  </div>
                  <div className={styles.rowMeta}>
                    <span className={styles.pill}>{basename(task.projectPath)}</span>
                    {task.branch ? <span className={styles.branchTag}>{task.branch}</span> : null}
                    {task.prNumber !== undefined ? (
                      <span className={styles.pill}>PR #{task.prNumber}</span>
                    ) : null}
                    {proposalTitle ? (
                      <span className={styles.cardHint} title={proposalTitle}>
                        来自提案：{proposalTitle}
                      </span>
                    ) : null}
                  </div>
                  <div className={styles.rowActs} style={{ justifyContent: 'flex-end', gap: 6 }}>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                      onClick={e => {
                        e.stopPropagation()
                        props.onPreviewTask(task.chatId)
                      }}
                    >
                      查看进展
                    </button>
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                      onClick={e => {
                        e.stopPropagation()
                        props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                      }}
                    >
                      进入任务
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {pendingProposals.length > 0 ? (
        <div className={styles.docSec} data-testid="cron-detail-pending-proposals">
          <h4 className={styles.docSecTitle}>待审提案（{pendingProposals.length}）</h4>
          <div className={styles.cronList}>
            {pendingProposals.map(prop => (
              <div
                key={prop.id}
                role="button"
                tabIndex={0}
                className={`${styles.cronListItem} ${styles.cronListItemClickable}`}
                onClick={() => props.onInspectProposal(prop.id)}
                onKeyDown={e => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    props.onInspectProposal(prop.id)
                  }
                }}
              >
                <div className={styles.rowTop}>
                  <span className={styles.rowTitle} title={prop.title}>
                    {prop.title}
                  </span>
                  <span className={`${styles.pill} ${styles.pillWarn}`}>{prop.severity}</span>
                </div>
                <div className={styles.cardHint} style={{ whiteSpace: 'normal' }}>
                  {prop.summary}
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {jobRuns.length > 0 ? (
        <div className={styles.docSec} data-testid="cron-detail-recent-runs">
          <h4 className={styles.docSecTitle}>最近运行记录（{jobRuns.length}）</h4>
          <div className={styles.cronList}>
            {jobRuns.map(run => (
              <div key={run.runId} className={styles.cronListItem}>
                <div className={styles.rowTop}>
                  <span className={styles.rowTitle}>
                    {RUN_STATUS_LABEL[run.status]} · {TRIGGER_SOURCE_LABEL[run.triggerSource]}
                  </span>
                  <span className={styles.cardHint}>
                    {formatDateTime(run.startedAt)} · {formatDurationMs(run.durationMs)}
                  </span>
                </div>
                {run.summary || run.gateReason || run.error ? (
                  <div className={styles.cardHint} style={{ whiteSpace: 'normal' }}>
                    {run.error !== undefined
                      ? humanizeInplaceLockedError(run.error)
                      : (run.summary ?? run.gateReason)}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
