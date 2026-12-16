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
        mimeType: 'text/html',
        encoding: 'utf8',
        content: [
          '<!DOCTYPE html>',
          '<html><head><title>Metrics</title><base href="https://evil.example/"><link rel="stylesheet" href="./style.css"></head>',
          '<body><div id="app">你好世界</div><script type="module">import { x } from "./helper.mjs"; console.log(x)</script></body></html>',
        ].join(''),
        sizeBytes: 220,
      },
      {
        path: 'pages/metrics/helper.mjs',
        mimeType: 'text/javascript',
        encoding: 'utf8',
        content: 'export const x = "中文模块";',
        sizeBytes: 32,
      },
      {
        path: 'pages/metrics/style.css',
        mimeType: 'text/css',
        encoding: 'utf8',
        content: 'body { font-size: 14px; }',
        sizeBytes: 25,
      },
    ],
    totalBytes: 277,
    ...overrides,
  }
}

describe('pageCompiler', () => {
  it('注入严格离线 CSP、主题 CSS 变量、data-scheme、importmap 与令牌化 SDK 胶水脚本', () => {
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

    expect(compiled.importMapKeys).toEqual(['./helper.mjs', '/pages/metrics/helper.mjs'])
    const importMapMatch = compiled.srcDoc.match(/<script type="importmap">([\s\S]*?)<\/script>/)
    expect(importMapMatch).not.toBeNull()
    const parsedMap = JSON.parse(importMapMatch![1]!) as { imports: Record<string, string> }
    expect(parsedMap.imports['./helper.mjs']).toMatch(/^data:text\/javascript;base64,/)
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(parsedMap.imports['./helper.mjs']!.split(',')[1]!), c => c.charCodeAt(0)),
    )
    expect(decoded).toBe('export const x = "中文模块";')
    expect(compiled.srcDoc).toContain('href="data:text/css;base64,')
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
