import type { ReactNode } from 'react'

import styles from './HostWorkspace.module.css'
import type { HostTaskFilter } from './taskDigestStatus'

export interface HostTaskFilterCounts {
  attention: number
  running: number
  merged: number
  total: number
}

export interface HostTaskFilterBarProps {
  counts: HostTaskFilterCounts
  filter: HostTaskFilter
  onSelect: (id: HostTaskFilter) => void
  testIdPrefix?: string
}

export function HostTaskFilterBar({
  counts,
  filter,
  onSelect,
  testIdPrefix = 'host-task-kpi',
}: HostTaskFilterBarProps): ReactNode {
  const items = [
    { id: 'attention', label: '待确认', value: counts.attention, dot: styles.taskFilterDotWarn, tone: styles.taskFilterNumWarn },
    { id: 'running', label: '运行中', value: counts.running, dot: styles.taskFilterDotRun, tone: styles.taskFilterNumRun },
    { id: 'merged', label: '最近回收', value: counts.merged, dot: styles.taskFilterDotOk, tone: styles.taskFilterNumOk },
    { id: 'all', label: '全部', value: counts.total, dot: undefined, tone: undefined },
  ] as const

  return (
    <div className={styles.taskFilterBar} data-testid="host-task-filter-bar" role="group" aria-label="活跃任务状态筛选">
      {items.map(item => {
        const active = filter === item.id
        return (
          <button
            key={item.id}
            type="button"
            data-testid={`${testIdPrefix}-${item.id}`}
            aria-pressed={active}
            className={`${styles.taskFilterBtn} ${active ? styles.taskFilterBtnOn : ''}`}
            onClick={() => onSelect(item.id)}
          >
            <span className={styles.taskFilterLbl}>
              {item.dot ? <span className={`${styles.taskFilterDot} ${item.dot}`} aria-hidden="true" /> : null}
              <span>{item.label}</span>
            </span>
            <span className={`${styles.taskFilterNum} ${item.value > 0 && item.tone ? item.tone : ''}`}>
              {item.value}
            </span>
          </button>
        )
      })}
    </div>
  )
}
