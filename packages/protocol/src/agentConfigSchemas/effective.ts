import { z } from 'zod'
import { nonEmptyStringSchema, timestampSchema } from '../common.js'
import { MAX_AGENT_INLINE_CONTENT_BYTES, MAX_EFFECTIVE_INSTRUCTIONS } from '../constants.js'
import { ENGINE_NAMES, MANAGED_ENGINES, type EngineName, type ManagedEngine } from '../engines.js'
import {
  agentConfigSchema,
  agentTextSchema,
  agentTextSize,
  effectiveBuiltinSkillsSchema,
  effectiveSystemEnginesSchema,
  engineAuthConfigSchema,
  engineAuthMapSchema,
  engineCompat,
  engineUseMapSchema,
  instructionsObjectSchema,
  mcpServerSchema,
  modelServiceSchema,
  opencodePluginConfigSchema,
  providerConfigSchema,
  skillSchema,
  subagentSchema,
  utf8ByteLength,
  type AgentConfig,
  type AgentConfigItemKind,
  type AgentText,
  type BuiltinSkillSetting,
  type DeviceOverride,
  type EffectiveBuiltinSkill,
  type EffectiveBuiltinSkills,
  type EffectiveSystemEngines,
  type EngineAuthConfig,
  type EngineAuthMap,
  type EngineUse,
  type EngineUseMap,
  type Instructions,
  type McpServer,
  type ModelCatalog,
  type ModelService,
  type ProviderConfig,
  type SecretRef,
  type Skill,
  type Subagent,
  type SystemEngineSetting,
  type SystemEnginesConfig,
} from './model.js'

// ---------------------------------------------------------------------------
// 有效配置（resolveAgentConfig 输出；broker 按引擎转换成原生格式）
// ---------------------------------------------------------------------------

/** 有效配置的指令：设备追加若无法与内联正文直接拼接，则以 deviceAppend 保留（broker 拉 blob 后合并）。 */
export const effectiveInstructionsSchema = instructionsObjectSchema
  .extend({ deviceAppend: agentTextSchema.optional() })
  .strict()

const effectiveAgentConfigObjectSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
    deviceId: nonEmptyStringSchema.max(128),
    /** 设备级模型服务；设备覆盖为 off 时为 null。 */
    model: modelServiceSchema.nullable(),
    instructions: effectiveInstructionsSchema,
    engines: engineUseMapSchema,
    /** 三个引擎共用一份条目；每条目用 engines 标志表示生效引擎。 */
    skills: z.array(skillSchema),
    mcp: z.array(mcpServerSchema),
    agents: z.array(subagentSchema),
    /** engines.v2：系统引擎开关（已按设备解析）；未协商的 broker 投影掉，缺省 = 启用。 */
    systemEngines: effectiveSystemEnginesSchema.optional(),
    /** agentConfig.v3：可用 Provider 清单、本设备解析后的按引擎接入方式与 OpenCode 插件配置。 */
    providers: z.array(providerConfigSchema).max(32).optional(),
    engineAuth: engineAuthMapSchema.optional(),
    opencode: opencodePluginConfigSchema.optional(),
    /** agentConfig.v4：内置 Skills 在本设备的启停解析结果（缺省 = 全部启用）。 */
    builtinSkills: effectiveBuiltinSkillsSchema.optional(),
  })
  .strict()

export const effectiveAgentConfigSchema = effectiveAgentConfigObjectSchema

export type EffectiveAgentConfig = z.infer<typeof effectiveAgentConfigSchema>

const ITEM_FIELD_KEYS: Record<AgentConfigItemKind, readonly string[]> = {
  skill: ['name', 'description', 'body', 'files', 'engines'],
  mcp: ['name', 'transport', 'startupTimeoutSec', 'toolTimeoutSec', 'engines'],
  agent: [
    'name',
    'description',
    'prompt',
    'model',
    'modelByEngine',
    'tools',
    'engines',
  ],
}

