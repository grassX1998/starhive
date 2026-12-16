import type {
  EngineName,
  FlowStagingDraft,
  FlowTrustTier,
  StagingDraftEdit,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import styles from './HostWorkspace.module.css'

export interface ProposalApproveOptions {
  userNote?: string
  engine?: EngineName
  approvedDraftIds?: string[]
  editedDrafts?: StagingDraftEdit[]
}

const GITHUB_ISSUE_REF_RE = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/

export function trustTierBadgeInfo(tier: FlowTrustTier | undefined): {
  label: string
  shortLabel: string
  tone: 'ok' | 'neutral' | 'warn'
} | null {
  switch (tier) {
    case 'T0':
      return { label: 'T0 维护者', shortLabel: 'T0', tone: 'ok' }
    case 'T1':
      return { label: 'T1 贡献者', shortLabel: 'T1', tone: 'neutral' }
    case 'T2':
      return { label: 'T2 外部贡献者 · 已降级人工审批', shortLabel: 'T2 外部', tone: 'warn' }
    default:
      return null
  }
}

export function resolveExternalIssueLink(
  proposal: HostProposal,
): { ref: string; url: string } | null {
  const candidates: string[] = []
  for (const draft of proposal.stagingDrafts ?? []) {
    if (draft.platform === 'github') candidates.push(draft.targetRef)
  }
  for (const ref of proposal.evidenceRefs ?? []) {
    const cleaned = ref.replace(/^github:/i, '').replace(/^issue:/i, '')
    candidates.push(cleaned)
  }
  for (const raw of candidates) {
    const match = GITHUB_ISSUE_REF_RE.exec(raw.trim())
    if (match) {
      const ownerRepo = match[1]!
      const num = match[2]!
      return {
        ref: `${ownerRepo}#${num}`,
        url: `https://github.com/${ownerRepo}/issues/${num}`,
      }
    }
  }
  return null
}

function draftKindLabel(kind: FlowStagingDraft['kind']): string {
  switch (kind) {
    case 'comment':
      return '拟发评论'
    case 'add_labels':
      return '添加标签'
    case 'remove_labels':
      return '移除标签'
    case 'close_issue':
      return '关闭 Issue'
  }
}

function draftStatusLabel(status: FlowStagingDraft['status']): string {
  switch (status) {
    case 'staged':
      return '待确认'
    case 'approved_sent':
      return '已发送'
    case 'discarded':
      return '已丢弃'
  }
}

function parseLabelsInput(raw: string): string[] {
  return raw
    .split(/[,，\n]/)
    .map(item => item.trim())
    .filter(item => item.length > 0)
}

export interface ProposalTrustMetaProps {
  proposal: HostProposal
  compact?: boolean
}

/** 展示提案的来源作者信任等级（T0/T1/T2）、外部 Issue 链接与反 Prompt 注入安全提示。 */
export function ProposalTrustMeta({ proposal, compact }: ProposalTrustMetaProps): ReactNode {
  const tierInfo = trustTierBadgeInfo(proposal.trustTier)
  const issueLink = useMemo(() => resolveExternalIssueLink(proposal), [proposal])
  const taintSources = proposal.taintSources ?? []
  const isUntrusted = proposal.trustTier === 'T2' || taintSources.length > 0

  if (!tierInfo && !issueLink && !isUntrusted && !proposal.triggerOrigin) {
    return null
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 }}>
        {tierInfo ? (
          <span
            data-testid={`proposal-trust-badge-${proposal.id}`}
            className={`${styles.pill} ${
              tierInfo.tone === 'warn'
                ? styles.pillWarn
                : tierInfo.tone === 'ok'
                  ? styles.pillOk
                  : ''
            }`}
          >
            {compact ? tierInfo.shortLabel : tierInfo.label}
          </span>
        ) : null}
        {proposal.triggerOrigin === 'external' ? (
          <span className={styles.pill}>外部触发源</span>
        ) : null}
        {issueLink ? (
          <a
            href={issueLink.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`proposal-issue-link-${proposal.id}`}
            className={styles.branchTag}
            style={{ textDecoration: 'none', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}
            onClick={e => e.stopPropagation()}
          >
            GitHub {issueLink.ref} ↗
          </a>
        ) : null}
      </div>

      {!compact && isUntrusted ? (
        <div
          data-testid="proposal-anti-injection-notice"
          role="note"
          style={{
            border: '1px solid color-mix(in srgb, var(--warn, #e5a93c) 45%, transparent)',
            background: 'color-mix(in srgb, var(--warn, #e5a93c) 10%, transparent)',
            borderRadius: 8,
            padding: '8px 10px',
            fontSize: 12,
            lineHeight: 1.5,
            wordBreak: 'break-word',
          }}
        >
          <strong>反 Prompt 注入安全提示：</strong>
          该提案包含外部不可信输入
          {taintSources.length > 0 ? `（${taintSources.join('、')}）` : ''}
          ，已由 Broker 强制降级为只读分诊与人工审批。确认前请仔细核验修改方案与拟发公开草稿，谨防恶意指令诱导。
        </div>
      ) : null}
    </div>
  )
}

