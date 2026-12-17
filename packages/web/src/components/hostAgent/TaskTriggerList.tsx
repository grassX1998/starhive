import type {
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import {
  buildLatestTriggerRunMap,
  isSystemTriggerCategory,
  isTriggerActiveStatus,
  isTriggerCancellableStatus,
} from './taskTriggerFormat'
import { TaskTriggerCard } from './TaskTriggerCard'
import styles from './TaskTriggerCard.module.css'

export type TaskTriggerFilter = 'all' | 'active' | 'fired' | 'ended'

export interface TaskTriggerListProps {
  triggers: readonly TaskTriggerRecord[]
  recentRuns?: readonly TaskTriggerRunRecord[]
  taskTitles?: Readonly<Record<string, string>>
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  nowMs?: number
  disabled?: boolean
  defaultFilter?: TaskTriggerFilter
  /** 是否默认展开系统内部触发器（默认 false，收纳在开关中）。 */
  defaultShowSystem?: boolean
  onCancel?: (triggerId: string) => Promise<boolean> | boolean | void
  onCancelBatch?: (triggerIds: readonly string[]) => Promise<boolean> | boolean | void
  onOpenTask?: (chatId: string, deviceId?: string) => void
}

function matchesFilter(trigger: TaskTriggerRecord, filter: TaskTriggerFilter): boolean {
  switch (filter) {
    case 'active':
      return isTriggerActiveStatus(trigger.status)
    case 'fired':
      return trigger.status === 'fired'
    case 'ended':
      return (
        trigger.status === 'failed' ||
        trigger.status === 'cancelled' ||
        trigger.status === 'expired'
      )
    default:
      return true
  }
}

function sortTriggers(triggers: readonly TaskTriggerRecord[]): TaskTriggerRecord[] {
  return [...triggers].sort((a, b) => {
    const activeDiff =
      Number(isTriggerActiveStatus(b.status)) - Number(isTriggerActiveStatus(a.status))
    if (activeDiff !== 0) return activeDiff
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  })
}

const FILTER_OPTIONS: readonly { readonly id: TaskTriggerFilter; readonly label: string }[] = [
  { id: 'active', label: '生效中' },
  { id: 'all', label: '全部' },
  { id: 'fired', label: '已触发' },
  { id: 'ended', label: '异常/终止' },
]

/** 右侧工作区联动触发器扁平管理列表：默认聚焦生效中、收纳系统内部触发器、支持批量取消。 */
export function TaskTriggerList(props: TaskTriggerListProps): ReactNode {
  const {
    triggers,
    recentRuns,
    taskTitles,
    taskMeta,
    nowMs,
    disabled = false,
    defaultFilter,
    defaultShowSystem = false,
    onCancel,
    onCancelBatch,
    onOpenTask,
  } = props

  const [selectedFilter, setSelectedFilter] = useState<TaskTriggerFilter>(
    defaultFilter ?? 'active',
  )
  const [showSystem, setShowSystem] = useState(defaultShowSystem)
  const [confirmingBatch, setConfirmingBatch] = useState(false)
  const [batchCancelling, setBatchCancelling] = useState(false)

  const systemCount = useMemo(
    () => triggers.filter(item => isSystemTriggerCategory(item.category)).length,
    [triggers],
  )

  const pool = useMemo(
    () => (showSystem ? triggers : triggers.filter(item => !isSystemTriggerCategory(item.category))),
    [triggers, showSystem],
  )

  const counts = useMemo(() => {
    let active = 0
    let fired = 0
    let ended = 0
    for (const item of pool) {
      if (isTriggerActiveStatus(item.status)) active += 1
      else if (item.status === 'fired') fired += 1
      else ended += 1
    }
    return { all: pool.length, active, fired, ended }
  }, [pool])

  // 默认固定聚焦「生效中」，避免历史已触发记录占满右列首屏
  const effectiveFilter: TaskTriggerFilter = selectedFilter

  const visibleTriggers = useMemo(
    () => sortTriggers(pool.filter(item => matchesFilter(item, effectiveFilter))),
    [pool, effectiveFilter],
  )

  const cancellableIds = useMemo(
    () => pool.filter(item => isTriggerCancellableStatus(item.status)).map(item => item.id),
    [pool],
  )

  const latestRunByTriggerId = useMemo(() => buildLatestTriggerRunMap(recentRuns), [recentRuns])

  const handleBatchCancel = async (): Promise<void> => {
    if (batchCancelling || cancellableIds.length === 0) return
    setBatchCancelling(true)
    try {
      if (onCancelBatch !== undefined) {
        await onCancelBatch(cancellableIds)
      } else if (onCancel !== undefined) {
        for (const id of cancellableIds) {
          await onCancel(id)
        }
      }
      setConfirmingBatch(false)
    } finally {
      setBatchCancelling(false)
    }
  }

  const canBatchCancel =
    !disabled &&
    cancellableIds.length >= 2 &&
    (onCancelBatch !== undefined || onCancel !== undefined) &&
    (effectiveFilter === 'active' || effectiveFilter === 'all')

  return (
    <div className={styles.listRoot} data-testid="task-trigger-list">
      <div className={styles.toolbar}>
        <div className={styles.filterBar} role="tablist" aria-label="触发器状态筛选">
          {FILTER_OPTIONS.map(opt => {
            const active = effectiveFilter === opt.id
            const count = counts[opt.id]
            return (
              <button
                key={opt.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`trigger-filter-${opt.id}`}
                className={`${styles.filterPill}${active ? ` ${styles.filterPillActive}` : count === 0 ? ` ${styles.filterPillZero}` : ''}`}
                onClick={() => {
                  setSelectedFilter(opt.id)
                  setConfirmingBatch(false)
                }}
              >
                <span>{opt.label}</span>
                <span className={styles.filterCount}>{count}</span>
              </button>
            )
          })}
        </div>

        {systemCount > 0 || canBatchCancel ? (
          <div className={styles.subBar}>
            {systemCount > 0 ? (
              <label className={styles.sysToggle} data-testid="trigger-system-toggle">
                <input
                  type="checkbox"
                  checked={showSystem}
                  onChange={e => {
                    setShowSystem(e.target.checked)
                    setConfirmingBatch(false)
                  }}
                />
                <span>显示系统内部 ({systemCount})</span>
              </label>
            ) : (
              <span />
            )}

            {canBatchCancel ? (
              confirmingBatch ? (
                <div className={styles.actions}>
                  <button
                    type="button"
                    className={`${styles.miniBtn} ${styles.miniBtnDanger}`}
                    disabled={batchCancelling}
                    data-testid="trigger-batch-cancel-confirm-btn"
                    onClick={() => void handleBatchCancel()}
                  >
                    {batchCancelling ? '取消中…' : `确认取消 ${cancellableIds.length} 条`}
                  </button>
                  <button
                    type="button"
                    className={`${styles.miniBtn} ${styles.miniBtnGhost}`}
                    disabled={batchCancelling}
                    data-testid="trigger-batch-cancel-dismiss-btn"
                    onClick={() => setConfirmingBatch(false)}
                  >
                    保留
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className={`${styles.miniBtn} ${styles.miniBtnGhost}`}
                  data-testid="trigger-batch-cancel-btn"
                  onClick={() => setConfirmingBatch(true)}
                >
                  全部取消
                </button>
              )
            ) : null}
          </div>
        ) : null}
      </div>

      {visibleTriggers.length === 0 ? (
        <div className={styles.emptyCompact} data-testid="task-trigger-empty">
          <span className={styles.emptyCompactText}>
            <span aria-hidden="true">○</span>
            <span>
              {effectiveFilter === 'active'
                ? '暂无生效中触发器'
                : pool.length === 0
                  ? systemCount > 0 && !showSystem
                    ? '暂无业务联动触发器'
                    : '暂无联动触发器'
                  : '当前筛选下无触发器'}
            </span>
          </span>
          {effectiveFilter === 'active' && counts.fired > 0 ? (
            <button
              type="button"
              className={styles.emptyJumpBtn}
              data-testid="trigger-empty-jump-fired"
              onClick={() => setSelectedFilter('fired')}
            >
              近 3 天已触发 ({counts.fired}) →
            </button>
          ) : effectiveFilter === 'active' && counts.ended > 0 ? (
            <button
              type="button"
              className={styles.emptyJumpBtn}
              data-testid="trigger-empty-jump-ended"
              onClick={() => setSelectedFilter('ended')}
            >
              异常/终止 ({counts.ended}) →
            </button>
          ) : pool.length === 0 && systemCount > 0 && !showSystem ? (
            <button
              type="button"
              className={styles.emptyJumpBtn}
              onClick={() => setShowSystem(true)}
            >
              查看系统内部 ({systemCount}) →
            </button>
          ) : null}
        </div>
      ) : (
        <div className={styles.flatList}>
          {visibleTriggers.map(item => {
            const latestRun = latestRunByTriggerId.get(item.id)
            return (
              <TaskTriggerCard
                key={item.id}
                trigger={item}
                variant="panel"
                {...(latestRun !== undefined ? { recentRun: latestRun } : {})}
                {...(taskTitles !== undefined ? { taskTitles } : {})}
                {...(taskMeta !== undefined ? { taskMeta } : {})}
                {...(nowMs !== undefined ? { nowMs } : {})}
                disabled={disabled}
                {...(onCancel !== undefined ? { onCancel } : {})}
                {...(onOpenTask !== undefined ? { onOpenTask } : {})}
              />
            )
          })}
          {effectiveFilter === 'fired' ? (
            <div className={styles.retentionNote} data-testid="trigger-retention-note">
              仅保留近 3 天内记录，超期自动清理
            </div>
          ) : null}
        </div>
      )}
    </div>
  )
}
