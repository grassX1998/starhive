import {
  AGENT_PLUGIN_BY_ID,
  collectAllAgentConfigSecretRefs,
  ENGINE_NAMES,
} from '@starhive/protocol'
import type {
  AgentConfig,
  AgentConfigItemKind,
  AgentConfigValue,
  AgentText,
  ChatEngine,
  DeviceOverride,
  EngineName,
  EngineUseMap,
  McpServer,
  Skill,
} from '@starhive/protocol'

/** 设备覆盖三态（protocol 只导出 schema，这里给本地类型别名）。 */
export type DeviceOverrideMode = 'inherit' | 'custom' | 'off'

/** 支持配置 Provider/订阅模式的引擎集合（codex / dsh）。 */
export type ConfigurableProviderEngine = 'codex' | 'dsh'

export const ENGINES: readonly ConfigurableProviderEngine[] = ['codex', 'dsh']

export const ALL_ENGINES: readonly EngineName[] = ENGINE_NAMES

export const ENGINE_LABEL: Record<ChatEngine, string> = Object.fromEntries(
  ENGINE_NAMES.map(engine => [engine, AGENT_PLUGIN_BY_ID[engine].label]),
) as Record<ChatEngine, string>

export const MODEL_ALIASES: readonly string[] = [
  'main',
  'flash',
  'debugger',
  'oracle',
  'fixer',
  'orchestrator',
  'explorer',
  'designer',
  'observer',
]

export const TOOL_KEYS: readonly string[] = ['read', 'search', 'edit', 'run', 'web', 'mcp']

export type AgentSection =
  | 'providers'
  | 'engines'
  | 'instructions'
  | 'skills'
  | 'mcp'
  | 'usage'

export const AGENT_SECTIONS: readonly AgentSection[] = [
  'providers',
  'engines',
  'instructions',
  'skills',
  'mcp',
  'usage',
]

export type Scope = 'global' | string

export function isGlobalScope(scope: Scope): scope is 'global' {
  return scope === 'global'
}

export function itemKey(kind: AgentConfigItemKind, id: string): string {
  return `${kind}:${id}`
}

export function splitItemKey(key: string): { kind: AgentConfigItemKind; id: string } | undefined {
  const [kind, ...rest] = key.split(':')
  if (kind !== 'skill' && kind !== 'mcp') return undefined
  const id = rest.join(':')
  if (id === '') return undefined
  return { kind, id }
}

export type AgentItem = Skill | McpServer

export function listFor(config: AgentConfig, kind: AgentConfigItemKind): AgentItem[] {
  return kind === 'skill' ? config.skills : config.mcp
}

export function withListFor(
  config: AgentConfig,
  kind: AgentConfigItemKind,
  list: AgentItem[],
): AgentConfig {
  if (kind === 'skill') return { ...config, skills: list as Skill[] }
  return { ...config, mcp: list as McpServer[] }
}

export function findItem(config: AgentConfig, key: string): AgentItem | undefined {
  const parsed = splitItemKey(key)
  if (parsed === undefined) return undefined
  return listFor(config, parsed.kind).find(item => item.id === parsed.id)
}

/** 设备范围下只显示全局条目与「仅此设备」条目。 */
export function visibleItems(
  config: AgentConfig,
  kind: AgentConfigItemKind,
  scope: Scope,
): AgentItem[] {
  return listFor(config, kind).filter(
    item =>
      item.onlyDevices === undefined ||
      item.onlyDevices.length === 0 ||
      isGlobalScope(scope) ||
      item.onlyDevices.includes(scope),
  )
}

export function overrideFor(
  config: AgentConfig,
  scope: Scope,
  key: string,
): DeviceOverride | undefined {
  if (isGlobalScope(scope)) return undefined
  return config.deviceOverrides[scope]?.[key]
}

export type EffectiveMode = 'global' | DeviceOverrideMode | 'only'

export function effectiveMode(item: AgentItem, override: DeviceOverride | undefined): EffectiveMode {
  if (item.onlyDevices !== undefined && item.onlyDevices.length > 0) return 'only'
  return override?.mode ?? 'global'
}

export function fieldValue<T extends AgentItem, K extends keyof T>(
  item: T,
  override: DeviceOverride | undefined,
  field: K,
): T[K] {
  if (override?.mode === 'custom' && override.fields !== undefined) {
    const fields = override.fields as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(fields, field)) {
      return fields[field as string] as T[K]
    }
  }
  return item[field]
}

