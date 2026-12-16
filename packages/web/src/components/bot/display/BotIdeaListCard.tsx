import type {
  BotIdeaItem,
  BotIdeaPriority,
  BotIdeasPromoteToTaskResponse,
  BotIdeasUpsertPayload,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../../copy'
import styles from './BotIdeaListCard.module.css'

export interface BotIdeaProjectOption {
  projectPath: string
  deviceId?: string
  label?: string
}

export interface BotIdeaListCardProps {
  ideas: readonly BotIdeaItem[]
  loading?: boolean
  error?: string | null
  promotingIds?: ReadonlySet<string>
  projectOptions: readonly BotIdeaProjectOption[]
  canWrite: boolean
  offline?: boolean
  onUpsertIdea: (input: BotIdeasUpsertPayload) => Promise<BotIdeaItem | null>
  onDeleteIdea: (ideaId: string) => Promise<boolean>
  onPromoteIdea: (ideaId: string) => Promise<BotIdeasPromoteToTaskResponse | null>
  onOpenTask?: (chatId: string, deviceId?: string) => void
}

type IdeaFilterTab = 'inbox' | 'history'

function projectOptionValue(opt: BotIdeaProjectOption): string {
  return opt.deviceId !== undefined ? `${opt.deviceId}\u0000${opt.projectPath}` : opt.projectPath
}

function parseProjectOptionValue(
  raw: string,
  options: readonly BotIdeaProjectOption[],
): { projectPath?: string; deviceId?: string } {
  if (raw === '') return {}
  const matched = options.find(opt => projectOptionValue(opt) === raw)
  if (matched !== undefined) {
    return {
      projectPath: matched.projectPath,
      ...(matched.deviceId !== undefined ? { deviceId: matched.deviceId } : {}),
    }
  }
  return { projectPath: raw }
}

const PRIORITY_TEXT: Record<BotIdeaPriority, string> = {
  p0: 'P0',
  p1: 'P1',
  p2: 'P2',
}

/**
 * 原生内置 Idea List 卡片（挂载于 BotDefaultOverviewPage 与 DeviceHostOverviewPage 三列布局中间列）：
 * - 默认「待调研」视图仅展示 `backlog` 与短暂 `promoting`，转化成功后立即移出进入「已转 / 归档」；
 * - 支持快速录入、项目/优先级选择、行内编辑、一键直发「🚀 转调研」、`promoting` 退回兜底与关联 Task 回跳。
 */
export function BotIdeaListCard(props: BotIdeaListCardProps): ReactNode {
  const { ideas, projectOptions, canWrite, offline = false } = props
  const disabled = !canWrite || offline

  const [tab, setTab] = useState<IdeaFilterTab>('inbox')
  const [newTitle, setNewTitle] = useState('')
  const [newNotes, setNewNotes] = useState('')
  const [newPriority, setNewPriority] = useState<BotIdeaPriority>('p1')
  const [newProjectVal, setNewProjectVal] = useState<string>(() =>
    projectOptions.length === 1 ? projectOptionValue(projectOptions[0]!) : '',
  )
  const [submitting, setSubmitting] = useState(false)

  const [editingId, setEditingId] = useState<string | null>(null)
  const [editTitle, setEditTitle] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [editPriority, setEditPriority] = useState<BotIdeaPriority>('p1')
  const [editProjectVal, setEditProjectVal] = useState('')

  const inboxIdeas = useMemo(
    () => ideas.filter(i => i.status === 'backlog' || i.status === 'promoting'),
    [ideas],
  )
  const historyIdeas = useMemo(
    () => ideas.filter(i => i.status === 'promoted' || i.status === 'archived'),
    [ideas],
  )
  const visibleIdeas = tab === 'inbox' ? inboxIdeas : historyIdeas

  const handleAdd = async (): Promise<void> => {
    const title = newTitle.trim()
    if (!title || disabled || submitting) return
    setSubmitting(true)
    try {
      const target = parseProjectOptionValue(newProjectVal, projectOptions)
      const created = await props.onUpsertIdea({
        title,
        priority: newPriority,
        ...(newNotes.trim().length > 0 ? { notes: newNotes.trim() } : {}),
        ...(target.projectPath !== undefined ? { projectPath: target.projectPath } : {}),
        ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
      })
      if (created !== null) {
        setNewTitle('')
        setNewNotes('')
        setTab('inbox')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const startEdit = (idea: BotIdeaItem): void => {
    setEditingId(idea.id)
    setEditTitle(idea.title)
    setEditNotes(idea.notes ?? '')
    setEditPriority(idea.priority)
    const matched = projectOptions.find(
      opt =>
        opt.projectPath === idea.projectPath &&
        (idea.deviceId === undefined || opt.deviceId === idea.deviceId),
    )
    setEditProjectVal(matched !== undefined ? projectOptionValue(matched) : idea.projectPath ?? '')
  }

  const saveEdit = async (ideaId: string): Promise<void> => {
    const title = editTitle.trim()
    if (!title || disabled) return
    const target = parseProjectOptionValue(editProjectVal, projectOptions)
    const updated = await props.onUpsertIdea({
      id: ideaId,
      title,
      priority: editPriority,
      notes: editNotes.trim().length > 0 ? editNotes.trim() : null,
      projectPath: target.projectPath ?? null,
      deviceId: target.deviceId ?? null,
    })
    if (updated !== null) setEditingId(null)
  }

  return (
    <section className={styles.card} data-testid="bot-idea-list-card">
      <div className={styles.cardHead}>
        <div className={styles.cardHeadLeft}>
          <span>💡 Idea List</span>
          <span className={styles.cardHint}>一键直发调研</span>
        </div>
        <span className={styles.backlogPill} data-testid="idea-backlog-count">
          {inboxIdeas.length} 待调研
        </span>
      </div>

      {props.error ? (
        <div className={styles.errorBar} role="alert" data-testid="idea-error-bar">
          {props.error}
        </div>
      ) : null}

      <div className={styles.quickAdd}>
        <div className={styles.inputRow}>
          <input
            type="text"
            className={styles.input}
            data-testid="idea-new-title-input"
            placeholder={offline ? '宿主机离线，暂不可录入新 Idea' : '记一条新 Idea（回车添加）...'}
            value={newTitle}
            disabled={disabled || submitting}
            onChange={e => setNewTitle(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPrimary}`}
            data-testid="idea-add-btn"
            disabled={disabled || submitting || newTitle.trim().length === 0}
            onClick={() => void handleAdd()}
          >
            + 添加
          </button>
        </div>

        <div className={styles.extraRow}>
          <select
            className={styles.select}
            data-testid="idea-new-project-select"
            aria-label="目标项目"
            value={newProjectVal}
            disabled={disabled || submitting}
            onChange={e => setNewProjectVal(e.target.value)}
          >
            <option value="">自动匹配项目</option>
            {projectOptions.map(opt => {
              const val = projectOptionValue(opt)
              return (
                <option key={val} value={val}>
                  项目：{opt.label ?? basename(opt.projectPath)}
                </option>
              )
            })}
          </select>

          <select
            className={styles.select}
            data-testid="idea-new-priority-select"
            aria-label="优先级"
            value={newPriority}
            disabled={disabled || submitting}
            onChange={e => setNewPriority(e.target.value as BotIdeaPriority)}
          >
            <option value="p1">P1</option>
            <option value="p0">P0 高优</option>
            <option value="p2">P2 备选</option>
          </select>

          <input
            type="text"
            className={`${styles.input} ${styles.inputCompact}`}
            data-testid="idea-new-notes-input"
            placeholder="备注 / 调研关注点（可选）"
            value={newNotes}
            disabled={disabled || submitting}
            onChange={e => setNewNotes(e.target.value)}
          />
        </div>
      </div>

      <div className={styles.filterBar} role="tablist" aria-label="Idea 视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inbox'}
          data-testid="idea-tab-inbox"
          className={`${styles.filterChip} ${tab === 'inbox' ? styles.filterChipOn : ''}`}
          onClick={() => setTab('inbox')}
        >
          待调研
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          data-testid="idea-tab-history"
          className={`${styles.filterChip} ${tab === 'history' ? styles.filterChipOn : ''}`}
          onClick={() => setTab('history')}
        >
          已转 / 归档 ({historyIdeas.length})
        </button>
      </div>

      <div className={styles.list} data-testid="idea-items-list">
        {props.loading && ideas.length === 0 ? (
          <div className={styles.empty}>正在加载 Idea List...</div>
        ) : visibleIdeas.length === 0 ? (
          <div className={styles.empty} data-testid="idea-empty-state">
            {tab === 'inbox'
              ? '暂无待调研 Idea。在上方随手记一条，点「🚀 转调研」即可一步直发给 Bot。'
              : '暂无已转调研或归档条目。'}
          </div>
        ) : (
          visibleIdeas.map(idea => {
            const isPromoting =
              idea.status === 'promoting' || props.promotingIds?.has(idea.id) === true
            const isEditing = editingId === idea.id

            if (isEditing) {
              return (
                <div key={idea.id} className={styles.item} data-testid={`idea-item-${idea.id}`}>
                  <div className={styles.editForm}>
                    <input
                      type="text"
                      className={styles.input}
                      data-testid={`idea-edit-title-${idea.id}`}
                      value={editTitle}
                      onChange={e => setEditTitle(e.target.value)}
                    />
                    <input
                      type="text"
                      className={`${styles.input} ${styles.inputCompact}`}
                      data-testid={`idea-edit-notes-${idea.id}`}
                      placeholder="备注（可选）"
                      value={editNotes}
                      onChange={e => setEditNotes(e.target.value)}
                    />
                    <div className={styles.extraRow}>
                      <select
                        className={styles.select}
                        value={editProjectVal}
                        onChange={e => setEditProjectVal(e.target.value)}
                      >
                        <option value="">自动匹配项目</option>
                        {projectOptions.map(opt => {
                          const val = projectOptionValue(opt)
                          return (
                            <option key={val} value={val}>
                              项目：{opt.label ?? basename(opt.projectPath)}
                            </option>
                          )
                        })}
                      </select>
                      <select
                        className={styles.select}
                        value={editPriority}
                        onChange={e => setEditPriority(e.target.value as BotIdeaPriority)}
                      >
                        <option value="p0">P0 高优</option>
                        <option value="p1">P1</option>
                        <option value="p2">P2 备选</option>
                      </select>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnSoftPri}`}
                        data-testid={`idea-edit-save-${idea.id}`}
                        disabled={disabled || editTitle.trim().length === 0}
                        onClick={() => void saveEdit(idea.id)}
                      >
                        保存
                      </button>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnGhost}`}
                        onClick={() => setEditingId(null)}
                      >
                        取消
                      </button>
                    </div>
                  </div>
                </div>
              )
            }

            return (
              <div
                key={idea.id}
                className={`${styles.item} ${isPromoting ? styles.itemPromoting : ''}`}
                data-testid={`idea-item-${idea.id}`}
                data-idea-status={idea.status}
              >
                <div className={styles.titleLine}>
                  <span
                    className={`${styles.prio} ${
                      idea.priority === 'p0'
                        ? styles.prioP0
                        : idea.priority === 'p1'
                          ? styles.prioP1
                          : styles.prioP2
                    }`}
                  >
                    {PRIORITY_TEXT[idea.priority]}
                  </span>
                  <span className={styles.title}>{idea.title}</span>
                </div>

                {idea.notes ? <div className={styles.notes}>{idea.notes}</div> : null}

                <div className={styles.footer}>
                  <div className={styles.meta}>
                    {idea.projectPath ? (
                      <span className={styles.metaPill} title={idea.projectPath}>
                        {basename(idea.projectPath)}
                      </span>
                    ) : (
                      <span className={styles.metaPill}>自动匹配项目</span>
                    )}
                    {isPromoting ? (
                      <span className={styles.promotingPill} data-testid={`idea-promoting-${idea.id}`}>
                        派发中 · 等待 Bot 创建 Task...
                      </span>
                    ) : null}
                    {idea.status === 'promoted' && idea.linkedTaskChatId ? (
                      <button
                        type="button"
                        className={styles.taskLinkChip}
                        data-testid={`idea-linked-task-${idea.id}`}
                        onClick={() =>
                          props.onOpenTask?.(idea.linkedTaskChatId!, idea.linkedTaskDeviceId)
                        }
                      >
                        🔗 已转 Task ({idea.linkedTaskChatId.slice(0, 8)}) ↗
                      </button>
                    ) : null}
                    {idea.status === 'archived' ? (
                      <span className={styles.metaPill}>已归档</span>
                    ) : null}
                  </div>

                  <div className={styles.actions}>
                    {idea.status === 'backlog' ? (
                      <>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnSoftPri}`}
                          data-testid={`idea-promote-btn-${idea.id}`}
                          disabled={disabled || isPromoting}
                          onClick={() => void props.onPromoteIdea(idea.id)}
                        >
                          🚀 转调研
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnGhost}`}
                          data-testid={`idea-edit-btn-${idea.id}`}
                          disabled={disabled}
                          onClick={() => startEdit(idea)}
                        >
                          编辑
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnGhost}`}
                          data-testid={`idea-archive-btn-${idea.id}`}
                          disabled={disabled}
                          onClick={() =>
                            void props.onUpsertIdea({ id: idea.id, status: 'archived' })
                          }
                        >
                          归档
                        </button>
                      </>
                    ) : idea.status === 'promoting' ? (
                      <button
                        type="button"
                        className={styles.btn}
                        data-testid={`idea-revert-btn-${idea.id}`}
                        disabled={disabled}
                        onClick={() => void props.onUpsertIdea({ id: idea.id, status: 'backlog' })}
                      >
                        退回待调研
                      </button>
                    ) : idea.status === 'archived' ? (
                      <>
                        <button
                          type="button"
                          className={styles.btn}
                          data-testid={`idea-restore-btn-${idea.id}`}
                          disabled={disabled}
                          onClick={() =>
                            void props.onUpsertIdea({ id: idea.id, status: 'backlog' })
                          }
                        >
                          恢复
                        </button>
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnGhost}`}
                          data-testid={`idea-delete-btn-${idea.id}`}
                          disabled={disabled}
                          onClick={() => void props.onDeleteIdea(idea.id)}
                        >
                          删除
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnGhost}`}
                        data-testid={`idea-delete-btn-${idea.id}`}
                        disabled={disabled}
                        onClick={() => void props.onDeleteIdea(idea.id)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}
