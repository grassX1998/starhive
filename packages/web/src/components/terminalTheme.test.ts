import { describe, expect, it } from 'vitest'

import { terminalThemeFor } from './terminalTheme'

describe('终端主题', () => {
  it('浅色档使用白底深字，black 不与背景相同', () => {
    const theme = terminalThemeFor('light')
    expect(theme.background).toBe('#ffffff')
    expect(theme.foreground).toBe('#1f1f24')
    expect(theme.black).not.toBe(theme.background)
    expect(theme).toMatchObject({
      red: '#b3362c',
      green: '#18703f',
      blue: '#1f5fa8',
      white: '#5e5e66',
      brightWhite: '#3a3a40',
    })
  })

  it('深色档使用深底浅字，black 不与背景相同', () => {
    const theme = terminalThemeFor('dark')
    expect(theme.background).toBe('#23201d')
    expect(theme.foreground).toBe('#d6cfc5')
    expect(theme.black).not.toBe(theme.background)
    expect(theme).toMatchObject({
      red: '#e58e83',
      green: '#6bbf8a',
      blue: '#8fb4de',
      white: '#d6cfc5',
      brightWhite: '#ede7de',
    })
  })
})
