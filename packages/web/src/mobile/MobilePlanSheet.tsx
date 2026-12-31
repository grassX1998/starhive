import type { ChatPlanSource, ChatPlanState } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { PlanDecision } from '../components/chat/PlanCard'
import type { AgentPlanArtifact } from '../state/chat/agentPlan'
import type { ChatApprovalState } from '../state/chat/types'
import { CopyTaskIdButton } from '../components/CopyTaskIdButton'
import { Button } from '../ui'
import { MobileBottomSheet } from './MobileBottomSheet'

export interface MobilePlanDocItem {
  path: string
  name: string
  title?: string
  summary?: string
  source?: ChatPlanSource
  awaitingFeedback: boolean
  steps?: readonly string[]
}

/** 合并去重 `state.plan.docs` 与消息流 `extractAgentPlan` 产出的 Plan Artifact。 */
export function collectMobilePlanDocs(
  planState: ChatPlanState | undefined,
  planArtifacts: readonly AgentPlanArtifact[],
): MobilePlanDocItem[] {
  const artifactByPath = new Map<string, AgentPlanArtifact>()
  for (const artifact of planArtifacts) {
    artifactByPath.set(artifact.path, artifact)
  }
  const merged: MobilePlanDocItem[] = []
  const seen = new Set<string>()
  for (const doc of planState?.docs ?? []) {
    seen.add(doc.path)
    const matched = artifactByPath.get(doc.path)
    merged.push({
      path: doc.path,
      name: doc.name,
      ...(doc.title !== undefined ? { title: doc.title } : {}),
      ...(matched?.summary !== undefined ? { summary: matched.summary } : {}),
      source: doc.source,
      awaitingFeedback: matched?.awaitingFeedback === true,
      ...(doc.steps !== undefined && doc.steps.length > 0 ? { steps: doc.steps } : {}),
    })
  }
  for (const artifact of planArtifacts) {
    if (seen.has(artifact.path)) continue
    seen.add(artifact.path)
    merged.push({
      path: artifact.path,
      name: artifact.name,
      ...(artifact.summary !== undefined ? { summary: artifact.summary } : {}),
      awaitingFeedback: artifact.awaitingFeedback,
    })
  }
  return merged
}

function sourceBadgeLabel(source: ChatPlanSource | undefined): string {
  if (source === 'native') return '方案文档'
  if (source === 'shared') return '共享方案'
  return 'Artifact'
}

export type MobilePlanTaskItem = NonNullable<ChatPlanState['tasks']>[number]

export interface MobilePlanSheetProps {
  open: boolean
  onClose: () => void
  docs: readonly MobilePlanDocItem[]
  tasks: readonly MobilePlanTaskItem[]
  pendingPlan?: ChatApprovalState
  busy?: boolean
  onOpenFile: (path: string) => void
  onPreviewPendingPlan?: (approval: ChatApprovalState) => void
  onDecidePlan?: (requestId: string, decision: PlanDecision) => void
}

/**
 * 移动端升级版 Plan 抽屉（方案文档 + 执行进度二合一）：
 * - 接入 `state.plan.docs` 与消息流 Plan Artifact，点击文档卡片直接拉起全屏 `MobileFilePreviewLayer`；
 * - 保留结构化 `state.plan.tasks` 进度条与状态清单；
 * - 存在待审阅 `kind === 'plan'` 时，内置快捷审阅全文与「批准执行 / 退回修改」衔接。
 */
