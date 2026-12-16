import type { BotUiBundleFile, BotUiPageBundle } from '@starhive/protocol'

import type { ResolvedScheme } from '../../../state/persistence'
import { themeToCssVars, type StarhiveTheme } from '../../../theme'
import { buildSdkBootstrapScript } from './pageSdkScript'

/** 严格离线沙箱 CSP：禁止一切外联、表单提交与 base 劫持，仅放行内联与 data: 本地模块/资源。 */
export const BOT_PAGE_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';"

export interface CompileBotPageOptions {
  bundle: BotUiPageBundle
  theme: StarhiveTheme
  scheme: ResolvedScheme
  channelToken: string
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

function posixRelative(fromDir: string, targetPath: string): string {
  const fromParts = fromDir.length > 0 ? fromDir.split('/') : []
  const toParts = targetPath.split('/')
  let common = 0
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common += 1
  }
  const ups = fromParts.length - common
  const rest = toParts.slice(common)
  if (ups === 0) return `./${rest.join('/')}`
  return `${'../'.repeat(ups)}${rest.join('/')}`
}

function resolveBundleRelative(baseDir: string, rawRef: string): string | null {
  const clean = rawRef.split(/[?#]/, 1)[0]?.trim() ?? ''
  if (clean.length === 0 || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//')) {
    return null
  }
  const parts = clean.startsWith('/')
    ? clean.slice(1).split('/')
    : [...(baseDir.length > 0 ? baseDir.split('/') : []), ...clean.split('/')]
  const stack: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (stack.length === 0) return null
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return stack.join('/')
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value).replace(/<\//g, '<\\/').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
}

function escapeStyleValue(value: string): string {
  return value.replace(/<\/style/gi, '<\\/style')
}

function buildImportMap(files: readonly BotUiBundleFile[], entryDir: string): Record<string, string> {
  const imports: Record<string, string> = {}
  for (const file of files) {
    if (!/\.(?:m?js)$/i.test(file.path)) continue
    const dataUrl = `data:text/javascript;base64,${fileToBase64(file)}`
    const rel = posixRelative(entryDir, file.path)
    imports[rel] = dataUrl
    imports[`/${file.path}`] = dataUrl
  }
  return imports
}

function rewriteLocalHtmlRefs(html: string, filesByPath: ReadonlyMap<string, BotUiBundleFile>, entryDir: string): string {
  return html.replace(
    /(<(?:link|script|img|source)\b[^>]*?\b(?:href|src)\s*=\s*)(["'])([^"']+)\2/gi,
    (match, prefix: string, quote: string, ref: string) => {
      const resolved = resolveBundleRelative(entryDir, ref)
      if (resolved === null) return match
      const file = filesByPath.get(resolved)
      if (file === undefined) return match
      const mime = file.mimeType || 'application/octet-stream'
      return `${prefix}${quote}data:${mime};base64,${fileToBase64(file)}${quote}`
    },
  )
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
  const { bundle, theme, scheme, channelToken } = options
  const filesByPath = new Map<string, BotUiBundleFile>()
  for (const file of bundle.files) {
    filesByPath.set(file.path, file)
  }

  const entryFile = filesByPath.get(bundle.entry)
  if (entryFile === undefined) {
    throw new Error(`页面入口文件不存在：${bundle.entry}`)
  }

  const entryDir = posixDirname(bundle.entry)
  const imports = buildImportMap(bundle.files, entryDir)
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
    buildSdkBootstrapScript(channelToken, scheme),
  ]
    .filter(Boolean)
    .join('\n')

  const rawHtml = fileToUtf8(entryFile)
  const rewrittenHtml = rewriteLocalHtmlRefs(rawHtml, filesByPath, entryDir)
  const srcDoc = injectIntoDocument(rewrittenHtml, headPrelude, scheme)

  return {
    srcDoc,
    csp: BOT_PAGE_SANDBOX_CSP,
    importMapKeys,
  }
}