export interface StagingDraftSelectionState {
  selectedIds: ReadonlySet<string>
  draftBodies: Readonly<Record<string, string>>
  draftLabels: Readonly<Record<string, string>>
  toggleDraft: (draftId: string) => void
  selectAllStaged: () => void
  clearSelection: () => void
  setDraftBody: (draftId: string, body: string) => void
  setDraftLabels: (draftId: string, labelsText: string) => void
  buildApproveDraftPayload: () => {
    approvedDraftIds?: string[]
    editedDrafts?: StagingDraftEdit[]
  }
}

export function useProposalStagingDraftState(
  proposal: HostProposal | undefined,
): StagingDraftSelectionState {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [draftBodies, setDraftBodiesMap] = useState<Record<string, string>>({})
  const [draftLabels, setDraftLabelsMap] = useState<Record<string, string>>({})

  useEffect(() => {
    setSelectedIds(new Set())
    const nextBodies: Record<string, string> = {}
    const nextLabels: Record<string, string> = {}
    for (const draft of proposal?.stagingDrafts ?? []) {
      if (draft.body !== undefined) nextBodies[draft.id] = draft.body
      if (draft.labels !== undefined) nextLabels[draft.id] = draft.labels.join(', ')
    }
    setDraftBodiesMap(nextBodies)
    setDraftLabelsMap(nextLabels)
  }, [proposal?.id, proposal?.updatedAt])

  const toggleDraft = useCallback((draftId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(draftId)) next.delete(draftId)
      else next.add(draftId)
      return next
    })
  }, [])

  const selectAllStaged = useCallback(() => {
    const next = new Set<string>()
    for (const draft of proposal?.stagingDrafts ?? []) {
      if (draft.status === 'staged') next.add(draft.id)
    }
    setSelectedIds(next)
  }, [proposal?.stagingDrafts])

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
  }, [])

  const setDraftBody = useCallback((draftId: string, body: string) => {
    setDraftBodiesMap(prev => ({ ...prev, [draftId]: body }))
  }, [])

  const setDraftLabels = useCallback((draftId: string, labelsText: string) => {
    setDraftLabelsMap(prev => ({ ...prev, [draftId]: labelsText }))
  }, [])

  const buildApproveDraftPayload = useCallback((): {
    approvedDraftIds?: string[]
    editedDrafts?: StagingDraftEdit[]
  } => {
    const drafts = proposal?.stagingDrafts ?? []
    if (drafts.length === 0 || selectedIds.size === 0) return {}
    const approvedDraftIds: string[] = []
    const editedDrafts: StagingDraftEdit[] = []
    for (const draft of drafts) {
      if (draft.status !== 'staged' || !selectedIds.has(draft.id)) continue
      approvedDraftIds.push(draft.id)
      const edit: StagingDraftEdit = { id: draft.id }
      let modified = false
      if (draft.kind === 'comment' || draft.kind === 'close_issue') {
        const nextBody = draftBodies[draft.id]
        if (nextBody !== undefined && nextBody !== (draft.body ?? '')) {
          edit.body = nextBody
          modified = true
        }
      }
      if (draft.kind === 'add_labels' || draft.kind === 'remove_labels') {
        const nextLabelsRaw = draftLabels[draft.id]
        if (nextLabelsRaw !== undefined) {
          const parsed = parseLabelsInput(nextLabelsRaw)
          const orig = draft.labels ?? []
          if (parsed.join('\0') !== orig.join('\0')) {
            edit.labels = parsed
            modified = true
          }
        }
      }
      if (modified) editedDrafts.push(edit)
    }
    return {
      ...(approvedDraftIds.length > 0 ? { approvedDraftIds } : {}),
      ...(editedDrafts.length > 0 ? { editedDrafts } : {}),
    }
  }, [draftBodies, draftLabels, proposal?.stagingDrafts, selectedIds])

  return {
    selectedIds,
    draftBodies,
    draftLabels,
    toggleDraft,
    selectAllStaged,
    clearSelection,
    setDraftBody,
    setDraftLabels,
    buildApproveDraftPayload,
  }
}

