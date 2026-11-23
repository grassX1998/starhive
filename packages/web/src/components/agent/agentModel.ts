import {
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  MANAGED_ENGINES,
  resolveSystemEngineEnabled,
} from '@starhive/protocol'
import type {
  AgentConfig,
  AgentConfigItemKind,
  AgentConfigValue,
  AgentText,
  ChatEngine,
  DeviceOverride,
  EngineAuthConfig,
  EngineAuthMode,
  EngineStatusMap,
  EngineUseMap,
  ManagedEngine,
  McpServer,
  ModelEntry,
  ProviderConfig,
  Skill,
  Subagent,
  SystemEngine,
} from '@starhive/protocol'

/** 设备覆盖三态（protocol 只导出 schema，这里给本地类型别名）。 */
export type DeviceOverrideMode = 'inherit' | 'custom' | 'off'

/**
 * Agent 配置中心的纯数据助手：不作界面，不读网络。
 *
 * 编辑模型坚持「全局配置 + 设备覆盖」两层：全局直接改 items；设备范围只写
 * `deviceOverrides[deviceId][itemKey].fields` 的字段补丁，未写的字段继续跟随全局。
 */

/**
 * Agent 配置按引擎 map 的键集合：只含托管引擎（A3）。系统引擎 agy 的开关在顶层
 * `systemEngines`，不进入 engines / defaultModels / models / byEngine。
 */
export const ENGINES: readonly ManagedEngine[] = MANAGED_ENGINES

export const ENGINE_LABEL: Record<ChatEngine, string> = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  agy: 'Antigravity',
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
  | 'agents'
  | 'usage'

export const AGENT_SECTIONS: readonly AgentSection[] = [
  'providers',
  'engines',
  'instructions',
  'skills',
  'mcp',
  'agents',
  'usage',
]

export function providersOf(config: AgentConfig): ProviderConfig[] {
  return effectiveProvidersOf(config)
}

export function defaultProviderSecretId(providerId: string): string {
  return providerId === 'magpie' ? 'model.key' : `provider.${providerId}.key`
}

export function nextProviderId(
  providers: readonly ProviderConfig[],
  baseName: string,
): string {
  const slug = baseName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const seed = slug.length > 0 ? slug.slice(0, 48) : 'provider'
  const existing = new Set(providers.map(item => item.id))
  if (!existing.has(seed)) return seed
  let n = 2
  while (existing.has(`${seed}-${n}`)) n += 1
  return `${seed}-${n}`
}

export function withProviders(
  config: AgentConfig,
  providers: readonly ProviderConfig[],
): AgentConfig {
  const nextProviders = [...providers]
  const validIds = new Set(nextProviders.map(item => item.id))
  const firstId = nextProviders[0]?.id
  let nextAuth = config.engineAuth
  if (nextAuth !== undefined) {
    const updatedAuth: Partial<Record<ManagedEngine, EngineAuthConfig>> = { ...nextAuth }
    let changed = false
    for (const engine of MANAGED_ENGINES) {
      const entry = updatedAuth[engine]
      if (
        entry?.mode === 'provider' &&
        entry.providerId !== undefined &&
        !validIds.has(entry.providerId)
      ) {
        const nextEntry: EngineAuthConfig = { mode: 'provider' }
        if (firstId !== undefined) nextEntry.providerId = firstId
        if (entry.defaultModel !== undefined) nextEntry.defaultModel = entry.defaultModel
        updatedAuth[engine] = nextEntry
        changed = true
      }
    }
    if (changed) nextAuth = updatedAuth
  }
  return {
    ...config,
    providers: nextProviders,
    ...(nextAuth === undefined ? {} : { engineAuth: nextAuth }),
  }
}

export function withUpsertedProvider(
  config: AgentConfig,
  provider: ProviderConfig,
): AgentConfig {
  const current = providersOf(config)
  const index = current.findIndex(item => item.id === provider.id)
  const next =
    index === -1
      ? [...current, provider]
      : current.map((item, idx) => (idx === index ? provider : item))
  return withProviders(config, next)
}

export function withoutProvider(config: AgentConfig, providerId: string): AgentConfig {
  return withProviders(
    config,
    providersOf(config).filter(item => item.id !== providerId),
  )
}

