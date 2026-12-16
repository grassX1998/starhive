import type {
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  HostAgentScope,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { useEffect, type ReactNode } from 'react'

import { CronPanel } from './CronPanel'
import styles from './HostAgentView.module.css'
import { ProposalPanel } from './ProposalPanel'
import type { ProposalApproveOptions } from './ProposalStagingDrafts'

export type HostAgentExtrasKind = 'crons' | 'proposals'

export interface HostAgentExtrasModalProps {
  kind: HostAgentExtrasKind
  title: string
  scope: HostAgentScope
  baseDir?: string
  disabled: boolean
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  proposals: readonly HostProposal[]
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onApproveProposal: (
    proposalId: string,
    options: ProposalApproveOptions,
  ) => Promise<boolean | void>
  onRejectProposal: (
    proposalId: string,
    options: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onAskHostAdvice?: (prefillText: string) => void
  onClose: () => void
}

const MODAL_TITLES: Record<HostAgentExtrasKind, string> = {
  crons: '定时任务',
  proposals: '自动化提案',
}

/** 从右上角轻量菜单按需打开的辅助管理弹层（Cron / 历史提案）。 */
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
          {props.kind === 'crons' ? (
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
          ) : null}

          {props.kind === 'proposals' ? (
            <ProposalPanel
              proposals={props.proposals}
              disabled={props.disabled}
              {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
              {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
              {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
              onApprove={props.onApproveProposal}
              onReject={props.onRejectProposal}
              {...(props.onAskHostAdvice !== undefined ? { onAskHostAdvice: props.onAskHostAdvice } : {})}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
