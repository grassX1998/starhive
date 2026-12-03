import {
  AGENT_PLUGIN_BY_ID,
  ENGINE_NAMES,
  MANAGED_ENGINES,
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
  ManagedEngine,
  McpServer,
  Skill,
  Subagent,
} from '@starhive/protocol'

import type { DeviceOverrideMode } from './providers'

/**
 * Agent 配置按引擎 map 的键集合：只含托管引擎（A3）。系统引擎 agy 的开关在顶层
 * `systemEngines`，不进入 engines / defaultModels / models / byEngine。
 */
export const ENGINES: readonly ManagedEngine[] = MANAGED_ENGINES

export const ALL_ENGINES: readonly EngineName[] = ENGINE_NAMES

export const ENGINE_LABEL: Record<ChatEngine, string> = {
  agy: AGENT_PLUGIN_BY_ID.agy.label,
  claude: AGENT_PLUGIN_BY_ID.claude.label,
  codex: AGENT_PLUGIN_BY_ID.codex.label,
  opencode: AGENT_PLUGIN_BY_ID.opencode.label,
}

/** 默认模型别名（与三个引擎文档里的通用叫法一致）。 */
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

/** 子代理工具六类；broker 负责映射到各引擎真实权限键。 */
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
  if (kind !== 'skill' && kind !== 'mcp' && kind !== 'agent') return undefined
  const id = rest.join(':')
  if (id === '') return undefined
  return { kind, id }
}

export type AgentItem = Skill | McpServer | Subagent

export function listFor(config: AgentConfig, kind: AgentConfigItemKind): AgentItem[] {
  if (kind === 'skill') return config.skills
  if (kind === 'mcp') return config.mcp
  return config.agents
}

export function withListFor(
  config: AgentConfig,
  kind: AgentConfigItemKind,
  list: AgentItem[],
): AgentConfig {
  if (kind === 'skill') return { ...config, skills: list as Skill[] }
  if (kind === 'mcp') return { ...config, mcp: list as McpServer[] }
  return { ...config, agents: list as Subagent[] }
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
      item.onlyDevice === undefined ||
      isGlobalScope(scope) ||
      item.onlyDevice === scope,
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
  if (item.onlyDevice !== undefined) return 'only'
  return override?.mode ?? 'global'
}

/** 字段值：设备「单独设置」里写过的字段优先，否则取全局值。 */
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

/** 合并设备字段补丁后的条目（用于兼容判断；保留 engines 的按引擎合并语义）。 */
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

/** 设为某个引擎启用/停用；设备范围自定义时写设备字段补丁（支持全部四引擎，含 agy）。 */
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
  const engines: EngineUseMap = {
    claude: { enabled: true },
    codex: { enabled: true },
    opencode: { enabled: true },
    agy: { enabled: true },
  }
  let item: AgentItem
  if (kind === 'skill') {
    item = { id, name: id, description: '', body: '', files: [], engines }
  } else if (kind === 'mcp') {
    item = {
      id,
      name: id,
      transport: { type: 'stdio', command: '' },
      engines,
    }
  } else {
    item = { id, name: id, description: '', prompt: '', tools: 'all', engines }
  }
  if (!isGlobalScope(scope)) item = { ...item, onlyDevice: scope }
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
      const { onlyDevice: _removed, ...rest } = item
      return rest as AgentItem
    }
    return { ...item, onlyDevice } as AgentItem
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

/** 界面上把 blob 内容视为空（编辑器只处理内联正文）。 */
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
  const ids = new Set<string>()
  ids.add(config.model.keySecret.secretId)
  for (const provider of config.providers ?? []) {
    ids.add(provider.keySecret.secretId)
  }
  for (const server of config.mcp) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if ('secret' in value) ids.add(value.secret.secretId)
    }
  }
  for (const source of config.skillSources ?? []) {
    if (source.auth?.type === 'token') ids.add(source.auth.secret.secretId)
  }
  return [...ids].sort()
}
