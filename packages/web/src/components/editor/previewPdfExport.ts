/**
 * Markdown 与 HTML 预览导出 PDF 工具。
 *
 * - Markdown 预览：克隆已渲染的 `.md` DOM（含 highlight.js 语法高亮、KaTeX 公式与已加载的远程图片），
 *   注入白底矢量打印样式表后通过隔离打印 iframe 调用浏览器原生打印/另存为 PDF，保证文字可选、公式与排版清晰；
 * - HTML 预览：保持 `<iframe sandbox>` 严禁 `allow-same-origin` 的隔离边界不变，
 *   通过仅绑定当前实例随机令牌的 `postMessage` 桥触发沙箱内 `window.print()`，保留实时交互状态与页面原样样式。
 */

import { LIGHT_PRINT_MERMAID_THEME, renderMermaidSvg } from '../chat/mermaidRenderer'
import { MARKDOWN_PRINT_CSS } from './previewPdfStyles'

export const HTML_PRINT_REQUEST_TYPE = 'starhive:html-preview:print'
export const HTML_PRINT_ACK_TYPE = 'starhive:html-preview:print-ack'
export const HTML_PRINT_DONE_TYPE = 'starhive:html-preview:afterprint'

const PRINT_RESOURCE_TIMEOUT_MS = 2_500
const HTML_PRINT_ACK_TIMEOUT_MS = 1_200
const CLEANUP_FALLBACK_TIMEOUT_MS = 60_000

const PREVIEW_EXT_RE = /\.(?:md|markdown|mdx|mmd|mermaid|html|htm)$/i

/** 从文件名或路径提取适合作为 PDF 默认文件名的文档标题。 */
export function pdfTitleFromFilename(nameOrPath: string): string {
  const clean = nameOrPath.split(/[?#]/)[0] ?? nameOrPath
  const base = clean.split('/').pop() ?? ''
  const stripped = base.replace(PREVIEW_EXT_RE, '').replace(/[\r\n\t]+/g, ' ').trim()
  return stripped !== '' ? stripped : 'document'
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function escapeStyleText(css: string): string {
  return css.replace(/<\/(style)/gi, '<\\/$1')
}

function resolveCssUrls(css: string, baseHref: string): string {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, quote: string, rawUrl: string) => {
    const trimmed = rawUrl.trim()
    if (
      trimmed === '' ||
      trimmed.startsWith('#') ||
      /^(?:https?:|data:|blob:)/i.test(trimmed)
    ) {
      return full
    }
    try {
      const resolved = new URL(trimmed, baseHref).href
      const q = quote === '' ? '"' : quote
      return `url(${q}${resolved}${q})`
    } catch {
      return full
    }
  })
}

/** 收集宿主文档里已加载的 KaTeX 样式，确保打印 iframe 中的数学公式字体与布局完整。 */
export function collectKatexHeadTags(doc: Document): string {
  const tags: string[] = []
  const seenHrefs = new Set<string>()
  const baseHref = doc.baseURI || (typeof window !== 'undefined' ? window.location.href : '')

  for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))) {
    const href = link.href || link.getAttribute('href') || ''
    if (href === '' || seenHrefs.has(href)) continue
    let isKatex = /katex/i.test(href)
    if (!isKatex) {
      try {
        const rules = link.sheet?.cssRules
        if (rules !== undefined) {
          for (let i = 0; i < Math.min(rules.length, 40); i += 1) {
            if (rules[i]?.cssText.includes('.katex')) {
              isKatex = true
              break
            }
          }
        }
      } catch {
        // 跨域样式表无法读取 cssRules，忽略即可。
      }
    }
    if (!isKatex) continue
    seenHrefs.add(href)
    tags.push(`<link rel="stylesheet" href="${escapeHtml(href)}">`)
  }

  for (const style of Array.from(doc.querySelectorAll<HTMLStyleElement>('style'))) {
    const css = style.textContent ?? ''
    if (!css.includes('.katex') && !css.includes('KaTeX')) continue
    const rewritten = baseHref !== '' ? resolveCssUrls(css, baseHref) : css
    tags.push(`<style>${escapeStyleText(rewritten)}</style>`)
  }

  return tags.join('\n')
}

