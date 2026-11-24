import type { ITheme } from '@xterm/xterm'

import type { ResolvedScheme } from '../state/persistence'
import { STARHIVE_DARK, STARHIVE_LIGHT, toXtermTheme, type StarhiveTheme } from '../theme'

/**
 * 终端 ANSI 16 色（DESIGN.md §9.2）：
 * 默认浅色/深色从内置主题派生，保持向后兼容；扩展主题通过 `xtermThemeFor` 动态转换。
 */
export const TERMINAL_THEMES: Record<ResolvedScheme, ITheme> = {
  light: toXtermTheme(STARHIVE_LIGHT),
  dark: toXtermTheme(STARHIVE_DARK),
}

export function terminalThemeFor(scheme: ResolvedScheme): ITheme {
  return TERMINAL_THEMES[scheme]
}

export function xtermThemeFor(theme: StarhiveTheme): ITheme {
  return toXtermTheme(theme)
}
