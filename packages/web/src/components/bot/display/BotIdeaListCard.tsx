import {
  BOT_IDEA_MAX_ATTACHMENTS,
  type BotIdeaItem,
  type BotIdeaPriority,
  type BotIdeasPromoteToTaskResponse,
  type BotIdeasUpsertPayload,
} from '@starhive/protocol'
import { useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'

import { basename } from '../../../copy'
import { filesFromClipboard } from '../../chat/chatAttachments'
import {
  BotIdeaDraftImageStrip,
  BotIdeaImageLightbox,
  type IdeaLightboxItem,
} from './BotIdeaImageLightbox'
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
import {
  defaultTitleForIdeaImages,
  useIdeaImageDraft,
  type IdeaImageBridge,
} from './useIdeaImages'

export type { BotIdeaProjectOption, IdeaImageBridge }

export interface BotIdeaListCardProps {
  ideas: readonly BotIdeaItem[]
  loading?: boolean
  error?: string | null
  onClearError?: () => void
  promotingIds?: ReadonlySet<string>
  projectOptions: readonly BotIdeaProjectOption[]
  canWrite: boolean
  offline?: boolean
  imageBridge?: IdeaImageBridge
  onUpsertIdea: (input: BotIdeasUpsertPayload) => Promise<BotIdeaItem | null>
  onDeleteIdea: (ideaId: string) => Promise<boolean>
  onPromoteIdea: (ideaId: string) => Promise<BotIdeasPromoteToTaskResponse | null>
  onOpenTask?: (chatId: string, deviceId?: string) => void
}

type IdeaFilterTab = 'inbox' | 'history'

/**
 * 原生内置 Idea List 卡片（挂载于 BotDefaultOverviewPage 三列布局最右列）：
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
  const [dragOver, setDragOver] = useState(false)
  const [lightbox, setLightbox] = useState<{ items: readonly IdeaLightboxItem[]; index: number } | null>(null)

  const titleRef = useRef<HTMLTextAreaElement | null>(null)
  const notesRef = useRef<HTMLTextAreaElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const draftImages = useIdeaImageDraft(
    props.imageBridge !== undefined ? { imageBridge: props.imageBridge } : {},
  )
  const canUploadImages = props.imageBridge !== undefined && !disabled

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
  const activeError = limits.errorMessage ?? draftImages.notice ?? remoteError
  const isLocalError = limits.errorMessage !== null

  const clearRemoteError = (): void => {
    if (draftImages.notice !== null) draftImages.clearNotice()
    if (props.error) {
      setDismissedRemoteError(props.error)
      props.onClearError?.()
    }
  }

  const canSubmitNew =
    !disabled &&
    !submitting &&
    !draftImages.uploading &&
    !limits.isOver &&
    (newTitle.trim().length > 0 ||
      draftImages.readyImages.length > 0 ||
      draftImages.readyAttachments.length > 0)

  const handleAdd = async (): Promise<void> => {
    if (!canSubmitNew) return
    const readyImages = draftImages.readyImages
    const readyAttachments = draftImages.readyAttachments
    const title = newTitle.trim() || defaultTitleForIdeaImages(readyImages, readyAttachments)
    setSubmitting(true)
    try {
      const target = parseProjectOptionValue(newProjectVal, projectOptions)
      const created = await props.onUpsertIdea({
        title,
        priority: newPriority,
        ...(newNotes.trim().length > 0 ? { notes: newNotes.trim() } : {}),
        ...(readyImages.length > 0 ? { images: readyImages } : {}),
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
        ...(target.projectPath !== undefined ? { projectPath: target.projectPath } : {}),
        ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
      })
      if (created !== null) {
        setNewTitle('')
        setNewNotes('')
        setNotesOpen(false)
        draftImages.reset()
        setTab('inbox')
      }
    } finally {
      setSubmitting(false)
    }
  }

  const handleComposerPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (!canUploadImages) return
    const files = filesFromClipboard(e.clipboardData)
    if (files.length === 0) return
    e.preventDefault()
    clearRemoteError()
    draftImages.addFiles(files)
  }

  const handleComposerDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (!canUploadImages) return
    if (!Array.from(e.dataTransfer.types).includes('Files')) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    if (!dragOver) setDragOver(true)
  }

  const handleComposerDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (dragOver) setDragOver(false)
    if (!canUploadImages) return
    const files = Array.from(e.dataTransfer.files)
    if (files.length === 0) return
    e.preventDefault()
    clearRemoteError()
    draftImages.addFiles(files)
  }

  const openLightbox = (items: readonly IdeaLightboxItem[], index: number): void => {
    if (items.length === 0) return
    setLightbox({ items, index: Math.max(0, Math.min(index, items.length - 1)) })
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
        <div
          className={`${styles.composer} ${limits.isOver ? styles.composerInvalid : ''} ${
            dragOver ? styles.composerDragOver : ''
          }`}
          data-testid="idea-composer"
          data-drag-over={dragOver ? 'true' : 'false'}
          onDragOver={handleComposerDragOver}
          onDragLeave={e => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false)
          }}
          onDrop={handleComposerDrop}
        >
          <textarea
            ref={titleRef}
            rows={1}
            className={styles.textarea}
            data-testid="idea-new-title-input"
            aria-label="新 Idea 内容"
            placeholder={
              offline
                ? '宿主机离线，暂不可录入新 Idea'
                : '记一条新 Idea（Enter 换行，⌘/Ctrl+Enter 添加，可粘贴/拖拽截图）...'
            }
            value={newTitle}
            disabled={disabled || submitting}
            onChange={e => {
              setNewTitle(e.target.value)
              clearRemoteError()
            }}
            onPaste={handleComposerPaste}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleAdd()
              }
            }}
          />

          {draftImages.items.length > 0 ? (
            <BotIdeaDraftImageStrip
              items={draftImages.items}
              disabled={disabled || submitting}
              {...(props.imageBridge !== undefined ? { loadImage: props.imageBridge.loadImage } : {})}
              onRemove={draftImages.remove}
              onOpenLightbox={openLightbox}
            />
          ) : null}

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
                onPaste={handleComposerPaste}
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

              {props.imageBridge !== undefined ? (
                <>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className={styles.hiddenFileInput}
                    data-testid="idea-image-file-input"
                    onChange={e => {
                      const files = e.target.files ? Array.from(e.target.files) : []
                      e.target.value = ''
                      if (files.length > 0) {
                        clearRemoteError()
                        draftImages.addFiles(files)
                      }
                    }}
                  />
                  <button
                    type="button"
                    className={`${styles.toolChip} ${draftImages.items.length > 0 ? styles.toolChipOn : ''}`}
                    data-testid="idea-add-image-btn"
                    title={`添加文件或图片附件（最多 ${BOT_IDEA_MAX_ATTACHMENTS} 个，支持粘贴与拖拽）`}
                    aria-label="添加文件或图片附件"
                    disabled={disabled || submitting || draftImages.items.length >= BOT_IDEA_MAX_ATTACHMENTS}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <span aria-hidden="true">📎</span>
                    {draftImages.items.length > 0 ? <span>{draftImages.items.length}</span> : null}
                  </button>
                </>
              ) : null}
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
                disabled={!canSubmitNew}
                onClick={() => void handleAdd()}
              >
                <span>{draftImages.uploading ? '上传中…' : '+ 添加'}</span>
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
              {...(props.imageBridge !== undefined ? { imageBridge: props.imageBridge } : {})}
              onOpenLightbox={openLightbox}
              {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
              onClearError={clearRemoteError}
            />
          ))
        )}
      </div>

      {lightbox !== null ? (
        <BotIdeaImageLightbox
          items={lightbox.items}
          index={lightbox.index}
          {...(props.imageBridge !== undefined ? { loadImage: props.imageBridge.loadImage } : {})}
          onChangeIndex={nextIndex => setLightbox(cur => (cur ? { ...cur, index: nextIndex } : null))}
          onClose={() => setLightbox(null)}
        />
      ) : null}
    </section>
  )
}