const JAVASCRIPT_PROTOCOL_RE = /^javascript:/i

function stripDangerousAttributes(root: ParentNode): void {
  for (const el of Array.from(root.querySelectorAll('*'))) {
    for (const attr of Array.from(el.attributes)) {
      const lowerName = attr.name.toLowerCase()
      if (lowerName.startsWith('on') || lowerName === 'srcdoc') {
        el.removeAttribute(attr.name)
        continue
      }
      if (!lowerName.startsWith('data-')) {
        const normalized = attr.value.replace(/[\u0000-\u0020]+/g, '')
        if (JAVASCRIPT_PROTOCOL_RE.test(normalized)) {
          el.removeAttribute(attr.name)
        }
      }
    }
  }
}

/** 克隆 Markdown 预览节点并剥离复制按钮等纯交互控件、事件属性与 javascript: 协议，返回干净的打印 HTML 片段。 */
export function extractPrintableMarkdownHtml(container: HTMLElement): string {
  const source = container.matches('.md') ? container : (container.querySelector<HTMLElement>('.md') ?? container)
  const clone = source.cloneNode(true) as HTMLElement

  for (const el of Array.from(
    clone.querySelectorAll('.ccode-copy, .cmermaid-actions, .ccarousel-actions, .ccarousel-foot, script'),
  )) {
    el.remove()
  }
  for (const slide of Array.from(clone.querySelectorAll<HTMLElement>('.ccarousel-slide'))) {
    slide.removeAttribute('hidden')
  }
  for (const canvas of Array.from(clone.querySelectorAll<HTMLElement>('.cmermaid-canvas'))) {
    canvas.classList.remove('scaled')
    canvas.style.removeProperty('zoom')
  }
  for (const checkbox of Array.from(clone.querySelectorAll<HTMLInputElement>('input[type="checkbox"]'))) {
    if (checkbox.checked) checkbox.setAttribute('checked', '')
    else checkbox.removeAttribute('checked')
  }
  stripDangerousAttributes(clone)

  return clone.innerHTML
}

/** 若当前界面为深色模式，将打印克隆中的 Mermaid SVG 临时重渲染为白底矢量图。 */
async function rerenderMermaidForLightPrint(contentHtml: string): Promise<string> {
  if (typeof document === 'undefined' || document.documentElement.dataset.scheme !== 'dark') {
    return contentHtml
  }
  if (!contentHtml.includes('data-mermaid-source')) return contentHtml
  const wrapper = document.createElement('div')
  wrapper.innerHTML = contentHtml
  const blocks = Array.from(
    wrapper.querySelectorAll<HTMLElement>('.cmermaid[data-mermaid-mode="diagram"][data-mermaid-source]'),
  )
  if (blocks.length === 0) return contentHtml
  await Promise.all(
    blocks.map(async (block, index) => {
      const source = block.dataset.mermaidSource
      const canvas = block.querySelector<HTMLElement>('.cmermaid-canvas')
      if (source === undefined || source.trim() === '' || canvas === null) return
      try {
        const svg = await renderMermaidSvg(
          source,
          LIGHT_PRINT_MERMAID_THEME,
          `starhive-mmd-print-${index}`,
        )
        canvas.innerHTML = svg
      } catch {
        // 重渲染失败时保留现有 SVG，不阻塞导出流程。
      }
    }),
  )
  stripDangerousAttributes(wrapper)
  return wrapper.innerHTML
}

