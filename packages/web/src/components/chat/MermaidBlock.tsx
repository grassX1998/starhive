import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import { CHAT_UI } from '../../copy'
import { useActiveTheme } from '../../hooks/useScheme'
import { Icon } from '../../icons'
import {
  OverlayPortal,
  isTopOverlayLayer,
  usePreviewOverlayContainer,
} from '../../layout/OverlayPortal'
import { copyTextToClipboard } from '../../lib/clipboard'
import {
  buildMermaidThemeSpec,
  getCachedMermaidSvg,
  renderMermaidSvg,
} from './mermaidRenderer'

type CopyState = 'idle' | 'copied' | 'failed'
type ViewMode = 'diagram' | 'source'

const MIN_ZOOM = 0.25
const MAX_ZOOM = 4
const ZOOM_STEP = 0.25
const STREAM_DEBOUNCE_MS = 220

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(value * 100) / 100))
}

function MermaidLightbox({
  svg,
  onClose,
}: {
  svg: string
  onClose: () => void
}): ReactNode {
  const scopedContainer = usePreviewOverlayContainer()
  const isScoped = scopedContainer !== null
  const [zoom, setZoom] = useState(1)
  const [offset, setOffset] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)
  const scrimRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLDivElement>(null)
  const dragOrigin = useRef<{ x: number; y: number; ox: number; oy: number } | null>(null)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented) return
      if (!isTopOverlayLayer(scrimRef.current)) return
      event.preventDefault()
      onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose])

  useEffect(() => {
    const el = canvasRef.current
    if (el === null) return
    const handleWheel = (event: WheelEvent): void => {
      event.preventDefault()
      const delta = event.deltaY < 0 ? 0.15 : -0.15
      setZoom(current => clampZoom(current + delta))
    }
    el.addEventListener('wheel', handleWheel, { passive: false })
    return () => el.removeEventListener('wheel', handleWheel)
  }, [])

  function resetView(): void {
    setZoom(1)
    setOffset({ x: 0, y: 0 })
  }

  function onMouseDown(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.button !== 0) return
    event.preventDefault()
    setDragging(true)
    dragOrigin.current = { x: event.clientX, y: event.clientY, ox: offset.x, oy: offset.y }
  }

  function onMouseMove(event: ReactMouseEvent<HTMLDivElement>): void {
    const origin = dragOrigin.current
    if (origin === null) return
    setOffset({
      x: origin.ox + (event.clientX - origin.x),
      y: origin.oy + (event.clientY - origin.y),
    })
  }

  function endDrag(): void {
    if (dragOrigin.current === null) return
    dragOrigin.current = null
    setDragging(false)
  }

  return (
    <OverlayPortal container={scopedContainer}>
      <div
        ref={scrimRef}
        className="scrim cmermaid-scrim"
        role="presentation"
        data-scoped={isScoped ? 'true' : 'false'}
        data-overlay-layer="true"
        onClick={event => {
          if (event.target === event.currentTarget) onClose()
        }}
      >
        <div
          className="cmermaid-modal"
          role="dialog"
          aria-modal="true"
          aria-label="Mermaid 图表预览"
        >
          <div className="cmermaid-modal-bar">
            <span className="ccode-lang">mermaid</span>
            <span className="cmermaid-modal-hint">{CHAT_UI.mermaidModalHint}</span>
            <span className="ccode-grow" />
            <div className="cmermaid-zoom-group">
              <button
                type="button"
                className="btn sm ccode-copy"
                aria-label={CHAT_UI.mermaidZoomOut}
                title={CHAT_UI.mermaidZoomOut}
                onClick={() => setZoom(current => clampZoom(current - ZOOM_STEP))}
              >
                <Icon name="min" />
              </button>
              <button
                type="button"
                className="btn sm ccode-copy cmermaid-zoom-pct"
                aria-label={CHAT_UI.mermaidZoomReset}
                title={CHAT_UI.mermaidZoomReset}
                onClick={resetView}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="btn sm ccode-copy"
                aria-label={CHAT_UI.mermaidZoomIn}
                title={CHAT_UI.mermaidZoomIn}
                onClick={() => setZoom(current => clampZoom(current + ZOOM_STEP))}
              >
                <Icon name="plus" />
              </button>
            </div>
            <button
              type="button"
              className="ib"
              aria-label={CHAT_UI.mermaidCloseModal}
              title={CHAT_UI.mermaidCloseModal}
              onClick={onClose}
            >
              <Icon name="x" />
            </button>
          </div>
          <div
            ref={canvasRef}
            className={`cmermaid-modal-canvas${dragging ? ' dragging' : ''}`}
            onMouseDown={onMouseDown}
            onMouseMove={onMouseMove}
            onMouseUp={endDrag}
            onMouseLeave={endDrag}
            onDoubleClick={resetView}
          >
            <div
              className="cmermaid-modal-stage"
              style={{
                transform: `translate(${offset.x}px, ${offset.y}px) scale(${zoom})`,
              }}
              dangerouslySetInnerHTML={{ __html: svg }}
            />
          </div>
        </div>
      </div>
    </OverlayPortal>
  )
}