function mergeEngineModelMap(
  base: Record<string, string | undefined> | undefined,
  patch: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> | undefined {
  if (patch === undefined) return base
  return { ...(base ?? {}), ...patch }
}

function mergeEngineUseMap(base: EngineUseMap, patch: unknown): EngineUseMap {
  if (patch === undefined || patch === null || typeof patch !== 'object') return base
  const merged = { ...base } as Record<string, EngineUse | undefined>
  for (const engine of ENGINE_NAMES) {
    const value = (patch as Record<string, unknown>)[engine]
    if (value === undefined || value === null || typeof value !== 'object') continue
    const prev = merged[engine] ?? { enabled: false }
    merged[engine] = { ...prev, ...(value as Partial<EngineUse>) }
  }
  return merged as EngineUseMap
}

/**
 * 字段级合并。只复制白名单字段；与全局值按引擎键合并 modelByEngine / defaultModels / engines，
 * 未知键（可能误放明文）不会进入有效配置。
 */
function mergeItemFields<T extends Skill | McpServer | Subagent>(
  kind: AgentConfigItemKind,
  item: T,
  fields: Record<string, unknown>,
): T {
  const allowed = ITEM_FIELD_KEYS[kind]
  const copy = { ...item } as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(fields)) {
    if (!allowed.includes(key)) continue
    if (key === 'engines') {
      copy.engines = mergeEngineUseMap((item as { engines: EngineUseMap }).engines, value)
      continue
    }
    if (key === 'modelByEngine' || key === 'defaultModels') {
      copy[key] = mergeEngineModelMap(
        (item as unknown as Record<string, Record<string, string | undefined> | undefined>)[key],
        value as Record<string, string | undefined> | undefined,
      )
      continue
    }
    copy[key] = value
  }
  return copy as T
}

function mergeModelFields(
  model: ModelService,
  fields: Record<string, unknown>,
): ModelService {
  const copy = { ...model } as unknown as Record<string, unknown>
  for (const [key, value] of Object.entries(fields)) {
    if (key === 'defaultModels') {
      copy.defaultModels = mergeEngineModelMap(
        model.defaultModels as Record<string, string | undefined>,
        value as Record<string, string | undefined> | undefined,
      )
      continue
    }
    if (key === 'name' || key === 'baseUrl' || key === 'keySecret') copy[key] = value
  }
  return copy as unknown as ModelService
}

interface ResolvedItem<T> {
  item: T
  fields?: Record<string, unknown>
}

function resolveItemList<T extends Skill | McpServer | Subagent>(
  kind: AgentConfigItemKind,
  items: readonly T[],
  deviceId: string,
  overrides: Record<string, DeviceOverride>,
): ResolvedItem<T>[] {
  const resolved: ResolvedItem<T>[] = []
  for (const item of items) {
    if (item.onlyDevice !== undefined && item.onlyDevice !== deviceId) continue
    const override = overrides[`${kind}:${item.id}`]
    if (override?.mode === 'off') continue
    if (override?.mode === 'custom' && override.fields !== undefined) {
      resolved.push({ item, fields: override.fields })
    } else {
      resolved.push({ item })
    }
  }
  return resolved
}

/**
 * 固定顺序：通用值 → 设备字段 patch → 引擎专属值（modelByEngine 按引擎键合并）
 * → enabled / confirmed（设备级 engines 设置生效）→ 兼容裁决。
 * 输出保持输入数组顺序，确保同一输入产生同一结果。
 */
function resolveEffectiveItems<T extends Skill | McpServer | Subagent>(
  kind: AgentConfigItemKind,
  resolved: readonly ResolvedItem<T>[],
  globalEngines: EngineUseMap,
  agyGlobalEnabled: boolean,
): T[] {
  const items: T[] = []
  for (const entry of resolved) {
    const merged =
      entry.fields === undefined ? entry.item : mergeItemFields(kind, entry.item, entry.fields)
    const engines = { ...merged.engines } as Record<string, EngineUse | undefined>
    let anyEnabled = false
    for (const engine of MANAGED_ENGINES) {
      const compat = engineCompat(kind, merged, engine)
      const enabled =
        globalEngines[engine].enabled &&
        merged.engines[engine].enabled &&
        compat.level !== 'off' &&
        !(compat.level === 'confirm' && merged.engines[engine].confirmed !== true)
      if (enabled) anyEnabled = true
      engines[engine] = {
        enabled,
        ...(merged.engines[engine].confirmed !== undefined
          ? { confirmed: merged.engines[engine].confirmed }
          : {}),
      }
    }
    if (merged.engines.agy !== undefined) {
      const agyCompat = engineCompat(kind, merged, 'agy')
      const agyEnabled =
        agyGlobalEnabled &&
        merged.engines.agy.enabled &&
        agyCompat.level !== 'off' &&
        !(agyCompat.level === 'confirm' && merged.engines.agy.confirmed !== true)
      if (agyEnabled) anyEnabled = true
      engines.agy = {
        enabled: agyEnabled,
        ...(merged.engines.agy.confirmed !== undefined
          ? { confirmed: merged.engines.agy.confirmed }
          : {}),
      }
    }
    if (!anyEnabled) continue
    const effective = { ...merged, engines: engines as EngineUseMap } as T
    if (kind === 'agent') {
      const agent = effective as Subagent
      if (agent.modelByEngine !== undefined) {
        // 保留 modelByEngine 供 broker 按引擎取值；model 仍是通用值。
      }
    }
    items.push(effective)
  }
  return items
}

