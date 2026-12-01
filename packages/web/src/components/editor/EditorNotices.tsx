import type { ReactNode } from 'react'

import {
  EDITOR_EXTERNAL_CHANGED_TEXT,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_SAVE_CONFLICT_TEXT,
  EDITOR_UI,
} from '../../copy'
import { Icon } from '../../icons'
import { Button, EmptyState, Notice } from '../../ui'
import { Modal } from '../Modal'
import { isFileDirty, type FileDoc, type OpenDoc } from './editorTypes'

export interface EditorDocNoticeBarProps {
  doc: OpenDoc | undefined
  connectionOpen: boolean
  canWrite: boolean
  onSave: () => void
  onRevertDoc: (id: string) => void
  onExternalViewDiff: (id: string) => void
  onResolveConflictMine: (id: string) => void
  onResolveConflictTheirs: (id: string) => void
  onExternalReload: (id: string) => void
  onExternalKeep: (id: string) => void
}

/** 编辑器顶部的冲突 / 外部变更 / 未保存提示条。 */
export function EditorDocNoticeBar({
  doc,
  connectionOpen,
  canWrite,
  onSave,
  onRevertDoc,
  onExternalViewDiff,
  onResolveConflictMine,
  onResolveConflictTheirs,
  onExternalReload,
  onExternalKeep,
}: EditorDocNoticeBarProps): ReactNode {
  if (doc?.kind !== 'file') return null
  if (doc.conflict !== undefined) {
    return (
      <Notice
        variant="banner"
        tone="err"
        icon="alert"
        role="alert"
        className="ed-notice"
        actions={
          <>
            <Button size="sm" onClick={() => onExternalViewDiff(doc.id)}>
              {EDITOR_UI.conflictView}
            </Button>
            <Button size="sm" variant="primary" onClick={() => onResolveConflictMine(doc.id)}>
              {EDITOR_UI.conflictMine}
            </Button>
            <Button size="sm" onClick={() => onResolveConflictTheirs(doc.id)}>
              {EDITOR_UI.conflictTheirs}
            </Button>
          </>
        }
      >
        {EDITOR_SAVE_CONFLICT_TEXT}
      </Notice>
    )
  }
  if (doc.externalChanged) {
    return (
      <Notice
        variant="banner"
        tone="warn"
        icon="warn"
        role="status"
        className="ed-notice"
        actions={
          <>
            <Button size="sm" onClick={() => onExternalViewDiff(doc.id)}>
              {EDITOR_UI.conflictView}
            </Button>
            <Button size="sm" onClick={() => onExternalReload(doc.id)}>
              {EDITOR_UI.externalReload}
            </Button>
            <Button size="sm" onClick={() => onExternalKeep(doc.id)}>
              {EDITOR_UI.externalKeep}
            </Button>
          </>
        }
      >
        {EDITOR_EXTERNAL_CHANGED_TEXT}
      </Notice>
    )
  }
  if (isFileDirty(doc)) {
    return (
      <Notice
        variant="banner"
        tone="neutral"
        role="status"
        className="ed-notice"
        actions={
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={!connectionOpen || !canWrite}
              onClick={onSave}
            >
              {EDITOR_UI.save}
            </Button>
            <Button size="sm" onClick={() => onRevertDoc(doc.id)}>
              {EDITOR_UI.revert}
            </Button>
          </>
        }
      >
        {EDITOR_UI.unsaved}
      </Notice>
    )
  }
  return null
}

export interface EditorCloseDirtyModalProps {
  confirmClose: FileDoc | null
  saving: boolean
  onCancel: () => void
  onDiscardAndClose: (id: string) => void
  onSaveAndClose: () => void
}

/** 关闭未保存文件时的二次确认弹窗。 */
export function EditorCloseDirtyModal({
  confirmClose,
  saving,
  onCancel,
  onDiscardAndClose,
  onSaveAndClose,
}: EditorCloseDirtyModalProps): ReactNode {
  if (confirmClose === null) return null
  return (
    <Modal label={EDITOR_UI.closeDirtyLabel} onClose={onCancel}>
      <div className="dh">
        <h2>{EDITOR_UI.closeDirtyTitle(confirmClose.name)}</h2>
      </div>
      <div className="db">
        <p style={{ margin: 0 }}>{EDITOR_UI.closeDirtyBody}</p>
      </div>
      <div className="df">
        <Button onClick={onCancel}>{EDITOR_UI.cancel}</Button>
        <Button onClick={() => onDiscardAndClose(confirmClose.id)}>{EDITOR_UI.noSave}</Button>
        <Button variant="primary" loading={saving} onClick={onSaveAndClose}>
          {EDITOR_UI.saveAndClose}
        </Button>
      </div>
    </Modal>
  )
}

export interface EditorReadOnlyNoticeProps {
  doc: FileDoc
  connectionOpen: boolean
  isDownloading: boolean
  onDownloadFile?: (path: string) => void
}

/** 过大或不可编辑文件的只读占位与下载入口。 */
export function EditorReadOnlyNotice({
  doc,
  connectionOpen,
  isDownloading,
  onDownloadFile,
}: EditorReadOnlyNoticeProps): ReactNode {
  return (
    <EmptyState
      role="note"
      icon="file"
      title={doc.name}
      description={doc.readOnlyReason ?? EDITOR_FILE_TOO_LARGE_TEXT}
      {...(onDownloadFile === undefined || doc.pendingRead === true
        ? {}
        : {
            action: (
              <Button
                variant="primary"
                loading={isDownloading}
                disabled={!connectionOpen || isDownloading}
                onClick={() => onDownloadFile(doc.path)}
              >
                {isDownloading ? null : <Icon name="download" />}
                {isDownloading ? EDITOR_UI.downloading : EDITOR_UI.downloadFile}
              </Button>
            ),
          })}
    />
  )
}