export function engineAuthInScope(
  config: AgentConfig,
  scope: Scope,
  engine: ManagedEngine,
): {
  overrideMode: DeviceOverrideMode
  enabled: boolean
  mode: EngineAuthMode
  providerId?: string
  defaultModel?: string
} {
  const base = effectiveEngineAuthOf(config)[engine]
  const baseEnabled = config.engines[engine].enabled
  if (isGlobalScope(scope)) {
    return {
      overrideMode: 'inherit',
      enabled: baseEnabled,
      mode: base.mode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined ? {} : { defaultModel: base.defaultModel }),
    }
  }
  const override = config.deviceOverrides[scope]?.[`engineAuth:${engine}`]
  if (override?.mode === 'off') {
    return {
      overrideMode: 'off',
      enabled: false,
      mode: base.mode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined ? {} : { defaultModel: base.defaultModel }),
    }
  }
  const fields = override?.mode === 'custom' ? override.fields : undefined
  const mode = (fields?.mode as EngineAuthMode | undefined) ?? base.mode
  const providerId = (fields?.providerId as string | undefined) ?? base.providerId
  const defaultModel = (fields?.defaultModel as string | undefined) ?? base.defaultModel
  const enabled = typeof fields?.enabled === 'boolean' ? fields.enabled : baseEnabled
  return {
    overrideMode: override?.mode === 'custom' ? 'custom' : 'inherit',
    enabled,
    mode,
    ...(mode === 'provider' && providerId !== undefined ? { providerId } : {}),
    ...(defaultModel === undefined ? {} : { defaultModel }),
  }
}

export function withEngineAuthInScope(
  config: AgentConfig,
  scope: Scope,
  engine: ManagedEngine,
  patch: {
    mode?: EngineAuthMode
    providerId?: string | undefined
    defaultModel?: string | undefined
    enabled?: boolean
  },
): AgentConfig {
  const current = engineAuthInScope(config, scope, engine)
  const nextMode = patch.mode ?? current.mode
  const fallbackProviderId = providersOf(config)[0]?.id
  const nextProviderId =
    nextMode === 'provider'
      ? ('providerId' in patch ? patch.providerId : current.providerId) ?? fallbackProviderId
      : undefined
  const nextDefaultModel = 'defaultModel' in patch ? patch.defaultModel : current.defaultModel
  const nextEnabled = patch.enabled ?? current.enabled

  if (isGlobalScope(scope)) {
    const baseAuth = effectiveEngineAuthOf(config)
    const entry: EngineAuthConfig = { mode: nextMode }
    if (nextProviderId !== undefined) entry.providerId = nextProviderId
    if (nextDefaultModel !== undefined && nextDefaultModel !== '') {
      entry.defaultModel = nextDefaultModel
    }
    return {
      ...config,
      engines: {
        ...config.engines,
        [engine]: { ...config.engines[engine], enabled: nextEnabled },
      },
      engineAuth: {
        ...baseAuth,
        [engine]: entry,
      },
    }
  }

  const key = `engineAuth:${engine}`
  const deviceMap = { ...(config.deviceOverrides[scope] ?? {}) }
  const prevOverride = deviceMap[key]
  const fields: Record<string, unknown> = {
    ...(prevOverride?.mode === 'custom' ? prevOverride.fields : {}),
    ...(patch.mode === undefined ? {} : { mode: nextMode }),
    ...(nextMode === 'subscription'
      ? { providerId: undefined }
      : nextProviderId !== undefined
        ? { providerId: nextProviderId }
        : {}),
    ...('defaultModel' in patch
      ? { defaultModel: nextDefaultModel === '' ? undefined : nextDefaultModel }
      : {}),
    ...(patch.enabled === undefined ? {} : { enabled: nextEnabled }),
  }
  for (const fieldKey of Object.keys(fields)) {
    if (fields[fieldKey] === undefined) delete fields[fieldKey]
  }
  deviceMap[key] = { mode: 'custom', fields }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: deviceMap,
    },
  }
}

