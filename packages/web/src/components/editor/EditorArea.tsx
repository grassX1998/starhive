import { forwardRef, lazy, Suspense, useImperativeHandle, useRef, useState, type ReactNode } from 'react'

import type { ChatAttachment } from '@starhive/protocol'

import {
  EDITOR_EXTERNAL_CHANGED_TEXT,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_SAVE_CONFLICT_TEXT,
  EDITOR_UI,
} from '../../copy'
import { Icon } from '../../icons'
import { isMac } from '../../hooks/useHotkeys'
import { Modal } from '../Modal'
import type { MonacoSelection } from './MonacoPane'

const MAX_ATTACHMENT_TEXT = 192 * 1024
const MAX_ATTACHMENT_TOTAL = 192 * 1024

const MonacoPane = lazy(() => import('./MonacoPane'))

const SAVE_KEY = isMac() ? '⌘S' : 'Ctrl+S'

export interface FileConflict {
  remoteContent: string
  remoteSha256: string | null
}

export interface FileDoc {
  kind: 'file'
  id: string
  path: string
  name: string
  content: string
  savedContent: string
  baseSha256: string | null
  readOnly: boolean
  /** 只读说明（大文件/二进制）。 */
  readOnlyReason?: string
  /** 现场恢复时暂态失败：保留标签，再次打开会重试读取。 */
  pendingRead?: boolean
  externalChanged: boolean
  conflict?: FileConflict
}

export interface DiffDoc {
  kind: 'diff'
  id: string
  path: string
  name: string
  baseContent: string
  modifiedContent: string
  mode: 'inline' | 'side'
  /** 冲突对比会额外给出解决按钮。 */
  conflict?: boolean
}

export type OpenDoc = FileDoc | DiffDoc

export function isFileDirty(doc: OpenDoc): boolean {
  return doc.kind === 'file' && !doc.readOnly && doc.content !== doc.savedContent
}

export interface EditorAreaProps {
  rootPath: string
  docs: OpenDoc[]
  activeDocId: string | null
  connectionOpen: boolean
  canWrite: boolean
  /** 文件树列折叠时在子标签栏左端显示呼出按钮。 */
  treeHidden?: boolean
  onShowTree?: () => void
  onActivateDoc: (id: string) => void
  onCloseDoc: (id: string) => void
  onChangeDoc: (id: string, content: string) => void
  /** 返回 true 表示已保存（或无需保存），冲突/失败返回 false。 */
  onSaveDoc: (id: string) => Promise<boolean>
  onRevertDoc: (id: string) => void
  onToggleDiffMode: (id: string) => void
  onExternalViewDiff: (id: string) => void
  onExternalReload: (id: string) => void
  onExternalKeep: (id: string) => void
  onResolveConflictMine: (id: string) => Promise<boolean>
  onResolveConflictTheirs: (id: string) => void
  onReferenceFile: (doc: FileDoc) => void
}

/** 快捷键等外部入口用：请求关闭当前文件（未保存时先确认）。 */
export interface EditorAreaHandle {
  requestCloseActive: () => void
  /** 当前文件或选区的引用（使用编辑器里已看到的文本，含未保存内容）。 */
  getAttachment: () => ChatAttachment | null
}

/** 路径条分段：在项目根目录之下时从根目录名开始，避免长绝对路径挤掉文件名。 */
function breadcrumb(path: string, rootPath: string): string[] {
  const root = rootPath.replace(/\/+$/, '')
  const relative =
    root !== '' && path.startsWith(`${root}/`)
      ? `${root.split('/').pop() ?? ''}/${path.slice(root.length + 1)}`
      : path
  return relative.split('/').filter(part => part !== '')
}

