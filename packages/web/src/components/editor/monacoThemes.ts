import {
  STARHIVE_DARK,
  STARHIVE_LIGHT,
  toMonacoTheme,
  type StarhiveMonacoTheme,
} from '../../theme'

export type { StarhiveMonacoTheme }

/**
 * 内置默认浅色/深色 Monaco 主题由统一主题定义派生，保证与页面配色及终端严格同步。
 */
export const STARHIVE_LIGHT_THEME: StarhiveMonacoTheme = toMonacoTheme(STARHIVE_LIGHT)

export const STARHIVE_DARK_THEME: StarhiveMonacoTheme = toMonacoTheme(STARHIVE_DARK)
