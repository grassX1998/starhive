import { forwardRef, Suspense, useEffect, useImperativeHandle, useRef, useState, type ReactNode } from 'react'

import type { ChatAttachment, ChatSummary, DeviceSummary } from '@starhive/protocol'

import {
  EDITOR_EXTERNAL_CHANGED_TEXT,
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_SAVE_CONFLICT_TEXT,
  EDITOR_UI,
  FILE_TREE_UI,
  formatMegabytes,
} from '../../copy'
import { Icon } from '../../icons'
import type { UiConnection } from '../../conn/UiConnection'
import { isMac } from '../../hooks/useHotkeys'
import { CanvasHost } from '../../layout'
import { Button, EmptyState, Notice, SegmentedControl, Spinner } from '../../ui'
import { MarkdownView } from '../chat/MarkdownView'
import { Modal } from '../Modal'
import type { AgentRuntimeSnapshot } from './AgentInspectorPanel'
import {
  isFileDirty,
  remoteDirname,
  type ChildSessionDoc,
  type DiffDoc,
  type FileConflict,
  type FileDoc,
  type OpenDoc,
  type SubtaskDoc,
} from './editorTypes'
import { isHtmlPath, isMarkdownPath } from './filePreviewUtils'
import { HtmlPreview, type HtmlPreviewHandle } from './HtmlPreview'
import { exportMarkdownPreviewToPdf } from './previewPdfExport'
import { isUnder } from './projectFilesHelpers'
import { lazyWithRecovery } from '../../lazy'
import type { MonacoSelection } from './MonacoPane'

const ChildSessionViewer = lazyWithRecovery(() =>
  import('./ChildSessionViewer').then(module => ({ default: module.ChildSessionViewer })),
)
const SubtaskViewer = lazyWithRecovery(() =>
  import('./SubtaskViewer').then(module => ({ default: module.SubtaskViewer })),
)

export {
  isFileDirty,
  type ChildSessionDoc,
  type DiffDoc,
  type FileConflict,
  type FileDoc,
  type OpenDoc,
  type SubtaskDoc,
}

const MAX_ATTACHMENT_TEXT = 192 * 1024
const MAX_ATTACHMENT_TOTAL = 192 * 1024

const MonacoPane = lazyWithRecovery(() => import('./MonacoPane'))

const SAVE_KEY = isMac() ? '⌘S' : 'Ctrl+S'