const INSTRUCTIONS_JOIN = '\n\n'

function joinInlineInstructions(base: string, extra: string): string {
  return [base, extra].filter(part => part.length > 0).join(INSTRUCTIONS_JOIN)
}

interface ResolvedInstructions {
  text: AgentText
  byEngine?: Instructions['byEngine']
  deviceAppend?: AgentText
}

function resolveInstructions(
  config: AgentConfig,
  override: DeviceOverride | undefined,
): ResolvedInstructions {
  if (override?.mode === 'off') return { text: '' }
  if (override?.mode !== 'custom' || override.fields === undefined) {
    return { text: config.instructions.text, byEngine: config.instructions.byEngine }
  }
  const fields = override.fields
  const text = (fields.text as AgentText | undefined) ?? ''
  const operation = fields.operation === 'replace' ? 'replace' : 'append'
  if (operation === 'replace') {
    return { text, byEngine: config.instructions.byEngine }
  }
  if (typeof config.instructions.text === 'string' && typeof text === 'string') {
    const joined = joinInlineInstructions(config.instructions.text, text)
    // 拼接后仍在内联限额内才内联；否则保留 deviceAppend，由 broker 拉 blob 后合并。
    if (utf8ByteLength(joined) <= MAX_AGENT_INLINE_CONTENT_BYTES) {
      return { text: joined, byEngine: config.instructions.byEngine }
    }
  }
  // 至少一侧是 blob 或拼接后超限：保留全局正文，由 effective.deviceAppend 指示追加内容。
  return {
    text: config.instructions.text,
    byEngine: config.instructions.byEngine,
    deviceAppend: text,
  }
}

/**
 * 解析设备的有效 Agent 配置。
 *
 * - inherit 继承全局；custom 做字段级合并；off 剔除。
 * - onlyDevice 条目不出现在其他设备上。
 * - 兼容为 off 的项把对应引擎置为 enabled:false；confirm 未确认同理。
 * - 输出只含 SecretRef，不读取、不生成任何明文密钥；条目只保留一份，用 engines 标志区分。
 */
export function resolveAgentConfig(config: AgentConfig, deviceId: string): EffectiveAgentConfig {
  const overrides = config.deviceOverrides[deviceId] ?? {}

  const modelOverride = overrides.model
  let model: ModelService | null = config.model
  if (modelOverride?.mode === 'off') model = null
  else if (modelOverride?.mode === 'custom' && modelOverride.fields !== undefined) {
    model = mergeModelFields(config.model, modelOverride.fields)
  }

  const instructions = resolveInstructions(config, overrides.instructions)

  const skills = resolveItemList('skill', config.skills, deviceId, overrides)
  const mcp = resolveItemList('mcp', config.mcp, deviceId, overrides)
  const agents = resolveItemList('agent', config.agents, deviceId, overrides)
  const systemEngines = resolveEffectiveSystemEngines(config, deviceId)
  const agyGlobalEnabled = resolveSystemEngineEnabled(config, 'agy', deviceId)
  const { engines: resolvedEngines, engineAuth } = resolveEngineAuthForDevice(config, overrides)
  const builtinSkills = resolveBuiltinSkillsForDevice(config, overrides)

  return {
    rev: config.rev,
    updatedAt: config.updatedAt,
    deviceId,
    model,
    instructions,
    engines: resolvedEngines,
    skills: resolveEffectiveItems('skill', skills, resolvedEngines, agyGlobalEnabled),
    mcp: resolveEffectiveItems('mcp', mcp, resolvedEngines, agyGlobalEnabled),
    agents: resolveEffectiveItems('agent', agents, resolvedEngines, agyGlobalEnabled),
    ...(systemEngines === undefined ? {} : { systemEngines }),
    ...(config.providers === undefined ? {} : { providers: config.providers }),
    ...(engineAuth === undefined ? {} : { engineAuth }),
    ...(config.opencode === undefined ? {} : { opencode: config.opencode }),
    ...(builtinSkills === undefined ? {} : { builtinSkills }),
  }
}

