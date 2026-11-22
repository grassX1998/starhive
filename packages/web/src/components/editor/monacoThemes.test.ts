import { describe, expect, it } from 'vitest'

import { STARHIVE_DARK_THEME, STARHIVE_LIGHT_THEME } from './monacoThemes'

const MONACO_HEX = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/

describe('Monaco 主题配色校验', () => {
  for (const [name, theme] of [
    ['starhive-light', STARHIVE_LIGHT_THEME],
    ['starhive-dark', STARHIVE_DARK_THEME],
  ] as const) {
    it(`${name} 的所有 colors 均为合法十六进制色值（避免 Color.fromHex 回落成刺眼纯红 #FF0000）`, () => {
      for (const [key, value] of Object.entries(theme.colors)) {
        expect(value, `${name}.${key}`).toMatch(MONACO_HEX)
      }
    })

    it(`${name} 的 diff 行/字背景均带低透明通道，不遮挡语法高亮`, () => {
      const diffBgKeys = [
        'diffEditor.insertedLineBackground',
        'diffEditor.insertedTextBackground',
        'diffEditor.removedLineBackground',
        'diffEditor.removedTextBackground',
        'diffEditorGutter.insertedLineBackground',
        'diffEditorGutter.removedLineBackground',
      ] as const
      for (const key of diffBgKeys) {
        const hex = theme.colors[key]
        expect(hex, `${name}.${key}`).toMatch(/^#[0-9a-fA-F]{8}$/)
        const alpha = parseInt(hex!.slice(7, 9), 16) / 255
        expect(alpha, `${name}.${key} alpha`).toBeGreaterThan(0.05)
        expect(alpha, `${name}.${key} alpha`).toBeLessThanOrEqual(0.3)
      }
    })
  }
})
