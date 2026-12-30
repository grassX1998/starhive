import { MAX_EDITABLE_FILE_BYTES } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { loadChatImagePreview } from '../components/chat/chatImages'
import { MarkdownView } from '../components/chat/MarkdownView'
import { MermaidBlock } from '../components/chat/MermaidBlock'
import { remoteBasename, remoteDirname } from '../components/editor/editorTypes'
import { HtmlPreview } from '../components/editor/HtmlPreview'
import type { HostAgentPreviewTarget } from '../components/hostAgent/HostAgentFilePreviewModal'
import type { UiConnection } from '../conn/UiConnection'
import {
  EDITOR_FILE_TOO_LARGE_TEXT,
  EDITOR_OFFLINE_SAVE_TEXT,
  EDITOR_UI,
  formatMegabytes,
} from '../copy'
import { OverlayPortal, isTopOverlayLayer, usePreviewOverlayContainer } from '../layout'
import { humanError } from '../lib/errors'
import {
  MAX_PREVIEW_IMAGE_BYTES,
  imageMimeForPath,
  isHtmlPath,
  isMarkdownPath,
  isMermaidPath,
  isPreviewableDocPath,
} from '../lib/filePreviewUtils'
import { Button, Spinner } from '../ui'
import { useMobileBackHandler } from './mobileBackStack'
import { MobileChatLightbox } from './MobileChatMessageItem'

export interface MobileInlinePreviewDoc {
  title: string
  content: string
  baseDir?: string
}

export interface MobilePreviewQuickFile {
  path: string
  label: string
}

export interface MobileFilePreviewLayerProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  target: HostAgentPreviewTarget | null
  inlineDoc?: MobileInlinePreviewDoc | null
  canGoBack: boolean
  quickFiles?: readonly MobilePreviewQuickFile[]
  loadImage: (path: string, mimeType: string) => Promise<string>
  onOpenFile: (path: string, line?: number) => void
  onGoBack: () => void
  onClose: () => void
  onToast: (message: string) => void
}

type PreviewLoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'dir' }
  | { kind: 'image'; url: string; size: number }
  | { kind: 'readonly'; reason: string; size: number }
  | { kind: 'text'; content: string; size: number }

const DESKTOP_FIT_WIDTH_PX = 1024

function parentDirOf(path: string): string | undefined {
  const trimmed = path.replace(/\/+$/, '')
  if (!trimmed.includes('/')) return undefined
  return remoteDirname(trimmed)
}

/**
 * 移动端全屏文件与交互原型预览层（支持 Markdown / Mermaid / HTML 原型沙箱 / 图片 / 代码）：
 * - 复用桌面端 `HtmlPreview` 安全沙箱（`srcDoc` + 离线 CSP + 相对资源内联 + 禁 `allow-same-origin`）；
 * - 针对 390×844 窄屏收敛工具栏：支持「预览/源码」、刷新重置、「自适应/桌面缩放」与沉浸全屏；
 * - 全链路接入 `useMobileBackHandler`（Lightbox → 沉浸全屏 → 历史栈回退 → 关闭预览层）并阻断横向滑切穿透。
 */
