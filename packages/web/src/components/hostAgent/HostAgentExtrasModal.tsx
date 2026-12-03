import {
  MAX_HOST_MEMORY_CHARS,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentScope,
  type HostProposal,
} from '@starhive/protocol'
import { useEffect, type ReactNode } from 'react'

import { CronPanel } from './CronPanel'
import styles from './HostAgentView.module.css'
import { ProposalPanel } from './ProposalPanel'

export type HostAgentExtrasKind = 'crons' | 'memory' | 'proposals'

export interface HostAgentExtrasModalProps {
  kind: HostAgentExtrasKind
  title: string
  scope: HostAgentScope
  disabled: boolean
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  proposals: readonly HostProposal[]
  memoryDraft: string
  onMemoryChange: (next: string) => void
  onSaveMemory: () => Promise<void>
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onApproveProposal: (
    proposalId: string,
    options: { userNote?: string; engine?: EngineName },
  ) => Promise<void>
  onRejectProposal: (
    proposalId: string,
    options: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onClose: () => void
}

const MODAL_TITLES: Record<HostAgentExtrasKind, string> = {
  crons: '定时任务',
  memory: '长期记忆 (memory.md)',
  proposals: '自动化提案',
}

/** 从右上角轻量菜单按需打开的辅助管理弹层（Cron / 长期记忆 / 历史提案）。 */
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

          {props.kind === 'memory' ? (
            <div className={styles.card}>
              <div className={styles.cardRow}>
                <strong>长期记忆（memory.md）</strong>
                <span className={styles.muted}>
                  {props.memoryDraft.length} / {MAX_HOST_MEMORY_CHARS} 字符
                </span>
              </div>
              <textarea
                aria-label="编辑长期记忆"
                className={styles.input}
                rows={10}
                maxLength={MAX_HOST_MEMORY_CHARS}
                value={props.memoryDraft}
                onChange={event => props.onMemoryChange(event.target.value)}
                placeholder="记录你的协作偏好、代码规范红线或项目架构约定，Host Agent 每轮对话都会参考。"
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={props.disabled}
                  onClick={() => void props.onSaveMemory()}
                >
                  保存记忆
                </button>
              </div>
            </div>
          ) : null}

          {props.kind === 'proposals' ? (
            <ProposalPanel
              proposals={props.proposals}
              disabled={props.disabled}
              onApprove={props.onApproveProposal}
              onReject={props.onRejectProposal}
            />
          ) : null}
        </div>
      </div>
    </div>
  )
}