function resolveBuiltinSkillsForDevice(
  config: AgentConfig,
  overrides: Record<string, DeviceOverride>,
): EffectiveBuiltinSkills | undefined {
  const skillIds = new Set<string>(Object.keys(config.builtinSkills ?? {}))
  for (const key of Object.keys(overrides)) {
    if (key.startsWith('builtinSkill:')) {
      skillIds.add(key.slice('builtinSkill:'.length))
    }
  }
  if (skillIds.size === 0) return undefined

  const result: EffectiveBuiltinSkills = {}
  for (const skillId of [...skillIds].sort()) {
    const base = config.builtinSkills?.[skillId]
    const override = overrides[`builtinSkill:${skillId}`]
    if (override?.mode === 'off') {
      result[skillId] = { enabled: false, engines: {} }
      continue
    }
    const fields =
      override?.mode === 'custom'
        ? (override.fields as BuiltinSkillSetting | undefined)
        : undefined
    const enabled = fields?.enabled ?? base?.enabled ?? true
    const engines: EffectiveBuiltinSkill['engines'] = {}
    for (const engine of ENGINE_NAMES) {
      const value = fields?.engines?.[engine]?.enabled ?? base?.engines?.[engine]?.enabled
      if (value !== undefined) engines[engine] = value
    }
    if (!enabled || Object.keys(engines).length > 0) {
      result[skillId] = { enabled, engines }
    }
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** 有效配置下某内置 Skill 对指定 Agent 插件是否启用（缺省 = 启用）。 */
export function isBuiltinSkillEnabledInEffective(
  config: Pick<EffectiveAgentConfig, 'builtinSkills'>,
  skillId: string,
  engine: EngineName,
): boolean {
  const setting = config.builtinSkills?.[skillId]
  if (setting === undefined) return true
  if (!setting.enabled) return false
  return setting.engines[engine] ?? true
}

/** 某 Agent 插件是否启用了版本自动热更新（按插件覆盖 → 全局默认 → false）。 */
export function isEngineAutoUpdateEnabled(
  config: Pick<AgentConfig, 'engineAutoUpdate'>,
  engine: EngineName,
): boolean {
  const autoUpdate = config.engineAutoUpdate
  if (autoUpdate === undefined) return false
  return autoUpdate.byEngine?.[engine]?.enabled ?? autoUpdate.enabled
}

function resolveEngineAuthForDevice(
  config: AgentConfig,
  overrides: Record<string, DeviceOverride>,
): { engines: EngineUseMap; engineAuth?: EngineAuthMap } {
  const engines = { ...config.engines } as Record<ManagedEngine, EngineUse>
  const hasAnyOverride = MANAGED_ENGINES.some(
    engine => overrides[`engineAuth:${engine}`] !== undefined,
  )
  const hasAuthConfig = config.engineAuth !== undefined || hasAnyOverride
  const engineAuth: Partial<Record<ManagedEngine, EngineAuthConfig>> = {}

  for (const engine of MANAGED_ENGINES) {
    const override = overrides[`engineAuth:${engine}`]
    if (override?.mode === 'off') {
      engines[engine] = { ...engines[engine], enabled: false }
    } else if (
      override?.mode === 'custom' &&
      override.fields !== undefined &&
      typeof override.fields.enabled === 'boolean'
    ) {
      engines[engine] = { ...engines[engine], enabled: override.fields.enabled }
    }

    if (!hasAuthConfig) continue
    const base = config.engineAuth?.[engine]
    const fields = override?.mode === 'custom' ? override.fields : undefined
    let merged: EngineAuthConfig | undefined
    if (base !== undefined || fields !== undefined) {
      const resolvedMode =
        (fields?.mode as EngineAuthConfig['mode'] | undefined) ?? base?.mode ?? 'provider'
      const sameModeAsBase = base !== undefined && resolvedMode === base.mode
      const resolvedProviderId =
        resolvedMode === 'provider'
          ? ((fields?.providerId as string | undefined) ??
            (sameModeAsBase ? base?.providerId : undefined))
          : undefined
      const resolvedDefaultModel =
        (fields?.defaultModel as string | undefined) ??
        (sameModeAsBase ? base?.defaultModel : undefined)
      merged = {
        mode: resolvedMode,
        ...(resolvedProviderId !== undefined ? { providerId: resolvedProviderId } : {}),
        ...(resolvedDefaultModel !== undefined ? { defaultModel: resolvedDefaultModel } : {}),
      }
    }
    if (merged !== undefined) {
      // 保留 schema 校验（剔除无效字段）。
      const parsed = engineAuthConfigSchema.safeParse(merged)
      if (parsed.success) engineAuth[engine] = parsed.data
    }
  }

  return {
    engines: engines as EngineUseMap,
    ...(Object.keys(engineAuth).length > 0 ? { engineAuth } : {}),
  }
}

/**
 * 系统引擎在某设备上是否启用（A3）：设备覆盖 → 全局 enabled → 缺省启用。
 */
export function resolveSystemEngineEnabled(
  config: Pick<AgentConfig, 'systemEngines'>,
  engine: SystemEngineKey,
  deviceId: string,
): boolean {
  const setting = config.systemEngines?.[engine]
  if (setting === undefined) return true
  return setting.devices?.[deviceId]?.enabled ?? setting.enabled
}

type SystemEngineKey = keyof SystemEnginesConfig

/**
 * 有效配置的 systemEngines：只有存储里写过对应引擎才输出（缺省 = 启用，省略不改变语义，
 * 也让未写过 systemEngines 的配置保持旧的有效配置形状）。
 */
function resolveEffectiveSystemEngines(
  config: AgentConfig,
  deviceId: string,
): EffectiveSystemEngines | undefined {
  if (config.systemEngines?.agy === undefined) return undefined
  return { agy: { enabled: resolveSystemEngineEnabled(config, 'agy', deviceId) } }
}

/** 有效配置下系统引擎是否启用；缺省 = 启用（A3/A5）。 */
export function isSystemEngineEnabled(
  config: Pick<EffectiveAgentConfig, 'systemEngines'>,
  engine: SystemEngineKey,
): boolean {
  return config.systemEngines?.[engine]?.enabled ?? true
}

/**
 * agy 的 MCP 集合：
 * - 若条目显式配置了 `item.engines.agy`，严格遵循该独立开关；
 * - 历史配置缺省 `item.engines.agy` 时，兼容回落到派生规则（任一其他引擎启用且非 SSE）。
 */
export function resolveAgyMcpServers(config: Pick<EffectiveAgentConfig, 'mcp'>): McpServer[] {
  return config.mcp.filter(item => {
    if (engineCompat('mcp', item, 'agy').level === 'off') return false
    if (item.engines.agy !== undefined) return item.engines.agy.enabled
    return MANAGED_ENGINES.some(engine => item.engines[engine].enabled)
  })
}

/**
 * 投影掉模型目录（agentConfig.v2 未协商的对端）。
 * 默认模型 `defaultModels` 不受影响；返回新对象，不修改输入。
 */
export function projectModelServiceWithoutModels(model: ModelService): ModelService {
  if (model.models === undefined) return model
  const { models: _models, ...rest } = model
  return rest
}

/** 未协商 agentConfig.v2 的 Web GET：配置里去掉 models。 */
export function projectAgentConfigWithoutModels(config: AgentConfig): AgentConfig {
  if (config.model.models === undefined) return config
  return { ...config, model: projectModelServiceWithoutModels(config.model) }
}

/** 未协商 agentConfig.v2 的 broker：下发的有效配置去掉 models。 */
export function projectEffectiveAgentConfigWithoutModels(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  if (config.model === null || config.model.models === undefined) return config
  return { ...config, model: projectModelServiceWithoutModels(config.model) }
}

/** 未协商 engines.v2 的 Web GET：配置里去掉顶层 systemEngines 与 engineVersions.agy（A3）。 */
export function projectAgentConfigWithoutSystemEngines(config: AgentConfig): AgentConfig {
  const hasSystem = config.systemEngines !== undefined
  const hasAgyVersion = config.engineVersions?.agy !== undefined
  if (!hasSystem && !hasAgyVersion) return config
  const { systemEngines: _systemEngines, ...rest } = config
  if (!hasAgyVersion || rest.engineVersions === undefined) return rest
  const { agy: _agy, ...otherVersions } = rest.engineVersions
  if (Object.keys(otherVersions).length === 0) {
    const { engineVersions: _ev, ...withoutEv } = rest
    return withoutEv
  }
  return { ...rest, engineVersions: otherVersions }
}

/** 未协商 engines.v2 的 broker：apply 的有效配置去掉 systemEngines（A3/A4）。 */
export function projectEffectiveAgentConfigWithoutSystemEngines(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  if (config.systemEngines === undefined) return config
  const { systemEngines: _systemEngines, ...rest } = config
  return rest
}

/**
 * 删掉 systemEngines 里已不存在的设备键（A3）。`knownDeviceIds` 为 gateway 当前设备集合；
 * devices 变空时去掉该字段。返回新对象，不修改输入。
 */
export function pruneSystemEngineDevices(
  systemEngines: SystemEnginesConfig,
  knownDeviceIds: Iterable<string>,
): SystemEnginesConfig {
  const known = new Set(knownDeviceIds)
  const result: SystemEnginesConfig = {}
  for (const [engine, setting] of Object.entries(systemEngines) as [
    SystemEngineKey,
    SystemEngineSetting | undefined,
  ][]) {
    if (setting === undefined) continue
    if (setting.devices === undefined) {
      result[engine] = { ...setting }
      continue
    }
    const devices = Object.fromEntries(
      Object.entries(setting.devices).filter(([deviceId]) => known.has(deviceId)),
    )
    const { devices: _devices, ...rest } = setting
    result[engine] = Object.keys(devices).length > 0 ? { ...rest, devices } : rest
  }
  return result
}

/** 未协商 engines.v2 的 Web PUT（A3）：保留磁盘上的 systemEngines 与 engineVersions.agy 并清理已不存在设备键。 */
export function preserveSystemEnginesOnLegacyPut(
  incoming: AgentConfig,
  stored: Pick<AgentConfig, 'systemEngines' | 'engineVersions'>,
  knownDeviceIds: Iterable<string>,
): AgentConfig {
  const { systemEngines: _dropped, ...rest } = incoming
  let next: AgentConfig = rest
  if (stored.systemEngines !== undefined) {
    next = { ...next, systemEngines: pruneSystemEngineDevices(stored.systemEngines, knownDeviceIds) }
  }
  if (stored.engineVersions?.agy !== undefined) {
    next = {
      ...next,
      engineVersions: {
        ...(next.engineVersions ?? {}),
        agy: stored.engineVersions.agy,
      },
    }
  }
  return next
}

function projectModelCatalogWithoutPricing(
  catalog: ModelCatalog | undefined,
): ModelCatalog | undefined {
  if (catalog === undefined) return undefined
  let changed = false
  const next: ModelCatalog = {}
  for (const engine of MANAGED_ENGINES) {
    const list = catalog[engine]
    if (list === undefined) continue
    next[engine] = list.map(entry => {
      if (entry.pricing === undefined && entry.protocols === undefined) return entry
      changed = true
      const { pricing: _pricing, protocols: _protocols, ...rest } = entry
      return rest
    })
  }
  return changed ? next : catalog
}

function projectModelServiceWithoutPricing(model: ModelService): ModelService {
  const models = projectModelCatalogWithoutPricing(model.models)
  if (models === model.models) return model
  return models === undefined ? model : { ...model, models }
}

/** 未协商 agentConfig.v3 的 Web GET：剥离 providers / engineAuth / engineVersions / opencode 与模型 pricing。 */
export function projectAgentConfigWithoutV3(config: AgentConfig): AgentConfig {
  const model = projectModelServiceWithoutPricing(config.model)
  const hasV3Top =
    config.providers !== undefined ||
    config.engineAuth !== undefined ||
    config.engineVersions !== undefined ||
    config.opencode !== undefined
  const hasEngineAuthOverride = Object.values(config.deviceOverrides).some(map =>
    Object.keys(map).some(key => key.startsWith('engineAuth:')),
  )
  if (!hasV3Top && !hasEngineAuthOverride && model === config.model) return config
  const {
    providers: _providers,
    engineAuth: _engineAuth,
    engineVersions: _engineVersions,
    opencode: _opencode,
    ...rest
  } = config
  const deviceOverrides: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, overrides] of Object.entries(rest.deviceOverrides)) {
    const filtered = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => !key.startsWith('engineAuth:')),
    )
    if (Object.keys(filtered).length > 0) deviceOverrides[deviceId] = filtered
  }
  return { ...rest, model, deviceOverrides }
}

