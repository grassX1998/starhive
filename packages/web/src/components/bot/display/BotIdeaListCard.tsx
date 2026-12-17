import type {
  BotIdeaItem,
  BotIdeaPriority,
  BotIdeasPromoteToTaskResponse,
  BotIdeasUpsertPayload,
} from '@starhive/protocol'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { basename } from '../../../copy'
import {
  BotIdeaItemRow,
  getIdeaLimitInfo,
  IDEA_NOTES_MAX_HEIGHT,
  IDEA_TITLE_MAX_HEIGHT,
  parseProjectOptionValue,
  projectOptionValue,
  syncTextareaHeight,
  type BotIdeaProjectOption,
} from './BotIdeaItemRow'
import styles from './BotIdeaListCard.module.css'

export type { BotIdeaProjectOption }

export interface BotIdeaListCardProps {
  ideas: readonly BotIdeaItem[]
  loading?: boolean
  error?: string | null
  onClearError?: () => void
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

/**
 * 原生内置 Idea List 卡片（挂载于 BotDefaultOverviewPage 与 DeviceHostOverviewPage 三列布局最右列）：
 * - 一体化多行自适应 Composer：Enter 换行、Cmd/Ctrl+Enter 提交、备注按需折叠展开、80% 轻量计数与超限拦截；
 * - 默认「待调研」视图仅展示 `backlog` 与短暂 `promoting`，转化成功后立即移出进入「已转 / 归档」；
 * - 支持多行保留、窄列防溢出折行、长条目 4 行折起展开、多行行内编辑、一键直发「🚀 转调研」与关联 Task 回跳。
 */
export function BotIdeaListCard(props: BotIdeaListCardProps): ReactNode {
  const { ideas, projectOptions, canWrite, offline = false } = props
  const disabled = !canWrite || offline

  const [tab, setTab] = useState<IdeaFilterTab>('inbox')
  const [newTitle, setNewTitle] = useState('')
  const [newNotes, setNewNotes] = useState('')
  const [notesOpen, setNotesOpen] = useState(false)
  const [newPriority, setNewPriority] = useState<BotIdeaPriority>('p1')
  const [newProjectVal, setNewProjectVal] = useState<string>(() =>
    projectOptions.length === 1 ? projectOptionValue(projectOptions[0]!) : '',
  )
  const [submitting, setSubmitting] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [dismissedRemoteError, setDismissedRemoteError] = useState<string | null>(null)

  const titleRef = useRef<HTMLTextAreaElement | null>(null)
  const notesRef = useRef<HTMLTextAreaElement | null>(null)

  useLayoutEffect(() => {
    const el = titleRef.current
    syncTextareaHeight(el, IDEA_TITLE_MAX_HEIGHT)
    if (el === null || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => syncTextareaHeight(el, IDEA_TITLE_MAX_HEIGHT))
    ro.observe(el)
    return () => ro.disconnect()
  }, [newTitle])

  useLayoutEffect(() => {
    if (!notesOpen) return
    const el = notesRef.current
    syncTextareaHeight(el, IDEA_NOTES_MAX_HEIGHT)
    if (el === null || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => syncTextareaHeight(el, IDEA_NOTES_MAX_HEIGHT))
    ro.observe(el)
    return () => ro.disconnect()
  }, [notesOpen, newNotes])

  const inboxIdeas = useMemo(
    () => ideas.filter(i => i.status === 'backlog' || i.status === 'promoting'),
    [ideas],
  )
  const historyIdeas = useMemo(
    () => ideas.filter(i => i.status === 'promoted' || i.status === 'archived'),
    [ideas],
  )
  const visibleIdeas = tab === 'inbox' ? inboxIdeas : historyIdeas

  const limits = getIdeaLimitInfo(newTitle, newNotes)
  const remoteError =
    props.error !== null && props.error !== undefined && props.error !== dismissedRemoteError
      ? props.error
      : null
  const activeError = limits.errorMessage ?? remoteError
  const isLocalError = limits.errorMessage !== null

  const clearRemoteError = (): void => {
    if (props.error) {
      setDismissedRemoteError(props.error)
      props.onClearError?.()
    }
  }

  const handleAdd = async (): Promise<void> => {
    const title = newTitle.trim()
    if (!title || disabled || submitting || limits.isOver) return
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
        setNotesOpen(false)
        setTab('inbox')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleSaveEdit = async (input: BotIdeasUpsertPayload): Promise<BotIdeaItem | null> => {
    const updated = await props.onUpsertIdea(input)
    if (updated !== null) setEditingId(null)
    return updated
  }

  const handleTabChange = (nextTab: IdeaFilterTab): void => {
    setTab(nextTab)
    clearRemoteError()
  }

  const hasNotes = newNotes.trim().length > 0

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

      {activeError !== null ? (
        <div className={styles.errorBanner} role="alert" data-testid="idea-error-bar">
          <span className={styles.errorIcon} aria-hidden="true">⚠</span>
          <span className={styles.errorText}>{activeError}</span>
          {!isLocalError ? (
            <button
              type="button"
              className={styles.errorClose}
              data-testid="idea-error-close"
              aria-label="关闭错误提示"
              onClick={clearRemoteError}
            >
              ×
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.quickAdd}>
        <div className={`${styles.composer} ${limits.isOver ? styles.composerInvalid : ''}`}>
          <textarea
            ref={titleRef}
            rows={1}
            className={styles.textarea}
            data-testid="idea-new-title-input"
            aria-label="新 Idea 内容"
            placeholder={
              offline
                ? '宿主机离线，暂不可录入新 Idea'
                : '记一条新 Idea（Enter 换行，⌘/Ctrl+Enter 添加）...'
            }
            value={newTitle}
            disabled={disabled || submitting}
            onChange={e => {
              setNewTitle(e.target.value)
              clearRemoteError()
            }}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />

          {notesOpen ? (
            <div className={styles.notesWrap}>
              <textarea
                ref={notesRef}
                rows={1}
                className={styles.notesTextarea}
                data-testid="idea-new-notes-input"
                aria-label="备注 / 调研关注点"
                placeholder="补充备注、调研关注点或背景上下文（可选）..."
                value={newNotes}
                disabled={disabled || submitting}
                onChange={e => {
                  setNewNotes(e.target.value)
                  clearRemoteError()
                }}
                onKeyDown={e => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                    e.preventDefault()
                    void handleAdd()
                  }
                }}
              />
            </div>
          ) : null}

          <div className={styles.composerBar}>
            <div className={styles.composerControls}>
              <select
                className={`${styles.select} ${styles.selectProject}`}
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

              <button
                type="button"
                className={`${styles.toolChip} ${notesOpen || hasNotes ? styles.toolChipOn : ''}`}
                data-testid="idea-toggle-notes-btn"
                aria-expanded={notesOpen}
                disabled={disabled || submitting}
                onClick={() => setNotesOpen(v => !v)}
              >
                {hasNotes ? '备注 ✓' : notesOpen ? '收起备注' : '+ 备注'}
              </button>
            </div>

            <div className={styles.composerRight}>
              {limits.counterText !== null ? (
                <span
                  className={`${styles.charCount} ${
                    limits.counterTone === 'over' ? styles.charCountOver : styles.charCountWarn
                  }`}
                  data-testid="idea-char-count"
                >
                  {limits.counterText}
                </span>
              ) : null}

              <button
                type="button"
                className={styles.submitBtn}
                data-testid="idea-add-btn"
                disabled={disabled || submitting || newTitle.trim().length === 0 || limits.isOver}
                onClick={() => void handleAdd()}
              >
                <span>+ 添加</span>
                <span className={styles.kbdHint} aria-hidden="true">⌘↵</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      <div className={styles.filterBar} role="tablist" aria-label="Idea 视图切换">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'inbox'}
          data-testid="idea-tab-inbox"
          className={`${styles.filterChip} ${tab === 'inbox' ? styles.filterChipOn : ''}`}
          onClick={() => handleTabChange('inbox')}
        >
          待调研
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'history'}
          data-testid="idea-tab-history"
          className={`${styles.filterChip} ${tab === 'history' ? styles.filterChipOn : ''}`}
          onClick={() => handleTabChange('history')}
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
          visibleIdeas.map(idea => (
            <BotIdeaItemRow
              key={idea.id}
              idea={idea}
              isPromoting={
                idea.status === 'promoting' || props.promotingIds?.has(idea.id) === true
              }
              isEditing={editingId === idea.id}
              disabled={disabled}
              projectOptions={projectOptions}
              onStartEdit={target => {
                setEditingId(target.id)
                clearRemoteError()
              }}
              onCancelEdit={() => setEditingId(null)}
              onSaveEdit={handleSaveEdit}
              onUpsertIdea={props.onUpsertIdea}
              onDeleteIdea={props.onDeleteIdea}
              onPromoteIdea={props.onPromoteIdea}
              {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
              onClearError={clearRemoteError}
            />
          ))
        )}
      </div>
    </section>
  )
}