export function MobilePlanSheet(props: MobilePlanSheetProps): ReactNode {
  const {
    open,
    onClose,
    docs,
    tasks,
    pendingPlan,
    busy = false,
    onOpenFile,
    onPreviewPendingPlan,
    onDecidePlan,
  } = props

  const hasDocs = docs.length > 0
  const hasTasks = tasks.length > 0
  const showTabs = hasDocs && hasTasks
  const [tab, setTab] = useState<'docs' | 'tasks'>(() => (hasDocs ? 'docs' : 'tasks'))
  const [revising, setRevising] = useState(false)
  const [reviseNote, setReviseNote] = useState('')

  useEffect(() => {
    if (!open) {
      setRevising(false)
      setReviseNote('')
      return
    }
    setTab(hasDocs ? 'docs' : 'tasks')
  }, [hasDocs, open])

  const activeTab: 'docs' | 'tasks' = showTabs ? tab : hasDocs ? 'docs' : 'tasks'
  const doneCount = tasks.filter(t => t.status === 'completed').length
  const progressPct = tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : 0

  return (
    <MobileBottomSheet
      open={open}
      title="方案与进度 (Plan)"
      size="full"
      dataTestId="mobile-plan-sheet"
      onClose={onClose}
    >
      {pendingPlan !== undefined ? (
        <div className="m-plan-review-banner" data-testid="mobile-plan-sheet-pending-banner">
          <div className="m-card-row" style={{ marginBottom: 6 }}>
            <strong style={{ fontSize: 13, flex: 1 }}>待审阅执行计划</strong>
            <span className="m-badge">待审批</span>
          </div>
          {pendingPlan.request.summary ? (
            <div className="muted small" style={{ marginBottom: 8 }}>
              {pendingPlan.request.summary}
            </div>
          ) : null}
          {revising ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <textarea
                rows={3}
                value={reviseNote}
                disabled={busy}
                placeholder="输入修改意见（选填）…"
                data-testid="mobile-plan-sheet-revise-input"
                style={{ width: '100%', padding: 8, borderRadius: 8, fontSize: 13 }}
                onChange={e => setReviseNote(e.target.value)}
              />
              <div style={{ display: 'flex', gap: 8 }}>
                <Button size="sm" style={{ minHeight: 40 }} onClick={() => setRevising(false)}>
                  返回
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  style={{ minHeight: 40, flex: 1 }}
                  disabled={busy}
                  data-testid="mobile-plan-sheet-revise-send"
                  onClick={() => {
                    const trimmed = reviseNote.trim()
                    onDecidePlan?.(pendingPlan.request.requestId, {
                      decision: 'reject',
                      ...(trimmed !== '' ? { message: trimmed } : {}),
                    })
                    setRevising(false)
                    setReviseNote('')
                    onClose()
                  }}
                >
                  发送修改意见
                </Button>
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {onPreviewPendingPlan !== undefined ? (
                <Button
                  size="sm"
                  style={{ minHeight: 40 }}
                  data-testid="mobile-plan-sheet-preview-pending"
                  onClick={() => onPreviewPendingPlan(pendingPlan)}
                >
                  阅读全文
                </Button>
              ) : null}
              {onDecidePlan !== undefined ? (
                <>
                  <Button
                    variant="primary"
                    size="sm"
                    style={{ minHeight: 40, flex: 1 }}
                    disabled={busy}
                    data-testid="mobile-plan-sheet-approve-pending"
                    onClick={() => {
                      onDecidePlan(pendingPlan.request.requestId, {
                        decision: 'once',
                        nextMode: 'acceptEdits',
                      })
                      onClose()
                    }}
                  >
                    批准执行（自动编辑）
                  </Button>
                  <Button
                    size="sm"
                    style={{ minHeight: 40 }}
                    disabled={busy}
                    data-testid="mobile-plan-sheet-revise-btn"
                    onClick={() => setRevising(true)}
                  >
                    退回修改
                  </Button>
                </>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {showTabs ? (
        <div
          className="m-segmented"
          style={{ gridTemplateColumns: 'repeat(2, 1fr)', marginBottom: 12 }}
          role="tablist"
          aria-label="Plan 视图切换"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'docs'}
            className={`m-segmented-btn${activeTab === 'docs' ? ' active' : ''}`}
            data-testid="mobile-plan-tab-docs"
            onClick={() => setTab('docs')}
          >
            方案文档 ({docs.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'tasks'}
            className={`m-segmented-btn${activeTab === 'tasks' ? ' active' : ''}`}
            data-testid="mobile-plan-tab-tasks"
            onClick={() => setTab('tasks')}
          >
            执行进度 ({doneCount}/{tasks.length})
          </button>
        </div>
      ) : null}

      {activeTab === 'docs' && hasDocs ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {docs.map(doc => (
            <button
              key={doc.path}
              type="button"
              className="m-plan-doc-card"
              data-testid="mobile-plan-doc-item"
              onClick={() => onOpenFile(doc.path)}
            >
              <div className="m-card-row" style={{ marginBottom: 4 }}>
                <strong style={{ fontSize: 14, flex: 1, minWidth: 0, textAlign: 'left' }}>
                  {doc.title ?? doc.name}
                </strong>
                {doc.awaitingFeedback ? <span className="m-badge">待审阅</span> : null}
                <span className="m-badge subtle">{sourceBadgeLabel(doc.source)}</span>
              </div>
              <div className="muted small" style={{ textAlign: 'left', wordBreak: 'break-all' }}>
                {doc.name}
              </div>
              {doc.summary ? (
                <div className="m-plan-doc-summary">{doc.summary}</div>
              ) : null}
              <div className="m-plan-doc-open">点击全屏阅读方案 →</div>
            </button>
          ))}
        </div>
      ) : activeTab === 'tasks' && hasTasks ? (
        <div>
          <div className="m-card-row" style={{ marginBottom: 6 }}>
            <span className="small muted">完成进度</span>
            <span className="small" style={{ marginLeft: 'auto', fontWeight: 600 }}>
              {doneCount}/{tasks.length} · {progressPct}%
            </span>
          </div>
          <div className="m-update-progress-track" style={{ marginBottom: 10 }}>
            <div className="m-update-progress-bar" style={{ width: `${progressPct}%` }} />
          </div>
          <ul style={{ listStyle: 'none', padding: 0, margin: 0 }}>
            {tasks.map((task, i) => (
              <li
                key={i}
                style={{
                  padding: '8px 0',
                  borderBottom: '1px solid var(--line, rgba(255,255,255,0.08))',
                  fontSize: 13,
                }}
              >
                {task.status === 'completed' ? '✅' : task.status === 'in_progress' ? '🔄' : '⬜'}{' '}
                {task.text}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="muted small" style={{ padding: '16px 0', textAlign: 'center' }}>
          当前对话尚未生成方案文档或结构化计划步骤。
        </div>
      )}
    </MobileBottomSheet>
  )
}

export interface MobileChatMoreSheetProps {
  open: boolean
  chatId: string
  readOnlySubtask: boolean
  isArchived: boolean
  online: boolean
  restarting: boolean
  reopening: boolean
  archiving: boolean
  planCount: number
  onClose: () => void
  onQuickUnstuck: () => void
  onOpenPlan: () => void
  onOpenTerminal: () => void
  onReopen: () => void
  onArchive: () => void
}

/** 移动端对话页「⋯」更多操作 Bottom Sheet。 */
export function MobileChatMoreSheet(props: MobileChatMoreSheetProps): ReactNode {
  return (
    <MobileBottomSheet open={props.open} title="任务操作" onClose={props.onClose}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div
          className="m-card-row"
          style={{
            justifyContent: 'space-between',
            padding: '8px 10px',
            borderRadius: 10,
            background: 'var(--bg, #0f1115)',
            border: '1px solid var(--line, rgba(255,255,255,0.1))',
          }}
        >
          <span className="muted small">Task ID</span>
          <CopyTaskIdButton taskId={props.chatId} testId="mobile-chat-copy-task-id" />
        </div>
        {!props.readOnlySubtask && !props.isArchived ? (
          <Button
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-unstuck"
            loading={props.restarting}
            disabled={!props.online || props.restarting}
            onClick={props.onQuickUnstuck}
          >
            ⚡ 快捷解卡（重启引擎续跑）
          </Button>
        ) : null}
        <Button style={{ minHeight: 44 }} data-testid="mobile-chat-more-plan" onClick={props.onOpenPlan}>
          📋 查看方案与进度 (Plan){props.planCount > 0 ? ` · ${props.planCount}` : ''}
        </Button>
        <Button style={{ minHeight: 44 }} data-testid="mobile-chat-more-terminal" onClick={props.onOpenTerminal}>
          ⌨️ 打开关联项目终端
        </Button>
        {props.isArchived ? (
          <Button
            variant="primary"
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-reopen"
            loading={props.reopening}
            disabled={!props.online || props.reopening}
            onClick={props.onReopen}
          >
            ♻️ 恢复任务继续对话
          </Button>
        ) : (
          <Button
            variant="danger"
            style={{ minHeight: 44 }}
            data-testid="mobile-chat-more-archive"
            loading={props.archiving}
            disabled={!props.online || props.archiving}
            onClick={props.onArchive}
          >
            📦 归档任务
          </Button>
        )}
      </div>
    </MobileBottomSheet>
  )
}

