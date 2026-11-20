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
    expect(theme.background).toBe('#1b1b1f')
    expect(theme.foreground).toBe('#d9d9de')
    expect(theme.black).not.toBe(theme.background)
    expect(theme).toMatchObject({
      red: '#f28a80',
      green: '#4fbb7e',
      blue: '#8fb7e8',
      white: '#d9d9de',
      brightWhite: '#f4f4f6',
    })
  })
})
