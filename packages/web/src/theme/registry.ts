import {
  BUILTIN_THEME_IDS,
  BUILTIN_THEMES,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  STARHIVE_DARK,
  STARHIVE_LIGHT,
} from './presets'
import type {
  StarhiveTheme,
  ThemeAppearance,
  ThemeSelection,
  ThemeValidationResult,
} from './types'
import { validateAndNormalizeTheme } from './validate'

export const THEME_SELECTION_KEY = 'starhive.theme.selection'
export const CUSTOM_THEMES_KEY = 'starhive.theme.custom'

const registryListeners = new Set<() => void>()

let initialized = false
let customThemes: StarhiveTheme[] = []
let selection: ThemeSelection = {
  lightThemeId: DEFAULT_LIGHT_THEME_ID,
  darkThemeId: DEFAULT_DARK_THEME_ID,
}
// 缓存引用，保证 React `useSyncExternalStore` 拿到稳定快照。
let cachedAllThemes: readonly StarhiveTheme[] = BUILTIN_THEMES

function readLocalStorage(key: string): string | null {
  try {
    return typeof window !== 'undefined' && window.localStorage !== undefined
      ? window.localStorage.getItem(key)
      : null
  } catch {
    return null
  }
}

function writeLocalStorage(key: string, value: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage !== undefined) {
      window.localStorage.setItem(key, value)
    }
  } catch {
    // 隐私模式或存储配额受限时忽略持久化错误
  }
}

function rebuildSnapshots(): void {
  cachedAllThemes = [...BUILTIN_THEMES, ...customThemes]
}

function findTheme(id: string): StarhiveTheme | undefined {
  return BUILTIN_THEMES.find(t => t.meta.id === id) ?? customThemes.find(t => t.meta.id === id)
}

function normalizeSelection(raw: ThemeSelection): ThemeSelection {
  const lightCandidate = findTheme(raw.lightThemeId)
  const darkCandidate = findTheme(raw.darkThemeId)
  return {
    lightThemeId:
      lightCandidate?.meta.appearance === 'light' ? lightCandidate.meta.id : DEFAULT_LIGHT_THEME_ID,
    darkThemeId:
      darkCandidate?.meta.appearance === 'dark' ? darkCandidate.meta.id : DEFAULT_DARK_THEME_ID,
  }
}

function persistCustomThemes(): void {
  writeLocalStorage(CUSTOM_THEMES_KEY, JSON.stringify(customThemes))
}

function persistSelection(): void {
  writeLocalStorage(THEME_SELECTION_KEY, JSON.stringify(selection))
}

function emitRegistryChange(): void {
  for (const listener of registryListeners) listener()
}

/** 从 localStorage 恢复自定义主题与选择（幂等）。 */
export function initThemeRegistry(): void {
  if (initialized) return
  initialized = true

  const rawCustom = readLocalStorage(CUSTOM_THEMES_KEY)
  const loadedCustom: StarhiveTheme[] = []
  if (rawCustom !== null) {
    try {
      const parsed: unknown = JSON.parse(rawCustom)
      if (Array.isArray(parsed)) {
        const seenIds = new Set<string>()
        for (const item of parsed) {
          const result = validateAndNormalizeTheme(item)
          if (result.ok && !seenIds.has(result.theme.meta.id)) {
            seenIds.add(result.theme.meta.id)
            loadedCustom.push(result.theme)
          }
        }
      }
    } catch {
      // 忽略损坏的本地存储数据
    }
  }
  customThemes = loadedCustom
  rebuildSnapshots()

  const rawSelection = readLocalStorage(THEME_SELECTION_KEY)
  let loadedSelection: ThemeSelection = {
    lightThemeId: DEFAULT_LIGHT_THEME_ID,
    darkThemeId: DEFAULT_DARK_THEME_ID,
  }
  if (rawSelection !== null) {
    try {
      const parsed: unknown = JSON.parse(rawSelection)
      if (typeof parsed === 'object' && parsed !== null) {
        const rec = parsed as Record<string, unknown>
        loadedSelection = {
          lightThemeId:
            typeof rec.lightThemeId === 'string' ? rec.lightThemeId : DEFAULT_LIGHT_THEME_ID,
          darkThemeId:
            typeof rec.darkThemeId === 'string' ? rec.darkThemeId : DEFAULT_DARK_THEME_ID,
        }
      }
    } catch {
      // 回落默认
    }
  }
  selection = normalizeSelection(loadedSelection)
}