/** 未协商 agentConfig.v3 的 broker：剥离 providers / engineAuth / opencode 与模型 pricing。 */
export function projectEffectiveAgentConfigWithoutV3(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const model = config.model === null ? null : projectModelServiceWithoutPricing(config.model)
  const hasV3Top =
    config.providers !== undefined ||
    config.engineAuth !== undefined ||
    config.opencode !== undefined
  if (!hasV3Top && model === config.model) return config
  const { providers: _providers, engineAuth: _engineAuth, opencode: _opencode, ...rest } = config
  return { ...rest, model }
}

/** 未协商 agentConfig.v3 的 Web PUT：从磁盘保留 providers / engineAuth / engineVersions / opencode 及 pricing。 */
export function preserveAgentConfigV3OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next: AgentConfig = { ...incoming }
  if (stored.providers !== undefined) next = { ...next, providers: stored.providers }
  if (stored.engineAuth !== undefined) next = { ...next, engineAuth: stored.engineAuth }
  if (stored.engineVersions !== undefined) next = { ...next, engineVersions: stored.engineVersions }
  if (stored.opencode !== undefined) next = { ...next, opencode: stored.opencode }
  // 保留磁盘模型目录上的 pricing。
  if (next.model.models !== undefined && stored.model.models !== undefined) {
    const updatedCatalog: ModelCatalog = { ...next.model.models }
    for (const engine of MANAGED_ENGINES) {
      const list = updatedCatalog[engine]
      const storedList = stored.model.models[engine]
      if (list === undefined || storedList === undefined) continue
      const metaById = new Map(
        storedList
          .filter(item => item.pricing !== undefined || item.protocols !== undefined)
          .map(item => [item.id, item]),
      )
      updatedCatalog[engine] = list.map(entry => {
        const prev = metaById.get(entry.id)
        if (prev === undefined) return entry
        const pricing = entry.pricing ?? prev.pricing
        const protocols = entry.protocols ?? prev.protocols
        return {
          ...entry,
          ...(pricing === undefined ? {} : { pricing }),
          ...(protocols === undefined ? {} : { protocols }),
        }
      })
    }
    next = { ...next, model: { ...next.model, models: updatedCatalog } }
  }
  return next
}


