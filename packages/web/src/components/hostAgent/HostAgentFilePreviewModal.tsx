import { MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import {
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_UI,
  FILE_TREE_UI,
  formatMegabytes,
} from '../../copy'
import { Icon } from '../../icons'
import { humanError } from '../../lib/errors'
import {
  MAX_PREVIEW_IMAGE_BYTES,
  imageMimeForPath,
  isHtmlPath,
  isMarkdownPath,
  isMermaidPath,
  isPreviewableDocPath,
  parseFileLinkHref,
} from '../../lib/filePreviewUtils'
import { Button, SegmentedControl, Spinner } from '../../ui'
import { loadChatImagePreview } from '../chat/chatImages'
import { MarkdownView } from '../chat/MarkdownView'
import { MermaidBlock } from '../chat/MermaidBlock'
import { remoteBasename, remoteDirname } from '../editor/editorTypes'
import {
  DirectoryDownloadUnsupportedError,
  FileTooLargeToDownloadError,
  downloadRemoteFile,
} from '../editor/fileDownload'
import { HtmlPreview, type HtmlPreviewHandle } from '../editor/HtmlPreview'
import { exportMarkdownPreviewToPdf } from '../editor/previewPdfExport'
import styles from './HostAgentFilePreviewModal.module.css'

export interface HostAgentPreviewTarget {
  path: string
  line?: number
}

export interface UseHostAgentFilePreviewOptions {
  resetKey: string
  externalOpenFile?: (path: string, line?: number) => void
  resolveBaseDir?: (projectPath?: string) => string | undefined
}

/** 统一管理 Host Agent 原地文件/图片预览栈，并规范化相对与 `file://` 路径。 */
export function useHostAgentFilePreview(options: UseHostAgentFilePreviewOptions) {
  const { resetKey, externalOpenFile, resolveBaseDir } = options
  const [history, setHistory] = useState<HostAgentPreviewTarget[]>([])
  const resolveBaseDirRef = useRef(resolveBaseDir)
  resolveBaseDirRef.current = resolveBaseDir

  useEffect(() => {
    setHistory([])
  }, [resetKey])

  const openFile = useCallback(
    (rawPath: string, line?: number, projectPath?: string): void => {
      const baseDir = resolveBaseDirRef.current?.(projectPath)
      const parsed = parseFileLinkHref(rawPath, baseDir)
      const resolvedPath = parsed?.path ?? rawPath
      const resolvedLine = line ?? parsed?.line
      if (externalOpenFile !== undefined) {
        externalOpenFile(resolvedPath, resolvedLine)
        return
      }
      setHistory(prev => {
        const next: HostAgentPreviewTarget =
          resolvedLine === undefined ? { path: resolvedPath } : { path: resolvedPath, line: resolvedLine }
        const top = prev[prev.length - 1]
        if (top?.path === next.path && top?.line === next.line) return prev
        return [...prev, next]
      })
    },
    [externalOpenFile],
  )

  const goBack = useCallback((): void => {
    setHistory(prev => prev.slice(0, -1))
  }, [])

  const close = useCallback((): void => {
    setHistory([])
  }, [])

  return {
    active: history.length > 0 ? history[history.length - 1] : undefined,
    canGoBack: history.length > 1,
    openFile,
    goBack,
    close,
  }
}

export interface HostAgentFilePreviewModalProps {
  /** 呈现形态：`embedded` 内嵌于右侧 HostCanvasView；`drawer` 为独立视图无遮罩右侧抽屉。 */
  presentation?: 'embedded' | 'drawer'
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  target: HostAgentPreviewTarget
  canGoBack: boolean
  loadImage: (path: string, mimeType: string) => Promise<string>
  onOpenFile: (path: string, line?: number) => void
  onGoBack: () => void
  onClose: () => void
  onToast: (message: string) => void
}

type PreviewState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'dir' }
  | { kind: 'image'; url: string; size: number }
  | { kind: 'readonly'; reason: string; size: number }
  | { kind: 'text'; content: string; size: number }

function parentDirOf(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, '')
  if (!trimmed.includes('/')) return undefined
  return remoteDirname(trimmed)
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  return target.isContentEditable || target.closest('[contenteditable="true"]') !== null
}

