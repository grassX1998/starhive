import type {
  TaskTriggerAction,
  TaskTriggerCondition,
  TaskTriggerEvent,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerStatus,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import {
  TRIGGER_CONDITION_KIND_LABELS,
  TRIGGER_EVENT_LABELS,
  TRIGGER_STATUS_META,
  describeTriggerAction,
  formatTriggerCategoryLabel,
  formatTriggerClock,
  formatTriggerCountdown,
  formatTriggerEvents,
  formatTriggerTime,
  getBarrierProgress,
  isSystemTriggerCategory,
  isTriggerActiveStatus,
  isTriggerCancellableStatus,
  resolveTriggerTaskInfo,
  type TriggerStatusTone,
} from './taskTriggerFormat'
import styles from './TaskTriggerCard.module.css'

/**
 * 历史对话流内联卡片回落快照：
 * 当实时 trigger 列表尚未同步或已被清理时，允许直接渲染创建时的静态快照。
 */
export interface TaskTriggerCardSnapshot {
  readonly id: string
  readonly name?: string
  readonly status?: TaskTriggerStatus
  readonly when?: TaskTriggerCondition
  readonly then?: TaskTriggerAction
  readonly summary?: string
  readonly expiresAt?: string
  readonly createdAt?: string
}

export interface TaskTriggerCardProps {
  /** 实时触发器记录（优先渲染）。 */
  trigger?: TaskTriggerRecord
  /** 实时记录缺失时的静态快照回落。 */
  snapshot?: TaskTriggerCardSnapshot
  /** 关联最新一次执行记录（用于展示触发结果摘要）。 */
  recentRun?: TaskTriggerRunRecord
  /** 渲染形态：`panel` 右侧工作区扁平列表条目；`inline` 对话流/抽屉独立内联卡片。 */
  variant?: 'panel' | 'inline'
  /** 可选任务标题映射（chatId -> title），用于兜底替代原始短 ID。 */
  taskTitles?: Readonly<Record<string, string>>
  /** 后端补齐的任务元数据字典（优先于 taskTitles，含项目短名与归档态）。 */
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  /** 可选外部当前时间戳（ms），主要用于单测确定性校验倒计时。 */
  nowMs?: number
  disabled?: boolean
  defaultExpanded?: boolean
  onCancel?: (triggerId: string) => Promise<boolean> | boolean | void
  onOpenTask?: (chatId: string, deviceId?: string) => void
}

const TONE_CLASS: Readonly<Record<TriggerStatusTone, string>> = {
  waiting: styles.toneWaiting!,
  delayed: styles.toneDelayed!,
  running: styles.toneRunning!,
  ok: styles.toneOk!,
  err: styles.toneErr!,
  warn: styles.toneWarn!,
  muted: styles.toneMuted!,
}

const INLINE_ACCENT_CLASS: Readonly<Record<TriggerStatusTone, string>> = {
  waiting: styles.inlineWaiting!,
  delayed: styles.inlineDelayed!,
  running: styles.inlineRunning!,
  ok: styles.inlineOk!,
  err: styles.inlineErr!,
  warn: styles.inlineWarn!,
  muted: styles.inlineMuted!,
}

export function TaskTriggerCard(props: TaskTriggerCardProps): ReactNode {
  const {
    trigger,
    snapshot,
    recentRun,
    variant = 'panel',
    taskTitles,
    taskMeta,
    nowMs: controlledNowMs,
    disabled = false,
    defaultExpanded = false,
    onCancel,
    onOpenTask,
  } = props

  const [expanded, setExpanded] = useState(defaultExpanded)
  const [confirmingCancel, setConfirmingCancel] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [tickNowMs, setTickNowMs] = useState(() => controlledNowMs ?? Date.now())

  const isSnapshotFallback = trigger === undefined && snapshot !== undefined
  const effectiveId = trigger?.id ?? snapshot?.id ?? ''
  const effectiveStatus: TaskTriggerStatus = trigger?.status ?? snapshot?.status ?? 'pending'
  const effectiveWhen = trigger?.when ?? snapshot?.when
  const effectiveThen = trigger?.then ?? snapshot?.then
  const effectiveExpiresAt = trigger?.expiresAt ?? snapshot?.expiresAt
  const effectiveDelayedUntil = trigger?.delayedUntil
  const statusMeta = TRIGGER_STATUS_META[effectiveStatus]
  const isSystem = isSystemTriggerCategory(trigger?.category)

  const needsLiveTicker =
    controlledNowMs === undefined &&
    isTriggerActiveStatus(effectiveStatus) &&
    (effectiveWhen?.kind === 'timer' ||
      effectiveDelayedUntil !== undefined ||
      effectiveExpiresAt !== undefined)

  useEffect(() => {
    if (!needsLiveTicker) return
    const timer = setInterval(() => setTickNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [needsLiveTicker])

  // 状态离开可取消态时自动复位二次确认
  useEffect(() => {
    if (!isTriggerCancellableStatus(effectiveStatus)) {
      setConfirmingCancel(false)
    }
  }, [effectiveStatus])

  if (trigger === undefined && snapshot === undefined) return null

  const nowMs = controlledNowMs ?? tickNowMs
  const displayName =
    trigger?.name ??
    snapshot?.name ??
    (effectiveWhen !== undefined ? TRIGGER_CONDITION_KIND_LABELS[effectiveWhen.kind] : '联动触发器')

  const canCancel =
    !isSnapshotFallback &&
    onCancel !== undefined &&
    isTriggerCancellableStatus(effectiveStatus) &&
    !disabled

  const handleConfirmCancel = async (): Promise<void> => {
    if (!onCancel || cancelling || effectiveId === '') return
    setCancelling(true)
    try {
      await onCancel(effectiveId)
      setConfirmingCancel(false)
    } finally {
      setCancelling(false)
    }
  }

  const renderTaskRef = (chatId: string, deviceId?: string): ReactNode => {
    const info = resolveTriggerTaskInfo(chatId, taskTitles, taskMeta)
    const remoteNodeLabel = info.deviceHostname ?? (deviceId !== undefined && deviceId.length > 0 ? deviceId : undefined)
    const displayLabel = remoteNodeLabel !== undefined ? `[${remoteNodeLabel}] ${info.label}` : info.label
    if (info.archived) {
      return (
        <span
          className={styles.taskArchived}
          title={`已归档任务：${displayLabel} (${chatId})`}
          data-testid={`trigger-task-archived-${chatId}`}
        >
          <span className={styles.taskArchivedName}>{displayLabel}</span>
          <span className={styles.archivedPill}>已归档</span>
        </span>
      )
    }
    if (onOpenTask === undefined) {
      return (
        <span className={styles.taskStatic} title={`${displayLabel} (${chatId})`}>
          {displayLabel}
        </span>
      )
    }
    return (
      <button
        type="button"
        className={styles.taskLink}
        title={`打开任务 ${displayLabel} (${chatId})`}
        data-testid={`trigger-task-link-${chatId}`}
        onClick={e => {
          e.stopPropagation()
          onOpenTask(chatId, deviceId)
        }}
      >
        {displayLabel}
      </button>
    )
  }

  const renderEventChips = (events: readonly TaskTriggerEvent[]): ReactNode => {
    const labels = events.map(ev => TRIGGER_EVENT_LABELS[ev] ?? ev)
    if (labels.length <= 2) {
      return labels.map(label => (
        <span key={label} className={styles.eventChip}>
          {label}
        </span>
      ))
    }
    const head = labels.slice(0, 2)
    const rest = labels.slice(2)
    return (
      <>
        {head.map(label => (
          <span key={label} className={styles.eventChip}>
            {label}
          </span>
        ))}
        <span className={styles.eventMore} title={`其余监听事件：${rest.join(' / ')}`}>
          +{rest.length}
        </span>
      </>
    )
  }

  const renderWhenRow = (when: TaskTriggerCondition): ReactNode => {
    if (when.kind === 'task_event') {
      return (
        <div className={styles.flowLine} data-testid="trigger-when-capsule">
          <span className={styles.flowLead}>当</span>
          <div className={styles.flowContent}>
            {renderTaskRef(when.target.chatId, when.target.deviceId)}
            {renderEventChips(when.on)}
            {when.afterDelaySeconds !== undefined && when.afterDelaySeconds > 0 ? (
              <span className={styles.timeMuted}>+{when.afterDelaySeconds}s</span>
            ) : null}
          </div>
        </div>
      )
    }

    if (when.kind === 'task_barrier') {
      const progress = getBarrierProgress(when, taskTitles, taskMeta)
      const pct =
        progress.totalCount > 0
          ? Math.min(100, Math.round((progress.satisfiedCount / progress.totalCount) * 100))
          : 0
      const done =
        progress.mode === 'any'
          ? progress.satisfiedCount > 0
          : progress.satisfiedCount >= progress.totalCount
      return (
        <div className={styles.flowLine} data-testid="trigger-when-capsule">
          <span className={styles.flowLead}>当</span>
          <div className={styles.flowContent}>
            <span className={styles.verbText}>
              {progress.mode === 'any' ? '任一达成' : '全部达成'}
            </span>
            <span className={styles.barrierProgress} data-testid="trigger-barrier-progress">
              <span className={styles.barrierTrack}>
                <span
                  className={`${styles.barrierFill}${done ? ` ${styles.barrierFillDone}` : ''}`}
                  style={{ width: `${pct}%` }}
                />
              </span>
              <span className={styles.barrierRatio}>
                {progress.satisfiedCount}/{progress.totalCount}
              </span>
            </span>
            {renderEventChips(when.on)}
          </div>
        </div>
      )
    }

    if (when.kind === 'timer') {
      const countdown = formatTriggerCountdown(when.fireAt, nowMs)
      return (
        <div className={styles.flowLine} data-testid="trigger-when-capsule">
          <span className={styles.flowLead}>当</span>
          <div className={styles.flowContent}>
            <span className={styles.timerNum} data-testid="trigger-timer-countdown">
              {countdown}
            </span>
            <span className={styles.timeMuted}>（{formatTriggerClock(when.fireAt)} 触发）</span>
          </div>
        </div>
      )
    }

    return (
      <div className={styles.flowLine} data-testid="trigger-when-capsule">
        <span className={styles.flowLead}>当</span>
        <div className={styles.flowContent}>
          <span className={styles.verbText}>节点升级</span>
          <span className={styles.timeMuted}>
            {when.baselineVersion}
            {when.expectedMinVersion ? ` → ≥${when.expectedMinVersion}` : ''}
          </span>
        </div>
      </div>
    )
  }

  const renderThenRow = (then: TaskTriggerAction): ReactNode => {
    const desc = describeTriggerAction(then, taskTitles, taskMeta)
    return (
      <>
        <div className={styles.flowLine} data-testid="trigger-then-capsule">
          <span className={styles.flowLead}>↳</span>
          <div className={styles.flowContent}>
            <span className={styles.verbText}>{desc.verbLabel}</span>
            {desc.targetChatId !== undefined ? (
              renderTaskRef(desc.targetChatId, desc.targetDeviceId)
            ) : then.kind === 'create_task' ? (
              <>
                <span className={styles.targetTitle} title={desc.targetLabel}>
                  「{desc.targetLabel}」
                </span>
                {desc.projectName !== undefined ? (
                  <span className={styles.projTag}>{desc.projectName}</span>
                ) : null}
              </>
            ) : null}
          </div>
        </div>
        {desc.snippet !== undefined ? (
          <div className={styles.actionSnippet} title={desc.snippet} data-testid="trigger-action-snippet">
            “{desc.snippet}”
          </div>
        ) : null}
      </>
    )
  }

  const actionDesc = effectiveThen ? describeTriggerAction(effectiveThen, taskTitles, taskMeta) : null
  const barrierProgress =
    effectiveWhen?.kind === 'task_barrier'
      ? getBarrierProgress(effectiveWhen, taskTitles, taskMeta)
      : null

  // 底栏精炼核心状态信息（只展示最重要 1 条，避免窄栏折行杂乱）
  let footToneClass = ''
  let footText = ''
  let footTestId: string | undefined
  if (effectiveStatus === 'delayed' && effectiveDelayedUntil !== undefined) {
    footText = `延迟 ${formatTriggerCountdown(effectiveDelayedUntil, nowMs)}`
    footTestId = 'trigger-delayed-countdown'
  } else if (effectiveStatus === 'failed' && trigger?.lastError !== undefined) {
    footToneClass = styles.footErr!
    footText = `失败：${trigger.lastError}`
  } else if (effectiveStatus === 'fired' && recentRun !== undefined) {
    footToneClass = styles.footOk!
    footText = `${formatTriggerTime(recentRun.at)} · ${recentRun.summary}`
  } else if (effectiveStatus === 'fired' && trigger?.firedAt !== undefined) {
    footToneClass = styles.footOk!
    footText = `触发于 ${formatTriggerTime(trigger.firedAt)}`
  } else if (effectiveStatus === 'cancelled' && trigger?.cancelReason !== undefined) {
    footText = trigger.cancelReason
  } else if (isTriggerActiveStatus(effectiveStatus) && effectiveExpiresAt !== undefined) {
    footText = `${formatTriggerCountdown(effectiveExpiresAt, nowMs)}过期`
  }

  const rootClassName = [
    variant === 'inline' ? styles.cardInline : styles.cardPanel,
    variant === 'inline' ? INLINE_ACCENT_CLASS[statusMeta.tone] : '',
    !statusMeta.active && variant === 'panel' ? styles.cardMuted : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div
      className={rootClassName}
      data-testid={`task-trigger-card-${effectiveId}`}
      data-variant={variant}
      data-status={effectiveStatus}
      data-snapshot={isSnapshotFallback ? 'true' : 'false'}
    >
      <div className={styles.header}>
        <div className={styles.titleGroup}>
          <span className={styles.title} title={displayName}>
            {displayName}
          </span>
          {isSystem ? (
            <span className={styles.sysTag} data-testid="trigger-system-badge">
              系统内部
            </span>
          ) : null}
          {isSnapshotFallback ? (
            <span className={styles.snapshotTag} data-testid="trigger-snapshot-badge">
              快照
            </span>
          ) : null}
        </div>
        <span
          className={`${styles.statusText} ${TONE_CLASS[statusMeta.tone]}`}
          title={statusMeta.label}
          data-testid="trigger-status-badge"
        >
          <span className={styles.statusDot} />
          {statusMeta.shortLabel}
        </span>
      </div>

      {effectiveWhen !== undefined && effectiveThen !== undefined ? (
        <div className={styles.flowBlock}>
          {renderWhenRow(effectiveWhen)}
          {renderThenRow(effectiveThen)}
        </div>
      ) : snapshot?.summary !== undefined ? (
        <div className={styles.flowBlock}>
          <div className={styles.flowLine}>
            <span className={styles.flowLead}>·</span>
            <div className={styles.flowContent}>
              <span className={styles.timeMuted}>{snapshot.summary}</span>
            </div>
          </div>
        </div>
      ) : null}

      <div className={styles.metaRow}>
        <span
          className={`${styles.footInfo}${footToneClass ? ` ${footToneClass}` : ''}`}
          title={footText || undefined}
          {...(footTestId !== undefined ? { 'data-testid': footTestId } : {})}
        >
          {footText}
        </span>

        <div className={styles.actions}>
          {canCancel ? (
            confirmingCancel ? (
              <>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
                  disabled={cancelling}
                  data-testid="trigger-cancel-confirm-btn"
                  onClick={() => void handleConfirmCancel()}
                >
                  {cancelling ? '取消中…' : '确认取消'}
                </button>
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniBtnGhost}`}
                  disabled={cancelling}
                  data-testid="trigger-cancel-dismiss-btn"
                  onClick={() => setConfirmingCancel(false)}
                >
                  保留
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`${styles.miniBtn} ${styles.miniBtnGhost}`}
                disabled={cancelling}
                data-testid="trigger-cancel-btn"
                onClick={() => setConfirmingCancel(true)}
              >
                取消
              </button>
            )
          ) : null}
          <button
            type="button"
            className={`${styles.miniBtn} ${styles.miniBtnGhost}`}
            aria-expanded={expanded}
            data-testid="trigger-expand-btn"
            onClick={() => setExpanded(v => !v)}
          >
            {expanded ? '收起' : '详情'}
          </button>
        </div>
      </div>

      {expanded ? (
        <div className={styles.details} data-testid="trigger-details">
          {recentRun !== undefined && recentRun.outcome === 'fired' ? (
            <div className={styles.runBox} data-testid="trigger-run-summary">
              <strong>执行结果（{formatTriggerTime(recentRun.at)}）：</strong>
              <span>{recentRun.summary}</span>
            </div>
          ) : null}

          {trigger?.lastError !== undefined ? (
            <div className={styles.errorBox} data-testid="trigger-error-box">
              <Icon name="alert" className={styles.alertIcon} style={{ color: 'var(--err)' }} />
              <span>{trigger.lastError}</span>
            </div>
          ) : null}

          {trigger?.cancelReason !== undefined ? (
            <div className={styles.cancelBox} data-testid="trigger-cancel-reason">
              <span>取消原因：{trigger.cancelReason}</span>
            </div>
          ) : null}

          {barrierProgress !== null ? (
            <div className={styles.barrierList} data-testid="trigger-barrier-targets">
              {barrierProgress.targets.map(item => (
                <div key={item.key} className={styles.barrierItem}>
                  <div className={styles.barrierItemLeft}>
                    <span
                      className={`${styles.barrierHitDot}${item.hit !== undefined ? ` ${styles.barrierHitDotDone}` : ''}`}
                    />
                    {renderTaskRef(item.chatId, item.deviceId)}
                  </div>
                  <span className={styles.timeMuted}>
                    {item.hit !== undefined
                      ? `${formatTriggerEvents([item.hit.event])} · ${formatTriggerTime(item.hit.at)}`
                      : '等待中'}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {actionDesc?.detail !== undefined ? (
            <pre className={styles.detailPre}>{actionDesc.detail}</pre>
          ) : null}

          <div className={styles.detailGrid}>
            <span className={styles.detailKey}>ID</span>
            <span className={`${styles.detailVal} ${styles.detailMono}`}>{effectiveId}</span>
            <span className={styles.detailKey}>来源分类</span>
            <span className={styles.detailVal}>{formatTriggerCategoryLabel(trigger?.category)}</span>
            {effectiveWhen !== undefined ? (
              <>
                <span className={styles.detailKey}>触发类型</span>
                <span className={styles.detailVal}>
                  {TRIGGER_CONDITION_KIND_LABELS[effectiveWhen.kind]}
                </span>
              </>
            ) : null}
            {actionDesc?.meta !== undefined ? (
              <>
                <span className={styles.detailKey}>执行配置</span>
                <span className={`${styles.detailVal} ${styles.detailMono}`}>{actionDesc.meta}</span>
              </>
            ) : null}
            {effectiveExpiresAt !== undefined ? (
              <>
                <span className={styles.detailKey}>过期时间</span>
                <span className={styles.detailVal}>{formatTriggerTime(effectiveExpiresAt)}</span>
              </>
            ) : null}
            {trigger !== undefined && trigger.chainDepth > 0 ? (
              <>
                <span className={styles.detailKey}>链式深度</span>
                <span className={styles.detailVal}>L{trigger.chainDepth}</span>
              </>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}
