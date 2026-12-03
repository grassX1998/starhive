import type { Mermaid, MermaidConfig } from 'mermaid'

import type { StarhiveTheme } from '../../theme'

const MERMAID_FONT_FAMILY =
  "-apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', sans-serif"

const MAX_CACHE_ENTRIES = 80
const COLOR_RE = /^(?:#[0-9a-f]{3,8}|rgb\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*\))$/i
const MERMAID_TMP_ID_PREFIX = 'starhive-mmd-tmp-'
const MERMAID_INST_ID_PREFIX = 'starhive-mmd-inst-'
const DEFAULT_RENDER_TIMEOUT_MS = 15_000
const MAX_MERMAID_TEXT_SIZE = 50_000
const MAX_MERMAID_EDGES = 500
const MERMAID_SECURE_KEYS = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'maxEdges',
  'themeCSS',
  'themeVariables',
  'flowchart',
  'htmlLabels',
]
const NESTED_AT_RULES = new Set(['@media', '@supports', '@layer', '@container'])

export interface MermaidThemeSpec {
  key: string
  darkMode: boolean
  variables: Record<string, string | boolean>
}

interface CachedRender {
  renderId: string
  svg: string
}

let mermaidPromise: Promise<Mermaid> | null = null
let renderQueue: Promise<void> = Promise.resolve()
let renderSeq = 0
let renderTimeoutMs = DEFAULT_RENDER_TIMEOUT_MS
const svgCache = new Map<string, CachedRender>()

function safeColor(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback
  const trimmed = value.trim()
  return COLOR_RE.test(trimmed) ? trimmed : fallback
}

/** 浅色打印 / 独立渲染使用的稳定白底 Mermaid 主题变量。 */
export const LIGHT_PRINT_MERMAID_THEME: MermaidThemeSpec = {
  key: 'light-print',
  darkMode: false,
  variables: {
    darkMode: false,
    fontFamily: MERMAID_FONT_FAMILY,
    fontSize: '13px',
    background: '#ffffff',
    primaryColor: '#f5f6f8',
    primaryTextColor: '#1f1f24',
    primaryBorderColor: '#c9ccd4',
    secondaryColor: '#eef0f4',
    secondaryTextColor: '#1f1f24',
    secondaryBorderColor: '#d0d3dc',
    tertiaryColor: '#f8f9fb',
    tertiaryTextColor: '#1f1f24',
    tertiaryBorderColor: '#d6d9e0',
    lineColor: '#5c606d',
    textColor: '#1f1f24',
    mainBkg: '#ffffff',
    nodeBkg: '#ffffff',
    nodeBorder: '#c5c8d2',
    clusterBkg: '#f7f8fa',
    clusterBorder: '#cfd2dc',
    defaultLinkColor: '#5c606d',
    edgeLabelBackground: '#ffffff',
    titleColor: '#111116',
    actorBkg: '#f5f6f8',
    actorBorder: '#c5c8d2',
    actorTextColor: '#1f1f24',
    actorLineColor: '#9095a3',
    signalColor: '#5c606d',
    signalTextColor: '#1f1f24',
    labelBoxBkgColor: '#f5f6f8',
    labelBoxBorderColor: '#c5c8d2',
    labelTextColor: '#1f1f24',
    loopTextColor: '#1f1f24',
    noteBkgColor: '#fbf4e8',
    noteBorderColor: '#e6cf9f',
    noteTextColor: '#5d3d0c',
    activationBkgColor: '#eceff5',
    activationBorderColor: '#9aa0b0',
    attributeBackgroundColorOdd: '#ffffff',
    attributeBackgroundColorEven: '#f7f8fa',
  },
}

