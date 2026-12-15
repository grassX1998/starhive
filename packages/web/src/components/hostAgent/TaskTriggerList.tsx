import type { TaskTriggerRecord } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { isTriggerActiveStatus } from './taskTriggerFormat'
import { TaskTriggerCard } from './TaskTriggerCard'
import styles from './TaskTriggerCard.module.css'

export type TaskTriggerFilter = 'all' | 'active' | 'fired' | 'ended'

export interface TaskTriggerListProps {
  triggers: readonly TaskTriggerRecord[]
  taskTitles?: Readonly<Record<string, string>>
  nowMs?: number
  disabled?: boolean
  defaultFilter?: TaskTriggerFilter
  onCancel?: (triggerId: string) => Promise<boolean> | boolean | void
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
    const activeDiff = Number(isTriggerActiveStatus(b.status)) - Number(isTriggerActiveStatus(a.status))
    if (activeDiff !== 0) return activeDiff
    return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  })
}

const FILTER_OPTIONS: readonly { readonly id: TaskTriggerFilter; readonly label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'active', label: '活跃' },
  { id: 'fired', label: '已触发' },
  { id: 'ended', label: '异常/终止' },
]

/** 右侧工作区联动触发器管理列表：带状态筛选胶囊、活跃置顶排序与空态提示。 */
export function TaskTriggerList(props: TaskTriggerListProps): ReactNode {
  const {
    triggers,
    taskTitles,
    nowMs,
    disabled = false,
    defaultFilter = 'all',
    onCancel,
    onOpenTask,
  } = props

  const [filter, setFilter] = useState<TaskTriggerFilter>(defaultFilter)

  const counts = useMemo(() => {
    let active = 0
    let fired = 0
    let ended = 0
    for (const item of triggers) {
      if (isTriggerActiveStatus(item.status)) active += 1
      else if (item.status === 'fired') fired += 1
      else ended += 1
    }
    return { all: triggers.length, active, fired, ended }
  }, [triggers])

  const visibleTriggers = useMemo(
    () => sortTriggers(triggers.filter(item => matchesFilter(item, filter))),
    [triggers, filter],
  )

  return (
    <div className={styles.listRoot} data-testid="task-trigger-list">
      <div className={styles.filterBar} role="tablist" aria-label="触发器状态筛选">
        {FILTER_OPTIONS.map(opt => {
          const active = filter === opt.id
          return (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`trigger-filter-${opt.id}`}
              className={`${styles.filterPill}${active ? ` ${styles.filterPillActive}` : ''}`}
              onClick={() => setFilter(opt.id)}
            >
              <span>{opt.label}</span>
              <span className={styles.filterCount}>{counts[opt.id]}</span>
            </button>
          )
        })}
      </div>

      {visibleTriggers.length === 0 ? (
        <div className={styles.emptyState} data-testid="task-trigger-empty">
          <strong>{triggers.length === 0 ? '暂无联动触发器' : '当前筛选下无触发器'}</strong>
          <span className={styles.emptyHint}>
            {triggers.length === 0
              ? '可在对话中让助手创建任务事件联动、多任务汇聚或一次性定时触发器。'
              : '切换上方状态筛选可查看其他触发器记录。'}
          </span>
        </div>
      ) : (
        <div className={styles.cardsStack}>
          {visibleTriggers.map(trigger => (
            <TaskTriggerCard
              key={trigger.id}
              trigger={trigger}
              variant="panel"
              {...(taskTitles !== undefined ? { taskTitles } : {})}
              {...(nowMs !== undefined ? { nowMs } : {})}
              disabled={disabled}
              {...(onCancel !== undefined ? { onCancel } : {})}
              {...(onOpenTask !== undefined ? { onOpenTask } : {})}
            />
          ))}
        </div>
      )}
    </div>
  )
}