export function isFieldOverridden(override: DeviceOverride | undefined, field: string): boolean {
  if (override?.mode !== 'custom' || override.fields === undefined) return false
  return Object.prototype.hasOwnProperty.call(override.fields, field)
}

export function mergedItem<T extends AgentItem>(item: T, override: DeviceOverride | undefined): T {
  if (override?.mode !== 'custom' || override.fields === undefined) return item
  const fields = override.fields as Record<string, unknown>
  const merged = { ...(item as Record<string, unknown>) }
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'engines' && value !== null && typeof value === 'object') {
      const base = item.engines as Record<string, { enabled: boolean; confirmed?: boolean }>
      const patch = value as Record<string, { enabled?: boolean; confirmed?: boolean }>
      const next: Record<string, { enabled: boolean; confirmed?: boolean }> = { ...base }
      for (const engine of ENGINE_NAMES) {
        const p = patch[engine]
        if (p === undefined) continue
        const current = next[engine] ?? { enabled: engine !== 'agy' }
        next[engine] = {
          enabled: p.enabled ?? current.enabled,
          ...(p.confirmed === undefined
            ? current.confirmed === undefined
              ? {}
              : { confirmed: current.confirmed }
            : { confirmed: p.confirmed }),
        }
      }
      merged.engines = next
      continue
    }
    merged[key] = value
  }
  return merged as T
}

export function withItemField(config: AgentConfig, key: string, field: string, value: unknown): AgentConfig {
  const parsed = splitItemKey(key)
  if (parsed === undefined) return config
  const list = listFor(config, parsed.kind).map(item =>
    item.id === parsed.id ? ({ ...item, [field]: value } as AgentItem) : item,
  )
  return withListFor(config, parsed.kind, list)
}

export function withOverrideField(
  config: AgentConfig,
  scope: Scope,
  key: string,
  field: string,
  value: unknown,
): AgentConfig {
  if (isGlobalScope(scope)) return config
  const current = config.deviceOverrides[scope]?.[key]
  const base: DeviceOverride =
    current?.mode === 'custom'
      ? current
      : { mode: 'custom', fields: {} }
  const fields = { ...(base.fields ?? {}), [field]: value }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: { ...(config.deviceOverrides[scope] ?? {}), [key]: { ...base, fields } },
    },
  }
}

export function withoutOverrideField(
  config: AgentConfig,
  scope: Scope,
  key: string,
  field: string,
): AgentConfig {
  if (isGlobalScope(scope)) return config
  const current = config.deviceOverrides[scope]?.[key]
  if (current?.fields === undefined || !(field in current.fields)) return config
  const fields = { ...current.fields }
  delete fields[field]
  const overrides = { ...(config.deviceOverrides[scope] ?? {}) }
  overrides[key] = { ...current, fields }
  return {
    ...config,
    deviceOverrides: { ...config.deviceOverrides, [scope]: overrides },
  }
}

export function withOverrideMode(
  config: AgentConfig,
  scope: Scope,
  key: string,
  mode: DeviceOverrideMode,
): AgentConfig {
  if (isGlobalScope(scope)) return config
  const current = config.deviceOverrides[scope]?.[key]
  const nextOverrides = { ...(config.deviceOverrides[scope] ?? {}) }
  if (mode === 'inherit') {
    delete nextOverrides[key]
  } else if (mode === 'custom') {
    nextOverrides[key] = {
      mode: 'custom',
      fields: current?.mode === 'custom' ? (current.fields ?? {}) : {},
    }
  } else {
    nextOverrides[key] = { mode: 'off' }
  }
  const deviceOverrides = { ...config.deviceOverrides }
  if (Object.keys(nextOverrides).length === 0) delete deviceOverrides[scope]
  else deviceOverrides[scope] = nextOverrides
  return { ...config, deviceOverrides }
}

