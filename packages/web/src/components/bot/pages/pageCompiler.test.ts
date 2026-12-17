import type { BotUiPageBundle } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { BUILTIN_THEMES } from '../../../theme'
import { BOT_PAGE_SANDBOX_CSP, compileBotPageBundle } from './pageCompiler'

function makeBundle(overrides?: Partial<BotUiPageBundle>): BotUiPageBundle {
  return {
    page: {
      id: 'metrics',
      title: '监控看板',
      entry: 'pages/metrics/index.html',
      order: 1,
    },
    rev: 'rev-1',
    entry: 'pages/metrics/index.html',
    files: [
      {
        path: 'pages/metrics/index.html',
        mimeType: 'text/html; charset=utf-8',
        encoding: 'utf8',
        content: [
          '<!DOCTYPE html>',
          '<html><head><title>Metrics</title><base href="https://evil.example/"><link rel="stylesheet" media="screen" href="./style.css"></head>',
          '<body><div id="app">你好世界</div><img src="./icon.svg" srcset="./icon.svg 1x"><svg><image href="./icon.svg"/></svg>',
          '<script type="module" src="./app.js"></script>',
          '<script type="module">import { x } from "./helper.mjs"; console.log(x)</script></body></html>',
        ].join(''),
        sizeBytes: 340,
      },
      {
        path: 'pages/metrics/app.js',
        mimeType: 'application/javascript; charset=utf-8',
        encoding: 'utf8',
        content: 'import { x } from "./helper.mjs"; window.__out = x;',
        sizeBytes: 51,
      },
      {
        path: 'pages/metrics/helper.mjs',
        mimeType: 'application/javascript; charset=utf-8',
        encoding: 'utf8',
        content: 'export const x = "中文模块";',
        sizeBytes: 32,
      },
      {
        path: 'pages/metrics/tokens.css',
        mimeType: 'text/css; charset=utf-8',
        encoding: 'utf8',
        content: ':root { --accent: #ff5500; }',
        sizeBytes: 28,
      },
      {
        path: 'pages/metrics/style.css',
        mimeType: 'text/css; charset=utf-8',
        encoding: 'utf8',
        content: '@import "./tokens.css";\nbody { font-size: 14px; background-image: url("./icon.svg"); /* </style> */ }',
        sizeBytes: 100,
      },
      {
        path: 'pages/metrics/icon.svg',
        mimeType: 'image/svg+xml',
        encoding: 'utf8',
        content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>',
        sizeBytes: 45,
      },
    ],
    totalBytes: 596,
    ...overrides,
  }
}

function decodeDataUrlUtf8(dataUrl: string): string {
  return new TextDecoder().decode(
    Uint8Array.from(atob(dataUrl.split(',')[1]!), c => c.charCodeAt(0)),
  )
}