export function MobileFilePreviewLayer(props: MobileFilePreviewLayerProps): ReactNode {
  const {
    connection,
    connectionOpen,
    deviceId,
    target,
    inlineDoc = null,
    canGoBack,
    quickFiles,
    loadImage,
    onOpenFile,
    onGoBack,
    onClose,
    onToast,
  } = props

  const open = target !== null || inlineDoc !== null
  const path = target?.path ?? ''
  const line = target?.line
  const isInline = target === null && inlineDoc !== null
  const name = isInline ? inlineDoc.title : path ? remoteBasename(path) : ''
  const isMd = isInline || (path !== '' && isMarkdownPath(path))
  const isHtml = !isInline && path !== '' && isHtmlPath(path)
  const isMermaid = !isInline && path !== '' && isMermaidPath(path)
  const isPreviewableDoc = isInline || (path !== '' && isPreviewableDocPath(path))

  const [state, setState] = useState<PreviewLoadState>({ kind: 'loading' })
  const [reloadToken, setReloadToken] = useState(0)
  const [viewMode, setViewMode] = useState<'preview' | 'source'>(() =>
    isPreviewableDoc && line === undefined ? 'preview' : 'source',
  )
  const [imageActualSize, setImageActualSize] = useState(false)
  const [htmlRefreshSeq, setHtmlRefreshSeq] = useState(0)
  const [htmlViewport, setHtmlViewport] = useState<'mobile' | 'desktop-fit'>('mobile')
  const [immersive, setImmersive] = useState(false)
  const [stageWidth, setStageWidth] = useState(390)
  const [lightbox, setLightbox] = useState<{ url: string; path: string } | null>(null)

  const overlayRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const activeLineRef = useRef<HTMLTableRowElement>(null)
  const scopedOverlayContainer = usePreviewOverlayContainer()

  useEffect(() => {
    setViewMode(isPreviewableDoc && line === undefined ? 'preview' : 'source')
    setImageActualSize(false)
    setHtmlViewport('mobile')
    setImmersive(false)
    setLightbox(null)
  }, [path, line, isInline, isPreviewableDoc])

  useEffect(() => {
    if (!open || isInline || path === '') return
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
        if (imageMime !== undefined) {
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
  }, [connection, connectionOpen, deviceId, isInline, open, path, reloadToken])

  const effectiveState: PreviewLoadState = useMemo(() => {
    if (isInline && inlineDoc !== null) {
      return { kind: 'text', content: inlineDoc.content, size: inlineDoc.content.length }
    }
    return state
  }, [inlineDoc, isInline, state])

  useEffect(() => {
    if (effectiveState.kind !== 'text' || line === undefined) return
    if (isPreviewableDoc && viewMode === 'preview') return
    activeLineRef.current?.scrollIntoView?.({ block: 'center' })
  }, [effectiveState, isPreviewableDoc, line, viewMode])

  useEffect(() => {
    if (!open || !isHtml || viewMode !== 'preview') return
    const el = stageRef.current
    if (el === null) return
    const measure = (): void => {
      const w = el.clientWidth
      if (w > 0) setStageWidth(w)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [open, isHtml, viewMode, immersive])

  const handleBackStep = useCallback((): void => {
    if (immersive) {
      setImmersive(false)
      return
    }
    if (!isInline && canGoBack) {
      onGoBack()
      return
    }
    onClose()
  }, [canGoBack, immersive, isInline, onClose, onGoBack])

  useMobileBackHandler(open, handleBackStep)

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        !isTopOverlayLayer(overlayRef.current)
      ) {
        return
      }
      event.preventDefault()
      handleBackStep()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleBackStep, open])

  const handleCopyContent = (): void => {
    if (effectiveState.kind !== 'text') return
    if (typeof navigator === 'undefined' || navigator.clipboard === undefined) {
      onToast('复制失败，请手动选择')
      return
    }
    void navigator.clipboard.writeText(effectiveState.content).then(
      () => onToast('已复制文件内容'),
      () => onToast('复制失败，请手动选择'),
    )
  }

  if (!open) return null

  const isTextPreviewActive =
    effectiveState.kind === 'text' && isPreviewableDoc && viewMode === 'preview'
  const isHtmlPreviewActive = effectiveState.kind === 'text' && isHtml && viewMode === 'preview'
  const docBaseDir = isInline ? inlineDoc?.baseDir : parentDirOf(path)
  const desktopScale = Math.min(1, Math.max(0.25, stageWidth / DESKTOP_FIT_WIDTH_PX))
  const showQuickSwitcher =
    !immersive && !isInline && quickFiles !== undefined && quickFiles.length > 1

  return (
    <>
      <OverlayPortal container={scopedOverlayContainer}>
        <div
          ref={overlayRef}
          className={`m-preview-overlay${immersive ? ' is-immersive' : ''}`}
          role="dialog"
          aria-modal="true"
          aria-label={`预览 ${name}`}
          data-testid="mobile-file-preview-layer"
          data-overlay-layer="true"
          data-swipe-ignore="true"
          onTouchStart={e => e.stopPropagation()}
          onTouchMove={e => e.stopPropagation()}
          onTouchEnd={e => e.stopPropagation()}
        >
          {immersive ? (
            <button
              type="button"
              className="m-preview-immersive-exit"
              data-testid="mobile-preview-exit-immersive"
              onClick={() => setImmersive(false)}
            >
              ✕ 退出全屏
            </button>
          ) : (
            <header className="m-preview-bar">
              <button
                type="button"
                className="m-icon-btn"
                aria-label={!isInline && canGoBack ? '返回上一份文件' : '关闭预览'}
                data-testid="mobile-preview-back-btn"
                onClick={handleBackStep}
              >
                ←
              </button>
              <div className="m-preview-title">
                <strong data-testid="mobile-preview-filename">{name}</strong>
                {!isInline ? (
                  <small title={path}>{line === undefined ? path : `${path}:${line}`}</small>
                ) : null}
              </div>
              <div className="m-preview-actions">
                {effectiveState.kind === 'text' && isPreviewableDoc ? (
                  <button
                    type="button"
                    className="m-preview-pill"
                    data-testid="mobile-preview-mode-toggle"
                    onClick={() => setViewMode(prev => (prev === 'preview' ? 'source' : 'preview'))}
                  >
                    {viewMode === 'preview' ? EDITOR_UI.source : EDITOR_UI.preview}
                  </button>
                ) : null}
                {isHtmlPreviewActive ? (
                  <>
                    <button
                      type="button"
                      className="m-preview-pill"
                      aria-label="刷新重置原型"
                      data-testid="mobile-preview-html-refresh"
                      onClick={() => setHtmlRefreshSeq(seq => seq + 1)}
                    >
                      ↻
                    </button>
                    <button
                      type="button"
                      className={`m-preview-pill${htmlViewport === 'desktop-fit' ? ' active' : ''}`}
                      data-testid="mobile-preview-html-viewport"
                      onClick={() =>
                        setHtmlViewport(prev => (prev === 'mobile' ? 'desktop-fit' : 'mobile'))
                      }
                    >
                      {htmlViewport === 'mobile' ? '适应' : '1:1'}
                    </button>
                    <button
                      type="button"
                      className="m-preview-pill"
                      aria-label="沉浸全屏"
                      data-testid="mobile-preview-html-immersive"
                      onClick={() => setImmersive(true)}
                    >
                      全屏
                    </button>
                  </>
                ) : null}
                {effectiveState.kind === 'image' ? (
                  <button
                    type="button"
                    className={`m-preview-pill${imageActualSize ? ' active' : ''}`}
                    data-testid="mobile-preview-image-scale"
                    onClick={() => setImageActualSize(prev => !prev)}
                  >
                    {imageActualSize ? '适应' : '1:1'}
                  </button>
                ) : null}
                {effectiveState.kind === 'text' && (!isPreviewableDoc || viewMode === 'source') ? (
                  <button
                    type="button"
                    className="m-preview-pill"
                    data-testid="mobile-preview-copy"
                    onClick={handleCopyContent}
                  >
                    复制
                  </button>
                ) : null}
                {!isInline && canGoBack ? (
                  <button
                    type="button"
                    className="m-icon-btn"
                    aria-label="关闭预览"
                    data-testid="mobile-preview-close-btn"
                    onClick={onClose}
                  >
                    ✕
                  </button>
                ) : null}
              </div>
            </header>
          )}

          {showQuickSwitcher ? (
            <div
              className="m-chips m-preview-switcher"
              data-testid="mobile-preview-quick-switcher"
            >
              {quickFiles.map(file => (
                <button
                  key={file.path}
                  type="button"
                  className={`m-chip${file.path === path ? ' active' : ''}`}
                  style={{ minHeight: 30, fontSize: 12 }}
                  onClick={() => onOpenFile(file.path)}
                >
                  {file.label}
                </button>
              ))}
            </div>
          ) : null}

          <div className="m-preview-body" data-testid="mobile-preview-body">
            {effectiveState.kind === 'loading' ? (
              <div className="m-preview-state">
                <Spinner size="sm" label={EDITOR_UI.loading} />
                <span>{EDITOR_UI.loading}</span>
              </div>
            ) : effectiveState.kind === 'error' ? (
              <div className="m-preview-state">
                <strong>无法预览文件</strong>
                <div className="muted small">{effectiveState.message}</div>
                <Button size="sm" onClick={() => setReloadToken(v => v + 1)}>
                  重试
                </Button>
              </div>
            ) : effectiveState.kind === 'dir' ? (
              <div className="m-preview-state">
                <strong>这是一个目录</strong>
                <div className="muted small">{path}</div>
              </div>
            ) : effectiveState.kind === 'image' ? (
              <div
                className={`m-preview-image-wrap${imageActualSize ? ' actual' : ''}`}
                data-testid="mobile-preview-image"
              >
                <img
                  src={effectiveState.url}
                  alt={name}
                  title={path}
                  onClick={() => setImageActualSize(prev => !prev)}
                />
              </div>
            ) : effectiveState.kind === 'readonly' ? (
              <div className="m-preview-state">
                <strong>{name}</strong>
                <div className="muted small">{effectiveState.reason}</div>
              </div>
            ) : isTextPreviewActive && (isMd || isMermaid) ? (
              <div className="m-preview-md m-md" data-testid="mobile-preview-markdown">
                {isMermaid ? (
                  <div className="md">
                    <MermaidBlock key={path} code={effectiveState.content} standalone />
                  </div>
                ) : (
                  <MarkdownView
                    text={effectiveState.content}
                    {...(docBaseDir === undefined ? {} : { baseDir: docBaseDir })}
                    loadImage={loadImage}
                    imageCacheScope={deviceId}
                    onPreviewImage={(url, imgPath) => setLightbox({ url, path: imgPath })}
                    onOpenFile={onOpenFile}
                  />
                )}
              </div>
            ) : isHtmlPreviewActive ? (
              <div
                ref={stageRef}
                className={`m-preview-html-stage${htmlViewport === 'desktop-fit' ? ' is-desktop-fit' : ''}`}
                data-testid="mobile-preview-html-stage"
                data-viewport={htmlViewport}
              >
                <HtmlPreview
                  html={effectiveState.content}
                  path={path}
                  name={name}
                  connection={connection}
                  connectionOpen={connectionOpen}
                  deviceId={deviceId}
                  refreshSeq={htmlRefreshSeq}
                  fullscreen={false}
                  className="m-preview-html-inner"
                  iframeStyle={
                    htmlViewport === 'desktop-fit'
                      ? {
                          width: `${DESKTOP_FIT_WIDTH_PX}px`,
                          height: `${Math.round(100 / desktopScale)}%`,
                          transform: `scale(${desktopScale})`,
                          transformOrigin: '0 0',
                        }
                      : undefined
                  }
                  onRefresh={() => setHtmlRefreshSeq(seq => seq + 1)}
                  onToggleFullscreen={() => setImmersive(prev => !prev)}
                />
              </div>
            ) : (
              <div className="m-preview-code-scroll" data-testid="mobile-preview-code">
                <table className="m-preview-code-table">
                  <tbody>
                    {effectiveState.content.split(/\r?\n/).map((text, idx) => {
                      const lineNo = idx + 1
                      const isTarget = line === lineNo
                      return (
                        <tr
                          key={lineNo}
                          ref={isTarget ? activeLineRef : undefined}
                          className={isTarget ? 'is-active' : undefined}
                          data-line={lineNo}
                        >
                          <td className="m-preview-code-ln">{lineNo}</td>
                          <td className="m-preview-code-txt">{text === '' ? ' ' : text}</td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </OverlayPortal>

      <MobileChatLightbox lightbox={lightbox} onClose={() => setLightbox(null)} />
    </>
  )
}
