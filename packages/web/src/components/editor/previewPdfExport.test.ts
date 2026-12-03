import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  buildMarkdownPrintHtml,
  collectKatexHeadTags,
  exportMarkdownPreviewToPdf,
  extractPrintableMarkdownHtml,
  HTML_PRINT_ACK_TYPE,
  HTML_PRINT_DONE_TYPE,
  HTML_PRINT_REQUEST_TYPE,
  injectHtmlPrintBridge,
  pdfTitleFromFilename,
  triggerHtmlIframePrint,
} from './previewPdfExport'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  document.querySelectorAll('iframe[data-starhive-print-frame]').forEach(node => node.remove())
})

describe('previewPdfExport 工具', () => {
  it('pdfTitleFromFilename 正确剥离 md/html 扩展名与路径并处理边界输入', () => {
    expect(pdfTitleFromFilename('plan.md')).toBe('plan')
    expect(pdfTitleFromFilename('/home/u/docs/API.Report.MDX')).toBe('API.Report')
    expect(pdfTitleFromFilename('/home/u/demo/prototype.html')).toBe('prototype')
    expect(pdfTitleFromFilename('index.HTM?v=1#top')).toBe('index')
    expect(pdfTitleFromFilename('README.markdown')).toBe('README')
    expect(pdfTitleFromFilename('/home/u/docs/arch.mmd')).toBe('arch')
    expect(pdfTitleFromFilename('topology.mermaid')).toBe('topology')
    expect(pdfTitleFromFilename('.md')).toBe('document')
    expect(pdfTitleFromFilename('   ')).toBe('document')
  })

  it('extractPrintableMarkdownHtml 剥离代码块复制按钮与脚本并保留公式与复选框状态', () => {
    const host = document.createElement('div')
    host.className = 'ed-md-preview'
    host.innerHTML = [
      '<div class="md">',
      '<h1>标题</h1>',
      '<div class="ccode">',
      '<div class="ccode-h"><span class="ccode-lang">ts</span><button class="ccode-copy">复制</button></div>',
      '<pre><code class="hljs"><span class="hljs-keyword">const</span> x = 1</code></pre>',
      '</div>',
      '<div class="ccode cmermaid" data-mermaid-source="flowchart TB&#10;A-->B" data-mermaid-mode="diagram">',
      '<div class="ccode-h cmermaid-h"><span class="ccode-lang">mermaid</span><div class="cmermaid-actions"><button class="ccode-copy">源码</button><button class="ccode-copy">复制</button></div></div>',
      '<div class="cmermaid-body"><div class="cmermaid-canvas scaled" style="zoom: 1.5"><svg><text>Diagram</text></svg></div></div>',
      '</div>',
      '<div class="ccode ccarousel" data-carousel-mode="slides">',
      '<div class="ccode-h ccarousel-h"><span class="ccode-lang">carousel</span><span class="ccarousel-count">1 / 2</span><div class="ccarousel-actions"><button class="ccode-copy">源码</button></div></div>',
      '<div class="ccarousel-body"><div class="ccarousel-slides"><div class="ccarousel-slide active" data-slide-label="1 / 2"><p>Slide 1</p></div><div class="ccarousel-slide" hidden data-slide-label="2 / 2"><p>Slide 2</p></div></div><div class="ccarousel-foot"><button>下一页</button></div></div>',
      '</div>',
      '<ul><li><input type="checkbox" id="c1">已完成</li><li><input type="checkbox" id="c2">未完成</li></ul>',
      '<span class="katex">x^2</span>',
      '<script>alert(1)</script>',
      '</div>',
    ].join('')
    const c1 = host.querySelector<HTMLInputElement>('#c1')!
    c1.checked = true

    const out = extractPrintableMarkdownHtml(host)
    expect(out).toContain('<h1>标题</h1>')
    expect(out).toContain('<span class="hljs-keyword">const</span>')
    expect(out).toContain('<span class="katex">x^2</span>')
    expect(out).toContain('<svg><text>Diagram</text></svg>')
    expect(out).toContain('Slide 1')
    expect(out).toContain('Slide 2')
    expect(out).not.toContain('hidden')
    expect(out).not.toContain('ccarousel-actions')
    expect(out).not.toContain('ccarousel-foot')
    expect(out).not.toContain('cmermaid-actions')
    expect(out).not.toContain('scaled')
    expect(out).not.toContain('zoom:')
    expect(out).toContain('id="c1" checked=""')
    expect(out).not.toContain('ccode-copy')
    expect(out).not.toContain('复制')
    expect(out).not.toContain('<script')
  })

  it('extractPrintableMarkdownHtml 剥离所有 on* 事件属性、srcdoc 与 javascript: 协议属性并保留 data-mermaid-source', () => {
    const host = document.createElement('div')
    host.className = 'ed-md-preview'
    host.innerHTML = [
      '<div class="md">',
      '<div class="cmermaid" data-mermaid-source="flowchart LR&#10;A[javascript:keep]">',
      '<img src="https://example.com/a.png" onerror="alert(1)" onload="alert(2)">',
      '<a href="javascript:alert(3)" onclick="alert(4)">bad link</a>',
      '<a href="  java\tscript:alert(5)">obfuscated</a>',
      '<svg><a xlink:href="javascript:alert(6)"><text>svg</text></a></svg>',
      '<iframe srcdoc="<script>alert(7)</script>"></iframe>',
      '</div>',
      '</div>',
    ].join('')

    const out = extractPrintableMarkdownHtml(host)
    expect(out).not.toMatch(/\bon(?:error|load|click)=/i)
    expect(out).not.toMatch(/href="[^"]*javascript:/i)
    expect(out).not.toContain('srcdoc')
    expect(out).toContain('data-mermaid-source="flowchart LR\nA[javascript:keep]"')
    expect(out).toContain('src="https://example.com/a.png"')
  })

  it('collectKatexHeadTags 仅收集 KaTeX 样式并解析相对字体路径', () => {
    const doc = document.implementation.createHTMLDocument('test')
    const base = doc.createElement('base')
    base.href = 'https://hub.example/app/'
    doc.head.appendChild(base)

    const appLink = doc.createElement('link')
    appLink.rel = 'stylesheet'
    appLink.href = '/assets/index-abc.css'
    doc.head.appendChild(appLink)

    const katexLink = doc.createElement('link')
    katexLink.rel = 'stylesheet'
    katexLink.href = '/assets/katex-123.css'
    doc.head.appendChild(katexLink)

    const katexStyle = doc.createElement('style')
    katexStyle.textContent = '@font-face{font-family:KaTeX_Main;src:url(/fonts/KaTeX_Main.woff2)}.katex{font:1em KaTeX_Main}'
    doc.head.appendChild(katexStyle)

    const otherStyle = doc.createElement('style')
    otherStyle.textContent = 'body { color: red; }'
    doc.head.appendChild(otherStyle)

    const tags = collectKatexHeadTags(doc)
    expect(tags).toContain('katex-123.css')
    expect(tags).toContain('https://hub.example/fonts/KaTeX_Main.woff2')
    expect(tags).not.toContain('index-abc.css')
    expect(tags).not.toContain('color: red')
  })

  it('buildMarkdownPrintHtml 生成包含白底打印样式与安全转义标题的完整 HTML5 文档', () => {
    const html = buildMarkdownPrintHtml({
      title: 'A & <B>',
      contentHtml: '<h1>正文</h1>',
      extraHeadHtml: '<link rel="stylesheet" href="https://example.com/katex.css">',
    })
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true)
    expect(html).toContain('<title>A &amp; &lt;B&gt;</title>')
    expect(html).toContain('@page')
    expect(html).toContain('katex.css')
    expect(html).toContain('<article class="md"><h1>正文</h1></article>')
  })

  it('exportMarkdownPreviewToPdf 写入隔离打印 iframe、设置 PDF 文件名并在 afterprint 后清理恢复', async () => {
    const origTitle = document.title
    document.title = 'Starhive'

    const preview = document.createElement('div')
    preview.className = 'ed-md-preview'
    preview.innerHTML = '<div class="md"><h1>架构方案</h1><p>内容</p></div>'
    document.body.appendChild(preview)

    const createdFrames: HTMLIFrameElement[] = []
    let printMock: ReturnType<typeof vi.fn> | null = null
    const origCreateElement = document.createElement.bind(document)
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName)
      if (tagName.toLowerCase() === 'iframe') {
        createdFrames.push(el as HTMLIFrameElement)
      }
      return el
    })
    const origAppendChild = document.body.appendChild.bind(document.body)
    vi.spyOn(document.body, 'appendChild').mockImplementation(<T extends Node>(node: T): T => {
      const appended = origAppendChild(node)
      const frame = createdFrames[0]
      if (frame !== undefined && (node as Node) === frame && frame.contentWindow !== null) {
        printMock = vi.fn()
        Object.defineProperty(frame.contentWindow, 'print', {
          configurable: true,
          writable: true,
          value: printMock,
        })
      }
      return appended
    })

    try {
      const ok = await exportMarkdownPreviewToPdf(preview, 'design.md')
      expect(ok).toBe(true)
      const createdFrame = createdFrames[0]
      expect(createdFrame).toBeDefined()
      expect(printMock).toHaveBeenCalledTimes(1)
      expect(document.title).toBe('design')
      expect(createdFrame!.contentDocument?.body.innerHTML).toContain('架构方案')

      createdFrame!.contentWindow?.dispatchEvent(new Event('afterprint'))
      expect(document.title).toBe('Starhive')
      expect(createdFrame!.isConnected).toBe(false)
    } finally {
      preview.remove()
      document.title = origTitle
    }
  })

  it('injectHtmlPrintBridge 在各类 HTML 结构下正确注入打印桥脚本且保留原文档', () => {
    const full = '<!DOCTYPE html><html><head><title>T</title></head><body><h1>Hi</h1></body></html>'
    const injectedFull = injectHtmlPrintBridge(full, 'tok-1')
    expect(injectedFull).toContain('data-starhive-print-bridge')
    expect(injectedFull).toContain('"tok-1"')
    expect(injectedFull).toContain('<h1>Hi</h1>')
    expect(injectedFull.startsWith('<!DOCTYPE html>')).toBe(true)

    const noHead = '<html><body><p>Body</p></body></html>'
    const injectedNoHead = injectHtmlPrintBridge(noHead, 'tok-2')
    expect(injectedNoHead).toContain('<head><script data-starhive-print-bridge>')
    expect(injectedNoHead).toContain('<p>Body</p>')

    const fragment = '<div>Frag</div>'
    const injectedFrag = injectHtmlPrintBridge(fragment, 'tok-3')
    expect(injectedFrag).toContain('data-starhive-print-bridge')
    expect(injectedFrag.endsWith('<div>Frag</div>')).toBe(true)
  })

  it('triggerHtmlIframePrint 严格校验消息源与令牌，收到 ack 返回 true 并在 afterprint 恢复标题', async () => {
    const origTitle = document.title
    document.title = 'Starhive'

    const posted: Array<{ message: unknown; targetOrigin: string }> = []
    const fakeWin = {
      postMessage: vi.fn((message: unknown, targetOrigin: string) => {
        posted.push({ message, targetOrigin })
      }),
    } as unknown as Window
    const fakeFrame = { contentWindow: fakeWin } as unknown as HTMLIFrameElement

    try {
      const task = triggerHtmlIframePrint(fakeFrame, 'tok-ok', 'report.html')
      expect(document.title).toBe('report')
      expect(posted).toEqual([
        {
          message: { type: HTML_PRINT_REQUEST_TYPE, token: 'tok-ok', title: 'report' },
          targetOrigin: '*',
        },
      ])

      // 令牌不匹配的消息应被忽略。
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { type: HTML_PRINT_ACK_TYPE, token: 'wrong-token' },
        }),
      )
      // 合法 ack 确认打印已触发。
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { type: HTML_PRINT_ACK_TYPE, token: 'tok-ok' },
        }),
      )
      expect(await task).toBe(true)
      expect(document.title).toBe('report')

      // afterprint 通知到达后恢复宿主标题。
      window.dispatchEvent(
        new MessageEvent('message', {
          source: fakeWin,
          data: { type: HTML_PRINT_DONE_TYPE, token: 'tok-ok' },
        }),
      )
      expect(document.title).toBe('Starhive')
    } finally {
      document.title = origTitle
    }
  })

  it('triggerHtmlIframePrint 在沙箱未响应 ack 时超时返回 false 并恢复宿主标题', async () => {
    vi.useFakeTimers()
    const origTitle = document.title
    document.title = 'Starhive'

    const fakeWin = { postMessage: vi.fn() } as unknown as Window
    const fakeFrame = { contentWindow: fakeWin } as unknown as HTMLIFrameElement

    try {
      const task = triggerHtmlIframePrint(fakeFrame, 'tok-timeout', 'blocked.html')
      expect(document.title).toBe('blocked')
      await vi.advanceTimersByTimeAsync(1_300)
      expect(await task).toBe(false)
      expect(document.title).toBe('Starhive')
    } finally {
      document.title = origTitle
    }
  })
})