/** 将当前生效的 Starhive 主题映射为高对比度 Mermaid 渲染主题。 */
export function buildMermaidThemeSpec(theme: StarhiveTheme): MermaidThemeSpec {
  const dark = theme.meta.appearance === 'dark'
  const { surface, ink, border, semantic } = theme.palette
  const bg = safeColor(surface.card, dark ? '#26262c' : '#ffffff')
  const nodeBg = safeColor(dark ? surface.panel : surface.card, dark ? '#2a2a32' : '#ffffff')
  const primaryBg = safeColor(dark ? surface.bar : surface.sub, dark ? '#2d2d36' : '#f5f6f8')
  const secondaryBg = safeColor(dark ? surface.side : surface.bar, dark ? '#222229' : '#eef0f4')
  const tertiaryBg = safeColor(dark ? surface.bg : surface.side, dark ? '#1d1d23' : '#f1f2f5')
  const text = safeColor(ink.text, dark ? '#e6e6ea' : '#1f1f24')
  const line = safeColor(ink.muted, dark ? '#9a9aa4' : '#5e5e66')
  const borderStrong = safeColor(border.lineStrong, dark ? '#454552' : '#c9ccd4')
  const borderSoft = safeColor(border.line, dark ? '#363640' : '#d8dbe2')
  const noteBg = safeColor(semantic.warnBg, dark ? '#3a301e' : '#fbf4e8')
  const noteBd = safeColor(semantic.warnBd, dark ? '#6b5428' : '#e6cf9f')
  const noteTx = safeColor(semantic.warnTx, dark ? '#f0dbb4' : '#5d3d0c')
  const accent = safeColor(semantic.run, dark ? '#60a5fa' : '#2563eb')

  const variables: Record<string, string | boolean> = {
    darkMode: dark,
    fontFamily: MERMAID_FONT_FAMILY,
    fontSize: '13px',
    background: bg,
    primaryColor: primaryBg,
    primaryTextColor: text,
    primaryBorderColor: borderStrong,
    secondaryColor: secondaryBg,
    secondaryTextColor: text,
    secondaryBorderColor: borderSoft,
    tertiaryColor: tertiaryBg,
    tertiaryTextColor: text,
    tertiaryBorderColor: borderStrong,
    lineColor: line,
    textColor: text,
    mainBkg: nodeBg,
    nodeBkg: nodeBg,
    nodeBorder: borderStrong,
    clusterBkg: dark ? secondaryBg : primaryBg,
    clusterBorder: borderStrong,
    defaultLinkColor: line,
    edgeLabelBackground: bg,
    titleColor: text,
    actorBkg: primaryBg,
    actorBorder: borderStrong,
    actorTextColor: text,
    actorLineColor: line,
    signalColor: line,
    signalTextColor: text,
    labelBoxBkgColor: primaryBg,
    labelBoxBorderColor: borderStrong,
    labelTextColor: text,
    loopTextColor: text,
    noteBkgColor: noteBg,
    noteBorderColor: noteBd,
    noteTextColor: noteTx,
    activationBkgColor: secondaryBg,
    activationBorderColor: accent,
    attributeBackgroundColorOdd: nodeBg,
    attributeBackgroundColorEven: primaryBg,
  }

  return {
    key: `${theme.meta.id}:${theme.meta.appearance}:${bg}:${text}:${primaryBg}:${borderStrong}`,
    darkMode: dark,
    variables,
  }
}

function cacheKeyOf(source: string, theme: MermaidThemeSpec): string {
  return `${theme.key}\0${source}`
}

function setCached(key: string, entry: CachedRender): void {
  if (svgCache.has(key)) {
    svgCache.delete(key)
  } else if (svgCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = svgCache.keys().next().value
    if (oldest !== undefined) svgCache.delete(oldest)
  }
  svgCache.set(key, entry)
}

/** 为单次展示实例派生唯一 SVG ID，避免同页重复图表互相污染 marker/style 选择器。 */
function instantiateSvg(entry: CachedRender, instanceId: string): string {
  if (entry.renderId === instanceId) return entry.svg
  return entry.svg.split(entry.renderId).join(instanceId)
}

/** 同步读取已缓存的 Mermaid SVG（用于零闪烁重渲染）。 */
export function getCachedMermaidSvg(
  source: string,
  theme: MermaidThemeSpec,
  instanceId: string,
): string | null {
  const cached = svgCache.get(cacheKeyOf(source, theme))
  if (cached === undefined) return null
  return instantiateSvg(cached, instanceId)
}

async function loadMermaid(): Promise<Mermaid> {
  mermaidPromise ??= import('mermaid').then(mod => mod.default)
  try {
    return await mermaidPromise
  } catch (error) {
    mermaidPromise = null
    throw error
  }
}

function createMermaidConfig(theme: MermaidThemeSpec): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    secure: [...MERMAID_SECURE_KEYS],
    maxTextSize: MAX_MERMAID_TEXT_SIZE,
    maxEdges: MAX_MERMAID_EDGES,
    suppressErrorRendering: true,
    theme: 'base',
    themeVariables: theme.variables,
    fontFamily: MERMAID_FONT_FAMILY,
    flowchart: {
      useMaxWidth: false,
      htmlLabels: true,
      curve: 'basis',
    },
    sequence: {
      useMaxWidth: false,
    },
    gantt: {
      useMaxWidth: false,
    },
    state: {
      useMaxWidth: false,
    },
    er: {
      useMaxWidth: false,
    },
    class: {
      useMaxWidth: false,
    },
  }
}

