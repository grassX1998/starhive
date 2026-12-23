import { getClientBridge } from '../lib/clientBridge'
import {
  BUILTIN_THEMES,
  applyThemeToDocument,
  clearAppliedThemeFromDocument,
  exportThemeJson,
  getThemeSelection,
  initThemeRegistry,
  listThemes,
  registerCustomTheme,
  resetThemeRegistryForTests,
  resolveActiveTheme,
  selectTheme,
  subscribeThemeRegistry,
  unregisterCustomTheme,
  type StarhiveTheme,
  type ThemeAppearance,
  type ThemeSelection,
  type ThemeValidationResult,
} from '../theme'
import { applyFaviconToDocument } from '../theme/favicon'
import {
  DEFAULT_ICON_THEME,
  readIconTheme,
  readSchemePref,
  resolveScheme,
  writeIconTheme,
  writeSchemePref,
  type IconThemeId,
  type ResolvedScheme,
  type SchemePref,
} from './persistence'

/**
 * 外观（配色 + 主题插件 + 图标主题）状态的单一来源：
 * - 启动时尽早把 `data-scheme`、`data-theme`、`data-icon-theme` 与 CSS 变量写到 `<html>`，避免首帧闪烁；
 * - 「跟随系统」时监听 `prefers-color-scheme`；
 * - 维护浅色 / 深色各自的当前主题 ID，支持内置扩展与 JSON 导入/导出；
 * - 同步维护图标主题（精密星盘 / 星曜微光）与动态页面 Favicon；
 * - React 组件通过 `subscribeScheme` 订阅变化（见 hooks/useScheme.ts）。
 */
const listeners = new Set<() => void>()

let pref: SchemePref = 'light'
let iconTheme: IconThemeId = DEFAULT_ICON_THEME
let systemPrefersDark = false
let mediaQuery: MediaQueryList | undefined
let initialized = false
let registryUnsubscribe: (() => void) | undefined

function prefersDark(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)').matches
    : false
}

function getEffectiveTheme(): StarhiveTheme {
  return resolveActiveTheme(resolveScheme(pref, systemPrefersDark))
}

function apply(): void {
  const effectiveTheme = getEffectiveTheme()
  applyThemeToDocument(effectiveTheme)
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.iconTheme = iconTheme
  }
  applyFaviconToDocument(iconTheme, effectiveTheme.meta.appearance)
  getClientBridge().syncStatusBarTheme(effectiveTheme.meta.appearance)
}

function emit(): void {
  for (const listener of listeners) listener()
}

function ensureRegistryBound(): void {
  initThemeRegistry()
  if (registryUnsubscribe !== undefined) return
  registryUnsubscribe = subscribeThemeRegistry(() => {
    apply()
    emit()
  })
}

function onMediaChange(event: MediaQueryListEvent): void {
  systemPrefersDark = event.matches
  apply()
  emit()
}

/** 幂等：main.tsx 在首次渲染前调用一次。 */
export function initAppearance(): void {
  if (initialized) return
  initialized = true
  ensureRegistryBound()
  pref = readSchemePref()
  iconTheme = readIconTheme()
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    mediaQuery = window.matchMedia('(prefers-color-scheme: dark)')
    systemPrefersDark = mediaQuery.matches
    mediaQuery.addEventListener('change', onMediaChange)
  } else {
    systemPrefersDark = prefersDark()
  }
  apply()
}

export function getSchemePref(): SchemePref {
  return pref
}

export function getIconTheme(): IconThemeId {
  return iconTheme
}

export function setIconTheme(next: IconThemeId): void {
  ensureRegistryBound()
  if (iconTheme === next) return
  iconTheme = next
  writeIconTheme(next)
  apply()
  emit()
}

export function getResolvedScheme(): ResolvedScheme {
  return resolveScheme(pref, systemPrefersDark)
}

export function getActiveTheme(): StarhiveTheme {
  initThemeRegistry()
  return getEffectiveTheme()
}

export function getActiveThemeSelection(): ThemeSelection {
  return getThemeSelection()
}

export function getAvailableThemes(): readonly StarhiveTheme[] {
  return listThemes()
}

export function setSchemePref(next: SchemePref): void {
  ensureRegistryBound()
  pref = next
  writeSchemePref(next)
  apply()
  emit()
}

export function setThemeForScheme(appearance: ThemeAppearance, themeId: string): boolean {
  ensureRegistryBound()
  return selectTheme(appearance, themeId)
}

export function importThemeJson(input: unknown): ThemeValidationResult {
  ensureRegistryBound()
  return registerCustomTheme(input)
}

export function removeCustomTheme(themeId: string): boolean {
  ensureRegistryBound()
  return unregisterCustomTheme(themeId)
}

export function exportCurrentThemeJson(): string {
  const active = getActiveTheme()
  return exportThemeJson(active.meta.id) ?? JSON.stringify(BUILTIN_THEMES[0], null, 2)
}

export function subscribeScheme(listener: () => void): () => void {
  ensureRegistryBound()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 仅供测试重置模块状态；生产代码不调用。 */
export function resetAppearanceForTests(): void {
  mediaQuery?.removeEventListener('change', onMediaChange)
  mediaQuery = undefined
  registryUnsubscribe?.()
  registryUnsubscribe = undefined
  initialized = false
  pref = 'light'
  iconTheme = DEFAULT_ICON_THEME
  systemPrefersDark = false
  listeners.clear()
  resetThemeRegistryForTests()
  clearAppliedThemeFromDocument()
  if (typeof document !== 'undefined') {
    delete document.documentElement.dataset.scheme
    delete document.documentElement.dataset.iconTheme
  }
}
