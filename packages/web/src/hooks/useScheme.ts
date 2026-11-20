import { useSyncExternalStore } from 'react'

import {
  getResolvedScheme,
  getSchemePref,
  subscribeScheme,
} from '../state/appearance'
import type { ResolvedScheme, SchemePref } from '../state/persistence'

/** 当前实际生效的外观（浅色 / 深色）。 */
export function useResolvedScheme(): ResolvedScheme {
  return useSyncExternalStore(subscribeScheme, getResolvedScheme)
}

/** 用户选择的外观偏好（含「跟随系统」）。 */
export function useSchemePref(): SchemePref {
  return useSyncExternalStore(subscribeScheme, getSchemePref)
}
