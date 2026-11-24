import { themeToCssVars } from './adapters'
import type { StarhiveTheme } from './types'

const appliedVarNames = new Set<string>()

/**
 * 将主题应用到 `document.documentElement`：
 * - 更新 `data-scheme`（兼容浅/深静态回落选择器）与 `data-theme`（标识当前主题插件）；
 * - 将完整语义 CSS 变量注入根元素行内样式，覆盖默认 token。
 */
export function applyThemeToDocument(theme: StarhiveTheme): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  root.dataset.scheme = theme.meta.appearance
  root.dataset.theme = theme.meta.id
  root.style.colorScheme = theme.meta.appearance

  const nextVars = themeToCssVars(theme)
  for (const prevName of appliedVarNames) {
    if (!(prevName in nextVars)) {
      root.style.removeProperty(prevName)
      appliedVarNames.delete(prevName)
    }
  }
  for (const [name, value] of Object.entries(nextVars)) {
    root.style.setProperty(name, value)
    appliedVarNames.add(name)
  }
}

/** 仅供测试清理注入到文档根节点上的主题属性与变量。 */
export function clearAppliedThemeFromDocument(): void {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  delete root.dataset.theme
  root.style.removeProperty('color-scheme')
  for (const name of appliedVarNames) {
    root.style.removeProperty(name)
  }
  appliedVarNames.clear()
}