describe('pageCompiler', () => {
  it('生成虚拟 bare specifier Import Map、改写外链与内联 module、内联样式表且清洗全部 data URL 空格', () => {
    const darkTheme = BUILTIN_THEMES.find(t => t.meta.appearance === 'dark') ?? BUILTIN_THEMES[0]!
    const compiled = compileBotPageBundle({
      bundle: makeBundle(),
      theme: darkTheme,
      scheme: 'dark',
      channelToken: 'tok_secret_123',
    })

    expect(compiled.csp).toBe(BOT_PAGE_SANDBOX_CSP)
    expect(compiled.srcDoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${BOT_PAGE_SANDBOX_CSP}">`)
    expect(compiled.srcDoc).toContain('<html data-scheme="dark">')
    expect(compiled.srcDoc).not.toContain('<base ')
    expect(compiled.srcDoc).toContain('id="starhive-theme-vars"')
    expect(compiled.srcDoc).toContain(`--bg: ${darkTheme.palette.surface.bg};`)
    expect(compiled.srcDoc).toContain('const TOKEN = "tok_secret_123"')
    expect(compiled.srcDoc).toContain('DOMContentLoaded')
    expect(compiled.srcDoc).toContain('unhandledrejection')
    expect(compiled.srcDoc).toContain("target.tagName === 'SCRIPT'")

    // Import Map 全部为 bare specifier，绝无相对 key
    expect(compiled.importMapKeys).toEqual([
      '@bot-page/pages/metrics/app.js',
      '@bot-page/pages/metrics/helper.mjs',
    ])
    const importMapMatch = compiled.srcDoc.match(/<script type="importmap">([\s\S]*?)<\/script>/)
    expect(importMapMatch).not.toBeNull()
    const parsedMap = JSON.parse(importMapMatch![1]!) as { imports: Record<string, string> }
    expect(parsedMap.imports['@bot-page/pages/metrics/app.js']).toMatch(/^data:text\/javascript;base64,/)
    expect(decodeDataUrlUtf8(parsedMap.imports['@bot-page/pages/metrics/app.js']!)).toBe(
      'import { x } from "@bot-page/pages/metrics/helper.mjs"; window.__out = x;',
    )
    expect(decodeDataUrlUtf8(parsedMap.imports['@bot-page/pages/metrics/helper.mjs']!)).toBe(
      'export const x = "中文模块";',
    )

    // 外链与内联 module 均已改写
    expect(compiled.srcDoc).toContain(
      '<script type="module" data-source="pages/metrics/app.js">import "@bot-page/pages/metrics/app.js";</script>',
    )
    expect(compiled.srcDoc).toContain('import { x } from "@bot-page/pages/metrics/helper.mjs"; console.log(x)')

    // 本地样式表已展开 @import、重写 url()、转义 </style 并保留 media
    expect(compiled.srcDoc).not.toContain('<link rel="stylesheet"')
    expect(compiled.srcDoc).toContain('<style data-source="pages/metrics/style.css" media="screen">')
    expect(compiled.srcDoc).toContain('--accent: #ff5500;')
    expect(compiled.srcDoc).toContain('url("data:image/svg+xml;base64,')
    expect(compiled.srcDoc).toContain('<\\/style>')

    // srcset 与 SVG <image> 已改写，且全部 data: URL 不含 MIME 空格
    expect(compiled.srcDoc).toContain('srcset="data:image/svg+xml;base64,')
    expect(compiled.srcDoc).toContain('<image href="data:image/svg+xml;base64,')
    expect(compiled.srcDoc).not.toMatch(/data:[^"' )]+;\s+charset=/)
  })

  it('无 html/head 包装的片段自动补齐文档壳与 data-scheme', () => {
    const lightTheme = BUILTIN_THEMES.find(t => t.meta.appearance === 'light') ?? BUILTIN_THEMES[0]!
    const compiled = compileBotPageBundle({
      bundle: makeBundle({
        entry: 'index.html',
        page: { id: 'mini', title: 'Mini', entry: 'index.html', order: 0 },
        files: [
          {
            path: 'index.html',
            mimeType: 'text/html',
            encoding: 'utf8',
            content: '<main>bare fragment</main>',
            sizeBytes: 26,
          },
        ],
      }),
      theme: lightTheme,
      scheme: 'light',
      channelToken: 'tok_mini',
    })

    expect(compiled.srcDoc).toContain('<!DOCTYPE html>')
    expect(compiled.srcDoc).toContain('<html data-scheme="light">')
    expect(compiled.srcDoc).toContain('<main>bare fragment</main>')
    expect(compiled.importMapKeys).toEqual([])
  })

  it('缺少入口文件时抛出明确错误', () => {
    const theme = BUILTIN_THEMES[0]!
    expect(() =>
      compileBotPageBundle({
        bundle: makeBundle({ files: [] }),
        theme,
        scheme: 'light',
        channelToken: 'tok_err',
      }),
    ).toThrow(/页面入口文件不存在/)
  })
})