/**
 * Mermaid 图表渲染块：
 * - 按需动态加载 `mermaid`，未出现图表时不占首屏包体积；
 * - 跟随当前 Starhive 浅/深/自定义主题重渲染；
 * - 支持图表/源码切换、缩放、大图拖拽查看与一键复制；
 * - 语法无效或流式输出未闭合时优雅保留源码与轻提示，不中断渲染。
 */
export function MermaidBlock({
  code,
  standalone = false,
}: {
  code: string
  standalone?: boolean
}): ReactNode {
  const activeTheme = useActiveTheme()
  const rawId = useId()
  const instanceId = useMemo(
    () => `starhive-mmd-inst-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`,
    [rawId],
  )
  const body = code.endsWith('\n') ? code.slice(0, -1) : code
  const themeSpec = useMemo(() => buildMermaidThemeSpec(activeTheme), [activeTheme])
  const syncSvg = useMemo(
    () => getCachedMermaidSvg(body, themeSpec, instanceId),
    [body, themeSpec, instanceId],
  )

  const [mode, setMode] = useState<ViewMode>('diagram')
  const [zoom, setZoom] = useState(1)
  const [modalOpen, setModalOpen] = useState(false)
  const [copyState, setCopyState] = useState<CopyState>('idle')
  const [renderState, setRenderState] = useState<{
    key: string
    svg: string | null
    error: string | null
  }>(() => ({
    key: `${themeSpec.key}\0${body}`,
    svg: syncSvg,
    error: null,
  }))
  const hasRenderedOnce = useRef(syncSvg !== null)
  const copyTimer = useRef<number | undefined>(undefined)

  useEffect(
    () => () => {
      if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    },
    [],
  )

  const targetKey = `${themeSpec.key}\0${body}`

  useEffect(() => {
    if (syncSvg !== null) {
      hasRenderedOnce.current = true
      setRenderState({ key: targetKey, svg: syncSvg, error: null })
      return
    }
    if (body.trim() === '') {
      setRenderState({ key: targetKey, svg: null, error: '图表内容为空' })
      return
    }
    let alive = true
    const delay = hasRenderedOnce.current ? STREAM_DEBOUNCE_MS : 0
    const timer = window.setTimeout(() => {
      void renderMermaidSvg(body, themeSpec, instanceId).then(
        svg => {
          if (!alive) return
          hasRenderedOnce.current = true
          setRenderState({ key: targetKey, svg, error: null })
        },
        err => {
          if (!alive) return
          const message = err instanceof Error ? err.message : '语法解析失败'
          setRenderState(prev => ({
            key: targetKey,
            svg: standalone ? null : prev.svg,
            error: message,
          }))
        },
      )
    }, delay)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [body, instanceId, standalone, syncSvg, targetKey, themeSpec])

  const renderedSvg = syncSvg ?? renderState.svg
  const renderError =
    syncSvg !== null ? null : renderState.key === targetKey ? renderState.error : null
  const isLoading = renderedSvg === null && renderError === null
  const showDiagram = mode === 'diagram' && renderedSvg !== null

  const modalSvg = useMemo(() => {
    if (!modalOpen || renderedSvg === null) return null
    return renderedSvg.split(instanceId).join(`${instanceId}-modal`)
  }, [instanceId, modalOpen, renderedSvg])

  async function onCopy(): Promise<void> {
    const ok = await copyTextToClipboard(body)
    setCopyState(ok ? 'copied' : 'failed')
    if (copyTimer.current !== undefined) window.clearTimeout(copyTimer.current)
    copyTimer.current = window.setTimeout(() => setCopyState('idle'), 1500)
  }

  const copyLabel =
    copyState === 'copied'
      ? CHAT_UI.codeCopied
      : copyState === 'failed'
        ? CHAT_UI.codeCopyFailed
        : CHAT_UI.codeCopy

  return (
    <div
      className={`ccode cmermaid${standalone ? ' standalone' : ''}`}
      data-mermaid-source={body}
      data-mermaid-mode={showDiagram ? 'diagram' : 'source'}
    >
      <div className="ccode-h cmermaid-h">
        <span className="ccode-lang">mermaid</span>
        <span className="ccode-grow" />
        <div className="cmermaid-actions">
          {showDiagram ? (
            <>
              <button
                type="button"
                className="btn sm ccode-copy"
                aria-label={CHAT_UI.mermaidZoomOut}
                title={CHAT_UI.mermaidZoomOut}
                onClick={() => setZoom(current => clampZoom(current - ZOOM_STEP))}
              >
                <Icon name="min" />
              </button>
              <button
                type="button"
                className="btn sm ccode-copy cmermaid-zoom-pct"
                aria-label={CHAT_UI.mermaidZoomReset}
                title={CHAT_UI.mermaidZoomReset}
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <button
                type="button"
                className="btn sm ccode-copy"
                aria-label={CHAT_UI.mermaidZoomIn}
                title={CHAT_UI.mermaidZoomIn}
                onClick={() => setZoom(current => clampZoom(current + ZOOM_STEP))}
              >
                <Icon name="plus" />
              </button>
              <button
                type="button"
                className="btn sm ccode-copy"
                aria-label={CHAT_UI.mermaidExpand}
                title={CHAT_UI.mermaidExpand}
                onClick={() => setModalOpen(true)}
              >
                <Icon name="expand" />
              </button>
            </>
          ) : null}
          {renderedSvg !== null ? (
            <button
              type="button"
              className="btn sm ccode-copy"
              onClick={() => setMode(current => (current === 'diagram' ? 'source' : 'diagram'))}
            >
              <Icon name={mode === 'diagram' ? 'code' : 'eye'} />
              {mode === 'diagram' ? CHAT_UI.mermaidSource : CHAT_UI.mermaidDiagram}
            </button>
          ) : null}
          <button
            type="button"
            className={`btn sm ccode-copy${copyState === 'copied' ? ' ok' : ''}`}
            onClick={() => void onCopy()}
          >
            <Icon name="copy" />
            {copyLabel}
          </button>
        </div>
      </div>

      {showDiagram ? (
        <div className="cmermaid-body">
          <div
            className={`cmermaid-canvas${zoom !== 1 ? ' scaled' : ''}`}
            style={zoom === 1 ? undefined : { zoom }}
            dangerouslySetInnerHTML={{ __html: renderedSvg }}
          />
          {renderError !== null ? (
            <div className="cmermaid-err" role="status">
              <Icon name="warn" />
              <span>{renderError}</span>
            </div>
          ) : null}
        </div>
      ) : isLoading ? (
        <div className="cmermaid-loading">
          <span className="spin" aria-hidden="true" />
          <span>{CHAT_UI.mermaidRendering}</span>
        </div>
      ) : (
        <>
          {renderError !== null ? (
            <div className="cmermaid-err" role="status">
              <Icon name="warn" />
              <span>
                {CHAT_UI.mermaidRenderFailed}：{renderError}
              </span>
            </div>
          ) : null}
          <pre>
            <code>{body}</code>
          </pre>
        </>
      )}

      {modalOpen && modalSvg !== null ? (
        <MermaidLightbox svg={modalSvg} onClose={() => setModalOpen(false)} />
      ) : null}
    </div>
  )
}
