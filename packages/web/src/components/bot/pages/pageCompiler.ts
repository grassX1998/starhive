import type { BotUiBundleFile, BotUiPageBundle } from '@starhive/protocol'

import type { ResolvedScheme } from '../../../state/persistence'
import { themeToCssVars, type StarhiveTheme } from '../../../theme'
import {
  BOT_PAGE_IMPORT_PREFIX,
  resolveBundleRelative,
  rewriteJsModuleSpecifiers,
} from './moduleSpecifierRewriter'
import { buildSdkBootstrapScript } from './pageSdkScript'

/** 严格离线沙箱 CSP：禁止一切外联、表单提交与 base 劫持，仅放行内联与 data: 本地模块/资源。 */
export const BOT_PAGE_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';"

const MAX_CSS_IMPORT_DEPTH = 8

export interface CompileBotPageOptions {
  bundle: BotUiPageBundle
  theme: StarhiveTheme
  scheme: ResolvedScheme
  channelToken: string
  /** 移动端启用沙箱内右滑返回宿主轨道手势桥接（桌面端默认关闭）。 */
  enableSwipeBack?: boolean
}

export interface CompiledBotPage {
  srcDoc: string
  csp: string
  importMapKeys: string[]
}

function encodeBase64Utf8(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  return btoa(binary)
}

function decodeBase64Utf8(base64: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return new TextDecoder().decode(bytes)
}

function fileToBase64(file: BotUiBundleFile): string {
  return file.encoding === 'base64' ? file.content : encodeBase64Utf8(file.content)
}

function fileToUtf8(file: BotUiBundleFile): string {
  return file.encoding === 'utf8' ? file.content : decodeBase64Utf8(file.content)
}

function posixDirname(filePath: string): string {
  const idx = filePath.lastIndexOf('/')
  return idx === -1 ? '' : filePath.slice(0, idx)
}

function sanitizeMimeType(mimeType: string): string {
  const cleaned = mimeType.replace(/\s*;\s*/g, ';').trim()
  return cleaned.length > 0 ? cleaned : 'application/octet-stream'
}

function buildDataUrl(mimeType: string, base64: string): string {
  return `data:${sanitizeMimeType(mimeType)};base64,${base64}`
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

function escapeStyleValue(value: string): string {
  return value.replace(/<\/style/gi, '<\\/style')
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function extractHtmlAttr(attrs: string, name: string): string | null {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i')
  const match = re.exec(attrs)
  if (match === null) return null
  return match[1] ?? match[2] ?? match[3] ?? ''
}

function buildImportMap(
  files: readonly BotUiBundleFile[],
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
): Record<string, string> {
  const imports: Record<string, string> = {}
  for (const file of files) {
    if (/\.(?:m?js)$/i.test(file.path)) {
      const rewritten = rewriteJsModuleSpecifiers(fileToUtf8(file), posixDirname(file.path), filesByPath)
      imports[`${BOT_PAGE_IMPORT_PREFIX}${file.path}`] = buildDataUrl('text/javascript', encodeBase64Utf8(rewritten))
    } else if (/\.json$/i.test(file.path)) {
      imports[`${BOT_PAGE_IMPORT_PREFIX}${file.path}`] = buildDataUrl('application/json', fileToBase64(file))
    }
  }
  return imports
}

function inlineCssContent(
  css: string,
  cssDir: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
  visited: ReadonlySet<string>,
  depth: number,
): string {
  let processed = css
  if (depth < MAX_CSS_IMPORT_DEPTH) {
    processed = processed.replace(
      /@import\s+(?:url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)|"([^"]+)"|'([^']+)')([^;]*);/gi,
      (match, u1?: string, u2?: string, u3?: string, s1?: string, s2?: string, mediaRaw?: string) => {
        const ref = u1 ?? u2 ?? u3 ?? s1 ?? s2 ?? ''
        const resolved = resolveBundleRelative(cssDir, ref)
        if (resolved === null || visited.has(resolved)) return match
        const target = filesByPath.get(resolved)
        if (target === undefined) return match
        const nextVisited = new Set(visited)
        nextVisited.add(resolved)
        const inlined = inlineCssContent(
          fileToUtf8(target),
          posixDirname(resolved),
          filesByPath,
          nextVisited,
          depth + 1,
        )
        const media = (mediaRaw ?? '').trim()
        return media.length > 0 ? `@media ${media} {\n${inlined}\n}` : inlined
      },
    )
  }

  processed = processed.replace(
    /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"\s]+))\s*\)/gi,
    (match, q1?: string, q2?: string, raw?: string) => {
      const ref = (q1 ?? q2 ?? raw ?? '').trim()
      if (ref.length === 0 || ref.startsWith('#')) return match
      const resolved = resolveBundleRelative(cssDir, ref)
      if (resolved === null) return match
      const file = filesByPath.get(resolved)
      if (file === undefined) return match
      return `url("${buildDataUrl(file.mimeType, fileToBase64(file))}")`
    },
  )

  return escapeStyleValue(processed)
}