export function listThemes(appearance?: ThemeAppearance): readonly StarhiveTheme[] {
  initThemeRegistry()
  if (appearance === undefined) return cachedAllThemes
  return cachedAllThemes.filter(theme => theme.meta.appearance === appearance)
}

export function getTheme(id: string): StarhiveTheme | undefined {
  initThemeRegistry()
  return findTheme(id)
}

export function getThemeSelection(): ThemeSelection {
  initThemeRegistry()
  return selection
}

export function resolveActiveTheme(appearance: ThemeAppearance): StarhiveTheme {
  initThemeRegistry()
  const targetId = appearance === 'dark' ? selection.darkThemeId : selection.lightThemeId
  const found = findTheme(targetId)
  if (found !== undefined && found.meta.appearance === appearance) return found
  return appearance === 'dark' ? STARHIVE_DARK : STARHIVE_LIGHT
}

export function selectTheme(appearance: ThemeAppearance, themeId: string): boolean {
  initThemeRegistry()
  const candidate = findTheme(themeId)
  if (candidate === undefined || candidate.meta.appearance !== appearance) return false
  const prevId = appearance === 'dark' ? selection.darkThemeId : selection.lightThemeId
  if (prevId === themeId) return true
  selection =
    appearance === 'dark'
      ? { ...selection, darkThemeId: themeId }
      : { ...selection, lightThemeId: themeId }
  persistSelection()
  emitRegistryChange()
  return true
}

export function registerCustomTheme(input: unknown): ThemeValidationResult {
  initThemeRegistry()
  const result = validateAndNormalizeTheme(input)
  if (!result.ok) return result
  const theme = result.theme
  const idx = customThemes.findIndex(item => item.meta.id === theme.meta.id)
  if (idx >= 0) {
    customThemes = [...customThemes.slice(0, idx), theme, ...customThemes.slice(idx + 1)]
  } else {
    customThemes = [...customThemes, theme]
  }
  rebuildSnapshots()
  selection =
    theme.meta.appearance === 'dark'
      ? { ...selection, darkThemeId: theme.meta.id }
      : { ...selection, lightThemeId: theme.meta.id }
  persistCustomThemes()
  persistSelection()
  emitRegistryChange()
  return { ok: true, theme }
}

export function unregisterCustomTheme(themeId: string): boolean {
  initThemeRegistry()
  if (BUILTIN_THEME_IDS.has(themeId)) return false
  const nextCustom = customThemes.filter(item => item.meta.id !== themeId)
  if (nextCustom.length === customThemes.length) return false
  customThemes = nextCustom
  rebuildSnapshots()
  selection = normalizeSelection(selection)
  persistCustomThemes()
  persistSelection()
  emitRegistryChange()
  return true
}

/** 导出主题 JSON（移除 builtin 标记，便于用户直接改 id 后再导入）。 */
export function exportThemeJson(themeId: string): string | undefined {
  const theme = getTheme(themeId)
  if (theme === undefined) return undefined
  const { builtin: _builtin, ...meta } = theme.meta
  return JSON.stringify(
    {
      schemaVersion: theme.schemaVersion,
      meta,
      palette: theme.palette,
      ...(theme.tokens === undefined ? {} : { tokens: theme.tokens }),
      ...(theme.overrides === undefined ? {} : { overrides: theme.overrides }),
    },
    null,
    2,
  )
}

export function subscribeThemeRegistry(listener: () => void): () => void {
  registryListeners.add(listener)
  return () => {
    registryListeners.delete(listener)
  }
}

export function resetThemeRegistryForTests(): void {
  initialized = false
  customThemes = []
  selection = {
    lightThemeId: DEFAULT_LIGHT_THEME_ID,
    darkThemeId: DEFAULT_DARK_THEME_ID,
  }
  rebuildSnapshots()
  registryListeners.clear()
}