export function withEngineAuthDeviceMode(
  config: AgentConfig,
  deviceId: string,
  engine: ManagedEngine,
  overrideMode: DeviceOverrideMode,
): AgentConfig {
  const key = `engineAuth:${engine}`
  const deviceMap = { ...(config.deviceOverrides[deviceId] ?? {}) }
  if (overrideMode === 'inherit') {
    delete deviceMap[key]
    const nextOverrides = { ...config.deviceOverrides }
    if (Object.keys(deviceMap).length === 0) delete nextOverrides[deviceId]
    else nextOverrides[deviceId] = deviceMap
    return { ...config, deviceOverrides: nextOverrides }
  }
  if (overrideMode === 'off') {
    deviceMap[key] = { mode: 'off' }
  } else {
    const base = effectiveEngineAuthOf(config)[engine]
    deviceMap[key] = {
      mode: 'custom',
      fields: {
        mode: base.mode,
        ...(base.providerId !== undefined ? { providerId: base.providerId } : {}),
        ...(base.defaultModel !== undefined ? { defaultModel: base.defaultModel } : {}),
      },
    }
  }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [deviceId]: deviceMap,
    },
  }
}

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
      for (const engine of ENGINES) {
        const p = patch[engine]
        if (p === undefined) continue
        const current = next[engine] ?? { enabled: true }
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

// ---------------------------------------------------------------------------
// 纯更新函数（不可变）
// ---------------------------------------------------------------------------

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

/** 某设备上系统引擎的覆盖三态：跟随全局 / 启用 / 停用。 */
export type SystemEngineDeviceChoice = 'inherit' | 'on' | 'off'

/** 系统引擎全局开关（缺省 = 启用，A3）。 */
export function systemEngineGlobalEnabled(config: AgentConfig, engine: SystemEngine): boolean {
  return config.systemEngines?.[engine]?.enabled ?? true
}

/** 系统引擎在某设备上的覆盖选择；没有写覆盖即跟随全局。 */
export function systemEngineDeviceChoice(
  config: AgentConfig,
  engine: SystemEngine,
  deviceId: string,
): SystemEngineDeviceChoice {
  const enabled = config.systemEngines?.[engine]?.devices?.[deviceId]?.enabled
  if (enabled === undefined) return 'inherit'
  return enabled ? 'on' : 'off'
}

/** 系统引擎在某个范围上的实际启停：全局范围看全局开关，设备范围按「设备覆盖 → 全局 → 启用」。 */
export function systemEngineEnabledIn(config: AgentConfig, engine: SystemEngine, scope: Scope): boolean {
  return isGlobalScope(scope)
    ? systemEngineGlobalEnabled(config, engine)
    : resolveSystemEngineEnabled(config, engine, scope)
}

/** 设置系统引擎全局开关；保留已有的设备覆盖。 */
export function withSystemEngineEnabled(
  config: AgentConfig,
  engine: SystemEngine,
  enabled: boolean,
): AgentConfig {
  const current = config.systemEngines?.[engine]
  return {
    ...config,
    systemEngines: {
      ...(config.systemEngines ?? {}),
      [engine]: { ...(current ?? {}), enabled },
    },
  }
}

/**
 * 设置系统引擎在某设备上的覆盖；`inherit` 删掉该设备键。尚未写过全局开关时按缺省启用补上，
 * 这样存下的结构总是完整的 `{ enabled, devices? }`。
 */
export function withSystemEngineDevice(
  config: AgentConfig,
  engine: SystemEngine,
  deviceId: string,
  choice: SystemEngineDeviceChoice,
): AgentConfig {
  const current = config.systemEngines?.[engine]
  const devices = { ...(current?.devices ?? {}) }
  if (choice === 'inherit') delete devices[deviceId]
  else devices[deviceId] = { enabled: choice === 'on' }
  const { devices: _previous, ...rest } = current ?? { enabled: true }
  return {
    ...config,
    systemEngines: {
      ...(config.systemEngines ?? {}),
      [engine]: { ...rest, ...(Object.keys(devices).length === 0 ? {} : { devices }) },
    },
  }
}

/** 设为某个引擎启用/停用；设备范围自定义时写设备字段补丁。 */
export function withEngineToggle(
  config: AgentConfig,
  scope: Scope,
  key: string,
  engine: ManagedEngine,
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
      ...target.engines[engine],
      enabled,
      ...(confirmed === undefined ? {} : { confirmed }),
    },
  }
  return withItemField(config, key, 'engines', engines)
}

/** 设备指令覆盖：append / replace；未选设备时写全局正文。 */
export function withInstructions(
  config: AgentConfig,
  scope: Scope,
  patch: { text?: AgentText; operation?: 'append' | 'replace' },
): AgentConfig {
  if (isGlobalScope(scope)) {
    return {
      ...config,
      instructions: {
        ...config.instructions,
        ...(patch.text === undefined ? {} : { text: patch.text }),
      },
    }
  }
  const current = config.deviceOverrides[scope]?.instructions
  const fields = { ...(current?.mode === 'custom' ? (current.fields ?? {}) : {}) }
  if (patch.text !== undefined) fields.text = patch.text
  if (patch.operation !== undefined) fields.operation = patch.operation
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: {
        ...(config.deviceOverrides[scope] ?? {}),
        instructions: { mode: 'custom', fields },
      },
    },
  }
}

export function withInstructionEngineAppend(
  config: AgentConfig,
  engine: ManagedEngine,
  text: string,
): AgentConfig {
  const byEngine = { ...(config.instructions.byEngine ?? {}) }
  if (text === '') delete byEngine[engine]
  else byEngine[engine] = { append: text }
  return {
    ...config,
    instructions: {
      text: config.instructions.text,
      ...(Object.keys(byEngine).length === 0 ? {} : { byEngine }),
    },
  }
}

export function withModelField(config: AgentConfig, field: string, value: unknown): AgentConfig {
  return { ...config, model: { ...config.model, [field]: value } as AgentConfig['model'] }
}