/** 未协商 agentConfig.v4 的 Web GET：剥离 builtinSkills、engineAutoUpdate、instructions.byEngine.agy 与 builtinSkill:* 设备覆盖。 */
export function projectAgentConfigWithoutV4(config: AgentConfig): AgentConfig {
  const hasAgyAppend = config.instructions.byEngine?.agy !== undefined
  const hasV4Top = config.builtinSkills !== undefined || config.engineAutoUpdate !== undefined
  const hasBuiltinOverride = Object.values(config.deviceOverrides).some(map =>
    Object.keys(map).some(key => key.startsWith('builtinSkill:')),
  )
  if (!hasAgyAppend && !hasV4Top && !hasBuiltinOverride) return config

  const {
    builtinSkills: _builtinSkills,
    engineAutoUpdate: _engineAutoUpdate,
    ...rest
  } = config

  let instructions = rest.instructions
  if (hasAgyAppend && instructions.byEngine !== undefined) {
    const { agy: _agy, ...otherEngines } = instructions.byEngine
    instructions =
      Object.keys(otherEngines).length > 0
        ? { ...instructions, byEngine: otherEngines }
        : { text: instructions.text }
  }

  let deviceOverrides = rest.deviceOverrides
  if (hasBuiltinOverride) {
    const nextOverrides: AgentConfig['deviceOverrides'] = {}
    for (const [deviceId, overrides] of Object.entries(rest.deviceOverrides)) {
      const filtered = Object.fromEntries(
        Object.entries(overrides).filter(([key]) => !key.startsWith('builtinSkill:')),
      )
      if (Object.keys(filtered).length > 0) nextOverrides[deviceId] = filtered
    }
    deviceOverrides = nextOverrides
  }

  return { ...rest, instructions, deviceOverrides }
}

