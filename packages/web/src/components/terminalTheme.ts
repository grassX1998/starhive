import type { ITheme } from '@xterm/xterm'

import type { ResolvedScheme } from '../state/persistence'

/**
 * 终端 ANSI 16 色（DESIGN.md §9.2）。
 * 浅色档把 white(7) 映射中灰、brightWhite(15) 映射深灰，保证「白字」在白底可读；
 * black 两档都不等于背景色。
 */
export const TERMINAL_THEMES: Record<ResolvedScheme, ITheme> = {
  light: {
    background: '#ffffff',
    foreground: '#1f1f24',
    cursor: '#3a3a40',
    cursorAccent: '#ffffff',
    selectionBackground: '#d8dbe6',
    black: '#1f1f24',
    red: '#b3362c',
    green: '#18703f',
    yellow: '#8a5a00',
    blue: '#1f5fa8',
    magenta: '#8e2f8e',
    cyan: '#0b6a78',
    white: '#5e5e66',
    brightBlack: '#74747c',
    brightRed: '#c0392b',
    brightGreen: '#1d7f48',
    brightYellow: '#9a6412',
    brightBlue: '#2b6cc4',
    brightMagenta: '#a23ca2',
    brightCyan: '#0e7c8a',
    brightWhite: '#3a3a40',
  },
  dark: {
    background: '#1b1b1f',
    foreground: '#d9d9de',
    cursor: '#d9d9de',
    cursorAccent: '#1b1b1f',
    selectionBackground: 'rgba(255, 255, 255, 0.18)',
    black: '#45454e',
    red: '#f28a80',
    green: '#4fbb7e',
    yellow: '#e3ad5c',
    blue: '#8fb7e8',
    magenta: '#d48fe0',
    cyan: '#6cc8d4',
    white: '#d9d9de',
    brightBlack: '#8c8c98',
    brightRed: '#ff9f96',
    brightGreen: '#6fd69a',
    brightYellow: '#f2c47a',
    brightBlue: '#a9c9ef',
    brightMagenta: '#e2a8ee',
    brightCyan: '#8adbe5',
    brightWhite: '#f4f4f6',
  },
}

export function terminalThemeFor(scheme: ResolvedScheme): ITheme {
  return TERMINAL_THEMES[scheme]
}
