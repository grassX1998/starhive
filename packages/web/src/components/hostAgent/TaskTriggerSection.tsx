import type {
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import styles from './HostWorkspace.module.css'
import { TaskTriggerCard } from './TaskTriggerCard'
import triggerStyles from './TaskTriggerCard.module.css'
import {
  buildLatestTriggerRunMap,
  countActiveTriggers,
  isSystemTriggerCategory,
  isTriggerActiveStatus,
} from './taskTriggerFormat'
import { TaskTriggerList } from './TaskTriggerList'

export interface TaskTriggerPanelCardProps {
  triggers: readonly TaskTriggerRecord[]
  recentRuns?: readonly TaskTriggerRunRecord[]
  taskTitles?: Readonly<Record<string, string>>
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  disabled?: boolean
  testId?: string
  onCancel?: (triggerId: string) => Promise<boolean> | boolean | void
  onCancelBatch?: (triggerIds: readonly string[]) => Promise<boolean> | boolean | void
  onOpenTask?: (chatId: string, deviceId?: string) => void
}

/** 右侧工作区「联动触发器」扁平化管理卡片（去卡中卡嵌套，用于 Host 总控底部 & Bot Flow 面板）。 */
export function TaskTriggerPanelCard(props: TaskTriggerPanelCardProps): ReactNode {
  const activeCount = useMemo(
    () => countActiveTriggers(props.triggers.filter(item => !isSystemTriggerCategory(item.category))),
    [props.triggers],
  )
  return (
    <div className={styles.card} data-testid={props.testId ?? 'task-trigger-section'}>
      <div className={styles.cardHead}>
        <span className={triggerStyles.sectionTitleGroup}>
          <span>联动触发器</span>
          <span
            className={activeCount > 0 ? triggerStyles.activeBadge : triggerStyles.idleBadge}
            data-testid="trigger-active-badge"
          >
            {activeCount > 0 ? `${activeCount} 生效中` : '0 生效'}
          </span>
        </span>
        <span className={styles.cardHint}>事件 / 汇聚 / 定时</span>
      </div>
      <TaskTriggerList
        triggers={props.triggers}
        {...(props.recentRuns !== undefined ? { recentRuns: props.recentRuns } : {})}
        {...(props.taskTitles !== undefined ? { taskTitles: props.taskTitles } : {})}
        {...(props.taskMeta !== undefined ? { taskMeta: props.taskMeta } : {})}
        disabled={props.disabled ?? false}
        {...(props.onCancel !== undefined ? { onCancel: props.onCancel } : {})}
        {...(props.onCancelBatch !== undefined ? { onCancelBatch: props.onCancelBatch } : {})}
        {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
      />
    </div>
  )
}

export interface TaskTriggerCompactBannerProps {
  triggers: readonly TaskTriggerRecord[]
  recentRuns?: readonly TaskTriggerRunRecord[]
  taskTitles?: Readonly<Record<string, string>>
  taskMeta?: Readonly<Record<string, TaskTriggerTaskMeta>>
  disabled?: boolean
  onCancel?: (triggerId: string) => Promise<boolean> | boolean | void
  onOpenTask?: (chatId: string, deviceId?: string) => void
  onManage?: () => void
}

/** Scenario Bot 子任务页签下的紧凑触发器折叠摘要条：仅存在生效中业务触发器时展示。 */
export function TaskTriggerCompactBanner(props: TaskTriggerCompactBannerProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const activeTriggers = useMemo(
    () =>
      props.triggers.filter(
        item => isTriggerActiveStatus(item.status) && !isSystemTriggerCategory(item.category),
      ),
    [props.triggers],
  )
  const latestRunByTriggerId = useMemo(
    () => buildLatestTriggerRunMap(props.recentRuns),
    [props.recentRuns],
  )

  if (activeTriggers.length === 0) return null

  return (
    <div className={styles.card} data-testid="bot-active-triggers-banner">
      <div className={styles.cardHead}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
          style={{ padding: '0 4px', fontWeight: 600, color: 'var(--text)' }}
          aria-expanded={expanded}
          data-testid="bot-active-triggers-toggle"
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? '▾' : '▸'} 联动触发器 · {activeTriggers.length} 条生效中
        </button>
        {props.onManage !== undefined ? (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs}`}
            data-testid="bot-active-triggers-manage"
            onClick={props.onManage}
          >
            管理 →
          </button>
        ) : null}
      </div>
      {expanded ? (
        <div
          style={{ padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}
          data-testid="bot-active-triggers-expanded"
        >
          {activeTriggers.map(trigger => {
            const latestRun = latestRunByTriggerId.get(trigger.id)
            return (
              <TaskTriggerCard
                key={trigger.id}
                trigger={trigger}
                variant="inline"
                {...(latestRun !== undefined ? { recentRun: latestRun } : {})}
                {...(props.taskTitles !== undefined ? { taskTitles: props.taskTitles } : {})}
                {...(props.taskMeta !== undefined ? { taskMeta: props.taskMeta } : {})}
                disabled={props.disabled ?? false}
                {...(props.onCancel !== undefined ? { onCancel: props.onCancel } : {})}
                {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
              />
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
