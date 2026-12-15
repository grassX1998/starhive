import type {
  TaskTriggerAction,
  TaskTriggerCondition,
  TaskTriggerRecord,
  TaskTriggerStatus,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { Icon, type IconName } from '../../icons'
import {
  TRIGGER_CONDITION_KIND_LABELS,
  TRIGGER_STATUS_META,
  describeTriggerAction,
  formatTriggerCountdown,
  formatTriggerEvents,
  formatTriggerTime,
  getBarrierProgress,
  isTriggerActiveStatus,
  isTriggerCancellableStatus,
  resolveTriggerTaskLabel,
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
  /** 渲染形态：`panel` 右侧工作区面板卡片；`inline` 对话流内联紧凑卡片。 */
  variant?: 'panel' | 'inline'
  /** 可选任务标题映射（chatId -> title），用于替代原始短 ID。 */
  taskTitles?: Readonly<Record<string, string>>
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

function conditionIconName(kind: TaskTriggerCondition['kind']): IconName {
  switch (kind) {
    case 'timer':
      return 'clock'
    case 'task_barrier':
      return 'layers'
    case 'node_version':
      return 'server'
    default:
      return 'git'
  }
}

export function TaskTriggerCard(props: TaskTriggerCardProps): ReactNode {
  const {
    trigger,
    snapshot,
    variant = 'panel',
    taskTitles,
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
  const needsLiveTicker =
    controlledNowMs === undefined &&
    isTriggerActiveStatus(effectiveStatus) &&
    (effectiveWhen?.kind === 'timer' || effectiveDelayedUntil !== undefined || effectiveExpiresAt !== undefined)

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
    const label = resolveTriggerTaskLabel(chatId, taskTitles)
    if (onOpenTask === undefined) {
      return <span className={styles.capsuleStrong} title={chatId}>{label}</span>
    }
    return (
      <button
        type="button"
        className={styles.taskLink}
        title={`打开任务 ${label} (${chatId})`}
        data-testid={`trigger-task-link-${chatId}`}
        onClick={e => {
          e.stopPropagation()
          onOpenTask(chatId, deviceId)
        }}
      >
        {label}
      </button>
    )
  }

  const renderWhenCapsule = (when: TaskTriggerCondition): ReactNode => {
    const iconName = conditionIconName(when.kind)
    if (when.kind === 'task_event') {
      return (
        <div className={`${styles.capsule} ${styles.capsuleWhen}`} data-testid="trigger-when-capsule">
          <span className={styles.capsuleRole}>WHEN</span>
          <Icon name={iconName} className={styles.capsuleIcon} />
          {renderTaskRef(when.target.chatId, when.target.deviceId)}
          <span className={styles.eventChip}>{formatTriggerEvents(when.on)}</span>
          {when.afterDelaySeconds !== undefined && when.afterDelaySeconds > 0 ? (
            <span className={styles.capsuleMuted}>+{when.afterDelaySeconds}s</span>
          ) : null}
        </div>
      )
    }

    if (when.kind === 'task_barrier') {
      const progress = getBarrierProgress(when, taskTitles)
      const pct = progress.totalCount > 0 ? Math.min(100, Math.round((progress.satisfiedCount / progress.totalCount) * 100)) : 0
      const done = progress.mode === 'any' ? progress.satisfiedCount > 0 : progress.satisfiedCount >= progress.totalCount
      return (
        <div className={`${styles.capsule} ${styles.capsuleWhen}`} data-testid="trigger-when-capsule">
          <span className={styles.capsuleRole}>WHEN</span>
          <Icon name={iconName} className={styles.capsuleIcon} />
          <span className={styles.capsuleStrong}>
            {progress.mode === 'any' ? '任一汇聚' : '全部汇聚'}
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
          <span className={styles.eventChip}>{formatTriggerEvents(when.on)}</span>
        </div>
      )
    }

    if (when.kind === 'timer') {
      const countdown = formatTriggerCountdown(when.fireAt, nowMs)
      return (
        <div className={`${styles.capsule} ${styles.capsuleWhen}`} data-testid="trigger-when-capsule">
          <span className={styles.capsuleRole}>WHEN</span>
          <Icon name={iconName} className={styles.capsuleIcon} />
          <span className={styles.capsuleStrong} data-testid="trigger-timer-countdown">
            {countdown}
          </span>
          <span className={styles.capsuleMuted}>{formatTriggerTime(when.fireAt)}</span>
        </div>
      )
    }

    return (
      <div className={`${styles.capsule} ${styles.capsuleWhen}`} data-testid="trigger-when-capsule">
        <span className={styles.capsuleRole}>WHEN</span>
        <Icon name={iconName} className={styles.capsuleIcon} />
        <span className={styles.capsuleText}>
          节点升级 {when.baselineVersion}
          {when.expectedMinVersion ? ` → ≥${when.expectedMinVersion}` : ''}
        </span>
      </div>
    )
  }

  const renderThenCapsule = (then: TaskTriggerAction): ReactNode => {
    const desc = describeTriggerAction(then, taskTitles)
    return (
      <div className={`${styles.capsule} ${styles.capsuleThen}`} data-testid="trigger-then-capsule">
        <span className={styles.capsuleRole}>THEN</span>
        <span className={styles.eventChip}>{desc.kindLabel}</span>
        {desc.targetChatId !== undefined ? (
          renderTaskRef(desc.targetChatId, desc.targetDeviceId)
        ) : (
          <span className={`${styles.capsuleText} ${styles.capsuleStrong}`} title={desc.targetLabel}>
            {desc.targetLabel}
          </span>
        )}
      </div>
    )
  }

  const actionDesc = effectiveThen ? describeTriggerAction(effectiveThen, taskTitles) : null
  const barrierProgress =
    effectiveWhen?.kind === 'task_barrier' ? getBarrierProgress(effectiveWhen, taskTitles) : null

  const rootClassName = [
    styles.card,
    variant === 'inline' ? styles.cardInline : '',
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
          {isSnapshotFallback ? (
            <span className={styles.snapshotTag} data-testid="trigger-snapshot-badge">
              快照
            </span>
          ) : null}
        </div>
        <div className={styles.headerRight}>
          <span
            className={`${styles.statusBadge} ${TONE_CLASS[statusMeta.tone]}`}
            data-testid="trigger-status-badge"
          >
            <span className={styles.statusDot} />
            {statusMeta.label}
          </span>
        </div>
      </div>

      {effectiveWhen !== undefined && effectiveThen !== undefined ? (
        <div className={styles.flowRow}>
          {renderWhenCapsule(effectiveWhen)}
          <span className={styles.arrowWrap} aria-hidden="true">
            →
          </span>
          {renderThenCapsule(effectiveThen)}
        </div>
      ) : snapshot?.summary !== undefined ? (
        <div className={styles.flowRow}>
          <div className={styles.capsule}>
            <span className={styles.capsuleText}>{snapshot.summary}</span>
          </div>
        </div>
      ) : null}

      <div className={styles.metaRow}>
        <div className={styles.metaLeft}>
          {effectiveStatus === 'delayed' && effectiveDelayedUntil !== undefined ? (
            <span className={styles.metaItem} data-testid="trigger-delayed-countdown">
              <Icon name="clock" className={styles.capsuleIcon} />
              延迟 {formatTriggerCountdown(effectiveDelayedUntil, nowMs)}
            </span>
          ) : null}
          {isTriggerActiveStatus(effectiveStatus) && effectiveExpiresAt !== undefined ? (
            <span className={styles.metaItem} title={`过期时间：${effectiveExpiresAt}`}>
              过期 {formatTriggerCountdown(effectiveExpiresAt, nowMs)}
            </span>
          ) : null}
          {effectiveStatus === 'fired' && trigger?.firedAt !== undefined ? (
            <span className={styles.metaItem}>触发于 {formatTriggerTime(trigger.firedAt)}</span>
          ) : null}
          {effectiveStatus === 'failed' && trigger?.lastError !== undefined && !expanded ? (
            <span className={styles.metaItem} style={{ color: 'var(--err)' }}>
              失败：{trigger.lastError.slice(0, 48)}
              {trigger.lastError.length > 48 ? '…' : ''}
            </span>
          ) : null}
        </div>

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
                  className={styles.miniBtn}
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
                className={styles.miniBtn}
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
            className={styles.miniBtn}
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
          {trigger?.lastError !== undefined ? (
            <div className={styles.errorBox} data-testid="trigger-error-box">
              <Icon name="alert" className={styles.capsuleIcon} style={{ color: 'var(--err)' }} />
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
                  <span className={styles.capsuleMuted}>
                    {item.hit !== undefined
                      ? `${formatTriggerEvents([item.hit.event])} · ${formatTriggerTime(item.hit.at)}`
                      : '等待中'}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          <div className={styles.detailGrid}>
            <span className={styles.detailKey}>ID</span>
            <span className={`${styles.detailVal} ${styles.detailMono}`}>{effectiveId}</span>
            {effectiveWhen !== undefined ? (
              <>
                <span className={styles.detailKey}>触发类型</span>
                <span className={styles.detailVal}>{TRIGGER_CONDITION_KIND_LABELS[effectiveWhen.kind]}</span>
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

          {actionDesc?.detail !== undefined ? (
            <pre className={styles.detailPre}>{actionDesc.detail}</pre>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
