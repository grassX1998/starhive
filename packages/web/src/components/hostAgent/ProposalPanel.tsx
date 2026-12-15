import { DEFAULT_ENGINE, ENGINE_NAMES, type EngineName, type HostProposal } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { MarkdownView } from '../chat/MarkdownView'
import styles from './HostAgentView.module.css'
import { buildProposalHostAdvicePrompt, proposalActionMode } from './proposalActionMode'
import {
  ProposalStagingDrafts,
  ProposalTrustMeta,
  useProposalStagingDraftState,
  type ProposalApproveOptions,
} from './ProposalStagingDrafts'

export interface ProposalPanelProps {
  proposals: readonly HostProposal[]
  disabled: boolean
  compact?: boolean
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onApprove: (proposalId: string, options: ProposalApproveOptions) => Promise<boolean | void>
  onReject: (proposalId: string, options: { reason?: string; dismissPermanently: boolean }) => Promise<void>
  onAskHostAdvice?: (prefillText: string) => void
}

const ENGINES: readonly EngineName[] = ENGINE_NAMES

function ProposalCardItem(props: {
  prop: HostProposal
  expanded: boolean
  busy: boolean
  isCompact: boolean
  note: string
  selectedEngine: EngineName
  baseDir?: string
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onToggleExpand: () => void
  onEngineChange: (engine: EngineName) => void
  onNoteChange: (note: string) => void
  onApprove: (options: ProposalApproveOptions) => Promise<void>
  onReject: (options: { reason?: string; dismissPermanently: boolean }) => Promise<void>
  onAskHostAdvice?: (prefillText: string) => void
}): ReactNode {
  const { prop, expanded, busy, isCompact, note, selectedEngine } = props
  const draftState = useProposalStagingDraftState(prop)
  const stagedCount = (prop.stagingDrafts ?? []).filter(d => d.status === 'staged').length
  const actionMode = proposalActionMode(prop)
  const isUpsertFlow = prop.applyAction === 'upsert_flow'
  const showEngineSelect = actionMode !== 'append_memory' && !isUpsertFlow

  return (
    <div className={styles.card} data-testid={`proposal-card-${prop.id}`}>
      <div className={styles.cardRow}>
        <div style={{ minWidth: 0 }}>
          <strong>{prop.title}</strong>{' '}
          <span className={styles.badge}>
            {prop.severity} · {prop.category}
          </span>
          {actionMode === 'device_task' ? (
            <>
              {' '}
              <span className={styles.badge} data-testid={`proposal-scope-badge-${prop.id}`}>
                设备级
              </span>
            </>
          ) : null}
          {isCompact ? null : (
            <>
              {' '}
              <span className={styles.badge}>{prop.status}</span>
            </>
          )}
          {stagedCount > 0 ? (
            <>
              {' '}
              <span className={styles.badge}>{stagedCount} 条草稿</span>
            </>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.btn}
          onClick={props.onToggleExpand}
        >
          {expanded ? '收起' : isCompact ? '详情' : '查看方案与上下文'}
        </button>
      </div>
      <ProposalTrustMeta proposal={prop} compact={!expanded && isCompact} />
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
          <ProposalStagingDrafts proposal={prop} state={draftState} disabled={busy} />
        </>
      ) : null}

      {prop.status === 'pending' ? (
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginTop: 2 }}>
          {!isCompact || expanded ? (
            <>
              {showEngineSelect ? (
                <select
                  aria-label="选择执行引擎"
                  className={styles.select}
                  value={selectedEngine}
                  disabled={busy}
                  onChange={e => props.onEngineChange(e.target.value as EngineName)}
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
                value={note}
                disabled={busy}
                onChange={e => props.onNoteChange(e.target.value)}
              />
            </>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            disabled={busy}
            onClick={() => {
              const trimmed = note.trim()
              const draftPayload = draftState.buildApproveDraftPayload()
              void props.onApprove({
                ...(showEngineSelect ? { engine: selectedEngine } : {}),
                ...(trimmed ? { userNote: trimmed } : {}),
                ...draftPayload,
              })
            }}
          >
            {draftState.selectedIds.size > 0
              ? `确认派发并写回（${draftState.selectedIds.size}）`
              : actionMode === 'append_memory'
                ? '确认写入记忆'
                : isUpsertFlow
                  ? '一键创建流程'
                  : actionMode === 'device_task'
                    ? '派发设备运维任务'
                    : '确认派发执行'}
          </button>
          {actionMode === 'device_task' && props.onAskHostAdvice !== undefined ? (
            <button
              type="button"
              className={styles.btn}
              disabled={busy}
              onClick={() => props.onAskHostAdvice?.(buildProposalHostAdvicePrompt(prop))}
            >
              转交 Host 诊断
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            disabled={busy}
            onClick={() => {
              const reason = note.trim()
              void props.onReject({
                dismissPermanently: true,
                ...(reason ? { reason } : {}),
              })
            }}
          >
            {isCompact ? '驳回' : '驳回并永久忽略'}
          </button>
        </div>
      ) : prop.dispatchedTaskChatId ? (
        <div className={styles.muted}>
          {actionMode === 'device_task' ? '已派发设备运维任务：' : '已派发隔离任务：'}
          {prop.dispatchedTaskChatId}
        </div>
      ) : prop.adoptedAt ? (
        <div className={styles.muted}>
          {prop.applyAction === 'upsert_flow' ? '已采纳并创建流程' : '已采纳并写入长期记忆'}
        </div>
      ) : prop.rejectedReason ? (
        <div className={styles.muted}>驳回原因：{prop.rejectedReason}</div>
      ) : null}
    </div>
  )
}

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
      {props.proposals.map(prop => (
        <ProposalCardItem
          key={prop.id}
          prop={prop}
          expanded={expandedId === prop.id}
          busy={props.disabled || busyId === prop.id}
          isCompact={props.compact === true}
          note={notes[prop.id] ?? ''}
          selectedEngine={engines[prop.id] ?? prop.suggestedEngine ?? DEFAULT_ENGINE}
          {...(props.baseDir !== undefined ? { baseDir: props.baseDir } : {})}
          {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
          {...(props.loadImage !== undefined ? { loadImage: props.loadImage } : {})}
          {...(props.onAskHostAdvice !== undefined ? { onAskHostAdvice: props.onAskHostAdvice } : {})}
          onToggleExpand={() => setExpandedId(expandedId === prop.id ? null : prop.id)}
          onEngineChange={eng => setEngines(prev => ({ ...prev, [prop.id]: eng }))}
          onNoteChange={val => setNotes(prev => ({ ...prev, [prop.id]: val }))}
          onApprove={async options => {
            setBusyId(prop.id)
            try {
              await props.onApprove(prop.id, options)
            } finally {
              setBusyId(null)
            }
          }}
          onReject={async options => {
            setBusyId(prop.id)
            try {
              await props.onReject(prop.id, options)
            } finally {
              setBusyId(null)
            }
          }}
        />
      ))}
    </>
  )
}