/**
 * Host Agent 设备总控内建非阻塞文件/图片预览面板：
 * - `embedded`：复用右侧 HostCanvasView 内嵌展示，保留左侧 Chat 与输入框全程可交互；
 * - `drawer`：独立 HostAgentView（无右侧画布）下的无遮罩右侧抽屉兜底。
 */
export function HostAgentFilePreviewModal(props: HostAgentFilePreviewModalProps): ReactNode {
  const {
    presentation = 'drawer',
    connection,
    connectionOpen,
    deviceId,
    target,
    loadImage,
    onOpenFile,
    onClose,
    onToast,
  } = props
  const { path, line } = target
  const name = remoteBasename(path)
  const isMd = isMarkdownPath(path)
  const isHtml = isHtmlPath(path)
  const isMermaid = isMermaidPath(path)
  const isPreviewableDoc = isPreviewableDocPath(path)

  const [state, setState] = useState<PreviewState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = useState(0)
  const [viewMode, setViewMode] = useState<'preview' | 'source'>(() =>
    isPreviewableDoc && line === undefined ? 'preview' : 'source',
  )
  const [imageActualSize, setImageActualSize] = useState(false)
  const [htmlRefreshSeq, setHtmlRefreshSeq] = useState(0)
  const [htmlFullscreen, setHtmlFullscreen] = useState(false)
  const [htmlAssetsLoading, setHtmlAssetsLoading] = useState(false)
  const [exportingPdf, setExportingPdf] = useState(false)
  const [downloading, setDownloading] = useState(false)

  const mdPreviewRef = useRef<HTMLDivElement>(null)
  const htmlPreviewRef = useRef<HtmlPreviewHandle>(null)
  const activeLineRef = useRef<HTMLTableRowElement>(null)

  useEffect(() => {
    setViewMode(isPreviewableDoc && line === undefined ? 'preview' : 'source')
    setImageActualSize(false)
    setHtmlFullscreen(false)
    setHtmlAssetsLoading(false)
  }, [path, line, isPreviewableDoc])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (htmlFullscreen) return
      if (isEditableElement(event.target) || isEditableElement(document.activeElement)) return
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [htmlFullscreen, onClose])

  useEffect(() => {
    if (connection === null || !connectionOpen) {
      setState({ kind: 'error', message: EDITOR_OFFLINE_SAVE_TEXT })
      return
    }
    let alive = true
    setState({ kind: 'loading' })

    const load = async (): Promise<void> => {
      try {
        const stat = await connection.statFile(deviceId, path)
        if (!alive) return
        if (stat.type === 'dir') {
          setState({ kind: 'dir' })
          return
        }
        const imageMime = imageMimeForPath(path)
        if (imageMime !== undefined && (stat.isBinary || imageMime !== 'image/svg+xml')) {
          if (stat.size <= MAX_PREVIEW_IMAGE_BYTES) {
            const url = await loadChatImagePreview(
              connection,
              deviceId,
              path,
              imageMime,
              MAX_PREVIEW_IMAGE_BYTES,
            )
            if (!alive) return
            setState({ kind: 'image', url, size: stat.size })
            return
          }
          setState({
            kind: 'readonly',
            reason: `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`,
            size: stat.size,
          })
          return
        }
        if (stat.isBinary || stat.size > MAX_EDITABLE_FILE_BYTES || stat.sha256 === undefined) {
          setState({
            kind: 'readonly',
            reason: `${EDITOR_FILE_TOO_LARGE_TEXT}（${formatMegabytes(stat.size)}）`,
            size: stat.size,
          })
          return
        }
        const result = await connection.readFile(deviceId, path)
        if (!alive) return
        setState({ kind: 'text', content: result.content, size: stat.size })
      } catch (error) {
        if (!alive) return
        setState({ kind: 'error', message: humanError(error) })
      }
    }

    void load()
    return () => {
      alive = false
    }
  }, [connection, connectionOpen, deviceId, path, reloadToken])

  useEffect(() => {
    if (state.kind !== 'text' || line === undefined) return
    if (isPreviewableDoc && viewMode === 'preview') return
    activeLineRef.current?.scrollIntoView?.({ block: 'center' })
  }, [state, line, isPreviewableDoc, viewMode])

  const isTextPreviewActive = state.kind === 'text' && isPreviewableDoc && viewMode === 'preview'
  const isHtmlPreviewActive = state.kind === 'text' && isHtml && viewMode === 'preview'

  const handleDownload = async (): Promise<void> => {
    if (connection === null || !connectionOpen || downloading) return
    setDownloading(true)
    try {
      const filename = await downloadRemoteFile(connection, deviceId, path)
      onToast(FILE_TREE_UI.downloadStarted(filename))
    } catch (error) {
      if (error instanceof FileTooLargeToDownloadError) {
        onToast(FILE_TREE_UI.downloadTooLarge(formatMegabytes(error.limitBytes)))
      } else if (error instanceof DirectoryDownloadUnsupportedError) {
        onToast(FILE_TREE_UI.downloadDirUnsupported)
      } else {
        onToast(humanError(error))
      }
    } finally {
      setDownloading(false)
    }
  }

  const handleExportPdf = async (): Promise<void> => {
    if (!isTextPreviewActive || exportingPdf) return
    setExportingPdf(true)
    try {
      let ok = false
      if (isMd || isMermaid) {
        const container = mdPreviewRef.current
        ok = container !== null ? await exportMarkdownPreviewToPdf(container, name) : false
      } else if (isHtmlPreviewActive) {
        ok = (await htmlPreviewRef.current?.exportPdf()) ?? false
      }
      if (!ok) onToast(EDITOR_UI.exportPdfFailed)
    } finally {
      setExportingPdf(false)
    }
  }

  const handleCopyContent = (): void => {
    if (state.kind !== 'text') return
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      onToast('复制失败，请手动选择')
      return
    }
    void navigator.clipboard.writeText(state.content).then(
      () => onToast('已复制文件内容'),
      () => onToast('复制失败，请手动选择'),
    )
  }

  const docBaseDir = parentDirOf(path)

  const content = (
    <>
      <div className={styles.header}>
          {props.canGoBack ? (
            <Button size="sm" onClick={props.onGoBack} title="返回上一份预览文件">
              ← 返回
            </Button>
          ) : null}
          <div className={styles.titleWrap}>
            <span className={styles.fileName}>{name}</span>
            <span className={styles.filePath} title={path}>
              {line === undefined ? path : `${path}:${line}`}
            </span>
          </div>
          <div className={styles.actions}>
            {state.kind === 'image' ? (
              <>
                <span className="ed-img-meta">{formatMegabytes(state.size)}</span>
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
            {state.kind === 'text' && isPreviewableDoc ? (
              <>
                <SegmentedControl
                  variant="segmented"
                  size="sm"
                  label={EDITOR_UI.viewMode}
                  value={viewMode}
                  options={[
                    { value: 'preview', label: EDITOR_UI.preview },
                    { value: 'source', label: EDITOR_UI.source },
                  ]}
                  onChange={next => {
                    if (next === 'preview' || next === 'source') setViewMode(next)
                  }}
                />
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
                {isTextPreviewActive ? (
                  <Button
                    size="sm"
                    loading={exportingPdf}
                    disabled={exportingPdf || (isHtmlPreviewActive && htmlAssetsLoading)}
                    title={EDITOR_UI.exportPdfHint}
                    onClick={() => void handleExportPdf()}
                  >
                    {exportingPdf ? null : <Icon name="printer" />}
                    {exportingPdf ? EDITOR_UI.exportingPdf : EDITOR_UI.exportPdf}
                  </Button>
                ) : null}
              </>
            ) : null}
            {state.kind === 'text' && (!isPreviewableDoc || viewMode === 'source') ? (
              <Button size="sm" onClick={handleCopyContent}>
                <Icon name="copy" />
                复制
              </Button>
            ) : null}
            {state.kind !== 'dir' && state.kind !== 'loading' && state.kind !== 'error' ? (
              <Button
                size="sm"
                loading={downloading}
                disabled={!connectionOpen || downloading}
                title={connectionOpen ? EDITOR_UI.downloadHint : FILE_TREE_UI.downloadOffline}
                onClick={() => void handleDownload()}
              >
                {downloading ? null : <Icon name="download" />}
                {downloading ? EDITOR_UI.downloading : EDITOR_UI.download}
              </Button>
            ) : null}
            <Button size="sm" onClick={onClose}>
              {EDITOR_UI.close}
            </Button>
          </div>
        </div>

        <div className={styles.body}>
          {state.kind === 'loading' ? (
            <div className={styles.stateBox}>
              <Spinner size="sm" label={EDITOR_UI.loading} />
              <span>{EDITOR_UI.loading}</span>
            </div>
          ) : state.kind === 'error' ? (
            <div className={styles.stateBox}>
              <div className={styles.stateTitle}>无法预览文件</div>
              <div>{state.message}</div>
              <Button size="sm" onClick={() => setReloadToken(value => value + 1)}>
                重试
              </Button>
            </div>
          ) : state.kind === 'dir' ? (
            <div className={styles.stateBox}>
              <div className={styles.stateTitle}>这是一个目录</div>
              <div>{path}</div>
            </div>
          ) : state.kind === 'image' ? (
            <div className={`ed-img-view${imageActualSize ? ' actual' : ''}`}>
              <img
                src={state.url}
                alt={name}
                title={path}
                onClick={() => setImageActualSize(value => !value)}
              />
            </div>
          ) : state.kind === 'readonly' ? (
            <div className={styles.stateBox}>
              <div className={styles.stateTitle}>{name}</div>
              <div>{state.reason}</div>
              <Button
                size="sm"
                variant="primary"
                loading={downloading}
                disabled={!connectionOpen || downloading}
                onClick={() => void handleDownload()}
              >
                {downloading ? null : <Icon name="download" />}
                {downloading ? EDITOR_UI.downloading : EDITOR_UI.download}
              </Button>
            </div>
          ) : isTextPreviewActive && (isMd || isMermaid) ? (
            <div ref={mdPreviewRef} className="ed-md-preview">
              {isMermaid ? (
                <div className="md">
                  <MermaidBlock key={path} code={state.content} standalone />
                </div>
              ) : (
                <MarkdownView
                  text={state.content}
                  {...(docBaseDir === undefined ? {} : { baseDir: docBaseDir })}
                  loadImage={loadImage}
                  imageCacheScope={deviceId}
                  onOpenFile={onOpenFile}
                />
              )}
            </div>
          ) : isHtmlPreviewActive ? (
            <HtmlPreview
              ref={htmlPreviewRef}
              html={state.content}
              path={path}
              name={name}
              connection={connection}
              connectionOpen={connectionOpen}
              deviceId={deviceId}
              refreshSeq={htmlRefreshSeq}
              fullscreen={htmlFullscreen}
              exportingPdf={exportingPdf}
              onRefresh={() => setHtmlRefreshSeq(seq => seq + 1)}
              onToggleFullscreen={() => setHtmlFullscreen(value => !value)}
              onExportPdf={() => void handleExportPdf()}
              onAssetsLoadingChange={setHtmlAssetsLoading}
            />
          ) : (
            <div className={styles.codeScroll}>
              <table className={styles.codeTable}>
                <tbody>
                  {state.content.split(/\r?\n/).map((text, index) => {
                    const lineNo = index + 1
                    const isTarget = line === lineNo
                    return (
                      <tr
                        key={lineNo}
                        ref={isTarget ? activeLineRef : undefined}
                        className={isTarget ? styles.codeRowActive : undefined}
                        data-line={lineNo}
                      >
                        <td className={styles.codeLineNo}>{lineNo}</td>
                        <td className={styles.codeLineText}>{text === '' ? ' ' : text}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
    </>
  )

  if (presentation === 'embedded') {
    return (
      <section
        className={styles.embedded}
        aria-label={`预览 ${name}`}
        data-testid="host-agent-file-preview"
        data-presentation="embedded"
      >
        {content}
      </section>
    )
  }

  return (
    <aside
      className={styles.drawer}
      role="region"
      aria-label={`预览 ${name}`}
      data-testid="host-agent-file-preview"
      data-presentation="drawer"
    >
      {content}
    </aside>
  )
}