/** 未协商 agentConfig.v4 的 broker：剥离 effective.builtinSkills 与 instructions.byEngine.agy。 */
export function projectEffectiveAgentConfigWithoutV4(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const hasAgyAppend = config.instructions.byEngine?.agy !== undefined
  const hasBuiltinSkills = config.builtinSkills !== undefined
  if (!hasAgyAppend && !hasBuiltinSkills) return config
  const { builtinSkills: _builtinSkills, ...rest } = config
  let instructions = rest.instructions
  if (hasAgyAppend && instructions.byEngine !== undefined) {
    const { agy: _agy, ...otherEngines } = instructions.byEngine
    const { byEngine: _oldByEngine, ...instRest } = instructions
    instructions =
      Object.keys(otherEngines).length > 0
        ? { ...instRest, byEngine: otherEngines }
        : instRest
  }
  return { ...rest, instructions }
}

/** 未协商 agentConfig.v4 的 Web PUT：从磁盘保留 builtinSkills、engineAutoUpdate、byEngine.agy 与 builtinSkill:* 覆盖。 */
export function preserveAgentConfigV4OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next: AgentConfig = { ...incoming }
  if (stored.builtinSkills !== undefined) next = { ...next, builtinSkills: stored.builtinSkills }
  if (stored.engineAutoUpdate !== undefined) {
    next = { ...next, engineAutoUpdate: stored.engineAutoUpdate }
  }
  if (stored.instructions.byEngine?.agy !== undefined) {
    next = {
      ...next,
      instructions: {
        ...next.instructions,
        byEngine: {
          ...(next.instructions.byEngine ?? {}),
          agy: stored.instructions.byEngine.agy,
        },
      },
    }
  }
  const mergedOverrides: AgentConfig['deviceOverrides'] = { ...next.deviceOverrides }
  for (const [deviceId, storedMap] of Object.entries(stored.deviceOverrides)) {
    const preserved = Object.entries(storedMap).filter(([key]) => key.startsWith('builtinSkill:'))
    if (preserved.length === 0) continue
    mergedOverrides[deviceId] = {
      ...(mergedOverrides[deviceId] ?? {}),
      ...Object.fromEntries(preserved),
    }
  }
  return { ...next, deviceOverrides: mergedOverrides }
}