export interface EditorAreaProps {
  rootPath: string
  docs: OpenDoc[]
  activeDocId: string | null
  connection?: UiConnection | null
  deviceId?: string
  deviceHome?: string
  agentRuntime?: AgentRuntimeSnapshot | null
  allDevices?: readonly DeviceSummary[]
  allProjectChats?: Record<string, ChatSummary[]>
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
  onToggleViewMode?: (id: string) => void
  onChangeSubtaskTab?: (id: string, tab: 'process' | 'diff') => void
  onOpenProjectChat?: (projectKey: string, chatId: string) => void
  onRequestArchiveSubtask?: (projectKey: string, chat: ChatSummary) => void
  onOpenFile?: (path: string, line?: number) => void
  onOpenDiff?: (path: string) => void
  onOpenChildSession?: (childRef: string, title: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
  onExternalViewDiff: (id: string) => void
  onExternalReload: (id: string) => void
  onExternalKeep: (id: string) => void
  onResolveConflictMine: (id: string) => Promise<boolean>
  onResolveConflictTheirs: (id: string) => void
  onDownloadFile?: (path: string) => Promise<void> | void
  downloadingPaths?: ReadonlySet<string>
  onToast?: (message: string) => void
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
  const [imageActualSize, setImageActualSize] = useState(false)
  const [childRefreshSeq, setChildRefreshSeq] = useState(0)
  const [htmlRefreshSeq, setHtmlRefreshSeq] = useState(0)
  const [htmlFullscreen, setHtmlFullscreen] = useState(false)
  const [htmlAssetsLoading, setHtmlAssetsLoading] = useState(false)
  const [exportingPdf, setExportingPdf] = useState(false)
  const mdPreviewRef = useRef<HTMLDivElement>(null)
  const htmlPreviewRef = useRef<HtmlPreviewHandle>(null)
  const selectionRef = useRef<{ docId: string; selection: MonacoSelection } | null>(null)
  const doc = props.docs.find(item => item.id === props.activeDocId)
  const dirty = props.docs.some(isFileDirty)
  const isChildSessionDoc = doc?.kind === 'child-session'
  const isSubtaskDoc = doc?.kind === 'subtask'
  const isExternal =
    doc !== undefined && !isChildSessionDoc && !isSubtaskDoc && !isUnder(doc.path, props.rootPath)
  const isMarkdownDoc = doc?.kind === 'file' && !doc.readOnly && isMarkdownPath(doc.path)
  const isHtmlDoc = doc?.kind === 'file' && !doc.readOnly && isHtmlPath(doc.path)
  const isPreviewableDoc = isMarkdownDoc || isHtmlDoc
  const isMarkdownPreviewActive = isMarkdownDoc && doc.viewMode === 'preview'
  const isHtmlPreviewActive = isHtmlDoc && doc.viewMode === 'preview'
  const isPreviewActive = isMarkdownPreviewActive || isHtmlPreviewActive
  const isImageDoc = doc?.kind === 'file' && doc.imageUrl !== undefined
  const isDownloading = doc?.kind === 'file' && props.downloadingPaths?.has(doc.path) === true

  useEffect(() => {
    if (!isHtmlPreviewActive) {
      setHtmlFullscreen(false)
      setHtmlAssetsLoading(false)
    }
  }, [doc?.id, isHtmlPreviewActive])
  const childRunning =
    isChildSessionDoc &&
    props.agentRuntime?.chatId === doc.chatId &&
    props.agentRuntime.subagents.some(
      item =>
        item.childRef === doc.childRef &&
        (item.status === 'running' || item.status === 'started'),
    )
  const subtaskLiveSummary = isSubtaskDoc
    ? props.allProjectChats?.[doc.targetProjectKey]?.find(chat => chat.chatId === doc.targetChatId)
    : undefined
  const subtaskDevice = isSubtaskDoc
    ? props.allDevices?.find(device => device.deviceId === doc.targetNodeId)
    : undefined
  const subtaskOnline = isSubtaskDoc
    ? subtaskDevice === undefined
      ? subtaskLiveSummary !== undefined
      : subtaskDevice.status === 'online'
    : false
  const subtaskRunning =
    subtaskLiveSummary !== undefined &&
    (subtaskLiveSummary.turnState === 'running' ||
      (subtaskLiveSummary.runningSubagents ?? 0) > 0 ||
      (subtaskLiveSummary.runningBgTasks ?? 0) > 0)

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

  const exportPdf = async (): Promise<void> => {
    if (doc === undefined || doc.kind !== 'file' || exportingPdf) return
    if (!isPreviewActive) return
    setExportingPdf(true)
    try {
      let ok = false
      if (isMarkdownPreviewActive) {
        const container = mdPreviewRef.current
        ok = container !== null ? await exportMarkdownPreviewToPdf(container, doc.name) : false
      } else if (isHtmlPreviewActive) {
        ok = (await htmlPreviewRef.current?.exportPdf()) ?? false
      }
      if (!ok) {
        props.onToast?.(EDITOR_UI.exportPdfFailed)
      }
    } finally {
      setExportingPdf(false)
    }
  }

  return (
    <section className="editor-area" aria-label={EDITOR_UI.areaLabel}>
      <div className="ed-pathbar">
        {isChildSessionDoc ? (
          <>
            <span className="crumbs ed-child-crumb" title={doc.name}>
              <Icon name="agent" />
              <b>{doc.name}</b>
            </span>
            {childRunning ? (
              <span className="ed-child-live">
                <Spinner size="sm" />
                {EDITOR_UI.childSessionRunning}
              </span>
            ) : (
              <span className="diff-badge">{EDITOR_UI.childSessionBadge}</span>
            )}
          </>
        ) : isSubtaskDoc ? (
          <>
            <span
              className="crumbs ed-child-crumb"
              title={`${doc.targetProjectName} · ${doc.name}`}
            >
              <Icon name="worktree" />
              <span>{doc.targetProjectName}</span>
              <span className="sep">/</span>
              <b>{doc.name}</b>
            </span>
            {subtaskRunning ? (
              <span className="ed-child-live">
                <Spinner size="sm" />
                运行中
              </span>
            ) : (
              <span className="diff-badge">只读 Subtask</span>
            )}
            {props.onChangeSubtaskTab !== undefined ? (
              <SegmentedControl
                variant="segmented"
                size="sm"
                label="Subtask 视图切换"
                value={doc.viewTab}
                options={[
                  { value: 'process', label: '过程' },
                  { value: 'diff', label: '变更 Diff' },
                ]}
                onChange={next => {
                  if (next === 'process' || next === 'diff') {
                    props.onChangeSubtaskTab?.(doc.id, next)
                  }
                }}
              />
            ) : null}
          </>
        ) : (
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
        )}
        {doc?.kind === 'file' && isFileDirty(doc) ? (
          <span
            className="dirty-dot"
            title={EDITOR_UI.unsavedMark}
            aria-label={EDITOR_UI.unsavedMark}
          />
        ) : null}
        {isExternal ? <span className="ed-ext-badge">{EDITOR_UI.externalBadge}</span> : null}
        {doc?.kind === 'diff' ? (
          <>
            <span className="diff-badge">{EDITOR_UI.diffBadge}</span>
            <SegmentedControl
              variant="segmented"
              size="sm"
              label={EDITOR_UI.diffMode}
              value={doc.mode}
              options={[
                { value: 'inline', label: EDITOR_UI.inlineDiff },
                { value: 'side', label: EDITOR_UI.sideDiff },
              ]}
              onChange={() => props.onToggleDiffMode(doc.id)}
            />
          </>
        ) : isPreviewableDoc ? (
          <>
            {props.onToggleViewMode !== undefined ? (
              <SegmentedControl
                variant="segmented"
                size="sm"
                label={EDITOR_UI.viewMode}
                value={doc.viewMode === 'preview' ? 'preview' : 'source'}
                options={[
                  { value: 'preview', label: EDITOR_UI.preview },
                  { value: 'source', label: EDITOR_UI.source },
                ]}
                onChange={next => {
                  if ((doc.viewMode === 'preview' ? 'preview' : 'source') !== next) {
                    props.onToggleViewMode?.(doc.id)
                  }
                }}
              />
            ) : null}
            {isHtmlPreviewActive ? (
              <>
                <Button
                  size="sm"
                  title={EDITOR_UI.htmlRefreshHint}
                  onClick={() => setHtmlRefreshSeq(seq => seq + 1)}
                >
                  <Icon name="refresh" />
                  {EDITOR_UI.refresh}
                </Button>
                <Button
                  size="sm"
                  active={htmlFullscreen}
                  aria-pressed={htmlFullscreen}
                  onClick={() => setHtmlFullscreen(value => !value)}
                >
                  <Icon name="monitor" />
                  {htmlFullscreen ? EDITOR_UI.htmlExitFullscreen : EDITOR_UI.htmlFullscreen}
                </Button>
              </>
            ) : null}
            {isPreviewActive ? (
              <Button
                size="sm"
                loading={exportingPdf}
                disabled={exportingPdf || (isHtmlPreviewActive && htmlAssetsLoading)}
                title={EDITOR_UI.exportPdfHint}
                onClick={() => void exportPdf()}
              >
                {exportingPdf ? null : <Icon name="printer" />}
                {exportingPdf ? EDITOR_UI.exportingPdf : EDITOR_UI.exportPdf}
              </Button>
            ) : null}
          </>
        ) : isImageDoc ? (
          <>
            {doc.imageSize === undefined ? null : (
              <span className="ed-img-meta">{formatMegabytes(doc.imageSize)}</span>
            )}
            <Button
              size="sm"
              active={imageActualSize}
              aria-pressed={imageActualSize}
              onClick={() => setImageActualSize(value => !value)}
            >
              {imageActualSize ? EDITOR_UI.imageFit : EDITOR_UI.imageActual}
            </Button>
          </>
        ) : null}
        <span className="grow" />
        {isChildSessionDoc || isSubtaskDoc ? (
          <>
            <Button
              size="sm"
              disabled={!props.connectionOpen}
              onClick={() => setChildRefreshSeq(seq => seq + 1)}
            >
              <Icon name="refresh" />
              {EDITOR_UI.refresh}
            </Button>
            <Button size="sm" onClick={() => props.onCloseDoc(doc.id)}>
              {EDITOR_UI.close}
            </Button>
          </>
        ) : doc?.kind === 'file' ? (
          <>
            {!doc.readOnly ? (
              <>
                <Button
                  size="sm"
                  variant={isFileDirty(doc) ? 'primary' : 'default'}
                  disabled={!isFileDirty(doc) || !props.connectionOpen || !props.canWrite || saving}
                  title={
                    props.connectionOpen
                      ? `${EDITOR_UI.save}（${SAVE_KEY}）`
                      : EDITOR_OFFLINE_SAVE_TEXT
                  }
                  onClick={() => void save()}
                >
                  <Icon name={saving ? 'refresh' : 'save'} />
                  {EDITOR_UI.save}
                </Button>
                <Button
                  size="sm"
                  title={EDITOR_UI.referenceHint}
                  onClick={() => props.onReferenceFile(doc)}
                >
                  <Icon name="copy" />
                  {EDITOR_UI.reference}
                </Button>
              </>
            ) : null}
            {props.onDownloadFile !== undefined ? (
              <Button
                size="sm"
                loading={isDownloading}
                disabled={!props.connectionOpen || doc.pendingRead === true || isDownloading}
                title={props.connectionOpen ? EDITOR_UI.downloadHint : FILE_TREE_UI.downloadOffline}
                onClick={() => void props.onDownloadFile?.(doc.path)}
              >
                {isDownloading ? null : <Icon name="download" />}
                {isDownloading ? EDITOR_UI.downloading : EDITOR_UI.download}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>

      {doc?.kind === 'file' && doc.conflict !== undefined ? (
        <Notice
          variant="banner"
          tone="err"
          icon="alert"
          role="alert"
          className="ed-notice"
          actions={
            <>
              <Button size="sm" onClick={() => props.onExternalViewDiff(doc.id)}>
                {EDITOR_UI.conflictView}
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => void props.onResolveConflictMine(doc.id)}
              >
                {EDITOR_UI.conflictMine}
              </Button>
              <Button size="sm" onClick={() => props.onResolveConflictTheirs(doc.id)}>
                {EDITOR_UI.conflictTheirs}
              </Button>
            </>
          }
        >
          {EDITOR_SAVE_CONFLICT_TEXT}
        </Notice>
      ) : doc?.kind === 'file' && doc.externalChanged ? (
        <Notice
          variant="banner"
          tone="warn"
          icon="warn"
          role="status"
          className="ed-notice"
          actions={
            <>
              <Button size="sm" onClick={() => props.onExternalViewDiff(doc.id)}>
                {EDITOR_UI.conflictView}
              </Button>
              <Button size="sm" onClick={() => props.onExternalReload(doc.id)}>
                {EDITOR_UI.externalReload}
              </Button>
              <Button size="sm" onClick={() => props.onExternalKeep(doc.id)}>
                {EDITOR_UI.externalKeep}
              </Button>
            </>
          }
        >
          {EDITOR_EXTERNAL_CHANGED_TEXT}
        </Notice>
      ) : doc?.kind === 'file' && isFileDirty(doc) ? (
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
                disabled={!props.connectionOpen || !props.canWrite}
                onClick={() => void save()}
              >
                {EDITOR_UI.save}
              </Button>
              <Button size="sm" onClick={() => props.onRevertDoc(doc.id)}>
                {EDITOR_UI.revert}
              </Button>
            </>
          }
        >
          {EDITOR_UI.unsaved}
        </Notice>
      ) : null}

      <CanvasHost className="ed-canvas">
        {doc === undefined ? (
          <EmptyState icon="file" description={EDITOR_UI.pickFile} />
        ) : doc.kind === 'child-session' ? (
          <Suspense
            fallback={
              <div className="ed-loading">
                <Spinner size="sm" label={EDITOR_UI.loading} />
              </div>
            }
          >
            <ChildSessionViewer
              connection={props.connection ?? null}
              connectionOpen={props.connectionOpen}
              deviceId={props.deviceId ?? ''}
              chatId={doc.chatId}
              childRef={doc.childRef}
              engine={doc.engine}
              running={childRunning}
              refreshSeq={childRefreshSeq}
              cwd={props.rootPath}
              {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
              onOpenDiff={path => props.onOpenDiff?.(path)}
              {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
              {...(props.onOpenChildSession === undefined
                ? {}
                : { onOpenChildSession: props.onOpenChildSession })}
              {...(props.loadImage === undefined ? {} : { loadImage: props.loadImage })}
            />
          </Suspense>
        ) : doc.kind === 'subtask' ? (
          <Suspense
            fallback={
              <div className="ed-loading">
                <Spinner size="sm" label={EDITOR_UI.loading} />
              </div>
            }
          >
            <SubtaskViewer
              connection={props.connection ?? null}
              connectionOpen={props.connectionOpen}
              doc={doc}
              {...(subtaskLiveSummary === undefined ? {} : { liveSummary: subtaskLiveSummary })}
              online={subtaskOnline}
              refreshSeq={childRefreshSeq}
              {...(subtaskDevice?.home === undefined ? {} : { deviceHome: subtaskDevice.home })}
              {...(props.onOpenProjectChat === undefined
                ? {}
                : { onOpenProjectChat: props.onOpenProjectChat })}
              {...(props.onRequestArchiveSubtask === undefined
                ? {}
                : { onRequestArchive: props.onRequestArchiveSubtask })}
            />
          </Suspense>
        ) : isImageDoc ? (
          <div className={`ed-img-view${imageActualSize ? ' actual' : ''}`}>
            <img
              src={doc.imageUrl}
              alt={doc.name}
              title={doc.path}
              onClick={() => setImageActualSize(value => !value)}
            />
          </div>
        ) : doc.kind === 'file' && doc.readOnly ? (
          <EmptyState
            role="note"
            icon="file"
            title={doc.name}
            description={doc.readOnlyReason ?? EDITOR_FILE_TOO_LARGE_TEXT}
            {...(props.onDownloadFile === undefined || doc.pendingRead === true
              ? {}
              : {
                  action: (
                    <Button
                      variant="primary"
                      loading={isDownloading}
                      disabled={!props.connectionOpen || isDownloading}
                      onClick={() => void props.onDownloadFile?.(doc.path)}
                    >
                      {isDownloading ? null : <Icon name="download" />}
                      {isDownloading ? EDITOR_UI.downloading : EDITOR_UI.downloadFile}
                    </Button>
                  ),
                })}
          />
        ) : isMarkdownPreviewActive ? (
          <div ref={mdPreviewRef} className="ed-md-preview">
            <MarkdownView
              text={doc.content}
              baseDir={remoteDirname(doc.path)}
              {...(props.loadImage === undefined ? {} : { loadImage: props.loadImage })}
              {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
            />
          </div>
        ) : isHtmlPreviewActive ? (
          <HtmlPreview
            ref={htmlPreviewRef}
            html={doc.content}
            path={doc.path}
            name={doc.name}
            connection={props.connection ?? null}
            connectionOpen={props.connectionOpen}
            {...(props.deviceId === undefined ? {} : { deviceId: props.deviceId })}
            refreshSeq={htmlRefreshSeq}
            fullscreen={htmlFullscreen}
            exportingPdf={exportingPdf}
            onRefresh={() => setHtmlRefreshSeq(seq => seq + 1)}
            onToggleFullscreen={() => setHtmlFullscreen(value => !value)}
            onExportPdf={() => void exportPdf()}
            onAssetsLoadingChange={setHtmlAssetsLoading}
          />
        ) : (
          <Suspense
            fallback={
              <div className="ed-loading">
                <Spinner size="sm" label={EDITOR_UI.loading} />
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
                {...(doc.revealSeq === undefined ? {} : { revealFirstDiffSeq: doc.revealSeq })}
                active
              />
            ) : (
              <MonacoPane
                key={doc.id}
                mode="editor"
                path={doc.path}
                value={doc.content}
                readOnly={doc.readOnly}
                {...(doc.revealLine === undefined ? {} : { revealLine: doc.revealLine })}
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
      </CanvasHost>

      {confirmClose === null ? null : (
        <Modal label={EDITOR_UI.closeDirtyLabel} onClose={() => setConfirmClose(null)}>
          <div className="dh">
            <h2>{EDITOR_UI.closeDirtyTitle(confirmClose.name)}</h2>
          </div>
          <div className="db">
            <p style={{ margin: 0 }}>{EDITOR_UI.closeDirtyBody}</p>
          </div>
          <div className="df">
            <Button onClick={() => setConfirmClose(null)}>{EDITOR_UI.cancel}</Button>
            <Button
              onClick={() => {
                props.onCloseDoc(confirmClose.id)
                setConfirmClose(null)
              }}
            >
              {EDITOR_UI.noSave}
            </Button>
            <Button
              variant="primary"
              loading={saving}
              onClick={() => void saveAndClose()}
            >
              {EDITOR_UI.saveAndClose}
            </Button>
          </div>
        </Modal>
      )}
    </section>
  )
})
