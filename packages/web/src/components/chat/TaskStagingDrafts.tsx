import type { ChatSummary, FlowStagingDraft, StagingDraftEdit } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { humanError } from '../../lib/errors'
import {
  TaskFindingMetaSummary,
  TaskTrustMeta,
  findingSeverityBadge,
  resolveTaskExternalIssueLink,
  taskReviewPillStyle,
  trustTierBadgeInfo,
} from './TaskTrustMeta'

export {
  TaskTrustMeta,
  findingSeverityBadge,
  resolveTaskExternalIssueLink,
  trustTierBadgeInfo,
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

export interface TaskStagingDraftsProps {
  chatId: string
  drafts: readonly FlowStagingDraft[]
  disabled?: boolean
  onExecute: (input: {
    approvedDraftIds: string[]
    editedDrafts?: StagingDraftEdit[]
    discardDraftIds?: string[]
  }) => Promise<void>
}

/** 挂载在 Plan Task 审阅区的公开写回草稿（Staging Drafts）勾选/编辑/外发门禁组件。 */
export function TaskStagingDrafts({
  chatId,
  drafts,
  disabled,
  onExecute,
}: TaskStagingDraftsProps): ReactNode {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set())
  const [draftBodies, setDraftBodies] = useState<Record<string, string>>({})
  const [draftLabels, setDraftLabels] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)

  const draftsSig = useMemo(
    () => drafts.map(d => `${d.id}:${d.status}:${d.body ?? ''}:${(d.labels ?? []).join(',')}`).join('|'),
    [drafts],
  )

  useEffect(() => {
    setSelectedIds(new Set())
    const nextBodies: Record<string, string> = {}
    const nextLabels: Record<string, string> = {}
    for (const draft of drafts) {
      if (draft.body !== undefined) nextBodies[draft.id] = draft.body
      if (draft.labels !== undefined) nextLabels[draft.id] = draft.labels.join(', ')
    }
    setDraftBodies(nextBodies)
    setDraftLabels(nextLabels)
  }, [chatId, draftsSig])

  const stagedDrafts = useMemo(() => drafts.filter(d => d.status === 'staged'), [drafts])
  const editable = disabled !== true && !submitting

  const toggleDraft = useCallback((draftId: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev)
      if (next.has(draftId)) next.delete(draftId)
      else next.add(draftId)
      return next
    })
  }, [])

  const selectAllStaged = useCallback(() => {
    setSelectedIds(new Set(stagedDrafts.map(d => d.id)))
  }, [stagedDrafts])

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set())
  }, [])

  const buildEditedDrafts = useCallback(
    (targetIds: ReadonlySet<string>): StagingDraftEdit[] => {
      const edits: StagingDraftEdit[] = []
      for (const draft of drafts) {
        if (draft.status !== 'staged' || !targetIds.has(draft.id)) continue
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
            if (parsed.join('\0') !== (draft.labels ?? []).join('\0')) {
              edit.labels = parsed
              modified = true
            }
          }
        }
        if (modified) edits.push(edit)
      }
      return edits
    },
    [draftBodies, draftLabels, drafts],
  )

  const handleSendSelected = async (): Promise<void> => {
    const approvedDraftIds = stagedDrafts
      .filter(d => selectedIds.has(d.id))
      .map(d => d.id)
    if (approvedDraftIds.length === 0 || submitting) return
    const editedDrafts = buildEditedDrafts(selectedIds)
    setSubmitting(true)
    try {
      await onExecute({
        approvedDraftIds,
        ...(editedDrafts.length > 0 ? { editedDrafts } : {}),
      })
    } finally {
      setSubmitting(false)
    }
  }

  const handleDiscardUnselected = async (): Promise<void> => {
    const discardDraftIds = stagedDrafts
      .filter(d => !selectedIds.has(d.id))
      .map(d => d.id)
    if (discardDraftIds.length === 0 || submitting) return
    setSubmitting(true)
    try {
      await onExecute({ approvedDraftIds: [], discardDraftIds })
    } finally {
      setSubmitting(false)
    }
  }

  if (drafts.length === 0) return null

  const unselectedStagedCount = stagedDrafts.filter(d => !selectedIds.has(d.id)).length

  return (
    <div
      data-testid={`task-staging-drafts-${chatId}`}
      style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <strong style={{ fontSize: 12 }}>
          公开写回草稿 · Staging Drafts（{selectedIds.size}/{stagedDrafts.length} 已勾选）
        </strong>
        {editable && stagedDrafts.length > 0 ? (
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn xs"
              data-testid="staging-drafts-select-all"
              onClick={selectAllStaged}
            >
              全选草稿
            </button>
            {selectedIds.size > 0 ? (
              <button type="button" className="btn xs" onClick={clearSelection}>
                清空勾选
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div style={{ fontSize: 11, opacity: 0.78, lineHeight: 1.45 }}>
        安全门禁：仅勾选的草稿会在你点击发送后由 Broker 确定性写回外部平台；未勾选草稿保持暂存，绝不自动外发。
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, minWidth: 0 }}>
        {drafts.map(draft => {
          const isStaged = draft.status === 'staged'
          const checked = selectedIds.has(draft.id)
          const bodyValue = draftBodies[draft.id] ?? draft.body ?? ''
          const labelsValue = draftLabels[draft.id] ?? (draft.labels ?? []).join(', ')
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
                    onChange={() => toggleDraft(draft.id)}
                  />
                  <span>{draftKindLabel(draft.kind)}</span>
                </label>
                <code style={{ fontSize: 11, opacity: 0.85 }}>{draft.targetRef}</code>
                <span
                  data-testid={`staging-draft-status-${draft.id}`}
                  style={{
                    ...taskReviewPillStyle(
                      draft.status === 'approved_sent'
                        ? 'ok'
                        : draft.status === 'staged'
                          ? 'warn'
                          : 'neutral',
                    ),
                    marginLeft: 'auto',
                  }}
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
                    rows={draft.kind === 'comment' ? 3 : 2}
                    placeholder={
                      draft.kind === 'close_issue'
                        ? '可选：关闭 Issue 时附带的说明评论…'
                        : '编辑拟发送的 GitHub 评论内容…'
                    }
                    onChange={e => setDraftBodies(prev => ({ ...prev, [draft.id]: e.target.value }))}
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
                  <div style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word', opacity: 0.88 }}>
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
                      className="input"
                      style={{ width: '100%', boxSizing: 'border-box', fontSize: 12 }}
                      placeholder="多个标签用逗号分隔，如：bug, ai-triaged"
                      value={labelsValue}
                      onChange={e => setDraftLabels(prev => ({ ...prev, [draft.id]: e.target.value }))}
                    />
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                      {parseLabelsInput(labelsValue).map(lbl => (
                        <span key={lbl} style={taskReviewPillStyle('neutral')}>
                          {draft.kind === 'remove_labels' ? `-${lbl}` : `+${lbl}`}
                        </span>
                      ))}
                    </div>
                  </div>
                ) : (draft.labels?.length ?? 0) > 0 ? (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                    {(draft.labels ?? []).map(lbl => (
                      <span key={lbl} style={taskReviewPillStyle('neutral')}>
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

      {stagedDrafts.length > 0 && disabled !== true ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn sm pri"
            disabled={selectedIds.size === 0 || submitting}
            data-testid={`staging-drafts-send-${chatId}`}
            onClick={() => void handleSendSelected()}
          >
            {submitting ? '发送中…' : `确认外发已选草稿 (${selectedIds.size})`}
          </button>
          {unselectedStagedCount > 0 ? (
            <button
              type="button"
              className="btn sm"
              disabled={submitting}
              data-testid={`staging-drafts-discard-${chatId}`}
              onClick={() => void handleDiscardUnselected()}
            >
              弃用未选草稿 ({unselectedStagedCount})
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export interface TaskPlanReviewPanelProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chat: ChatSummary
  onDraftsUpdated?: () => void
  onNotice?: (message: string) => void
}

/**
 * Plan Task 治理审阅面板：
 * 聚合展示巡检 `findingMeta`、外部信任等级与反注入提示（`TaskTrustMeta`）及公开写回草稿（`TaskStagingDrafts`）。
 */
export function TaskPlanReviewPanel({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chat,
  onDraftsUpdated,
  onNotice,
}: TaskPlanReviewPanelProps): ReactNode {
  const [localDrafts, setLocalDrafts] = useState<readonly FlowStagingDraft[] | null>(null)
  const [collapsed, setCollapsed] = useState(false)

  useEffect(() => {
    setLocalDrafts(null)
    setCollapsed(false)
  }, [chat.chatId])

  useEffect(() => {
    setLocalDrafts(null)
  }, [chat.stagingDrafts])

  const effectiveDrafts = localDrafts ?? chat.stagingDrafts ?? []
  const hasTrust =
    chat.sourceTrust !== undefined ||
    (chat.taintSources?.length ?? 0) > 0
  const hasFinding = chat.findingMeta !== undefined
  const hasDrafts = effectiveDrafts.length > 0

  if (!hasTrust && !hasFinding && !hasDrafts) return null

  const ready = connection !== null && connectionOpen && deviceOnline && chat.archived !== true
  const stagedCount = effectiveDrafts.filter(d => d.status === 'staged').length

  const handleExecute = async (input: {
    approvedDraftIds: string[]
    editedDrafts?: StagingDraftEdit[]
    discardDraftIds?: string[]
  }): Promise<void> => {
    if (connection === null) return
    try {
      const res = await connection.executeTaskStagingDrafts(deviceId, {
        chatId: chat.chatId,
        approvedDraftIds: input.approvedDraftIds,
        ...(input.editedDrafts !== undefined ? { editedDrafts: input.editedDrafts } : {}),
        ...(input.discardDraftIds !== undefined ? { discardDraftIds: input.discardDraftIds } : {}),
        humanConfirmed: true,
      })
      setLocalDrafts(res.stagingDrafts)
      if (res.sentCount > 0) {
        onNotice?.(`已确定性外发 ${res.sentCount} 条公开写回草稿`)
      } else if ((res.discardedCount ?? 0) > 0) {
        onNotice?.(`已弃用 ${res.discardedCount} 条草稿`)
      }
      onDraftsUpdated?.()
    } catch (err) {
      onNotice?.(`执行写回草稿失败：${humanError(err)}`)
    }
  }

  return (
    <section
      data-testid={`task-plan-review-panel-${chat.chatId}`}
      aria-label="Plan Task 审阅与外发门禁"
      style={{
        margin: '6px 12px',
        padding: '10px 12px',
        borderRadius: 10,
        border: '1px solid var(--line, rgba(255,255,255,0.12))',
        background: 'var(--panel, rgba(255,255,255,0.02))',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <strong style={{ fontSize: 12 }}>方案审阅与治理上下文</strong>
        {stagedCount > 0 ? (
          <span style={taskReviewPillStyle('warn')}>{stagedCount} 条待确认草稿</span>
        ) : null}
        <button
          type="button"
          className="btn xs"
          style={{ marginLeft: 'auto' }}
          onClick={() => setCollapsed(v => !v)}
        >
          {collapsed ? '展开' : '收起'}
        </button>
      </div>

      {!collapsed ? (
        <>
          {chat.findingMeta !== undefined ? <TaskFindingMetaSummary meta={chat.findingMeta} /> : null}
          <TaskTrustMeta chat={{ ...chat, stagingDrafts: [...effectiveDrafts] }} />
          {hasDrafts ? (
            <TaskStagingDrafts
              chatId={chat.chatId}
              drafts={effectiveDrafts}
              disabled={!ready}
              onExecute={handleExecute}
            />
          ) : null}
        </>
      ) : null}
    </section>
  )
}
