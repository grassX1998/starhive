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

function splitTrailingColonLine(
  input: string,
  existingLine: number | undefined,
): { path: string; line: number | undefined } {
  if (existingLine !== undefined) return { path: input, line: existingLine }
  const colonLine = /^(.*):(\d+)$/.exec(input)
  if (colonLine?.[1] === undefined || colonLine[2] === undefined) {
    return { path: input, line: undefined }
  }
  const parsed = Number(colonLine[2])
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    return { path: input, line: undefined }
  }
  return { path: colonLine[1], line: parsed }
}

function normalizeHomeOrPosixPath(decoded: string, baseDir?: string): string {
  if (decoded === '~') return '~'
  if (decoded.startsWith('~/')) {
    const sub = normalizePosixPath(decoded.slice(2))
    return sub === '.' ? '~' : `~/${sub}`
  }
  if (decoded.startsWith('/')) return normalizePosixPath(decoded)
  if (baseDir !== undefined && baseDir !== '') {
    return normalizePosixPath(`${baseDir.replace(/\/+$/, '')}/${decoded}`)
  }
  return normalizePosixPath(decoded)
}

/**
 * 解析对话或 Markdown 预览里的本地文件链接：
 * - `file:///abs/path.md` / `file://localhost/abs/path.ts#L10-L20`
 * - 绝对路径 `/abs/path.md`、`~/docs/a.md`（不依赖 `baseDir`）
 * - 相对路径 `./a.md`、`../img/demo.png`、`docs/spec.md`（提供 `baseDir` 时拼接规范化，否则保留相对路径交由设备按 home 解析）
 * - 放行外链协议（`http(s):` / `mailto:` / `tel:` 等）、协议相对地址（`//...`）与纯锚点（`#...`）。
 */
export function parseFileLinkHref(
  href: string | undefined,
  baseDir?: string,
): ParsedFileLink | null {
  if (href === undefined) return null
  const trimmed = href.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return null

  const hashIndex = trimmed.indexOf('#')
  const rawWithoutHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed
  const hash = hashIndex >= 0 ? trimmed.slice(hashIndex) : ''
  const line = parseLineAnchor(hash)

  const queryIndex = rawWithoutHash.indexOf('?')
  const withoutQuery = queryIndex >= 0 ? rawWithoutHash.slice(0, queryIndex) : rawWithoutHash

  if (/^file:\/\//i.test(withoutQuery)) {
    let rawPath = withoutQuery.replace(/^file:\/\//i, '')
    if (/^localhost\//i.test(rawPath)) rawPath = rawPath.slice('localhost'.length)
    const split = splitTrailingColonLine(safeDecode(rawPath), line)
    let decoded = split.path
    if (!decoded.startsWith('/')) decoded = `/${decoded}`
    return {
      path: normalizePosixPath(decoded),
      ...(split.line === undefined ? {} : { line: split.line }),
    }
  }

  // 外链协议保持浏览器默认行为。
  if (/^[a-z][a-z0-9+.-]*:/i.test(withoutQuery)) return null

  const split = splitTrailingColonLine(safeDecode(withoutQuery), line)
  if (split.path === '') return null
  const resolved = normalizeHomeOrPosixPath(split.path, baseDir)
  return {
    path: resolved,
    ...(split.line === undefined ? {} : { line: split.line }),
  }
}

/** 解析 Markdown 图片 `src` 为设备本地路径；`http(s)/data/blob` 及协议相对外链返回 null。 */
export function resolveLocalImagePath(src: string | undefined, baseDir?: string): string | null {
  if (src === undefined) return null
  const trimmed = src.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return null
  if (/^file:\/\//i.test(trimmed)) {
    return parseFileLinkHref(trimmed)?.path ?? null
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  const clean = safeDecode(trimmed.split(/[?#]/)[0] ?? trimmed)
  if (clean === '') return null
  return normalizeHomeOrPosixPath(clean, baseDir)
}

/**
 * 安全解析 HTML 文档内引用的同目录（或子目录）相对资源路径（CSS / JS / 图片等）。
 *
 * 安全约束（防任意本地文件读取与外泄）：
 * - 拒绝 `file://` 及任意外链协议（`http(s):` / `data:` / `blob:` / `javascript:`）、协议相对地址（`//...`）、锚点（`#...`）；
 * - 拒绝绝对路径（前导 `/`）、波浪线主目录（`~`）、反斜杠与 NUL 字符；
 * - 强制要求 `baseDir` 非空，且规范化后的目标路径严格落在 `baseDir` 目录边界内（拒绝任何 `../` 越界穿越）。
 */
export function resolveLocalAssetPath(raw: string | undefined, baseDir?: string): string | null {
  if (raw === undefined || baseDir === undefined) return null
  const trimmedBase = baseDir.trim()
  if (trimmedBase === '' || trimmedBase.includes('\0')) return null
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('//')) return null
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) return null
  const clean = safeDecode(trimmed.split(/[?#]/)[0] ?? trimmed)
  if (
    clean === '' ||
    clean.startsWith('/') ||
    clean === '~' ||
    clean.startsWith('~/') ||
    clean.includes('\\') ||
    clean.includes('\0')
  ) {
    return null
  }
  const normBase = normalizePosixPath(trimmedBase)
  if (normBase === '' || !normBase.startsWith('/')) return null
  const prefix = normBase === '/' ? '/' : `${normBase}/`
  const resolved = normalizePosixPath(`${prefix}${clean}`)
  if (resolved === normBase || !resolved.startsWith(prefix)) return null
  return resolved
}
