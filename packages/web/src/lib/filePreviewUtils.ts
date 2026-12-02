const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  avif: 'image/avif',
}

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx'])
const HTML_EXTS = new Set(['html', 'htm'])
const MERMAID_EXTS = new Set(['mmd', 'mermaid'])

/** 编辑器内直接预览远程图片的大小上限（16 MiB）。 */
export const MAX_PREVIEW_IMAGE_BYTES = 16 * 1024 * 1024

function extensionOf(path: string): string {
  const clean = path.split(/[?#]/)[0] ?? path
  const name = clean.split('/').pop() ?? ''
  const dot = name.lastIndexOf('.')
  if (dot <= 0 || dot === name.length - 1) return ''
  return name.slice(dot + 1).toLowerCase()
}

export function isMarkdownPath(path: string): boolean {
  return MARKDOWN_EXTS.has(extensionOf(path))
}

export function isHtmlPath(path: string): boolean {
  return HTML_EXTS.has(extensionOf(path))
}

export function isMermaidPath(path: string): boolean {
  return MERMAID_EXTS.has(extensionOf(path))
}

/** 支持在右侧编辑器内切换「预览 / 源码」的文本文档（Markdown、HTML、Mermaid）。 */
export function isPreviewableDocPath(path: string): boolean {
  return isMarkdownPath(path) || isHtmlPath(path) || isMermaidPath(path)
}

export function imageMimeForPath(path: string): string | undefined {
  return IMAGE_MIME_BY_EXT[extensionOf(path)]
}

/** 规范化 POSIX 路径（处理 `.` 与 `..`），供 Markdown 内相对链接/图片解析。 */
export function normalizePosixPath(input: string): string {
  const absolute = input.startsWith('/')
  const parts = input.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length > 0 && stack[stack.length - 1] !== '..') stack.pop()
      else if (!absolute) stack.push('..')
      continue
    }
    stack.push(part)
  }
  return `${absolute ? '/' : ''}${stack.join('/')}` || (absolute ? '/' : '.')
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

export interface ParsedFileLink {
  path: string
  line?: number
}

function parseLineAnchor(hash: string): number | undefined {
  const match = /^#?L(\d+)(?:-L?\d+)?$/i.exec(hash.trim())
  if (match?.[1] === undefined) return undefined
  const line = Number(match[1])
  return Number.isSafeInteger(line) && line > 0 ? line : undefined
}

/**
 * 解析对话或 Markdown 预览里的本地文件链接：
 * - `file:///abs/path.md` / `file://localhost/abs/path.ts#L10-L20`
 * - 若提供 `baseDir`，也解析相对路径（`./a.md`、`../img/demo.png` 等），跳过 `http(s):` / `mailto:` / 纯锚点 `#...`。
 */
export function parseFileLinkHref(
  href: string | undefined,
  baseDir?: string,
): ParsedFileLink | null {
  if (href === undefined) return null
  const trimmed = href.trim()
  if (trimmed === '' || trimmed.startsWith('#')) return null

  const hashIndex = trimmed.indexOf('#')
  const rawWithoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex) : ''
  const line = parseLineAnchor(hash)

  const queryIndex = rawWithoutHash.indexOf('?')
  const withoutQuery = queryIndex >= 0 ? rawWithoutHash.slice(0, queryIndex) : rawWithoutHash

  if (/^file:\/\//i.test(withoutQuery)) {
    let rawPath = withoutQuery.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(rawPath)) rawPath = rawPath.slice('localhost'.length)
    let decoded = safeDecode(rawPath)
    // 处理 `file:///path/to/file.ts:123` 这类末尾行号写法。
    let fallbackLine = line
    const colonLine = /^(.*):(\d+)$/.exec(decoded)
    if (fallbackLine === undefined && colonLine?.[1] !== undefined && colonLine[2] !== undefined) {
      decoded = colonLine[1]
      const parsed = Number(colonLine[2])
      if (Number.isSafeInteger(parsed) && parsed > 0) fallbackLine = parsed
    }
    if (!decoded.startsWith('/')) decoded = `/${decoded}`
    return {
      path: normalizePosixPath(decoded),
      ...(fallbackLine === undefined ? {} : { line: fallbackLine }),
    }
  }

  // 外链协议保持浏览器默认行为。
  if (/^[a-z][a-z0-9+.-]*:/i.test(withoutQuery)) return null

  if (baseDir === undefined) return null
  const decoded = safeDecode(withoutQuery)
  if (decoded === '') return null
  const resolved = decoded.startsWith('/')
    ? normalizePosixPath(decoded)
    : normalizePosixPath(`${baseDir.replace(/\/+$/, '')}/${decoded}`)
  return {
    path: resolved,
    ...(line === undefined ? {} : { line }),
  }
}

/** 解析 Markdown 图片 `src` 为设备绝对路径；`http(s)/data/blob` 外链返回 null。 */
export function resolveLocalImagePath(src: string | undefined, baseDir?: string): string | null {
  if (src === undefined) return null
  const trimmed = src.trim()
  if (trimmed === '') return null
  if (/^(?:https?:|data:|blob:)/i.test(trimmed)) return null
  if (/^file:\/\//i.test(trimmed)) {
    return parseFileLinkHref(trimmed)?.path ?? null
  }
  const clean = safeDecode(trimmed.split(/[?#]/)[0] ?? trimmed)
  if (clean.startsWith('/')) return normalizePosixPath(clean)
  if (baseDir !== undefined) {
    return normalizePosixPath(`${baseDir.replace(/\/+$/, '')}/${clean}`)
  }
  return null
}

/**
 * 解析 HTML 文档里引用的本地相对 / `file://` 资源路径（CSS / JS / 图片等）。
 * 跳过外链协议（`http(s):` / `data:` / `blob:` / `javascript:`）、协议相对地址（`//...`）与纯锚点（`#...`）。
 */
export function resolveLocalAssetPath(raw: string | undefined, baseDir?: string): string | null {
  if (raw === undefined) return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return null
  if (/^file:\/\//i.test(trimmed)) {
    return parseFileLinkHref(trimmed)?.path ?? null
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  const clean = safeDecode(trimmed.split(/[?#]/)[0] ?? trimmed)
  if (clean === '') return null
  if (clean.startsWith('/')) return normalizePosixPath(clean)
  if (baseDir !== undefined) {
    return normalizePosixPath(`${baseDir.replace(/\/+$/, '')}/${clean}`)
  }
  return null
}