function inlineLocalStylesheets(
  html: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
  entryDir: string,
): string {
  return html.replace(/<link\b([^>]*?)\/?>/gi, (match, attrs: string) => {
    const rel = extractHtmlAttr(attrs, 'rel')
    if (rel === null || !/\bstylesheet\b/i.test(rel)) return match
    const href = extractHtmlAttr(attrs, 'href')
    if (href === null) return match
    const resolved = resolveBundleRelative(entryDir, href)
    if (resolved === null) return match
    const file = filesByPath.get(resolved)
    if (file === undefined) return match

    const media = extractHtmlAttr(attrs, 'media')?.trim() ?? ''
    const mediaAttr = media.length > 0 ? ` media="${escapeHtmlAttr(media)}"` : ''
    const visited = new Set<string>([resolved])
    const css = inlineCssContent(fileToUtf8(file), posixDirname(resolved), filesByPath, visited, 0)
    return `<style data-source="${escapeHtmlAttr(resolved)}"${mediaAttr}>\n${css}\n</style>`
  })
}

function rewriteModuleScripts(
  html: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
  entryDir: string,
): string {
  return html.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (match, attrs: string, body: string) => {
    const type = extractHtmlAttr(attrs, 'type')?.trim().toLowerCase()
    if (type !== 'module') return match
    const src = extractHtmlAttr(attrs, 'src')
    if (src !== null) {
      const resolved = resolveBundleRelative(entryDir, src)
      if (resolved === null || !/\.(?:m?js)$/i.test(resolved)) return match
      if (!filesByPath.has(resolved)) return match
      return `<script type="module" data-source="${escapeHtmlAttr(resolved)}">import ${JSON.stringify(`${BOT_PAGE_IMPORT_PREFIX}${resolved}`)};</script>`
    }
    const rewrittenBody = rewriteJsModuleSpecifiers(body, entryDir, filesByPath)
    return `<script${attrs}>${rewrittenBody}</script>`
  })
}

function rewriteSrcsetValue(
  rawSrcset: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
  entryDir: string,
): string {
  return rawSrcset
    .split(',')
    .map(part => {
      const trimmed = part.trim()
      if (trimmed.length === 0) return part
      const spaceIdx = trimmed.search(/\s/)
      const urlPart = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)
      const descriptor = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx)
      const resolved = resolveBundleRelative(entryDir, urlPart)
      if (resolved === null) return trimmed
      const file = filesByPath.get(resolved)
      if (file === undefined) return trimmed
      return `${buildDataUrl(file.mimeType, fileToBase64(file))}${descriptor}`
    })
    .join(', ')
}

