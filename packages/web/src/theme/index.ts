export {
  clampMonacoDiffAlpha,
  toMonacoHex,
  toMonacoTokenHex,
} from './colorUtils'
export {
  monacoThemeIdFor,
  themeToCssVars,
  toMonacoTheme,
  toXtermTheme,
} from './adapters'
export {
  applyThemeToDocument,
  clearAppliedThemeFromDocument,
} from './dom'
export {
  applyFaviconToDocument,
  buildFaviconDataUrl,
  buildFaviconSvg,
} from './favicon'
export {
  BUILTIN_THEMES,
  BUILTIN_THEME_IDS,
  CATPPUCCIN_MOCHA,
  DEFAULT_DARK_THEME_ID,
  DEFAULT_LIGHT_THEME_ID,
  GITHUB_LIGHT,
  STARHIVE_DARK,
  STARHIVE_LIGHT,
} from './presets'
export { STARHIVE_SOFT_TAUPE, STARHIVE_WARM_AMBER } from './warmDarkPresets'
export {
  CUSTOM_THEMES_KEY,
  THEME_SELECTION_KEY,
  exportThemeJson,
  getTheme,
  getThemeSelection,
  initThemeRegistry,
  listThemes,
  registerCustomTheme,
  resetThemeRegistryForTests,
  resolveActiveTheme,
  selectTheme,
  subscribeThemeRegistry,
  unregisterCustomTheme,
} from './registry'
export type {
  IconThemeId,
  StarhiveMonacoRule,
  StarhiveMonacoTheme,
  StarhiveTheme,
  StarhiveThemeMeta,
  StarhiveThemeOverrides,
  StarhiveThemePalette,
  StarhiveThemeTokens,
  StarhiveXtermTheme,
  ThemeAppearance,
  ThemeSelection,
  ThemeValidationResult,
} from './types'
export { validateAndNormalizeTheme, type ValidateThemeOptions } from './validate'