function splitTopLevelSelectors(prelude: string): string[] {
  const parts: string[] = []
  let depthParen = 0
  let depthBracket = 0
  let quote: '"' | "'" | null = null
  let start = 0
  for (let i = 0; i < prelude.length; i += 1) {
    const ch = prelude[i]
    if (quote !== null) {
      if (ch === '\\') {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '(') {
      depthParen += 1
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1)
    } else if (ch === '[') {
      depthBracket += 1
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1)
    } else if (ch === ',' && depthParen === 0 && depthBracket === 0) {
      parts.push(prelude.slice(start, i))
      start = i + 1
    }
  }
  parts.push(prelude.slice(start))
  return parts
}

function isAlreadyScopedSelector(selector: string, scopePrefix: string): boolean {
  if (selector === scopePrefix) return true
  if (!selector.startsWith(scopePrefix)) return false
  const next = selector[scopePrefix.length]
  return next !== undefined && !/[a-zA-Z0-9_-]/.test(next)
}

function scopeSelectorList(prelude: string, scopeId: string): string {
  const scopePrefix = `#${scopeId}`
  return splitTopLevelSelectors(prelude)
    .map(raw => raw.trim())
    .filter(sel => sel.length > 0)
    .map(sel => {
      if (isAlreadyScopedSelector(sel, scopePrefix)) return sel
      if (/^(?::root|html|body)$/i.test(sel)) return scopePrefix
      return `${scopePrefix} ${sel}`
    })
    .join(', ')
}