function rewriteLocalHtmlRefs(
  html: string,
  filesByPath: ReadonlyMap<string, BotUiBundleFile>,
  entryDir: string,
): string {
  let out = html.replace(
    /(<(?:link|script|img|source)\b[^>]*?\b(?:href|src)\s*=\s*)(["'])([^"']+)\2/gi,
    (match, prefix: string, quote: string, ref: string) => {
      const resolved = resolveBundleRelative(entryDir, ref)
      if (resolved === null) return match
      const file = filesByPath.get(resolved)
      if (file === undefined) return match
      return `${prefix}${quote}${buildDataUrl(file.mimeType, fileToBase64(file))}${quote}`
    },
  )

  out = out.replace(
    /(<(?:img|source)\b[^>]*?\bsrcset\s*=\s*)(["'])([^"']+)\2/gi,
    (_match, prefix: string, quote: string, srcset: string) =>
      `${prefix}${quote}${rewriteSrcsetValue(srcset, filesByPath, entryDir)}${quote}`,
  )

  out = out.replace(
    /(<image\b[^>]*?\b(?:xlink:href|href)\s*=\s*)(["'])([^"']+)\2/gi,
    (match, prefix: string, quote: string, ref: string) => {
      const resolved = resolveBundleRelative(entryDir, ref)
      if (resolved === null) return match
      const file = filesByPath.get(resolved)
      if (file === undefined) return match
      return `${prefix}${quote}${buildDataUrl(file.mimeType, fileToBase64(file))}${quote}`
    },
  )

  return out
}

function buildThemeStyleTag(theme: StarhiveTheme, scheme: ResolvedScheme): string {
  const vars = themeToCssVars(theme)
  const decls = Object.entries(vars)
    .map(([key, val]) => `  ${escapeStyleValue(key)}: ${escapeStyleValue(val)};`)
    .join('\n')
  return [
    '<style id="starhive-theme-vars">',
    `:root {\n  color-scheme: ${scheme};\n${decls}\n}`,
    'html, body { background: var(--bg); color: var(--text); }',
    '</style>',
  ].join('\n')
}

function injectIntoDocument(rawHtml: string, headPrelude: string, scheme: ResolvedScheme): string {
  const sanitized = rawHtml.replace(/<base\b[^>]*>/gi, '')
  const hasHtmlTag = /<html\b[^>]*>/i.test(sanitized)
  const hasHeadTag = /<head\b[^>]*>/i.test(sanitized)

  if (hasHeadTag) {
    let result = sanitized.replace(/<head\b[^>]*>/i, match => `${match}\n${headPrelude}`)
    if (hasHtmlTag) {
      result = result.replace(/<html\b([^>]*)>/i, (_match, attrs: string) => {
        const cleaned = attrs.replace(/\s*data-scheme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        return `<html${cleaned} data-scheme="${scheme}">`
      })
    }
    return result
  }

  if (hasHtmlTag) {
    return sanitized.replace(/<html\b([^>]*)>/i, (_match, attrs: string) => {
      const cleaned = attrs.replace(/\s*data-scheme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
      return `<html${cleaned} data-scheme="${scheme}">\n<head>\n${headPrelude}\n</head>`
    })
  }

  return `<!DOCTYPE html>\n<html data-scheme="${scheme}">\n<head>\n${headPrelude}\n</head>\n<body>\n${sanitized}\n</body>\n</html>`
}

/** 将 `BotUiPageBundle` 编译为严格离线沙箱 `srcDoc`。 */
export function compileBotPageBundle(options: CompileBotPageOptions): CompiledBotPage {
  const { bundle, theme, scheme, channelToken, enableSwipeBack = false } = options
  const filesByPath = new Map<string, BotUiBundleFile>()
  for (const file of bundle.files) {
    filesByPath.set(file.path, file)
  }

  const entryFile = filesByPath.get(bundle.entry)
  if (entryFile === undefined) {
    throw new Error(`页面入口文件不存在：${bundle.entry}`)
  }

  const entryDir = posixDirname(bundle.entry)
  const imports = buildImportMap(bundle.files, filesByPath)
  const importMapKeys = Object.keys(imports)
  const importMapTag =
    importMapKeys.length > 0
      ? `<script type="importmap">${escapeScriptJson({ imports })}</script>`
      : ''

  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${BOT_PAGE_SANDBOX_CSP}">`
  const headPrelude = [
    '<meta charset="utf-8">',
    cspMeta,
    buildThemeStyleTag(theme, scheme),
    importMapTag,
    buildSdkBootstrapScript(channelToken, scheme, { enableSwipeBack }),
  ]
    .filter(Boolean)
    .join('\n')

  const rawHtml = fileToUtf8(entryFile)
  const stylesInlined = inlineLocalStylesheets(rawHtml, filesByPath, entryDir)
  const modulesRewritten = rewriteModuleScripts(stylesInlined, filesByPath, entryDir)
  const rewrittenHtml = rewriteLocalHtmlRefs(modulesRewritten, filesByPath, entryDir)
  const srcDoc = injectIntoDocument(rewrittenHtml, headPrelude, scheme)

  return {
    srcDoc,
    csp: BOT_PAGE_SANDBOX_CSP,
    importMapKeys,
  }
}
