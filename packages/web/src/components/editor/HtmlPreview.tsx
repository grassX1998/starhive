import { useEffect, useMemo, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { EDITOR_UI } from '../../copy'
import { Icon } from '../../icons'
import { Button } from '../../ui'
import { remoteDirname } from './editorTypes'
import { hasLocalHtmlAssets, inlineHtmlLocalAssets } from './htmlPreviewAssets'

/**
 * 隔离沙箱属性：
 * - 允许脚本、表单、弹窗（如 prototype.html 交互演示）与新标签打开外链；
 * - **严禁添加 `allow-same-origin`**：确保 `srcDoc` 位于不透明 `null` 源，无法读取
 *   Starhive 父窗口 DOM、Cookie、localStorage 或发起同源鉴权 API 请求；
 * - 不开放 `allow-top-navigation`，防止页面劫持宿主标签页。
 */
export const HTML_PREVIEW_SANDBOX =
  'allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox'

export interface HtmlPreviewProps {
  html: string
  path: string
  name: string
  connection?: UiConnection | null
  connectionOpen?: boolean
  deviceId?: string
  refreshSeq: number
  fullscreen: boolean
  onRefresh: () => void
  onToggleFullscreen: () => void
}

/**
 * 沙箱化 HTML 实时预览容器。
 *
 * - 纯单文件 HTML（内联样式/脚本）首帧直接交给 `<iframe srcDoc>` 渲染，无额外 RPC；
 * - 若文档引用了本地相对路径 CSS / JS / 图片，且当前连接可用，则按需从远程设备读取并内联；
 * - 全屏切换仅调整容器定位，不重建 iframe，保留交互原型当前状态。
 */
export function HtmlPreview({
  html,
  path,
  name,
  connection,
  connectionOpen = false,
  deviceId,
  refreshSeq,
  fullscreen,
  onRefresh,
  onToggleFullscreen,
}: HtmlPreviewProps): ReactNode {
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
    }).then(inlined => {
      if (alive) {
        setResolvedDoc({ source: html, path, refreshSeq, html: inlined })
      }
    })
    return () => {
      alive = false
    }
  }, [baseDir, connection, deviceId, html, needsAssetInlining, path, refreshSeq])

  useEffect(() => {
    if (!fullscreen) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onToggleFullscreen()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [fullscreen, onToggleFullscreen])

  const srcDoc =
    needsAssetInlining &&
    resolvedDoc !== null &&
    resolvedDoc.source === html &&
    resolvedDoc.path === path &&
    resolvedDoc.refreshSeq === refreshSeq
      ? resolvedDoc.html
      : html

  return (
    <div
      className={`ed-html-preview${fullscreen ? ' fullscreen' : ''}`}
      role={fullscreen ? 'dialog' : undefined}
      aria-label={fullscreen ? `${name} · ${EDITOR_UI.preview}` : undefined}
    >
      {fullscreen ? (
        <div className="ed-html-fs-bar">
          <span className="ed-html-fs-title" title={path}>
            {name}
          </span>
          <span className="grow" />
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
        key={`${path}:${refreshSeq}`}
        className="ed-html-frame"
        title={name}
        srcDoc={srcDoc}
        sandbox={HTML_PREVIEW_SANDBOX}
        referrerPolicy="no-referrer"
      />
    </div>
  )
}