/** 构造 Markdown 导出 PDF 用的独立白底矢量打印文档。 */
export function buildMarkdownPrintHtml(options: {
  title: string
  contentHtml: string
  extraHeadHtml?: string
}): string {
  const extraHead = options.extraHeadHtml?.trim() ?? ''
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${escapeHtml(options.title)}</title>`,
    extraHead,
    `<style>${MARKDOWN_PRINT_CSS}</style>`,
    '</head>',
    '<body>',
    `<article class="md">${options.contentHtml}</article>`,
    '</body>',
    '</html>',
  ]
    .filter(line => line !== '')
    .join('\n')
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    ;(timer as { unref?: () => void }).unref?.()
  }
}

async function waitForDocumentReady(doc: Document, timeoutMs: number): Promise<void> {
  const tasks: Promise<unknown>[] = []

  for (const link of Array.from(doc.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))) {
    if (link.sheet !== null) continue
    tasks.push(
      new Promise<void>(resolve => {
        const done = () => resolve()
        link.addEventListener('load', done, { once: true })
        link.addEventListener('error', done, { once: true })
      }),
    )
  }

  for (const img of Array.from(doc.querySelectorAll<HTMLImageElement>('img'))) {
    if (img.complete) continue
    tasks.push(
      new Promise<void>(resolve => {
        const done = () => resolve()
        img.addEventListener('load', done, { once: true })
        img.addEventListener('error', done, { once: true })
      }),
    )
  }

  if (doc.fonts?.ready !== undefined) {
    tasks.push(doc.fonts.ready.catch(() => undefined))
  }

  if (tasks.length === 0) return

  await Promise.race([
    Promise.all(tasks),
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, timeoutMs)
      unrefTimer(timer)
    }),
  ])
}

/**
 * 将已渲染的 Markdown 预览导出为 PDF（通过隐藏同源打印 iframe 调用浏览器原生打印/另存为 PDF）。
 */
export async function exportMarkdownPreviewToPdf(
  container: HTMLElement,
  filename: string,
): Promise<boolean> {
  if (typeof document === 'undefined' || document.body === null) return false

  const title = pdfTitleFromFilename(filename)
  const rawContentHtml = extractPrintableMarkdownHtml(container)
  const contentHtml = await rerenderMermaidForLightPrint(rawContentHtml)
  const hasMath = container.querySelector('.katex') !== null
  const extraHeadHtml = hasMath ? collectKatexHeadTags(document) : ''
  const html = buildMarkdownPrintHtml({ title, contentHtml, extraHeadHtml })

  const iframe = document.createElement('iframe')
  iframe.setAttribute('aria-hidden', 'true')
  iframe.setAttribute('tabindex', '-1')
  iframe.dataset.starhivePrintFrame = 'markdown'
  iframe.style.position = 'fixed'
  iframe.style.left = '-10000px'
  iframe.style.top = '0'
  iframe.style.width = '900px'
  iframe.style.height = '600px'
  iframe.style.border = '0'
  iframe.style.opacity = '0'
  iframe.style.pointerEvents = 'none'

  document.body.appendChild(iframe)

  const iframeWin = iframe.contentWindow
  const iframeDoc = iframe.contentDocument
  if (iframeWin === null || iframeDoc === null || typeof iframeWin.print !== 'function') {
    iframe.remove()
    return false
  }

  let cleaned = false
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined
  const previousTitle = document.title

  const cleanup = (): void => {
    if (cleaned) return
    cleaned = true
    if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
    if (document.title === title) document.title = previousTitle
    iframe.remove()
  }

  try {
    iframeDoc.open()
    iframeDoc.write(html)
    iframeDoc.close()

    await waitForDocumentReady(iframeDoc, PRINT_RESOURCE_TIMEOUT_MS)

    document.title = title
    iframeWin.addEventListener('afterprint', cleanup, { once: true })
    fallbackTimer = setTimeout(cleanup, CLEANUP_FALLBACK_TIMEOUT_MS)
    unrefTimer(fallbackTimer)

    iframeWin.focus?.()
    iframeWin.print()
    return true
  } catch {
    cleanup()
    return false
  }
}

/** 生成绑定单次 HTML 预览实例的随机桥接令牌。 */
export function createHtmlPrintToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `sthp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 向沙箱化 HTML 预览文档注入最小化的 `postMessage` 打印桥：
 * - 不放开 `allow-same-origin`，仅响应来自 `window.parent` 且令牌匹配的打印请求；
 * - 在用户脚本运行前捕获原生 `window.print`，避免被页面脚本覆盖或因页面异常阻塞。
 */
export function injectHtmlPrintBridge(html: string, token: string): string {
  const tokenJson = JSON.stringify(token)
  const reqJson = JSON.stringify(HTML_PRINT_REQUEST_TYPE)
  const ackJson = JSON.stringify(HTML_PRINT_ACK_TYPE)
  const doneJson = JSON.stringify(HTML_PRINT_DONE_TYPE)
  const bridgeTag =
    `<script data-starhive-print-bridge>` +
    `(function(){` +
    `var p=typeof window.print==="function"?window.print.bind(window):null;` +
    `var tk=${tokenJson};` +
    `window.addEventListener("message",function(e){` +
    `if(e.source!==window.parent||!e.data||e.data.type!==${reqJson}||e.data.token!==tk)return;` +
    `var prev=document.title;` +
    `var next=typeof e.data.title==="string"&&e.data.title!==""?e.data.title:prev;` +
    `var restored=false;` +
    `var finish=function(){` +
    `if(restored)return;restored=true;` +
    `if(document.title===next)document.title=prev;` +
    `try{window.parent.postMessage({type:${doneJson},token:tk},"*");}catch(_){}` +
    `};` +
    `try{window.parent.postMessage({type:${ackJson},token:tk},"*");}catch(_){}` +
    `document.title=next;` +
    `window.addEventListener("afterprint",finish,{once:true});` +
    `try{if(p)p();}finally{setTimeout(finish,500);}` +
    `});` +
    `})();` +
    `<\/script>`

  if (/<head\b[^>]*>/i.test(html)) {
    return html.replace(/<head\b[^>]*>/i, match => `${match}${bridgeTag}`)
  }
  if (/<html\b[^>]*>/i.test(html)) {
    return html.replace(/<html\b[^>]*>/i, match => `${match}<head>${bridgeTag}</head>`)
  }
  if (/<!doctype\b[^>]*>/i.test(html)) {
    return html.replace(/<!doctype\b[^>]*>/i, match => `${match}\n${bridgeTag}`)
  }
  return `${bridgeTag}${html}`
}

/**
 * 通过 `postMessage` 触发沙箱 HTML 预览 iframe 内部 `window.print()`。
 * 返回 `true` 表示沙箱已确认接管打印，`false` 表示超时或无法通信。
 */
export function triggerHtmlIframePrint(
  iframe: HTMLIFrameElement,
  token: string,
  filename: string,
): Promise<boolean> {
  const targetWindow = iframe.contentWindow
  if (targetWindow === null || typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.resolve(false)
  }

  const title = pdfTitleFromFilename(filename)
  const previousTitle = document.title

  return new Promise<boolean>(resolve => {
    let settled = false
    let titleRestored = false
    let acked = false
    let cleanupTimer: ReturnType<typeof setTimeout> | undefined

    const restoreTitle = (): void => {
      if (titleRestored) return
      titleRestored = true
      if (document.title === title) document.title = previousTitle
    }

    const teardown = (): void => {
      if (cleanupTimer !== undefined) clearTimeout(cleanupTimer)
      window.removeEventListener('message', onMessage)
      restoreTitle()
    }

    const onMessage = (event: MessageEvent): void => {
      if (event.source !== targetWindow) return
      const data = event.data as { type?: unknown; token?: unknown } | null | undefined
      if (data === null || data === undefined || data.token !== token) return
      if (data.type === HTML_PRINT_ACK_TYPE) {
        acked = true
        if (!settled) {
          settled = true
          clearTimeout(ackTimer)
          cleanupTimer = setTimeout(teardown, CLEANUP_FALLBACK_TIMEOUT_MS)
          unrefTimer(cleanupTimer)
          resolve(true)
        }
        return
      }
      if (data.type === HTML_PRINT_DONE_TYPE) {
        teardown()
        if (!settled) {
          settled = true
          clearTimeout(ackTimer)
          resolve(true)
        }
      }
    }

    const ackTimer = setTimeout(() => {
      if (acked) return
      teardown()
      if (!settled) {
        settled = true
        resolve(false)
      }
    }, HTML_PRINT_ACK_TIMEOUT_MS)
    unrefTimer(ackTimer)

    window.addEventListener('message', onMessage)
    document.title = title

    try {
      targetWindow.postMessage(
        { type: HTML_PRINT_REQUEST_TYPE, token, title },
        '*',
      )
    } catch {
      clearTimeout(ackTimer)
      teardown()
      if (!settled) {
        settled = true
        resolve(false)
      }
    }
  })
}
