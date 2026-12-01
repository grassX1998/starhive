import { imageMimeForPath, resolveLocalAssetPath } from '../../lib/filePreviewUtils'

/** 单份 HTML 预览最多内联的本地资源数。 */
export const MAX_HTML_LOCAL_ASSETS = 24
/** 单个本地文本资源（CSS / JS）大小上限（2 MiB）。 */
export const MAX_HTML_TEXT_ASSET_BYTES = 2 * 1024 * 1024
/** 单个本地图片资源大小上限（8 MiB）。 */
export const MAX_HTML_IMAGE_ASSET_BYTES = 8 * 1024 * 1024
/** 单次 HTML 预览累计内联资源总大小上限（16 MiB）。 */
export const MAX_HTML_TOTAL_ASSET_BYTES = 16 * 1024 * 1024

export interface HtmlLocalAssetLoaders {
  readText: (path: string) => Promise<string>
  readBytes: (path: string, maxBytes: number) => Promise<Uint8Array>
}

const ASSET_TAG_HINT_RE = /<(?:link|script|img)\b/i

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize)
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function escapeRawTextTag(content: string, tagName: 'style' | 'script'): string {
  const re = tagName === 'style' ? /<\/(style)/gi : /<\/(script)/gi
  return content.replace(re, '<\\/$1')
}

function parseHtmlDocument(html: string): Document | null {
  if (typeof DOMParser === 'undefined') return null
  return new DOMParser().parseFromString(html, 'text/html')
}

/** 快速判断 HTML 是否引用了需要从远程设备内联的本地相对 / `file://` 资源。 */
export function hasLocalHtmlAssets(html: string, baseDir: string): boolean {
  if (!ASSET_TAG_HINT_RE.test(html)) return false
  const parsed = parseHtmlDocument(html)
  if (parsed === null) return false

  for (const link of parsed.querySelectorAll('link[rel~="stylesheet"][href]')) {
    if (resolveLocalAssetPath(link.getAttribute('href') ?? undefined, baseDir) !== null) {
      return true
    }
  }
  for (const script of parsed.querySelectorAll('script[src]')) {
    if (resolveLocalAssetPath(script.getAttribute('src') ?? undefined, baseDir) !== null) {
      return true
    }
  }
  for (const img of parsed.querySelectorAll('img[src]')) {
    const resolved = resolveLocalAssetPath(img.getAttribute('src') ?? undefined, baseDir)
    if (resolved !== null && imageMimeForPath(resolved) !== undefined) {
      return true
    }
  }
  return false
}

/**
 * 将 HTML 里引用的本地相对 / `file://` 样式表、脚本与图片内联进文档，使沙箱 `iframe srcDoc`
 * 也能完整预览多文件静态页面。
 *
 * - 纯单文件 HTML（无本地相对资源引用）直接原样返回，不做任何重写；
 * - 单个资源读取失败或超限时静默跳过，保留原标签，不阻断整体预览。
 */
export async function inlineHtmlLocalAssets(
  html: string,
  baseDir: string,
  loaders: HtmlLocalAssetLoaders,
): Promise<string> {
  if (!ASSET_TAG_HINT_RE.test(html)) return html
  const parsed = parseHtmlDocument(html)
  if (parsed === null) return html

  const textCache = new Map<string, Promise<string | null>>()
  const imageCache = new Map<string, Promise<string | null>>()
  let totalBytes = 0
  let assetCount = 0
  let changed = false

  const loadText = (path: string): Promise<string | null> => {
    const existing = textCache.get(path)
    if (existing !== undefined) return existing
    const task = loaders
      .readText(path)
      .then(content => {
        const size = new TextEncoder().encode(content).byteLength
        if (size > MAX_HTML_TEXT_ASSET_BYTES || totalBytes + size > MAX_HTML_TOTAL_ASSET_BYTES) {
          return null
        }
        totalBytes += size
        return content
      })
      .catch(() => null)
    textCache.set(path, task)
    return task
  }

  const loadImageDataUrl = (path: string, mime: string): Promise<string | null> => {
    const key = `${mime}\0${path}`
    const existing = imageCache.get(key)
    if (existing !== undefined) return existing
    const task = loaders
      .readBytes(path, MAX_HTML_IMAGE_ASSET_BYTES)
      .then(bytes => {
        if (
          bytes.byteLength > MAX_HTML_IMAGE_ASSET_BYTES ||
          totalBytes + bytes.byteLength > MAX_HTML_TOTAL_ASSET_BYTES
        ) {
          return null
        }
        totalBytes += bytes.byteLength
        return `data:${mime};base64,${bytesToBase64(bytes)}`
      })
      .catch(() => null)
    imageCache.set(key, task)
    return task
  }

  for (const link of Array.from(parsed.querySelectorAll('link[rel~="stylesheet"][href]'))) {
    if (assetCount >= MAX_HTML_LOCAL_ASSETS) break
    const resolved = resolveLocalAssetPath(link.getAttribute('href') ?? undefined, baseDir)
    if (resolved === null) continue
    assetCount += 1
    const css = await loadText(resolved)
    if (css === null) continue
    const style = parsed.createElement('style')
    const media = link.getAttribute('media')
    if (media !== null && media.trim() !== '') style.setAttribute('media', media)
    style.textContent = escapeRawTextTag(css, 'style')
    link.replaceWith(style)
    changed = true
  }

  for (const script of Array.from(parsed.querySelectorAll('script[src]'))) {
    if (assetCount >= MAX_HTML_LOCAL_ASSETS) break
    const resolved = resolveLocalAssetPath(script.getAttribute('src') ?? undefined, baseDir)
    if (resolved === null) continue
    assetCount += 1
    const js = await loadText(resolved)
    if (js === null) continue
    script.removeAttribute('src')
    script.removeAttribute('integrity')
    script.textContent = escapeRawTextTag(js, 'script')
    changed = true
  }

  for (const img of Array.from(parsed.querySelectorAll('img[src]'))) {
    if (assetCount >= MAX_HTML_LOCAL_ASSETS) break
    const resolved = resolveLocalAssetPath(img.getAttribute('src') ?? undefined, baseDir)
    if (resolved === null) continue
    const mime = imageMimeForPath(resolved)
    if (mime === undefined) continue
    assetCount += 1
    const dataUrl = await loadImageDataUrl(resolved, mime)
    if (dataUrl === null) continue
    img.setAttribute('src', dataUrl)
    changed = true
  }

  if (!changed) return html
  const doctype = parsed.doctype !== null ? `<!DOCTYPE ${parsed.doctype.name}>\n` : ''
  return `${doctype}${parsed.documentElement.outerHTML}`
}
