import {
  BOT_IDEA_MAX_ATTACHMENTS,
  BOT_IDEA_NOTES_MAX_CHARS,
  BOT_IDEA_TITLE_MAX_CHARS,
  type BotIdeaItem,
  type BotIdeaPriority,
  type BotIdeasPromoteToTaskResponse,
  type BotIdeasUpsertPayload,
} from '@starhive/protocol'
import { useEffect, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from 'react'

import { basename } from '../../../copy'
import { filesFromClipboard } from '../../chat/chatAttachments'
import {
  BotIdeaDraftImageStrip,
  BotIdeaImageStrip,
  type IdeaLightboxItem,
} from './BotIdeaImageLightbox'
import styles from './BotIdeaListCard.module.css'
import { useIdeaImageDraft, type IdeaImageBridge } from './useIdeaImages'

export interface BotIdeaProjectOption {
  projectPath: string
  deviceId?: string
  label?: string
}

export const IDEA_TITLE_MAX_HEIGHT = 200
export const IDEA_NOTES_MAX_HEIGHT = 110

export function syncTextareaHeight(el: HTMLTextAreaElement | null, maxHeight: number): void {
  if (el === null) return
  el.style.height = 'auto'
  const scrollH = el.scrollHeight
  if (scrollH > 0) {
    const nextHeight = Math.min(scrollH, maxHeight)
    el.style.height = `${nextHeight}px`
    el.style.overflowY = scrollH > maxHeight ? 'auto' : 'hidden'
  } else {
    el.style.overflowY = 'hidden'
  }
}

export function projectOptionValue(opt: BotIdeaProjectOption): string {
  return opt.deviceId !== undefined ? `${opt.deviceId}\u0000${opt.projectPath}` : opt.projectPath
}

export function parseProjectOptionValue(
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

export function getIdeaLimitInfo(title: string, notes: string): {
  titleOver: boolean
  notesOver: boolean
  isOver: boolean
  counterText: string | null
  counterTone: 'warn' | 'over' | null
  errorMessage: string | null
} {
  const titleLen = title.length
  const notesLen = notes.length
  const titleOver = titleLen > BOT_IDEA_TITLE_MAX_CHARS
  const notesOver = notesLen > BOT_IDEA_NOTES_MAX_CHARS
  const titleWarn = titleLen >= Math.floor(BOT_IDEA_TITLE_MAX_CHARS * 0.8)
  const notesWarn = notesLen >= Math.floor(BOT_IDEA_NOTES_MAX_CHARS * 0.8)

  let counterText: string | null = null
  let counterTone: 'warn' | 'over' | null = null
  if (titleOver) {
    counterText = `${titleLen}/${BOT_IDEA_TITLE_MAX_CHARS}`
    counterTone = 'over'
  } else if (notesOver) {
    counterText = `备注 ${notesLen}/${BOT_IDEA_NOTES_MAX_CHARS}`
    counterTone = 'over'
  } else if (titleWarn) {
    counterText = `${titleLen}/${BOT_IDEA_TITLE_MAX_CHARS}`
    counterTone = 'warn'
  } else if (notesWarn) {
    counterText = `备注 ${notesLen}/${BOT_IDEA_NOTES_MAX_CHARS}`
    counterTone = 'warn'
  }

  let errorMessage: string | null = null
  if (titleOver) {
    errorMessage = `Idea 内容已超过 ${BOT_IDEA_TITLE_MAX_CHARS.toLocaleString('en-US')} 字上限（当前 ${titleLen.toLocaleString('en-US')} 字），请精简后提交`
  } else if (notesOver) {
    errorMessage = `备注已超过 ${BOT_IDEA_NOTES_MAX_CHARS.toLocaleString('en-US')} 字上限（当前 ${notesLen.toLocaleString('en-US')} 字），请精简后提交`
  }

  return {
    titleOver,
    notesOver,
    isOver: titleOver || notesOver,
    counterText,
    counterTone,
    errorMessage,
  }
}

const PRIORITY_TEXT: Record<BotIdeaPriority, string> = {
  p0: 'P0',
  p1: 'P1',
  p2: 'P2',
}

export interface BotIdeaItemRowProps {
  idea: BotIdeaItem
  isPromoting: boolean
  isEditing: boolean
  disabled: boolean
  projectOptions: readonly BotIdeaProjectOption[]
  onStartEdit: (idea: BotIdeaItem) => void
  onCancelEdit: () => void
  onSaveEdit: (input: BotIdeasUpsertPayload) => Promise<BotIdeaItem | null>
  onUpsertIdea: (input: BotIdeasUpsertPayload) => Promise<BotIdeaItem | null>
  onDeleteIdea: (ideaId: string) => Promise<boolean>
  onPromoteIdea: (ideaId: string) => Promise<BotIdeasPromoteToTaskResponse | null>
  imageBridge?: IdeaImageBridge
  onOpenLightbox?: (items: readonly IdeaLightboxItem[], index: number) => void
  onOpenTask?: (chatId: string, deviceId?: string) => void
  onClearError?: () => void
}

export function BotIdeaItemRow(props: BotIdeaItemRowProps): ReactNode {
  const { idea, isPromoting, isEditing, disabled, projectOptions } = props
  const [expanded, setExpanded] = useState(false)
  const [measuredOverflow, setMeasuredOverflow] = useState(false)
  const titleRef = useRef<HTMLDivElement | null>(null)
  const notesRef = useRef<HTMLDivElement | null>(null)

  const [editTitle, setEditTitle] = useState(idea.title)
  const [editNotes, setEditNotes] = useState(idea.notes ?? '')
  const [editPriority, setEditPriority] = useState<BotIdeaPriority>(idea.priority)
  const [editProjectVal, setEditProjectVal] = useState('')
  const [saving, setSaving] = useState(false)
  const [editDragOver, setEditDragOver] = useState(false)
  const editTitleRef = useRef<HTMLTextAreaElement | null>(null)
  const editNotesRef = useRef<HTMLTextAreaElement | null>(null)
  const editFileInputRef = useRef<HTMLInputElement | null>(null)
  const editImages = useIdeaImageDraft({
    ...(props.imageBridge !== undefined ? { imageBridge: props.imageBridge } : {}),
    ...(idea.images !== undefined ? { initialImages: idea.images } : {}),
    ...(idea.attachments !== undefined ? { initialAttachments: idea.attachments } : {}),
  })
  const resetEditImages = editImages.reset

  useEffect(() => {
    if (!isEditing) return
    setEditTitle(idea.title)
    setEditNotes(idea.notes ?? '')
    setEditPriority(idea.priority)
    resetEditImages(idea.images, idea.attachments)
    const matched = projectOptions.find(
      opt =>
        opt.projectPath === idea.projectPath &&
        (idea.deviceId === undefined || opt.deviceId === idea.deviceId),
    )
    setEditProjectVal(matched !== undefined ? projectOptionValue(matched) : idea.projectPath ?? '')
  }, [isEditing, idea, projectOptions, resetEditImages])

  useLayoutEffect(() => {
    if (!isEditing) return
    syncTextareaHeight(editTitleRef.current, IDEA_TITLE_MAX_HEIGHT)
  }, [isEditing, editTitle])

  useLayoutEffect(() => {
    if (!isEditing) return
    syncTextareaHeight(editNotesRef.current, IDEA_NOTES_MAX_HEIGHT)
  }, [isEditing, editNotes])

  const heuristicLong =
    idea.title.length > 140 ||
    idea.title.split('\n').length > 4 ||
    (idea.notes !== undefined && (idea.notes.length > 100 || idea.notes.split('\n').length > 3))

  useLayoutEffect(() => {
    if (isEditing || expanded) return
    const check = () => {
      const t = titleRef.current
      const n = notesRef.current
      const titleOverflows = t !== null && t.clientHeight > 0 && t.scrollHeight > t.clientHeight + 1
      const notesOverflows = n !== null && n.clientHeight > 0 && n.scrollHeight > n.clientHeight + 1
      setMeasuredOverflow(titleOverflows || notesOverflows)
    }
    check()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(check)
    if (titleRef.current !== null) ro.observe(titleRef.current)
    if (notesRef.current !== null) ro.observe(notesRef.current)
    return () => ro.disconnect()
  }, [isEditing, expanded, idea.title, idea.notes])

  const canExpand = heuristicLong || measuredOverflow

  if (isEditing) {
    const editLimits = getIdeaLimitInfo(editTitle, editNotes)
    const canUploadInEdit = props.imageBridge !== undefined && !disabled && !saving
    const canSave =
      !disabled &&
      !saving &&
      !editImages.uploading &&
      editTitle.trim().length > 0 &&
      !editLimits.isOver

    const handleEditPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
      if (!canUploadInEdit) return
      const files = filesFromClipboard(e.clipboardData)
      if (files.length === 0) return
      e.preventDefault()
      props.onClearError?.()
      editImages.addFiles(files)
    }

    const handleEditDragOver = (e: DragEvent<HTMLDivElement>): void => {
      if (!canUploadInEdit) return
      if (!Array.from(e.dataTransfer.types).includes('Files')) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
      if (!editDragOver) setEditDragOver(true)
    }

    const handleEditDrop = (e: DragEvent<HTMLDivElement>): void => {
      if (editDragOver) setEditDragOver(false)
      if (!canUploadInEdit) return
      const files = Array.from(e.dataTransfer.files)
      if (files.length === 0) return
      e.preventDefault()
      props.onClearError?.()
      editImages.addFiles(files)
    }

    const handleSave = async (): Promise<void> => {
      if (!canSave) return
      setSaving(true)
      try {
        const target = parseProjectOptionValue(editProjectVal, projectOptions)
        await props.onSaveEdit({
          id: idea.id,
          title: editTitle.trim(),
          priority: editPriority,
          notes: editNotes.trim().length > 0 ? editNotes.trim() : null,
          images: editImages.readyImages.length > 0 ? editImages.readyImages : null,
          ...(editImages.readyAttachments.length > 0
            ? { attachments: editImages.readyAttachments }
            : idea.attachments !== undefined
              ? { attachments: null }
              : {}),
          projectPath: target.projectPath ?? null,
          deviceId: target.deviceId ?? null,
        })
      } finally {
        setSaving(false)
      }
    }

    const editErrorMsg = editLimits.errorMessage ?? editImages.notice

    return (
      <div className={styles.item} data-testid={`idea-item-${idea.id}`}>
        <div
          className={`${styles.editBox} ${editLimits.isOver ? styles.composerInvalid : ''} ${
            editDragOver ? styles.composerDragOver : ''
          }`}
          onDragOver={handleEditDragOver}
          onDragLeave={e => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEditDragOver(false)
          }}
          onDrop={handleEditDrop}
        >
          <textarea
            ref={editTitleRef}
            rows={1}
            className={styles.textarea}
            data-testid={`idea-edit-title-${idea.id}`}
            aria-label="编辑 Idea 内容"
            value={editTitle}
            disabled={disabled || saving}
            onChange={e => {
              setEditTitle(e.target.value)
              props.onClearError?.()
            }}
            onPaste={handleEditPaste}
            onKeyDown={e => {
              if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void handleSave()
              } else if (e.key === 'Escape') {
                e.preventDefault()
                props.onCancelEdit()
              }
            }}
          />
          {editImages.items.length > 0 ? (
            <BotIdeaDraftImageStrip
              items={editImages.items}
              disabled={disabled || saving}
              {...(props.imageBridge !== undefined ? { loadImage: props.imageBridge.loadImage } : {})}
              onRemove={editImages.remove}
              onOpenLightbox={(items, idx) => props.onOpenLightbox?.(items, idx)}
            />
          ) : null}
          <div className={styles.notesWrap}>
            <textarea
              ref={editNotesRef}
              rows={1}
              className={styles.notesTextarea}
              data-testid={`idea-edit-notes-${idea.id}`}
              aria-label="编辑备注"
              placeholder="备注 / 调研关注点（可选）"
              value={editNotes}
              disabled={disabled || saving}
              onChange={e => {
                setEditNotes(e.target.value)
                props.onClearError?.()
              }}
              onPaste={handleEditPaste}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  void handleSave()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  props.onCancelEdit()
                }
              }}
            />
          </div>
          {editErrorMsg !== null ? (
            <div className={styles.errorBanner} role="alert" style={{ margin: '6px 8px 0' }}>
              <span className={styles.errorIcon} aria-hidden="true">⚠</span>
              <span className={styles.errorText}>{editErrorMsg}</span>
            </div>
          ) : null}
          <div className={styles.composerBar}>
            <div className={styles.composerControls}>
              <select
                className={`${styles.select} ${styles.selectProject}`}
                aria-label="编辑目标项目"
                value={editProjectVal}
                disabled={disabled || saving}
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
                aria-label="编辑优先级"
                value={editPriority}
                disabled={disabled || saving}
                onChange={e => setEditPriority(e.target.value as BotIdeaPriority)}
              >
                <option value="p0">P0 高优</option>
                <option value="p1">P1</option>
                <option value="p2">P2 备选</option>
              </select>
              {props.imageBridge !== undefined ? (
                <>
                  <input
                    ref={editFileInputRef}
                    type="file"
                    multiple
                    className={styles.hiddenFileInput}
                    data-testid={`idea-edit-image-input-${idea.id}`}
                    onChange={e => {
                      const files = e.target.files ? Array.from(e.target.files) : []
                      e.target.value = ''
                      if (files.length > 0) editImages.addFiles(files)
                    }}
                  />
                  <button
                    type="button"
                    className={`${styles.toolChip} ${editImages.items.length > 0 ? styles.toolChipOn : ''}`}
                    data-testid={`idea-edit-image-btn-${idea.id}`}
                    aria-label="编辑态添加附件"
                    disabled={disabled || saving || editImages.items.length >= BOT_IDEA_MAX_ATTACHMENTS}
                    onClick={() => editFileInputRef.current?.click()}
                  >
                    <span aria-hidden="true">📎</span>
                    {editImages.items.length > 0 ? <span>{editImages.items.length}</span> : null}
                  </button>
                </>
              ) : null}
            </div>
            <div className={styles.composerRight}>
              {editLimits.counterText !== null ? (
                <span
                  className={`${styles.charCount} ${
                    editLimits.counterTone === 'over' ? styles.charCountOver : styles.charCountWarn
                  }`}
                >
                  {editLimits.counterText}
                </span>
              ) : null}
              <button
                type="button"
                className={`${styles.btn} ${styles.btnSoftPri}`}
                data-testid={`idea-edit-save-${idea.id}`}
                disabled={!canSave}
                onClick={() => void handleSave()}
              >
                {editImages.uploading ? '上传中…' : '保存'}
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnGhost}`}
                disabled={saving}
                onClick={props.onCancelEdit}
              >
                取消
              </button>
            </div>
          </div>
        </div>
      </div>
    )
  }

  return (
    <div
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
        <div className={styles.titleBody}>
          <div
            ref={titleRef}
            className={`${styles.titleText} ${!expanded ? styles.titleClamped : ''}`}
            data-testid={`idea-title-${idea.id}`}
          >
            {idea.title}
          </div>
          {idea.notes ? (
            <div
              ref={notesRef}
              className={`${styles.notesText} ${!expanded ? styles.notesClamped : ''}`}
              data-testid={`idea-notes-${idea.id}`}
            >
              {idea.notes}
            </div>
          ) : null}
          {canExpand ? (
            <button
              type="button"
              className={styles.expandLink}
              data-testid={`idea-expand-btn-${idea.id}`}
              onClick={() => setExpanded(v => !v)}
            >
              {expanded ? '收起' : '展开全部'}
            </button>
          ) : null}
          {(idea.images !== undefined && idea.images.length > 0) ||
          (idea.attachments !== undefined && idea.attachments.length > 0) ? (
            <BotIdeaImageStrip
              {...(idea.images !== undefined ? { images: idea.images } : {})}
              {...(idea.attachments !== undefined ? { attachments: idea.attachments } : {})}
              {...(props.imageBridge !== undefined ? { loadImage: props.imageBridge.loadImage } : {})}
              {...(props.imageBridge?.openFile !== undefined ? { onOpenFile: props.imageBridge.openFile } : {})}
              {...(props.imageBridge?.downloadAttachment !== undefined
                ? { onDownloadAttachment: props.imageBridge.downloadAttachment }
                : {})}
              onOpenLightbox={(items, idx) => props.onOpenLightbox?.(items, idx)}
            />
          ) : null}
        </div>
      </div>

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
              <span className={styles.pulseDot} aria-hidden="true" />
              <span>派发中 · 等待 Bot 创建 Task...</span>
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
          {idea.status === 'archived' ? <span className={styles.metaPill}>已归档</span> : null}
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
                onClick={() => props.onStartEdit(idea)}
              >
                编辑
              </button>
              <button
                type="button"
                className={`${styles.btn} ${styles.btnGhost}`}
                data-testid={`idea-archive-btn-${idea.id}`}
                disabled={disabled}
                onClick={() => void props.onUpsertIdea({ id: idea.id, status: 'archived' })}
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
                onClick={() => void props.onUpsertIdea({ id: idea.id, status: 'backlog' })}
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
}
