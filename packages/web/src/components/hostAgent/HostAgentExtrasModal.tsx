import type {
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  HostAgentScope,
} from '@starhive/protocol'
import { useEffect, type ReactNode } from 'react'

import { CronPanel } from './CronPanel'
import styles from './HostAgentView.module.css'

export type HostAgentExtrasKind = 'crons'

export interface HostAgentExtrasModalProps {
  kind: HostAgentExtrasKind
  title: string
  scope: HostAgentScope
  disabled: boolean
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onClose: () => void
}

const MODAL_TITLES: Record<HostAgentExtrasKind, string> = {
  crons: '定时任务',
}

/** 从右上角轻量菜单按需打开的辅助管理弹层（Cron）。 */
export function HostAgentExtrasModal(props: HostAgentExtrasModalProps): ReactNode {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') props.onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [props.onClose])

  return (
    <div
      className={styles.modalOverlay}
      role="dialog"
      aria-modal="true"
      aria-label={`${props.title} · ${MODAL_TITLES[props.kind]}`}
      onClick={event => {
        if (event.target === event.currentTarget) props.onClose()
      }}
    >
      <div className={styles.modalBox} data-testid={`host-agent-modal-${props.kind}`}>
        <div className={styles.modalHeader}>
          <span>
            {MODAL_TITLES[props.kind]} · {props.title}
          </span>
          <button type="button" className={styles.btn} onClick={props.onClose}>
            关闭
          </button>
        </div>

        <div className={styles.modalBody}>
          <CronPanel
            scope={props.scope}
            jobs={props.jobs}
            recentRuns={props.recentRuns}
            disabled={props.disabled}
            onUpsert={props.onUpsertCron}
            onToggle={props.onToggleCron}
            onDelete={props.onDeleteCron}
            onRunNow={props.onRunCronNow}
          />
        </div>
      </div>
    </div>
  )
}