export function withEngineToggle(
  config: AgentConfig,
  scope: Scope,
  key: string,
  engine: EngineName,
  enabled: boolean,
  confirmed?: boolean,
): AgentConfig {
  const parsed = splitItemKey(key)
  if (parsed === undefined) return config
  const target = findItem(config, key)
  if (target === undefined) return config
  if (!isGlobalScope(scope) && overrideFor(config, scope, key)?.mode === 'custom') {
    const current = overrideFor(config, scope, key)?.fields?.engines as
      | Partial<EngineUseMap>
      | undefined
    const enginesPatch = {
      ...(current ?? {}),
      [engine]: {
        ...(current?.[engine] ?? {}),
        enabled,
        ...(confirmed === undefined ? {} : { confirmed }),
      },
    }
    return withOverrideField(config, scope, key, 'engines', enginesPatch)
  }
  const engines: EngineUseMap = {
    ...target.engines,
    [engine]: {
      ...(target.engines[engine] ?? {}),
      enabled,
      ...(confirmed === undefined ? {} : { confirmed }),
    },
  }
  return withItemField(config, key, 'engines', engines)
}

export function withNewItem(
  config: AgentConfig,
  kind: AgentConfigItemKind,
  scope: Scope,
  id: string,
): AgentConfig {
  const engines = Object.fromEntries(
    ENGINE_NAMES.map(engine => [engine, { enabled: true }]),
  ) as EngineUseMap
  let item: AgentItem
  if (kind === 'skill') {
    item = { id, name: id, description: '', body: '', files: [], engines }
  } else {
    item = {
      id,
      name: id,
      transport: { type: 'stdio', command: '' },
      engines,
    }
  }
  if (!isGlobalScope(scope)) item = { ...item, onlyDevices: [scope] }
  return withListFor(config, kind, [...listFor(config, kind), item])
}

export function withoutItem(config: AgentConfig, kind: AgentConfigItemKind, id: string): AgentConfig {
  const key = itemKey(kind, id)
  const list = listFor(config, kind).filter(item => item.id !== id)
  const deviceOverrides: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, overrides] of Object.entries(config.deviceOverrides)) {
    const next = { ...overrides }
    delete next[key]
    if (Object.keys(next).length > 0) deviceOverrides[deviceId] = next
  }
  return { ...withListFor(config, kind, list), deviceOverrides }
}

export function withOnlyDevice(
  config: AgentConfig,
  key: string,
  onlyDevice: string | undefined,
): AgentConfig {
  const parsed = splitItemKey(key)
  if (parsed === undefined) return config
  const list = listFor(config, parsed.kind).map(item => {
    if (item.id !== parsed.id) return item
    if (onlyDevice === undefined) {
      const { onlyDevices: _removed, ...rest } = item
      return rest as AgentItem
    }
    return { ...item, onlyDevices: [onlyDevice] } as AgentItem
  })
  return withListFor(config, parsed.kind, list)
}

export function nextItemId(config: AgentConfig, kind: AgentConfigItemKind, base: string): string {
  const list = listFor(config, kind)
  let name = base
  let index = 2
  while (list.some(item => item.id === name || item.name === name)) {
    name = `${base}-${index}`
    index += 1
  }
  return name
}

const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/

export function nameError(
  kind: AgentConfigItemKind,
  name: string,
  list: readonly AgentItem[],
  currentId: string | undefined,
  messages: { empty: string; format: string; duplicate: string },
): string {
  if (name.trim() === '') return messages.empty
  if (kind !== 'mcp' && !NAME_RE.test(name)) return messages.format
  if (list.some(item => item.id !== currentId && item.name === name)) return messages.duplicate
  return ''
}

export function textValue(value: AgentText): string {
  return typeof value === 'string' ? value : ''
}

export function isBlob(value: AgentText): boolean {
  return typeof value !== 'string'
}

export interface KeyValueRow {
  key: string
  kind: 'literal' | 'secret'
  literal: string
  secretId: string
}

export function recordToRows(
  record: Record<string, AgentConfigValue> | undefined,
  secretPrefix: string,
): KeyValueRow[] {
  if (record === undefined) return []
  return Object.entries(record).map(([key, value]) => {
    if ('secret' in value) {
      return { key, kind: 'secret', literal: '', secretId: value.secret.secretId }
    }
    return { key, kind: 'literal', literal: value.literal, secretId: `${secretPrefix}:${key}` }
  })
}

export function rowsToRecord(rows: readonly KeyValueRow[]): Record<string, AgentConfigValue> {
  const record: Record<string, AgentConfigValue> = {}
  for (const row of rows) {
    if (row.key === '') continue
    if (row.kind === 'secret') record[row.key] = { secret: { secretId: row.secretId } }
    else record[row.key] = { literal: row.literal }
  }
  return record
}

export function secretRefsOf(config: AgentConfig): string[] {
  return collectAllAgentConfigSecretRefs(config)
}
