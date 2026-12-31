import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { EDITOR_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { remoteDirname } from './editorTypes'
import {
  hasLocalHtmlAssets,
  injectHtmlPreviewCsp,
  inlineHtmlLocalAssets,
} from './htmlPreviewAssets'
import {
  createHtmlPrintToken,
  injectHtmlPrintBridge,
  triggerHtmlIframePrint,
} from './previewPdfExport'

/**
 * 隔离沙箱属性：
 * - 允许脚本、表单、弹窗（如 prototype.html 交互演示）与新标签打开外链；
 * - **严禁添加 `allow-same-origin`**：确保 `srcDoc` 位于不透明 `null` 源，无法读取
 *   Starhive 父窗口 DOM、Cookie、localStorage 或发起同源鉴权 API 请求；
 * - 不开放 `allow-top-navigation`，防止页面劫持宿主标签页。
 */
export const HTML_PREVIEW_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox'

export interface HtmlPreviewHandle {
  /** 通过隔离 `postMessage` 桥在沙箱内触发原生打印/另存为 PDF。 */
  exportPdf: () => Promise<boolean>
}

export interface HtmlPreviewProps {
  html: string
  path: string
  name: string
  connection?: UiConnection | null
  connectionOpen?: boolean
  deviceId?: string
  refreshSeq: number
  fullscreen: boolean
  scopedFullscreen?: boolean
  exportingPdf?: boolean
  className?: string
  iframeStyle?: CSSProperties
  onRefresh: () => void
  onToggleFullscreen: () => void
  onExportPdf?: () => void
  onAssetsLoadingChange?: (loading: boolean) => void
}

/**
 * 沙箱化 HTML 实时预览容器。
 *
 * - 纯单文件 HTML（内联样式/脚本）首帧直接交给 `<iframe srcDoc>` 渲染，无额外 RPC；
 * - 若文档引用了本地相对路径 CSS / JS / 图片，且当前连接可用，则按需从远程设备读取并内联；
 * - 全屏切换仅调整容器定位，不重建 iframe，保留交互原型当前状态；
 * - 导出 PDF 在不放开 `allow-same-origin` 的前提下，由当前实例绑定令牌的 `postMessage` 桥在沙箱内打印。
 */
export const HtmlPreview = forwardRef<HtmlPreviewHandle, HtmlPreviewProps>(function HtmlPreview(
  {
    html,
    path,
    name,
    connection,
    connectionOpen = false,
    deviceId,
    refreshSeq,
    fullscreen,
    scopedFullscreen = false,
    exportingPdf = false,
    className,
    iframeStyle,
    onRefresh,
    onToggleFullscreen,
    onExportPdf,
    onAssetsLoadingChange,
  },
  ref,
): ReactNode {
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const printToken = useMemo(() => createHtmlPrintToken(), [path, refreshSeq])
  const baseDir = useMemo(() => remoteDirname(path), [path])
  const canLoadLocalAssets =
    connection !== null &&
    connection !== undefined &&
    connectionOpen &&
    deviceId !== undefined &&
    deviceId !== ''
  const needsAssetInlining = useMemo(
    () => canLoadLocalAssets && hasLocalHtmlAssets(html, baseDir),
    [baseDir, canLoadLocalAssets, html],
  )
  const [resolvedDoc, setResolvedDoc] = useState<{
    source: string
    path: string
    refreshSeq: number
    html: string
  } | null>(null)

  useEffect(() => {
    if (!needsAssetInlining || connection === null || connection === undefined || deviceId === undefined) {
      return
    }
    let alive = true
    void inlineHtmlLocalAssets(html, baseDir, {
      readText: async targetPath => (await connection.readFile(deviceId, targetPath)).content,
      readBytes: (targetPath, maxBytes) => connection.readFileBytes(deviceId, targetPath, maxBytes),
    })
      .catch(() => html)
      .then(inlined => {
        if (alive) {
          setResolvedDoc({ source: html, path, refreshSeq, html: inlined })
        }
      })
    return () => {
      alive = false
    }
  }, [baseDir, connection, deviceId, html, needsAssetInlining, path, refreshSeq])

  const hasResolvedAssets =
    resolvedDoc !== null &&
    resolvedDoc.source === html &&
    resolvedDoc.path === path &&
    resolvedDoc.refreshSeq === refreshSeq
  const assetsLoading = needsAssetInlining && !hasResolvedAssets

  useEffect(() => {
    onAssetsLoadingChange?.(assetsLoading)
  }, [assetsLoading, onAssetsLoadingChange])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) {
        event.preventDefault()
        onToggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [fullscreen, onToggleFullscreen])

  useImperativeHandle(
    ref,
    () => ({
      exportPdf: async () => {
        const frame = iframeRef.current
        if (frame === null) return false
        return triggerHtmlIframePrint(frame, printToken, name)
      },
    }),
    [name, printToken],
  )

  const baseSrcDoc = needsAssetInlining && hasResolvedAssets ? resolvedDoc.html : html
  const srcDoc = useMemo(
    () => injectHtmlPrintBridge(injectHtmlPreviewCsp(baseSrcDoc), printToken),
    [baseSrcDoc, printToken],
  )

  return (
    <div
      className={`ed-html-preview${fullscreen ? ' fullscreen' : ''}${className ? ` ${className}` : ''}`}
      data-scoped={scopedFullscreen ? 'true' : 'false'}
      role={fullscreen ? 'dialog' : undefined}
      aria-label={fullscreen ? `${name} · ${EDITOR_UI.preview}` : undefined}
    >
      {fullscreen ? (
        <div className="ed-html-fs-bar">
          <span className="ed-html-fs-title" title={path}>
            {name}
          </span>
          <span className="grow" />
          {onExportPdf !== undefined ? (
            <Button
              size="sm"
              loading={exportingPdf}
              disabled={exportingPdf || assetsLoading}
              title={EDITOR_UI.exportPdfHint}
              onClick={onExportPdf}
            >
              {exportingPdf ? null : <Icon name="printer" />}
              {exportingPdf ? EDITOR_UI.exportingPdf : EDITOR_UI.exportPdf}
            </Button>
          ) : null}
          <Button size="sm" title={EDITOR_UI.htmlRefreshHint} onClick={onRefresh}>
            <Icon name="refresh" />
            {EDITOR_UI.refresh}
          </Button>
          <Button size="sm" onClick={onToggleFullscreen}>
            <Icon name="x" />
            {EDITOR_UI.htmlExitFullscreen}
          </Button>
        </div>
      ) : null}
      <iframe
        ref={iframeRef}
        key={`${path}:${refreshSeq}`}
        className="ed-html-frame"
        style={iframeStyle}
        title={name}
        srcDoc={srcDoc}
        sandbox={HTML_PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
      />
    </div>
  )
})