function findMatchingBrace(css: string, openIndex: number): number {
  let depth = 0
  let quote: '"' | "'" | null = null
  for (let i = openIndex; i < css.length; i += 1) {
    const ch = css[i]
    if (quote !== null) {
      if (ch === '\\') {
        i += 1
      } else if (ch === quote) {
        quote = null
      }
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function scopeCssBlocks(css: string, scopeId: string): string {
  let out = ''
  let i = 0
  while (i < css.length) {
    while (i < css.length && /\s/.test(css[i]!)) {
      out += css[i]
      i += 1
    }
    if (i >= css.length) break

    let quote: '"' | "'" | null = null
    let openIdx = -1
    let semiIdx = -1
    for (let j = i; j < css.length; j += 1) {
      const ch = css[j]
      if (quote !== null) {
        if (ch === '\\') {
          j += 1
        } else if (ch === quote) {
          quote = null
        }
        continue
      }
      if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '{') {
        openIdx = j
        break
      } else if (ch === ';') {
        semiIdx = j
        break
      }
    }

    if (semiIdx >= 0) {
      // Top-level statement without block (e.g. stray @charset / @namespace); drop @import defensively
      const stmt = css.slice(i, semiIdx + 1)
      if (!/^\s*@import\b/i.test(stmt)) out += stmt
      i = semiIdx + 1
      continue
    }
    if (openIdx < 0) {
      break
    }
    const closeIdx = findMatchingBrace(css, openIdx)
    if (closeIdx < 0) {
      break
    }

    const prelude = css.slice(i, openIdx).trim()
    const body = css.slice(openIdx + 1, closeIdx)
    if (prelude.startsWith('@')) {
      const atName = prelude.split(/[\s(]/, 1)[0]?.toLowerCase() ?? ''
      if (atName === '@import') {
        // Strip @import
      } else if (NESTED_AT_RULES.has(atName)) {
        out += `${prelude}{${scopeCssBlocks(body, scopeId)}}`
      } else {
        out += `${prelude}{${body}}`
      }
    } else {
      const scoped = scopeSelectorList(prelude, scopeId)
      if (scoped.length > 0) {
        out += `${scoped}{${body}}`
      }
    }
    i = closeIdx + 1
  }
  return out
}

/**
 * 二次防御净化 Mermaid 输出的 SVG `<style>`：
 * 1. 剥离注释、`@import` 与外部 `url(http(s)://...)` / `url(//...)` 请求；
 * 2. 将所有未加作用域的 CSS 选择器严格约束到 `#${renderId}` 下，防止样式泄露污染宿主 UI。
 */
export function sanitizeMermaidSvg(svg: string, renderId: string): string {
  return svg.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gi, (_full, attrs: string, rawCss: string) => {
    const noComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
    const noImports = noComments.replace(/@import\b[^;{}]*(?:;|$)/gi, '')
    const noExternalUrls = noImports.replace(
      /url\(\s*(?:(['"])\s*(?:https?:|\/\/)[^'"]*\1|(?:https?:|\/\/)[^)\s]*)\s*\)/gi,
      'none',
    )
    const scopedCss = scopeCssBlocks(noExternalUrls, renderId)
    return `<style${attrs}>${scopedCss}</style>`
  })
}

function formatMermaidError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '语法解析失败'
  const firstLine = raw
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0)
  if (firstLine === undefined) return '语法解析失败'
  return firstLine.length > 160 ? `${firstLine.slice(0, 159)}…` : firstLine
}

function cleanupOrphanMermaidNodes(renderId: string): void {
  if (typeof document === 'undefined') return
  if (!renderId.startsWith(MERMAID_TMP_ID_PREFIX)) return
  document.getElementById(renderId)?.remove()
  document.getElementById(`d${renderId}`)?.remove()
}

async function renderWithTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      task,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`图表渲染超时（超过 ${Math.max(1, Math.round(timeoutMs / 1000))} 秒）`))
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 按需加载 Mermaid 并串行渲染为安全清洗后的 SVG。
 * - 使用全局串行队列保证 `initialize` 与 `render` 原子配对，多图并发时不互相覆盖主题；
 * - 渲染在隔离的隐藏容器内完成，具备超时保护与二次 `<style>` 净化，结束后仅清理临时前缀孤儿节点。
 */
export async function renderMermaidSvg(
  source: string,
  theme: MermaidThemeSpec,
  instanceId?: string,
): Promise<string> {
  const trimmed = source.trim()
  if (trimmed === '') {
    throw new Error('图表内容为空')
  }
  const targetId = instanceId ?? `${MERMAID_INST_ID_PREFIX}${++renderSeq}`
  const key = cacheKeyOf(source, theme)
  const cached = svgCache.get(key)
  if (cached !== undefined) {
    return instantiateSvg(cached, targetId)
  }

  let resolveTask!: (svg: string) => void
  let rejectTask!: (reason: unknown) => void
  const taskPromise = new Promise<string>((resolve, reject) => {
    resolveTask = resolve
    rejectTask = reject
  })

  renderQueue = renderQueue.then(async () => {
    const again = svgCache.get(key)
    if (again !== undefined) {
      resolveTask(instantiateSvg(again, targetId))
      return
    }
    const renderId = `${MERMAID_TMP_ID_PREFIX}${++renderSeq}`
    let scratch: HTMLDivElement | null = null
    try {
      const mermaid = await loadMermaid()
      mermaid.initialize(createMermaidConfig(theme))
      if (typeof document !== 'undefined' && document.body !== null) {
        scratch = document.createElement('div')
        scratch.setAttribute('aria-hidden', 'true')
        scratch.style.position = 'fixed'
        scratch.style.left = '-10000px'
        scratch.style.top = '0'
        scratch.style.width = '1280px'
        scratch.style.visibility = 'hidden'
        scratch.style.pointerEvents = 'none'
        document.body.appendChild(scratch)
      }
      const renderTask =
        scratch !== null
          ? mermaid.render(renderId, trimmed, scratch)
          : mermaid.render(renderId, trimmed)
      const result = await renderWithTimeout(renderTask, renderTimeoutMs)
      const sanitizedSvg = sanitizeMermaidSvg(result.svg, renderId)
      const entry: CachedRender = { renderId, svg: sanitizedSvg }
      setCached(key, entry)
      resolveTask(instantiateSvg(entry, targetId))
    } catch (error) {
      rejectTask(new Error(formatMermaidError(error)))
    } finally {
      scratch?.remove()
      cleanupOrphanMermaidNodes(renderId)
    }
  })

  return taskPromise
}

/** 仅用于测试覆盖单次渲染超时时长。 */
export function setMermaidRenderTimeoutForTests(ms: number): void {
  renderTimeoutMs = ms
}

/** 仅用于测试重置缓存与加载状态。 */
export function resetMermaidRendererForTests(): void {
  svgCache.clear()
  mermaidPromise = null
  renderQueue = Promise.resolve()
  renderSeq = 0
  renderTimeoutMs = DEFAULT_RENDER_TIMEOUT_MS
}