export interface ProposalStagingDraftsProps {
  proposal: HostProposal
  state: StagingDraftSelectionState
  disabled?: boolean
}

/** Magpie 风格 Staging Draft 审阅与内联编辑列表（适配 360px 抽屉与详情弹窗）。 */
export function ProposalStagingDrafts({
  proposal,
  state,
  disabled,
}: ProposalStagingDraftsProps): ReactNode {
  const drafts = proposal.stagingDrafts ?? []
  if (drafts.length === 0) return null

  const stagedCount = drafts.filter(d => d.status === 'staged').length
  const editable = proposal.status === 'pending' && disabled !== true

  return (
    <div
      className={styles.docSec}
      data-testid={`proposal-staging-drafts-${proposal.id}`}
      style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
        <h4 className={styles.docSecTitle} style={{ margin: 0 }}>
          公开写回草稿 · Staging Drafts（{state.selectedIds.size}/{stagedCount} 已勾选）
        </h4>
        {editable && stagedCount > 0 ? (
          <div style={{ display: 'flex', gap: 6 }}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
              data-testid="staging-drafts-select-all"
              onClick={state.selectAllStaged}
            >
              全选草稿
            </button>
            {state.selectedIds.size > 0 ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                onClick={state.clearSelection}
              >
                清空勾选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div style={{ fontSize: 11, opacity: 0.78, lineHeight: 1.45 }}>
        Magpie 安全门禁：仅勾选的草稿会在点击确认后由 Broker 确定性写回外部平台；未勾选草稿保持暂存，绝不自动外发。
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        {drafts.map(draft => {
          const isStaged = draft.status === 'staged'
          const checked = state.selectedIds.has(draft.id)
          const bodyValue = state.draftBodies[draft.id] ?? draft.body ?? ''
          const labelsValue = state.draftLabels[draft.id] ?? (draft.labels ?? []).join(', ')
          return (
            <div
              key={draft.id}
              data-testid={`staging-draft-item-${draft.id}`}
              style={{
                border: checked
                  ? '1px solid var(--accent, #5b8def)'
                  : '1px solid var(--line, rgba(255,255,255,0.12))',
                borderRadius: 8,
                padding: '8px 10px',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                minWidth: 0,
                background: 'var(--panel, transparent)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', minWidth: 0 }}>
                <label
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 6,
                    cursor: editable && isStaged ? 'pointer' : 'default',
                    fontWeight: 600,
                    fontSize: 12,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!editable || !isStaged}
                    data-testid={`staging-draft-check-${draft.id}`}
                    onChange={() => state.toggleDraft(draft.id)}
                  />
                  <span>{draftKindLabel(draft.kind)}</span>
                </label>
                <span className={styles.branchTag} style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {draft.targetRef}
                </span>
                <span
                  data-testid={`staging-draft-status-${draft.id}`}
                  className={`${styles.pill} ${
                    draft.status === 'approved_sent'
                      ? styles.pillOk
                      : draft.status === 'staged'
                        ? styles.pillWarn
                        : ''
                  }`}
                  style={{ marginLeft: 'auto' }}
                >
                  {draftStatusLabel(draft.status)}
                </span>
              </div>

              {draft.kind === 'comment' || draft.kind === 'close_issue' ? (
                editable && isStaged ? (
                  <textarea
                    aria-label={`${draftKindLabel(draft.kind)}内容`}
                    data-testid={`staging-draft-body-${draft.id}`}
                    value={bodyValue}
                    rows={draft.kind === 'comment' ? 4 : 2}
                    placeholder={
                      draft.kind === 'close_issue'
                        ? '可选：关闭 Issue 时附带的说明评论…'
                        : '编辑拟发送的 GitHub 评论内容…'
                    }
                    onChange={e => state.setDraftBody(draft.id, e.target.value)}
                    style={{
                      width: '100%',
                      boxSizing: 'border-box',
                      resize: 'vertical',
                      fontFamily: 'inherit',
                      fontSize: 12,
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--line, rgba(255,255,255,0.14))',
                      background: 'var(--bg, transparent)',
                      color: 'var(--text, inherit)',
                    }}
                  />
                ) : bodyValue ? (
                  <div
                    style={{
                      fontSize: 12,
                      whiteSpace: 'pre-wrap',
                      wordBreak: 'break-word',
                      opacity: 0.88,
                    }}
                  >
                    {bodyValue}
                  </div>
                ) : null
              ) : null}

              {draft.kind === 'add_labels' || draft.kind === 'remove_labels' ? (
                editable && isStaged ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <input
                      type="text"
                      aria-label={`${draftKindLabel(draft.kind)}列表`}
                      data-testid={`staging-draft-labels-${draft.id}`}
                      className={styles.inputSm}
                      style={{ width: '100%', boxSizing: 'border-box' }}
                      placeholder="多个标签用逗号分隔，如：bug, ai-triaged"
                      value={labelsValue}
                      onChange={e => state.setDraftLabels(draft.id, e.target.value)}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {parseLabelsInput(labelsValue).map(lbl => (
                        <span key={lbl} className={styles.pill}>
                          {draft.kind === 'remove_labels' ? `-${lbl}` : `+${lbl}`}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (draft.labels?.length ?? 0) > 0 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {(draft.labels ?? []).map(lbl => (
                      <span key={lbl} className={styles.pill}>
                        {draft.kind === 'remove_labels' ? `-${lbl}` : `+${lbl}`}
                      </span>
                    ))}
                  </div>
                ) : null
              ) : null}
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function PendingProposalsCard(props: {
  proposals: readonly HostProposal[]
  activeCanvasId: string
  onInspectProposal?: (proposalId: string) => void
}): ReactNode {
  return (
    <div className={styles.card}>
      <div className={styles.cardHead}>
        <span>待审提案（{props.proposals.length}）</span>
        <span className={styles.cardHint}>点开审阅</span>
      </div>
      {props.proposals.length === 0 ? (
        <div className={styles.emptyCard}>
          暂无待审提案。启用定时任务后，诊断方案会沉淀在这里等你确认派发。
        </div>
      ) : (
        <div>
          {props.proposals.map(prop => (
            <div
              key={prop.id}
              data-testid={`host-proposal-card-${prop.id}`}
              role="button"
              tabIndex={0}
              className={`${styles.taskRow} ${props.activeCanvasId === `proposal:${prop.id}` ? styles.taskRowSel : ''}`}
              style={{ cursor: 'pointer' }}
              onClick={() => props.onInspectProposal?.(prop.id)}
              onKeyDown={e => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  props.onInspectProposal?.(prop.id)
                }
              }}
            >
              <div className={styles.rowTop}>
                <span className={styles.rowTitle} title={prop.title}>{prop.title}</span>
                <span className={styles.pill}>{prop.severity}</span>
              </div>
              <div className={styles.rowMeta}>
                <span className={styles.pill}>
                  {prop.scope.kind === 'project' ? basename(prop.scope.projectPath) : '设备'}
                </span>
                <ProposalTrustMeta proposal={prop} compact />
                {(prop.stagingDrafts?.some(d => d.status === 'staged') ?? false) ? (
                  <span className={`${styles.pill} ${styles.pillWarn}`}>
                    {prop.stagingDrafts!.filter(d => d.status === 'staged').length} 条草稿
                  </span>
                ) : null}
                <span>{prop.category}</span>
                {prop.affectedFiles.length > 0 ? <span>· {prop.affectedFiles.length} 个文件</span> : null}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