export const EditorArea = forwardRef<EditorAreaHandle, EditorAreaProps>(function EditorArea(
  props,
  ref,
): ReactNode {
  const [confirmClose, setConfirmClose] = useState<FileDoc | null>(null)
  const [saving, setSaving] = useState(false)
  const selectionRef = useRef<{ docId: string; selection: MonacoSelection } | null>(null)
  const doc = props.docs.find(item => item.id === props.activeDocId)
  const dirty = props.docs.some(isFileDirty)

  const requestClose = (item: OpenDoc): void => {
    if (item.kind === 'file' && isFileDirty(item)) {
      setConfirmClose(item)
      return
    }
    props.onCloseDoc(item.id)
  }

  useImperativeHandle(
    ref,
    () => ({
      requestCloseActive: () => {
        const active = props.docs.find(item => item.id === props.activeDocId)
        if (active !== undefined) requestClose(active)
      },
      getAttachment: (): ChatAttachment | null => {
        const active = props.docs.find(item => item.id === props.activeDocId)
        if (active === undefined || active.kind !== 'file' || active.readOnly) return null
        const selection =
          selectionRef.current?.docId === active.id ? selectionRef.current.selection : null
        if (selection !== null && selection.text !== '') {
          return {
            kind: 'selection',
            path: active.path,
            startLine: selection.startLine,
            endLine: selection.endLine,
            text: selection.text.slice(0, MAX_ATTACHMENT_TEXT),
          }
        }
        return {
          kind: 'file',
          path: active.path,
          text: active.content.slice(0, MAX_ATTACHMENT_TOTAL),
        }
      },
    }),
    // requestClose 每次渲染重建；句柄随打开的文档与当前文件更新即可。
    [props.activeDocId, props.docs],
  )

  const saveAndClose = async (): Promise<void> => {
    if (confirmClose === null) return
    setSaving(true)
    const ok = await props.onSaveDoc(confirmClose.id)
    setSaving(false)
    if (!ok) return
    props.onCloseDoc(confirmClose.id)
    setConfirmClose(null)
  }

  const save = async (): Promise<void> => {
    if (doc === undefined || doc.kind !== 'file' || !dirty) return
    setSaving(true)
    await props.onSaveDoc(doc.id)
    setSaving(false)
  }

  return (
    <section className="editor-area" aria-label={EDITOR_UI.areaLabel}>
      <div className="ed-subtabs" role="tablist" aria-label={EDITOR_UI.openFiles}>
        {props.treeHidden === true && props.onShowTree !== undefined ? (
          <button
            type="button"
            className="ib tree-btn"
            title={EDITOR_UI.showTree}
            aria-label={EDITOR_UI.showTree}
            onClick={props.onShowTree}
          >
            <Icon name="folder" />
          </button>
        ) : null}
        {props.docs.map(item => {
          const active = item.id === props.activeDocId
          const itemDirty = isFileDirty(item)
          return (
            <div
              key={item.id}
              className={`ed-subtab${active ? ' on' : ''}`}
              role="tab"
              aria-selected={active}
              tabIndex={0}
              title={item.path}
              onClick={() => props.onActivateDoc(item.id)}
              onKeyDown={event => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  props.onActivateDoc(item.id)
                }
              }}
            >
              <Icon name={item.kind === 'diff' ? 'diff' : 'file'} />
              <span className="t">{item.name}</span>
              {item.kind === 'diff' ? <span className="badge">{EDITOR_UI.diffBadge}</span> : null}
              {itemDirty ? <span className="dirty-dot" title={EDITOR_UI.unsavedMark} aria-label={EDITOR_UI.unsavedMark} /> : null}
              <button
                type="button"
                className="ib x"
                title={`${EDITOR_UI.close} ${item.name}`}
                aria-label={`${EDITOR_UI.close} ${item.name}`}
                onClick={event => {
                  event.stopPropagation()
                  requestClose(item)
                }}
              >
                <Icon name="x" />
              </button>
            </div>
          )
        })}
        <span className="grow" />
        <button
          type="button"
          className={`btn sm${doc?.kind === 'file' && isFileDirty(doc) ? ' pri' : ''}`}
          disabled={doc?.kind !== 'file' || !isFileDirty(doc) || !props.connectionOpen || !props.canWrite || saving}
          title={props.connectionOpen ? `${EDITOR_UI.save}（${SAVE_KEY}）` : EDITOR_OFFLINE_SAVE_TEXT}
          onClick={() => void save()}
        >
          <Icon name={saving ? 'refresh' : 'save'} />
          {EDITOR_UI.save}
          <kbd>{SAVE_KEY}</kbd>
        </button>
      </div>

      <div className="ed-pathbar">
        <span className="crumbs" title={doc?.path}>
          {doc === undefined
            ? EDITOR_UI.noFile
            : breadcrumb(doc.path, props.rootPath).map((part, index, list) => (
                <span key={`${part}-${index}`}>
                  {index === list.length - 1 ? <b>{part}</b> : part}
                  {index === list.length - 1 ? null : <span className="sep">/</span>}
                </span>
              ))}
        </span>
        {doc?.kind === 'diff' ? (
          <span className="diff-toggle" role="group" aria-label={EDITOR_UI.diffMode}>
            <button
              type="button"
              className={`btn sm${doc.mode === 'inline' ? ' on' : ''}`}
              aria-pressed={doc.mode === 'inline'}
              onClick={() => props.onToggleDiffMode(doc.id)}
            >
              {EDITOR_UI.inlineDiff}
            </button>
            <button
              type="button"
              className={`btn sm${doc.mode === 'side' ? ' on' : ''}`}
              aria-pressed={doc.mode === 'side'}
              onClick={() => props.onToggleDiffMode(doc.id)}
            >
              {EDITOR_UI.sideDiff}
            </button>
          </span>
        ) : null}
        <span className="grow" />
        {doc?.kind === 'file' && !doc.readOnly ? (
          <button
            type="button"
            className="btn sm"
            title={EDITOR_UI.referenceHint}
            onClick={() => props.onReferenceFile(doc)}
          >
            <Icon name="copy" />
            {EDITOR_UI.reference}
          </button>
        ) : null}
      </div>

      {doc?.kind === 'file' && doc.conflict !== undefined ? (
        <div className="ed-notice err" role="alert">
          <Icon name="alert" />
          <span className="grow">{EDITOR_SAVE_CONFLICT_TEXT}</span>
          <button type="button" className="btn sm" onClick={() => props.onExternalViewDiff(doc.id)}>
            {EDITOR_UI.conflictView}
          </button>
          <button
            type="button"
            className="btn sm pri"
            onClick={() => void props.onResolveConflictMine(doc.id)}
          >
            {EDITOR_UI.conflictMine}
          </button>
          <button type="button" className="btn sm" onClick={() => props.onResolveConflictTheirs(doc.id)}>
            {EDITOR_UI.conflictTheirs}
          </button>
        </div>
      ) : doc?.kind === 'file' && doc.externalChanged ? (
        <div className="ed-notice warn" role="status">
          <Icon name="warn" />
          <span className="grow">{EDITOR_EXTERNAL_CHANGED_TEXT}</span>
          <button type="button" className="btn sm" onClick={() => props.onExternalViewDiff(doc.id)}>
            {EDITOR_UI.conflictView}
          </button>
          <button type="button" className="btn sm" onClick={() => props.onExternalReload(doc.id)}>
            {EDITOR_UI.externalReload}
          </button>
          <button type="button" className="btn sm" onClick={() => props.onExternalKeep(doc.id)}>
            {EDITOR_UI.externalKeep}
          </button>
        </div>
      ) : doc?.kind === 'file' && isFileDirty(doc) ? (
        <div className="ed-notice neutral" role="status">
          <span className="grow">{EDITOR_UI.unsaved}</span>
          <button
            type="button"
            className="btn sm pri"
            disabled={!props.connectionOpen || !props.canWrite}
            onClick={() => void save()}
          >
            {EDITOR_UI.save}
          </button>
          <button type="button" className="btn sm" onClick={() => props.onRevertDoc(doc.id)}>
            {EDITOR_UI.revert}
          </button>
        </div>
      ) : null}

      <div className="ed-canvas">
        {doc === undefined ? (
          <div className="ed-placeholder">
            <Icon name="file" />
            <p>{EDITOR_UI.pickFile}</p>
          </div>
        ) : doc.kind === 'file' && doc.readOnly ? (
          <div className="ed-readonly" role="note">
            <Icon name="file" />
            <b>{doc.name}</b>
            <p>{doc.readOnlyReason ?? EDITOR_FILE_TOO_LARGE_TEXT}</p>
          </div>
        ) : (
          <Suspense
            fallback={
              <div className="ed-loading" role="status">
                <span className="spin" aria-hidden="true" />
                {EDITOR_UI.loading}
              </div>
            }
          >
            {doc.kind === 'diff' ? (
              <MonacoPane
                key={doc.id}
                mode="diff"
                path={doc.path}
                original={doc.baseContent}
                modified={doc.modifiedContent}
                renderSideBySide={doc.mode === 'side'}
                active
              />
            ) : (
              <MonacoPane
                key={doc.id}
                mode="editor"
                path={doc.path}
                value={doc.content}
                readOnly={doc.readOnly}
                active
                onChange={value => props.onChangeDoc(doc.id, value)}
                onSelectionChange={selection => {
                  if (selection === null) {
                    if (selectionRef.current?.docId === doc.id) selectionRef.current = null
                    return
                  }
                  selectionRef.current = { docId: doc.id, selection }
                }}
              />
            )}
          </Suspense>
        )}
      </div>

      {confirmClose === null ? null : (
        <Modal label={EDITOR_UI.closeDirtyLabel} onClose={() => setConfirmClose(null)}>
          <div className="dh">
            <h2>{EDITOR_UI.closeDirtyTitle(confirmClose.name)}</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>{EDITOR_UI.closeDirtyBody}</p>
          </div>
          <div className="df">
            <button type="button" className="btn" onClick={() => setConfirmClose(null)}>
              {EDITOR_UI.cancel}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => {
                props.onCloseDoc(confirmClose.id)
                setConfirmClose(null)
              }}
            >
              {EDITOR_UI.noSave}
            </button>
            <button type="button" className="btn pri" disabled={saving} onClick={() => void saveAndClose()}>
              {saving ? <span className="spin" /> : null}
              {EDITOR_UI.saveAndClose}
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
})
