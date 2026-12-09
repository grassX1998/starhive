import {
  DEFAULT_ENGINE,
  humanizeInplaceLockedError,
  type CronActionMode,
  type CronEventTrigger,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentScope,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import styles from './HostAgentView.module.css'

export interface CronPanelProps {
  scope: HostAgentScope
  managedProjects?: readonly string[]
  focusedProjectPath?: string | null
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  disabled: boolean
  onUpsert: (job: CronJobUpsertInput) => Promise<boolean>
  onToggle: (jobId: string, enabled: boolean) => Promise<boolean>
  onDelete: (jobId: string) => Promise<boolean>
  onRunNow: (jobId: string) => Promise<boolean>
  onInspect?: (jobId: string) => void
}

export function CronPanel(props: CronPanelProps): ReactNode {
  const [showForm, setShowForm] = useState(false)
  const [targetProject, setTargetProject] = useState<string>(() =>
    props.scope.kind === 'project'
      ? props.scope.projectPath
      : (props.focusedProjectPath ?? props.managedProjects?.[0] ?? ''),
  )
  const [name, setName] = useState('每日凌晨架构与 Bug 定时检查')
  const [triggerKind, setTriggerKind] = useState<'schedule' | 'event'>('schedule')
  const [expr, setExpr] = useState('0 3 * * *')
  const [eventOn, setEventOn] = useState<CronEventTrigger>('ci_failed')
  const [engine, setEngine] = useState<EngineName>(DEFAULT_ENGINE)
  const [mode, setMode] = useState<CronActionMode>('task')
  const [requireGitChanges, setRequireGitChanges] = useState(true)
  const [promptTemplate, setPromptTemplate] = useState(
    '检查最近代码变更中的架构合理性、边界 Bug 与潜在并发风险，定好修复方案与验证计划供确认。',
  )
  const [busyKey, setBusyKey] = useState<string | null>(null)

  useEffect(() => {
    if (props.focusedProjectPath) setTargetProject(props.focusedProjectPath)
  }, [props.focusedProjectPath])

  const handleSubmit = async (): Promise<void> => {
    if (!name.trim() || !promptTemplate.trim()) return
    const effectiveScope: HostAgentScope =
      props.scope.kind === 'project'
        ? props.scope
        : targetProject.trim().length > 0
          ? { kind: 'project', projectPath: targetProject.trim() }
          : { kind: 'device' }
    setBusyKey('create')
    try {
      const ok = await props.onUpsert({
        scope: effectiveScope,
        name: name.trim(),
        enabled: true,
        trigger:
          triggerKind === 'schedule'
            ? {
                kind: 'schedule',
                expr: expr.trim(),
                timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
              }
            : { kind: 'event', on: eventOn },
        gate: { requireGitChangesSinceLastRun: requireGitChanges },
        action: {
          mode,
          engine,
          promptTemplate: promptTemplate.trim(),
        },
      })
      if (ok) setShowForm(false)
    } finally {
      setBusyKey(null)
    }
  }

  return (
    <>
      <div className={styles.cardRow}>
        <strong>定时 / 事件触发任务（{props.jobs.length}）</strong>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPrimary}`}
          disabled={props.disabled}
          onClick={() => setShowForm(v => !v)}
        >
          {showForm ? '取消新建' : '+ 新建定时任务'}
        </button>
      </div>

      {showForm ? (
        <div className={styles.card} data-testid="cron-create-form">
          <div className={styles.formGrid}>
            {props.scope.kind === 'device' ? (
              <select
                aria-label="任务作用范围"
                className={styles.select}
                style={{ maxWidth: 'none' }}
                value={targetProject}
                onChange={e => setTargetProject(e.target.value)}
              >
                <option value="">设备全局（无代码仓库）</option>
                {(props.managedProjects ?? []).map(proj => (
                  <option key={proj} value={proj}>
                    项目：{basename(proj)}（{proj}）
                  </option>
                ))}
              </select>
            ) : null}
            <input
              aria-label="任务名称"
              className={styles.select}
              style={{ maxWidth: 'none' }}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="任务名称"
            />
            <select
              aria-label="触发类型"
              className={styles.select}
              style={{ maxWidth: 'none' }}
              value={triggerKind}
              onChange={e => setTriggerKind(e.target.value as 'schedule' | 'event')}
            >
              <option value="schedule">定时触发（5 段 Cron）</option>
              <option value="event">事件触发（CI/PR）</option>
            </select>
            {triggerKind === 'schedule' ? (
              <input
                aria-label="Cron 表达式"
                className={styles.select}
                style={{ maxWidth: 'none' }}
                value={expr}
                onChange={e => setExpr(e.target.value)}
                placeholder="例如 0 3 * * *"
              />
            ) : (
              <select
                aria-label="触发事件"
                className={styles.select}
                style={{ maxWidth: 'none' }}
                value={eventOn}
                onChange={e => setEventOn(e.target.value as CronEventTrigger)}
              >
                <option value="ci_failed">CI 检查失败 (ci_failed)</option>
                <option value="task_merged">PR 合入主分支 (task_merged)</option>
              </select>
            )}
            <select
              aria-label="执行引擎"
              className={styles.select}
              style={{ maxWidth: 'none' }}
              value={engine}
              onChange={e => setEngine(e.target.value as EngineName)}
            >
              <option value="agy">执行引擎: agy</option>
              <option value="claude">执行引擎: claude</option>
              <option value="codex">执行引擎: codex</option>
              <option value="opencode">执行引擎: opencode</option>
            </select>
            <select
              aria-label="产出模式"
              className={styles.select}
              style={{ maxWidth: 'none' }}
              value={mode}
              onChange={e => setMode(e.target.value as CronActionMode)}
            >
              <option value="task">直接执行任务（可读写隔离任务）</option>
              <option value="proposal">提案模式（定方案待你确认）</option>
              <option value="report_only">仅汇报</option>
            </select>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
              <input
                type="checkbox"
                checked={requireGitChanges}
                onChange={e => setRequireGitChanges(e.target.checked)}
              />
              无新提交时 0 Token 跳过
            </label>
          </div>
          <textarea
            aria-label="任务提示词"
            className={styles.input}
            value={promptTemplate}
            onChange={e => setPromptTemplate(e.target.value)}
            rows={3}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPrimary}`}
              disabled={props.disabled || busyKey === 'create'}
              onClick={() => void handleSubmit()}
            >
              保存定时任务
            </button>
          </div>
        </div>
      ) : null}

      {props.jobs.length === 0 ? (
        <div className={styles.card}>
          <span className={styles.muted}>暂无定时任务。可点击上方新建，或直接对 Host Agent 说“每天凌晨 3 点检查架构和 Bug”。</span>
        </div>
      ) : (
        props.jobs.map(job => {
          const busy = props.disabled || busyKey === job.id
          const trig = job.trigger.kind === 'schedule' ? job.trigger.expr : `event:${job.trigger.on}`
          return (
            <div key={job.id} className={styles.card} data-testid={`cron-card-${job.id}`}>
              <div className={styles.cardRow}>
                <div>
                  <strong>{job.name}</strong>{' '}
                  <span className={styles.badge}>
                    {job.scope.kind === 'project' ? basename(job.scope.projectPath) : '设备全局'}
                  </span>{' '}
                  <span className={styles.badge}>{trig}</span>{' '}
                  <span className={styles.badge}>{job.action.engine}</span>{' '}
                  <span className={`${styles.badge} ${job.pausedReason ? styles.badgeWarn : ''}`}>
                    {job.enabled ? '启用中' : '已暂停'}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {props.onInspect !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => props.onInspect?.(job.id)}
                    >
                      查看详情
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={busy}
                    onClick={async () => {
                      setBusyKey(job.id)
                      try {
                        await props.onRunNow(job.id)
                      } finally {
                        setBusyKey(null)
                      }
                    }}
                  >
                    立即运行
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={busy}
                    onClick={async () => {
                      setBusyKey(job.id)
                      try {
                        await props.onToggle(job.id, !job.enabled)
                      } finally {
                        setBusyKey(null)
                      }
                    }}
                  >
                    {job.enabled ? '暂停' : '启用'}
                  </button>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnDanger}`}
                    disabled={busy}
                    onClick={async () => {
                      setBusyKey(job.id)
                      try {
                        await props.onDelete(job.id)
                      } finally {
                        setBusyKey(null)
                      }
                    }}
                  >
                    删除
                  </button>
                </div>
              </div>
              {job.lastSummary ? (
                <div className={styles.muted}>
                  上次状态：{job.lastStatus ?? '未知'} · {job.lastSummary}
                </div>
              ) : null}
              {job.pausedReason ? (
                <div className={styles.msgError}>{job.pausedReason}</div>
              ) : null}
            </div>
          )
        })
      )}

      {props.recentRuns.length > 0 ? (
        <div className={styles.card}>
          <strong>最近执行记录（{props.recentRuns.length}）</strong>
          {props.recentRuns
            .slice(-6)
            .reverse()
            .map(run => (
              <div key={run.runId} className={styles.muted}>
                [{run.status}] {run.startedAt.slice(0, 19).replace('T', ' ')} ({run.triggerSource}) —{' '}
                {run.summary ?? run.gateReason ?? (run.error !== undefined ? humanizeInplaceLockedError(run.error) : undefined) ?? '-'}
              </div>
            ))}
        </div>
      ) : null}
    </>
  )
}
