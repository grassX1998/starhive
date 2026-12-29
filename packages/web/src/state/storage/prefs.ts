import type { IconThemeId } from '../../theme'
import { storage } from './raw'

export type { IconThemeId }

const CWD_PREFIX = 'starhive.cwd.'
const ACK_KEY = 'starhive.updateAck'
const SCHEME_KEY = 'starhive.appearance'
const ICON_THEME_KEY = 'starhive.iconTheme'
const AGENT_SECTION_KEY = 'starhive.agentConfigSection'

/** 用户选择的外观偏好；`system` 跟随操作系统。 */
export type SchemePref = 'light' | 'dark' | 'system'

/** 实际生效的外观；整屏只有浅色与深色两档。 */
export type ResolvedScheme = 'light' | 'dark'

export const SCHEME_PREFS: readonly SchemePref[] = ['light', 'dark', 'system']
export const ICON_THEMES: readonly IconThemeId[] = ['orbital', 'luminous']
export const DEFAULT_ICON_THEME: IconThemeId = 'orbital'

export function readCwd(deviceId: string): string | undefined {
  const value = storage('local')?.getItem(`${CWD_PREFIX}${deviceId}`)
  return value === null || value === undefined || value === '' ? undefined : value
}

export function writeCwd(deviceId: string, cwd: string): void {
  try {
    storage('local')?.setItem(`${CWD_PREFIX}${deviceId}`, cwd)
  } catch {
    // 存储不可用时只丢失记忆，不影响主流程。
  }
}

export function readAckedUpdates(): string[] {
  const raw = storage('local')?.getItem(ACK_KEY)
  if (raw === null || raw === undefined) return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

export function writeAckedUpdates(ids: string[]): void {
  try {
    storage('local')?.setItem(ACK_KEY, JSON.stringify(ids))
  } catch {
    // 忽略。
  }
}

/** 外观偏好默认浅色；坏数据或存储不可用时同样回落到浅色。 */
export function readSchemePref(): SchemePref {
  const value = storage('local')?.getItem(SCHEME_KEY)
  return value === 'light' || value === 'dark' || value === 'system' ? value : 'light'
}

export function writeSchemePref(pref: SchemePref): void {
  try {
    storage('local')?.setItem(SCHEME_KEY, pref)
  } catch {
    // 存储不可用时只丢失偏好，不影响主流程。
  }
}

/** 把「跟随系统」解析成实际外观；解析是纯函数，便于单测。 */
export function resolveScheme(pref: SchemePref, prefersDark: boolean): ResolvedScheme {
  if (pref === 'system') return prefersDark ? 'dark' : 'light'
  return pref
}

/** 图标主题默认精密星盘；坏数据或存储不可用时回落默认值。 */
export function readIconTheme(): IconThemeId {
  const value = storage('local')?.getItem(ICON_THEME_KEY)
  return value === 'orbital' || value === 'luminous' ? value : DEFAULT_ICON_THEME
}

export function writeIconTheme(theme: IconThemeId): void {
  try {
    storage('local')?.setItem(ICON_THEME_KEY, theme)
  } catch {
    // 存储不可用时只丢失偏好，不影响主流程。
  }
}

const AGENT_SECTIONS = [
  'engines',
  'providers',
  'capabilities',
  'usage',
] as const

export type PersistedAgentSection = (typeof AGENT_SECTIONS)[number]

/** Agent 配置视图的当前分区；刷新后恢复，兼容旧值映射到新 4 分栏。 */
export function readAgentConfigSection(): PersistedAgentSection {
  const value = storage('local')?.getItem(AGENT_SECTION_KEY)
  if (value === 'model') return 'providers'
  if (value === 'agents') return 'engines'
  if (value === 'instructions' || value === 'skills' || value === 'mcp') return 'capabilities'
  return (AGENT_SECTIONS as readonly string[]).includes(value ?? '')
    ? (value as PersistedAgentSection)
    : 'engines'
}

export function writeAgentConfigSection(section: PersistedAgentSection): void {
  try {
    storage('local')?.setItem(AGENT_SECTION_KEY, section)
  } catch {
    // 忽略。
  }
}
