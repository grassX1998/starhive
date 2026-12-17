import { z } from 'zod'
import { nonEmptyStringSchema, timestampSchema } from '../common.js'
import { MAX_AGENT_INLINE_CONTENT_BYTES, MAX_EFFECTIVE_INSTRUCTIONS } from '../constants.js'
import { ENGINE_NAMES, MANAGED_ENGINES, type EngineName, type ManagedEngine } from '../engines.js'
import { engineCompat, type AgentConfigItemKind } from './derive.js'
import {
  agentConfigSchema,
  agentTextSchema,
  agentTextSize,
  effectiveBuiltinSkillsSchema,
  effectiveSystemEnginesSchema,
  engineAuthConfigSchema,
  engineAuthMapSchema,
  engineUseMapSchema,
  hostAgentConfigSchema,
  instructionsObjectSchema,
  isSkillSourceSubscribedOnDevice,
  mcpServerSchema,
  modelServiceSchema,
  opencodePluginConfigSchema,
  providerConfigSchema,
  skillSchema,
  subagentSchema,
  utf8ByteLength,
  type AgentConfig,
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
  type ModelService,
  type Skill,
  type SkillEnvOverrideValue,
  type SkillEnvValue,
  type SkillRepoSource,
  type Subagent,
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
    /** agentConfig.v7：Host Agent 全局默认模型配置。 */
    hostAgent: hostAgentConfigSchema.optional(),
  })
  .strict()

export const effectiveAgentConfigSchema = effectiveAgentConfigObjectSchema

export type EffectiveAgentConfig = z.infer<typeof effectiveAgentConfigSchema>

const ITEM_FIELD_KEYS: Record<AgentConfigItemKind, readonly string[]> = {
  skill: ['name', 'description', 'body', 'files', 'engines', 'env'],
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

/** 归一 Skill 自身声明的目标设备集（融合兼容字段 onlyDevice 与 v6 onlyDevices；空集表示不限制）。 */
export function skillTargetDevices(
  skill: Pick<Skill, 'onlyDevice' | 'onlyDevices'>,
): string[] | undefined {
  const set = new Set<string>()
  if (skill.onlyDevice !== undefined) set.add(skill.onlyDevice)
  if (skill.onlyDevices !== undefined) {
    for (const id of skill.onlyDevices) set.add(id)
  }
  return set.size > 0 ? [...set] : undefined
}

/**
 * 判断某 Skill 是否被指定设备订阅（不含单设备 off 覆写）：
 * 1. 仓库托管 Skill 若所属仓库源设置了 `devices`（非 undefined）且不含该设备 → 未订阅；
 * 2. Skill 自身 `onlyDevice` / `onlyDevices` 非空且不含该设备 → 未订阅。
 */
export function isSkillSubscribedOnDevice(
  config: Pick<AgentConfig, 'skillSources'>,
  skill: Pick<Skill, 'source' | 'onlyDevice' | 'onlyDevices'>,
  deviceId: string,
): boolean {
  if (skill.source !== undefined) {
    const source = config.skillSources?.find(item => item.id === skill.source!.sourceId)
    if (source !== undefined && !isSkillSourceSubscribedOnDevice(source, deviceId)) {
      return false
    }
  }
  const targets = skillTargetDevices(skill)
  if (targets !== undefined && !targets.includes(deviceId)) {
    return false
  }
  return true
}

/** 按键级合并 Skill 全局 env 与单设备覆写 env（null 表示屏蔽继承键；无剩余键时返回 undefined）。 */
export function mergeSkillEnv(
  base: Record<string, SkillEnvValue> | undefined,
  patch: Record<string, SkillEnvOverrideValue> | undefined,
): Record<string, SkillEnvValue> | undefined {
  if (patch === undefined) {
    return base !== undefined && Object.keys(base).length > 0 ? base : undefined
  }
  const merged: Record<string, SkillEnvValue> = { ...(base ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined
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
    if (key === 'env' && kind === 'skill') {
      const mergedEnv = mergeSkillEnv(
        (item as Skill).env,
        value as Record<string, SkillEnvOverrideValue> | undefined,
      )
      if (mergedEnv === undefined) delete copy.env
      else copy.env = mergedEnv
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
  skillSourceById?: ReadonlyMap<string, SkillRepoSource>,
): ResolvedItem<T>[] {
  const resolved: ResolvedItem<T>[] = []
  for (const item of items) {
    if (kind === 'skill') {
      const skill = item as Skill
      if (skill.source !== undefined) {
        const source = skillSourceById?.get(skill.source.sourceId)
        if (source !== undefined && !isSkillSourceSubscribedOnDevice(source, deviceId)) continue
      }
      const targets = skillTargetDevices(skill)
      if (targets !== undefined && !targets.includes(deviceId)) continue
    } else if (item.onlyDevice !== undefined && item.onlyDevice !== deviceId) {
      continue
    }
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
      const itemUse = merged.engines[engine]
      if (itemUse === undefined) continue
      const compat = engineCompat(kind, merged, engine)
      const enabled =
        (globalEngines[engine]?.enabled ?? true) &&
        itemUse.enabled &&
        compat.level !== 'off' &&
        !(compat.level === 'confirm' && itemUse.confirmed !== true)
      if (enabled) anyEnabled = true
      engines[engine] = {
        enabled,
        ...(itemUse.confirmed !== undefined ? { confirmed: itemUse.confirmed } : {}),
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
    if (kind === 'skill') {
      const skill = effective as Skill
      if (skill.env !== undefined && Object.keys(skill.env).length === 0) {
        delete (effective as { env?: unknown }).env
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

  const skillSourceById = new Map((config.skillSources ?? []).map(source => [source.id, source]))
  const skills = resolveItemList('skill', config.skills, deviceId, overrides, skillSourceById)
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
    ...(config.hostAgent === undefined ? {} : { hostAgent: config.hostAgent }),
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
  const engines = { ...config.engines } as Record<ManagedEngine, EngineUse | undefined>
  const hasAnyOverride = MANAGED_ENGINES.some(
    engine => overrides[`engineAuth:${engine}`] !== undefined,
  )
  const hasAuthConfig = config.engineAuth !== undefined || hasAnyOverride
  const engineAuth: Partial<Record<ManagedEngine, EngineAuthConfig>> = {}

  for (const engine of MANAGED_ENGINES) {
    const override = overrides[`engineAuth:${engine}`]
    if (override?.mode === 'off') {
      engines[engine] = { ...(engines[engine] ?? { enabled: true }), enabled: false }
    } else if (
      override?.mode === 'custom' &&
      override.fields !== undefined &&
      typeof override.fields.enabled === 'boolean'
    ) {
      engines[engine] = { ...(engines[engine] ?? { enabled: true }), enabled: override.fields.enabled }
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
    return MANAGED_ENGINES.some(engine => item.engines[engine]?.enabled === true)
  })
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

