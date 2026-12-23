import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getActiveTheme,
  importThemeJson,
  initAppearance,
  removeCustomTheme,
  resetAppearanceForTests,
  setSchemePref,
  setThemeForScheme,
} from '../state/appearance'
import {
  BUILTIN_THEMES,
  CUSTOM_THEMES_KEY,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  STARHIVE_DARK,
  STARHIVE_LIGHT,
  THEME_SELECTION_KEY,
  clampMonacoDiffAlpha,
  exportThemeJson,
  getThemeSelection,
  listThemes,
  themeToCssVars,
  toMonacoHex,
  toMonacoTheme,
  toXtermTheme,
  validateAndNormalizeTheme,
} from './index'

const MONACO_HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const FORBIDDEN_WORDS = ['conngen', 'configrev', 'phase', 'updateid', 'channel']

describe('主题插件引擎（L0）', () => {
  it('全部内置主题均生成合法十六进制 Monaco 配色、安全 diff 透明通道及高对比终端色', () => {
    const diffBgKeys = [
      'diffEditor.insertedLineBackground',
      'diffEditor.insertedTextBackground',
      'diffEditor.removedLineBackground',
      'diffEditor.removedTextBackground',
      'diffEditorGutter.insertedLineBackground',
      'diffEditorGutter.removedLineBackground',
    ] as const

    expect(BUILTIN_THEMES.length).toBe(4)
    for (const theme of BUILTIN_THEMES) {
      const monaco = toMonacoTheme(theme)
      for (const [key, value] of Object.entries(monaco.colors)) {
        expect(value, `${theme.meta.id}.${key}`).toMatch(MONACO_HEX)
      }
      for (const key of diffBgKeys) {
        const hex = monaco.colors[key]
        expect(hex, `${theme.meta.id}.${key}`).toMatch(/^#[0-9a-fA-F]{8}$/)
        const alpha = parseInt(hex!.slice(7, 9), 16) / 255
        expect(alpha).toBeGreaterThan(0.05)
        expect(alpha).toBeLessThanOrEqual(0.3)
      }

      const xterm = toXtermTheme(theme)
      expect(xterm.background).toBeTruthy()
      expect(xterm.foreground).toBeTruthy()
      expect(xterm.black).not.toBe(xterm.background)

      const cssVars = themeToCssVars(theme)
      expect(cssVars['--bg']).toBe(theme.palette.surface.bg)
      expect(cssVars['--hl-keyword']).toBe(theme.palette.syntax.keyword)
      expect(cssVars['--git-modified']).toBe(theme.palette.git.modified)
      expect(cssVars['--scrim']).toBe(theme.palette.surface.scrim)
    }
  })

  it('颜色工具将 rgba/短 hex 规整为 Monaco 合法 hex，并钳制 diff 透明度', () => {
    expect(toMonacoHex('#abc', '#000000')).toBe('#aabbcc')
    expect(toMonacoHex('rgba(45, 164, 78, 0.5)', '#000000')).toBe('#2da44e80')
    expect(toMonacoHex('not-a-color', '#123456')).toBe('#123456')

    const opaqueDiff = clampMonacoDiffAlpha('#2da44eff', '#2da44e1f')
    const alpha = parseInt(opaqueDiff.slice(7, 9), 16) / 255
    expect(alpha).toBeGreaterThan(0.05)
    expect(alpha).toBeLessThanOrEqual(0.3)
  })

  it('validateAndNormalizeTheme 支持部分 JSON 合并继承并拦截非法与注入字段', () => {
    const partial = validateAndNormalizeTheme(
      JSON.stringify({
        schemaVersion: 1,
        meta: { id: 'nord-night', name: 'Nord Night', appearance: 'dark' },
        palette: {
          interaction: { pri: '#88c0d0' },
          surface: { bg: '#2e3440' },
        },
      }),
    )
    expect(partial.ok).toBe(true)
    if (partial.ok) {
      expect(partial.theme.meta.builtin).toBe(false)
      expect(partial.theme.palette.interaction.pri).toBe('#88c0d0')
      expect(partial.theme.palette.surface.bg).toBe('#2e3440')
      // 未指定字段按 appearance 继承 STARHIVE_DARK
      expect(partial.theme.palette.surface.card).toBe(STARHIVE_DARK.palette.surface.card)
      expect(partial.theme.palette.git.modified).toBe(STARHIVE_DARK.palette.git.modified)
    }

    const lightPartial = validateAndNormalizeTheme({
      schemaVersion: 1,
      meta: { id: 'paper-day', name: 'Paper Day', appearance: 'light' },
    })
    expect(lightPartial.ok).toBe(true)
    if (lightPartial.ok) {
      expect(lightPartial.theme.palette.surface.bg).toBe(STARHIVE_LIGHT.palette.surface.bg)
    }

    const rejectedCases = [
      '{not-json',
      { schemaVersion: 2, meta: { id: 'bad', name: 'Bad', appearance: 'dark' } },
      { schemaVersion: 1, meta: { id: 'catppuccin-mocha', name: 'Dup', appearance: 'dark' } },
      {
        schemaVersion: 1,
        meta: { id: 'bad_id!', name: 'Bad Id', appearance: 'light' },
      },
      {
        schemaVersion: 1,
        meta: { id: 'inject-test', name: 'Inject', appearance: 'light' },
        palette: { surface: { bg: 'red; background: url(https://evil.test)' } },
      },
      {
        schemaVersion: 1,
        meta: { id: 'bad-var', name: 'Bad Var', appearance: 'dark' },
        overrides: { cssVars: { bg: '#000' } },
      },
    ]

    for (const candidate of rejectedCases) {
      const res = validateAndNormalizeTheme(candidate)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        const joined = res.errors.join('\n').toLowerCase()
        for (const word of FORBIDDEN_WORDS) {
          expect(joined).not.toContain(word)
        }
      }
    }
  })

  it('支持注册/持久化自定义主题、同步 DOM 变量与删除后自动回落', () => {
    initAppearance()
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_LIGHT_THEME_ID)

    setThemeForScheme('light', 'github-light')
    expect(document.documentElement.dataset.theme).toBe('github-light')
    expect(document.documentElement.style.getPropertyValue('--pri')).toBe('#0969da')

    setSchemePref('dark')
    expect(document.documentElement.dataset.scheme).toBe('dark')
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_DARK_THEME_ID)

    const imported = importThemeJson({
      schemaVersion: 1,
      meta: { id: 'amber-dark', name: '琥珀暗夜', appearance: 'dark' },
      palette: {
        surface: { bg: '#16130f' },
        interaction: { pri: '#f59e0b' },
      },
    })
    expect(imported.ok).toBe(true)
    expect(getActiveTheme().meta.id).toBe('amber-dark')
    expect(document.documentElement.dataset.theme).toBe('amber-dark')
    expect(document.documentElement.style.getPropertyValue('--bg')).toBe('#16130f')

    // 持久化到 localStorage 后模拟重启页面重新初始化应能完整还原
    expect(window.localStorage.getItem(CUSTOM_THEMES_KEY)).toContain('amber-dark')
    expect(window.localStorage.getItem(THEME_SELECTION_KEY)).toContain('github-light')
    resetAppearanceForTests()
    initAppearance()
    expect(listThemes().some(t => t.meta.id === 'amber-dark')).toBe(true)
    expect(getThemeSelection()).toEqual({
      lightThemeId: 'github-light',
      darkThemeId: 'amber-dark',
    })

    // 导出 JSON 去掉 builtin 标记，修改 id 可重新校验导入
    const exported = exportThemeJson('catppuccin-mocha')
    expect(exported).toBeDefined()
    const reparsed = JSON.parse(exported!) as Record<string, unknown> & {
      meta: Record<string, unknown>
    }
    expect(reparsed.meta.builtin).toBeUndefined()
    reparsed.meta.id = 'catppuccin-fork'
    expect(validateAndNormalizeTheme(reparsed).ok).toBe(true)

    // 删除自定义主题自动回落默认深色
    expect(removeCustomTheme('catppuccin-mocha')).toBe(false)
    expect(removeCustomTheme('amber-dark')).toBe(true)
    expect(getThemeSelection().darkThemeId).toBe(DEFAULT_DARK_THEME_ID)
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_DARK_THEME_ID)
  })

  it('默认深色主题对齐 VS Code Dark Modern 层级、对比度达标且旧暖暗灰 ID 自动回落', () => {
    const luminance = (hex: string): number => {
      const channels = [hex.slice(1, 3), hex.slice(3, 5), hex.slice(5, 7)].map(part => {
        const value = parseInt(part, 16) / 255
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!
    }
    const contrast = (a: string, b: string): number => {
      const l1 = luminance(a)
      const l2 = luminance(b)
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)
    }

    const { surface, ink, interaction, border } = STARHIVE_DARK.palette
    expect(surface.bg).toBe('#181818')
    expect(surface.side).toBe('#181818')
    expect(surface.bar).toBe('#181818')
    expect(surface.chatBg).toBe('#1f1f1f')
    expect(surface.panel).toBe('#1f1f1f')
    expect(border.line).toBe('#2b2b2b')
    expect(interaction.pri).toBe('#0078d4')
    expect(contrast(ink.text, surface.chatBg)).toBeGreaterThanOrEqual(9)
    expect(contrast(ink.muted, surface.card)).toBeGreaterThanOrEqual(4.5)
    expect(contrast(ink.faint, surface.chatBg)).toBeGreaterThanOrEqual(4.5)
    expect(luminance(surface.bg)).toBeLessThan(luminance(surface.chatBg))
    expect(luminance(surface.chatBg)).toBeLessThan(luminance(surface.card))

    // 已清理的暖暗灰预设 ID 会安全回落至默认深色主题
    initAppearance()
    setSchemePref('dark')
    setThemeForScheme('dark', 'starhive-warm-amber')
    expect(document.documentElement.dataset.theme).toBe(DEFAULT_DARK_THEME_ID)
    expect(document.documentElement.style.getPropertyValue('--pri')).toBe('#0078d4')
  })

  it('appearance.ts 在初始化、手动切换与跟随系统变更时均自动同步 Android 状态栏明暗', () => {
    const syncStatusBarTheme = vi.fn().mockResolvedValue(undefined)
    let mediaListener: ((event: MediaQueryListEvent) => void) | undefined
    const origMatchMedia = window.matchMedia
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: '(prefers-color-scheme: dark)',
      addEventListener: (_type: string, cb: (event: MediaQueryListEvent) => void) => {
        mediaListener = cb
      },
      removeEventListener: vi.fn(),
    }) as unknown as typeof window.matchMedia
    window.__STARHIVE_ANDROID__ = {
      platform: 'android',
      getBackendInfo: vi.fn(),
      scanQrCode: vi.fn(),
      probeTailnet: vi.fn(),
      openExternal: vi.fn(),
      syncStatusBarTheme,
      checkForUpdates: vi.fn(),
      installUpdate: vi.fn(),
    }

    try {
      resetAppearanceForTests()
      window.localStorage.removeItem('starhive.appearance')
      initAppearance()
      expect(syncStatusBarTheme).toHaveBeenLastCalledWith('light')

      setSchemePref('dark')
      expect(syncStatusBarTheme).toHaveBeenLastCalledWith('dark')

      setSchemePref('system')
      expect(syncStatusBarTheme).toHaveBeenLastCalledWith('light')

      mediaListener?.({ matches: true } as MediaQueryListEvent)
      expect(syncStatusBarTheme).toHaveBeenLastCalledWith('dark')
    } finally {
      window.matchMedia = origMatchMedia
      delete window.__STARHIVE_ANDROID__
      resetAppearanceForTests()
    }
  })
})

afterEach(() => {
  delete window.__STARHIVE_ANDROID__
})
