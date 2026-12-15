import { DEFAULT_ENGINE, ENGINE_NAMES, type EngineName, type HostProposal } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostAgentView.module.css'

export interface ProposalPanelProps {
  proposals: readonly HostProposal[]
  disabled: boolean
  compact?: boolean
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onApprove: (proposalId: string, options: { userNote?: string; engine?: EngineName }) => Promise<boolean | void>
  onReject: (proposalId: string, options: { reason?: string; dismissPermanently: boolean }) => Promise<void>
}

const ENGINES: readonly EngineName[] = ENGINE_NAMES

export function ProposalPanel(props: ProposalPanelProps): ReactNode {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [notes, setNotes] = useState<Record<string, string>>({})
  const [engines, setEngines] = useState<Record<string, EngineName>>({})
  const [busyId, setBusyId] = useState<string | null>(null)

  if (props.proposals.length === 0) {
    if (props.compact === true) return null
    return (
      <div className={styles.card}>
        <span className={styles.muted}>
          当前暂无自动化提案。配置定时任务后，调研产出的修改方案与诊断上下文会先沉淀在这里等你确认。
        </span>
      </div>
    )
  }

  return (
    <>
      {props.proposals.map(prop => {
        const expanded = expandedId === prop.id
        const busy = props.disabled || busyId === prop.id
        const selectedEngine = engines[prop.id] ?? prop.suggestedEngine ?? DEFAULT_ENGINE
        const isCompact = props.compact === true
        return (
          <div key={prop.id} className={styles.card} data-testid={`proposal-card-${prop.id}`}>
            <div className={styles.cardRow}>
              <div style={{ minWidth: 0 }}>
                <strong>{prop.title}</strong>{' '}
                <span className={styles.badge}>
                  {prop.severity} · {prop.category}
                </span>
                {isCompact ? null : (
                  <>
                    {' '}
                    <span className={styles.badge}>{prop.status}</span>
                  </>
                )}
              </div>
              <button
                type="button"
                className={styles.btn}
                onClick={() => setExpandedId(expanded ? null : prop.id)}
              >
                {expanded ? '收起' : isCompact ? '详情' : '查看方案与上下文'}
              </button>
            </div>
            <div className={styles.muted}>{prop.summary}</div>
            {(!isCompact || expanded) && prop.affectedFiles.length > 0 ? (
              <div className={styles.muted}>涉及文件：{prop.affectedFiles.join(', ')}</div>
            ) : null}

            {expanded ? (
              <>
                <div className={styles.card}>
                  <strong style={{ fontSize: 12 }}>诊断上下文</strong>
                  <MarkdownView
                    text={prop.context}
                    {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                    {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                    {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
                  />
                </div>
                <div className={styles.card}>
                  <strong style={{ fontSize: 12 }}>修改方案</strong>
                  <MarkdownView
                    text={prop.proposedPlan}
                    {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                    {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                    {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
                  />
                </div>
                {prop.verificationPlan ? (
                  <div className={styles.card}>
                    <strong style={{ fontSize: 12 }}>验证计划</strong>
                    <MarkdownView
                      text={prop.verificationPlan}
                      {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
                      {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
                      {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
                    />
                  </div>
                ) : null}
              </>
            ) : null}

            {prop.status === 'pending' ? (
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 }}>
                {!isCompact || expanded ? (
                  <>
                    {prop.applyAction !== 'append_memory' ? (
                      <select
                        aria-label="选择执行引擎"
                        className={styles.select}
                        value={selectedEngine}
                        disabled={busy}
                        onChange={e =>
                          setEngines(prev => ({ ...prev, [prop.id]: e.target.value as EngineName }))
                        }
                      >
                        {ENGINES.map(eng => (
                          <option key={eng} value={eng}>
                            引擎: {eng}
                          </option>
                        ))}
                      </select>
                    ) : null}
                    <input
                      aria-label="补充约束或驳回原因"
                      className={styles.select}
                      style={{ flex: 1, maxWidth: 'none' }}
                      placeholder="可选：补充约束或驳回原因..."
                      value={notes[prop.id] ?? ''}
                      disabled={busy}
                      onChange={e => setNotes(prev => ({ ...prev, [prop.id]: e.target.value }))}
                    />
                  </>
                ) : null}
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnPrimary}`}
                  disabled={busy}
                  onClick={async () => {
                    setBusyId(prop.id)
                    try {
                      const note = notes[prop.id]?.trim()
                      await props.onApprove(prop.id, {
                        ...(prop.applyAction !== 'append_memory' ? { engine: selectedEngine } : {}),
                        ...(note ? { userNote: note } : {}),
                      })
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  {prop.applyAction === 'append_memory' ? '确认写入记忆' : '确认派发执行'}
                </button>
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnDanger}`}
                  disabled={busy}
                  onClick={async () => {
                    setBusyId(prop.id)
                    try {
                      const reason = notes[prop.id]?.trim()
                      await props.onReject(prop.id, {
                        dismissPermanently: true,
                        ...(reason ? { reason } : {}),
                      })
                    } finally {
                      setBusyId(null)
                    }
                  }}
                >
                  {isCompact ? '驳回' : '驳回并永久忽略'}
                </button>
              </div>
            ) : prop.dispatchedTaskChatId ? (
              <div className={styles.muted}>已派发隔离任务：{prop.dispatchedTaskChatId}</div>
            ) : prop.adoptedAt ? (
              <div className={styles.muted}>已采纳并写入长期记忆</div>
            ) : prop.rejectedReason ? (
              <div className={styles.muted}>驳回原因：{prop.rejectedReason}</div>
            ) : null}
          </div>
        )
      })}
    </>
  )
}