function effectiveInstructionBytes(
  config: AgentConfig,
  effective: EffectiveAgentConfig,
  engine: EngineName,
): number {
  const parts: AgentText[] = [effective.instructions.text]
  if (effective.instructions.deviceAppend !== undefined) {
    parts.push(effective.instructions.deviceAppend)
  }
  const append = effective.instructions.byEngine?.[engine]?.append
  if (append !== undefined) parts.push(append)
  const nonEmpty = parts.filter(part =>
    typeof part === 'string' ? part.length > 0 : part.size > 0,
  )
  const separators = Math.max(0, nonEmpty.length - 1) * INSTRUCTIONS_JOIN.length
  return nonEmpty.reduce((sum, part) => sum + agentTextSize(part), separators)
}

export interface AgentConfigValidationError {
  path: string
  message: string
}

export type AgentConfigValidationResult =
  | { ok: true }
  | { ok: false; errors: AgentConfigValidationError[] }

/**
 * gateway 写库前的总校验：解析全局配置与每台有覆盖的设备，再用最终 schema 校验输出，
 * 并检查单引擎合并指令 ≤ MAX_EFFECTIVE_INSTRUCTIONS。返回结构化错误（不抛异常）。
 */
export function validateAgentConfig(value: unknown): AgentConfigValidationResult {
  const parsed = agentConfigSchema.safeParse(value)
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.map(issue => ({
        path: issue.path.join('.'),
        message: issue.message,
      })),
    }
  }
  const config = parsed.data
  const errors: AgentConfigValidationError[] = []
  const deviceIds = ['__global__', ...Object.keys(config.deviceOverrides)]
  for (const deviceId of deviceIds) {
    const effective = resolveAgentConfig(config, deviceId)
    const checked = effectiveAgentConfigSchema.safeParse(effective)
    if (!checked.success) {
      for (const issue of checked.error.issues) {
        errors.push({
          path: `devices.${deviceId}.${issue.path.join('.')}`,
          message: issue.message,
        })
      }
      continue
    }
    for (const engine of ENGINE_NAMES) {
      const bytes = effectiveInstructionBytes(config, effective, engine)
      if (bytes > MAX_EFFECTIVE_INSTRUCTIONS) {
        errors.push({
          path: `devices.${deviceId}.instructions.${engine}`,
          message: `effective instructions exceed ${MAX_EFFECTIVE_INSTRUCTIONS} bytes`,
        })
      }
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}

