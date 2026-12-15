import {
  MAX_HOST_MEMORY_CHARS,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type EngineName,
  type HostAgentScope,
  type HostProposal,
} from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import { CronPanel } from './CronPanel'
import styles from './HostAgentView.module.css'
import { ProposalPanel } from './ProposalPanel'
import type { ProposalApproveOptions } from './ProposalStagingDrafts'

export type HostAgentExtrasKind = 'crons' | 'memory' | 'proposals'

export interface HostAgentExtrasModalProps {
  kind: HostAgentExtrasKind
  title: string
  scope: HostAgentScope
  baseDir?: string
  disabled: boolean
  jobs: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  proposals: readonly HostProposal[]
  memoryDraft: string
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onOpenFile?: (path: string, line?: number) => void
  onMemoryChange: (next: string) => void
  onSaveMemory: () => Promise<void>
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
  memory: '长期记忆 (memory.md)',
  proposals: '自动化提案',
}

/** 从右上角轻量菜单按需打开的辅助管理弹层（Cron / 长期记忆 / 历史提案）。 */
export function HostAgentExtrasModal(props: HostAgentExtrasModalProps): ReactNode {
  const [memoryTab, setMemoryTab] = useState<'edit' | 'preview'>('edit')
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
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <button
                    type="button"
                    className={`${styles.btn} ${memoryTab === 'edit' ? styles.btnPrimary : ''}`}
                    onClick={() => setMemoryTab('edit')}
                  >
                    编辑
                  </button>
                  <button
                    type="button"
                    className={`${styles.btn} ${memoryTab === 'preview' ? styles.btnPrimary : ''}`}
                    onClick={() => setMemoryTab('preview')}
                  >
                    Markdown 预览
                  </button>
                  <span className={styles.muted}>
                    {props.memoryDraft.length} / {MAX_HOST_MEMORY_CHARS}
                  </span>
                </div>
              </div>
              {memoryTab === 'edit' ? (
                <textarea
                  aria-label="编辑长期记忆"
                  className={styles.input}
                  rows={10}
                  maxLength={MAX_HOST_MEMORY_CHARS}
                  value={props.memoryDraft}
                  onChange={event => props.onMemoryChange(event.target.value)}
                  placeholder="使用 Markdown 记录你的协作偏好、代码规范红线或项目架构约定，Host Agent 每轮对话都会参考。"
                />
              ) : (
                <div
                  style={{
                    minHeight: 160,
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--line)',
                    background: 'var(--bg)',
                  }}
                  data-testid="host-agent-modal-memory-preview"
                >
                  {props.memoryDraft.trim().length > 0 ? (
                    <MarkdownView
                      text={props.memoryDraft}
                      {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                      {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                      {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
                    />
                  ) : (
                    <span className={styles.muted}>暂无长期记忆内容</span>
                  )}
                </div>
              )}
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
