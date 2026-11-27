import { useSyncExternalStore } from 'react'

import {
  getActiveTheme,
  getActiveThemeSelection,
  getAvailableThemes,
  getIconTheme,
  getResolvedScheme,
  getSchemePref,
  subscribeScheme,
} from '../state/appearance'
import type { IconThemeId, ResolvedScheme, SchemePref } from '../state/persistence'
import type { StarhiveTheme, ThemeSelection } from '../theme'

/** 当前实际生效的外观（浅色 / 深色）。 */
export function useResolvedScheme(): ResolvedScheme {
  return useSyncExternalStore(subscribeScheme, getResolvedScheme)
}

/** 用户选择的外观偏好（含「跟随系统」）。 */
export function useSchemePref(): SchemePref {
  return useSyncExternalStore(subscribeScheme, getSchemePref)
}

/** 当前实际生效的图标主题（精密星盘 / 星曜微光）。 */
export function useIconTheme(): IconThemeId {
  return useSyncExternalStore(subscribeScheme, getIconTheme)
}

/** 当前实际生效的完整主题对象。 */
export function useActiveTheme(): StarhiveTheme {
  return useSyncExternalStore(subscribeScheme, getActiveTheme)
}

/** 浅色与深色档各自选中的主题 ID。 */
export function useThemeSelection(): ThemeSelection {
  return useSyncExternalStore(subscribeScheme, getActiveThemeSelection)
}

/** 已注册的全部主题（内置 + 自定义）。 */
export function useThemeList(): readonly StarhiveTheme[] {
  return useSyncExternalStore(subscribeScheme, getAvailableThemes)
}
