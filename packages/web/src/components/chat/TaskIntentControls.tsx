import {
  hasInplaceBranchDrift,
  TASK_INTENTS,
  type InplaceBranchHealth,
  type TaskDeliveryState,
  type TaskIntent,
  type TaskRemoteStatus,
  type TaskSetIntentResponse,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import { TASK_CI_UI } from '../../copy'

export const TASK_INTENT_UI: Record<
  TaskIntent,
  { label: string; shortLabel: string; hint: string; badgeTone?: 'warn' }
> = {
  execute: {
    label: '执行',
    shortLabel: '执行',
    hint: '常规执行与交付（Git 远端项目遵循四层 PR 策略，非 Git 项目按主目录或副本回写）',
  },
  plan: {
    label: '方案设计',
    shortLabel: '方案',
    hint: '允许编写计划文档，暂挂自动交付与回写，可随时一键晋升为执行阶段',
    badgeTone: 'warn',
  },
  explore: {
    label: '只读调研',
    shortLabel: '调研',
    hint: '强制只读模式，禁止修改代码、push、创建 PR 或回写主目录',
  },
  ops: {
    label: '设备运维',
    shortLabel: '运维',
    hint: '设备级运维与诊断任务，原地执行且无 PR 或本地合并交付流程',
  },
}

const PICKABLE_TASK_INTENTS: readonly TaskIntent[] = TASK_INTENTS.filter(i => i !== 'ops')

export function formatIntentSwitchToast(
  mode: TaskSetIntentResponse['effectiveDeliveryMode'],
): string {
  const modeLabel =
    mode === 'autopilot'
      ? '自动托管 (autopilot)'
      : mode === 'prompt'
        ? '收尾确认 (prompt)'
        : mode === 'manual'
          ? '手动交付 (manual)'
          : '无远端 PR 交付'
  return `已热切换为执行阶段（生效交付策略：${modeLabel}）`
}

export function TaskIntentPicker({
  value,
  disabled,
  onChange,
}: {
  value: TaskIntent
  disabled: boolean
  onChange: (next: TaskIntent) => void
}): ReactNode {
  return (
    <div
      className="task-draft-modes compact"
      role="radiogroup"
      aria-label="任务意图阶段"
      data-testid="draft-intent-group"
    >
      {PICKABLE_TASK_INTENTS.map(intent => {
        const meta = TASK_INTENT_UI[intent]
        return (
          <button
            key={intent}
            type="button"
            role="radio"
            aria-checked={value === intent}
            className={`chip${value === intent ? ' on' : ''}`}
            disabled={disabled}
            data-testid={`draft-intent-${intent}`}
            title={meta.hint}
            onClick={() => onChange(intent)}
          >
            {meta.shortLabel}
          </button>
        )
      })}
    </div>
  )
}

export function TaskIntentBadge({ intent }: { intent: TaskIntent }): ReactNode {
  const meta = TASK_INTENT_UI[intent]
  return (
    <span
      className={`task-ctx-badge${meta.badgeTone !== undefined ? ` ${meta.badgeTone}` : ''}`}
      data-testid="task-intent-badge"
      data-intent={intent}
      title={meta.hint}
    >
      {meta.label}
    </span>
  )
}

export function TaskInplaceBranchBadge({
  health,
}: {
  health?: InplaceBranchHealth
}): ReactNode {
  if (!hasInplaceBranchDrift(health) || health === undefined) return null
  const isDetached = health.isDetached === true
  const current = health.currentBranch
  const defBranch = health.defaultBranch
  const behind = health.behindDefaultBranch ?? 0
  const label = isDetached
    ? behind > 0
      ? `主目录 detached HEAD · 落后 ${behind}`
      : '主目录 detached HEAD'
    : current !== undefined && defBranch !== undefined && current !== defBranch
      ? behind > 0
        ? `主目录分支: ${current} · 落后 ${behind}`
        : `主目录分支: ${current}`
      : `主目录落后 ${defBranch ?? '默认分支'} ${behind} 提交`
  const detailParts: string[] = [
    isDetached
      ? '主目录处于 detached HEAD'
      : `主目录当前分支为 ${current ?? 'HEAD'}`,
  ]
  if (defBranch !== undefined) detailParts.push(`默认分支为 ${defBranch}`)
  if (behind > 0) detailParts.push(`落后 ${behind} 个提交`)
  if (health.dirty === true) detailParts.push('存在未提交改动')
  const tooltip = `${detailParts.join('，')}。当前只读目录文件可能非最新代码，核查最新源码可参考默认分支或晋升至最新 Worktree。`
  return (
    <span
      className="task-ctx-badge warn"
      data-testid="task-inplace-branch-warn"
      title={tooltip}
    >
      ⚠ {label}
    </span>
  )
}

export function TaskPromoteToExecuteButton({
  disabled,
  busy,
  onClick,
}: {
  disabled: boolean
  busy: boolean
  onClick: () => void
}): ReactNode {
  return (
    <button
      type="button"
      className="btn sm pri"
      disabled={disabled || busy}
      data-testid="task-intent-to-execute-btn"
      title="免重启热切换为执行阶段，并实时按四层策略生效交付模式"
      onClick={onClick}
    >
      {busy ? <span className="spin" aria-hidden="true" /> : null}
      转为执行
    </button>
  )
}

export function prPillText(pr: NonNullable<TaskRemoteStatus['pr']>): string {
  if (pr.state === 'merged') return TASK_CI_UI.prMerged(pr.number)
  if (pr.state === 'closed') return TASK_CI_UI.prClosed(pr.number)
  return pr.draft ? TASK_CI_UI.prDraft(pr.number) : TASK_CI_UI.prOpen(pr.number)
}

export function ciPillText(ci: TaskRemoteStatus['ci']): string {
  switch (ci.state) {
    case 'running':
      return TASK_CI_UI.ciRunning(ci.passed + ci.failed, ci.total)
    case 'pending':
      return TASK_CI_UI.ciPending
    case 'passed':
      return TASK_CI_UI.ciPassed(ci.passed, ci.total)
    case 'failed':
      return TASK_CI_UI.ciFailed(ci.failed, ci.total)
    case 'cancelled':
      return TASK_CI_UI.ciCancelled
    default:
      return TASK_CI_UI.ciNone
  }
}

export function deliveryPillText(delivery: TaskDeliveryState): string {
  switch (delivery.phase) {
    case 'watching':
      return delivery.policy.autoMerge
        ? TASK_CI_UI.deliveryWatchingAutoMerge
        : TASK_CI_UI.deliveryWatching
    case 'fixing_ci':
      return TASK_CI_UI.deliveryFixingCi(delivery.ciFixRounds, delivery.policy.maxCiFixRounds)
    case 'resolving_conflict':
      return TASK_CI_UI.deliveryResolvingConflict(
        delivery.conflictRounds,
        delivery.policy.maxConflictRounds,
      )
    case 'merging':
      return TASK_CI_UI.deliveryMerging
    case 'merged':
      return TASK_CI_UI.deliveryMerged
    case 'paused':
      return TASK_CI_UI.deliveryPaused
    default:
      return TASK_CI_UI.deliveryConfigureBtn
  }
}
