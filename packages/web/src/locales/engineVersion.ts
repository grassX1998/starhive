/** 引擎目标版本展示格式化（统一处理本机自管 `system`、semver 与非数字标签）。 */

export const SYSTEM_ENGINE_VERSION = 'system'
export const SYSTEM_ENGINE_VERSION_LABEL = '本机自管'

export function isSystemEngineVersion(version: string | null | undefined): boolean {
  return version !== undefined && version !== null && version.trim().toLowerCase() === SYSTEM_ENGINE_VERSION
}

export function formatEngineVersionLabel(version: string | null | undefined): string {
  if (version === undefined || version === null) return ''
  const trimmed = version.trim()
  if (trimmed === '') return ''
  if (trimmed.toLowerCase() === SYSTEM_ENGINE_VERSION) return SYSTEM_ENGINE_VERSION_LABEL
  if (/^v?\d/i.test(trimmed)) return `v${trimmed.replace(/^v/i, '')}`
  return trimmed
}