export function withDefaultModel(
  config: AgentConfig,
  engine: ManagedEngine,
  alias: string | undefined,
): AgentConfig {
  const defaultModels = { ...config.model.defaultModels }
  if (alias === undefined || alias === '') delete defaultModels[engine]
  else defaultModels[engine] = alias
  return { ...config, model: { ...config.model, defaultModels } }
}

/** agentConfig.v2：替换某个引擎的可选模型目录；空数组等价于删除该引擎的条目。 */
export function withModelCatalog(
  config: AgentConfig,
  engine: ManagedEngine,
  entries: readonly ModelEntry[],
): AgentConfig {
  const models = { ...(config.model.models ?? {}) }
  if (entries.length === 0) delete models[engine]
  else models[engine] = [...entries]
  const { models: _previous, ...rest } = config.model
  return {
    ...config,
    model: {
      ...rest,
      ...(Object.keys(models).length === 0 ? {} : { models }),
    } as AgentConfig['model'],
  }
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

// ---------------------------------------------------------------------------
// 校验与脏状态
// ---------------------------------------------------------------------------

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

/** 顶层条目差异；用于保存条计数与「切换范围不丢失」。 */
export function changedKeys(saved: AgentConfig, draft: AgentConfig): string[] {
  const keys = new Set<string>()
  const equal = (left: unknown, right: unknown): boolean =>
    JSON.stringify(left) === JSON.stringify(right)
  if (!equal(saved.model, draft.model)) keys.add('model')
  if (!equal(saved.providers, draft.providers)) keys.add('providers')
  if (!equal(saved.engineAuth, draft.engineAuth)) keys.add('engineAuth')
  if (!equal(saved.engines, draft.engines)) keys.add('engines')
  if (!equal(saved.engineVersions, draft.engineVersions)) keys.add('engineVersions')
  if (!equal(saved.instructions, draft.instructions)) keys.add('instructions')
  if (!equal(saved.systemEngines, draft.systemEngines)) keys.add('systemEngines')
  for (const kind of ['skill', 'mcp', 'agent'] as const) {
    const before = listFor(saved, kind)
    const after = listFor(draft, kind)
    const ids = new Set([...before.map(item => item.id), ...after.map(item => item.id)])
    for (const id of ids) {
      const left = before.find(item => item.id === id)
      const right = after.find(item => item.id === id)
      if (!equal(left, right)) keys.add(itemKey(kind, id))
    }
  }
  for (const [deviceId, overrides] of Object.entries(draft.deviceOverrides)) {
    if (!equal(saved.deviceOverrides[deviceId], overrides)) keys.add(`device:${deviceId}`)
  }
  for (const deviceId of Object.keys(saved.deviceOverrides)) {
    if (!equal(saved.deviceOverrides[deviceId], draft.deviceOverrides[deviceId])) {
      keys.add(`device:${deviceId}`)
    }
  }
  return [...keys]
}

export function isEmptyConfig(config: AgentConfig): boolean {
  return (
    config.rev === 0 &&
    config.model.name === '' &&
    config.model.baseUrl === '' &&
    (config.providers === undefined || config.providers.length === 0) &&
    config.engineAuth === undefined &&
    config.engineVersions === undefined &&
    config.skills.length === 0 &&
    config.mcp.length === 0 &&
    config.agents.length === 0 &&
    textValue(config.instructions.text) === '' &&
    Object.keys(config.deviceOverrides).length === 0
  )
}

/** 界面上把 blob 内容视为空（编辑器只处理内联正文）。 */
export function textValue(value: AgentText): string {
  return typeof value === 'string' ? value : ''
}

export function isBlob(value: AgentText): boolean {
  return typeof value !== 'string'
}

export function emptyAgentConfig(now: string): AgentConfig {
  return {
    rev: 0,
    updatedAt: now,
    model: {
      name: '',
      baseUrl: '',
      keySecret: { secretId: 'model.key' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
  }
}

// ---------------------------------------------------------------------------
// 键值表 / 附件
// ---------------------------------------------------------------------------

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
  return [...ids].sort()
}

/** 当前作用域内被选为 `provider` 模式且启用的引擎所引用的密钥 ID（用于缺失密钥提示）。 */
export function requiredProviderSecretIds(config: AgentConfig, scope: Scope): string[] {
  const providers = providersOf(config)
  if (providers.length === 0) return [config.model.keySecret.secretId]
  const used = new Set<string>()
  for (const engine of ENGINES) {
    const auth = engineAuthInScope(config, scope, engine)
    if (!auth.enabled || auth.mode !== 'provider') continue
    const provider =
      providers.find(item => item.id === auth.providerId) ?? providers[0]
    if (provider !== undefined) used.add(provider.keySecret.secretId)
  }
  return [...used]
}

export function engineStatusOf(
  deviceEngines: EngineStatusMap | undefined,
  liveEngines: EngineStatusMap | undefined,
): EngineStatusMap | undefined {
  return liveEngines ?? deviceEngines
}
