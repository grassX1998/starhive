import { z } from 'zod'
import { nonEmptyStringSchema, timestampSchema } from '../common.js'
import { MAX_AGENT_INLINE_CONTENT_BYTES, MAX_EFFECTIVE_INSTRUCTIONS } from '../constants.js'
import { ENGINE_NAMES, type EngineName } from '../engines.js'
import { engineCompat, type AgentConfigItemKind } from './derive.js'
import {
  agentConfigSchema,
  agentTextSchema,
  agentTextSize,
  agyEngineConfigSchema,
  engineConfigSchema,
  enginesConfigSchema,
  hostAgentConfigSchema,
  instructionsObjectSchema,
  isSkillSourceSubscribedOnDevice,
  mcpServerSchema,
  providerConfigSchema,
  skillSchema,
  subscriptionAccountsSchema,
  utf8ByteLength,
  type AgentConfig,
  type AgentText,
  type DeviceOverride,
  type EngineConfig,
  type EngineUse,
  type EngineUseMap,
  type EnginesConfig,
  type McpServer,
  type Skill,
  type SkillEnvValue,
  type SkillRepoSource,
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
    engines: enginesConfigSchema,
    providers: z.array(providerConfigSchema).max(32).optional(),
    accounts: subscriptionAccountsSchema.optional(),
    hostAgent: hostAgentConfigSchema.optional(),
    instructions: effectiveInstructionsSchema,
    skills: z.array(skillSchema),
    mcp: z.array(mcpServerSchema),
  })
  .strict()

export const effectiveAgentConfigSchema = effectiveAgentConfigObjectSchema

export type EffectiveAgentConfig = z.infer<typeof effectiveAgentConfigSchema>

const ITEM_FIELD_KEYS: Record<AgentConfigItemKind, readonly string[]> = {
  skill: ['name', 'description', 'body', 'files', 'engines', 'env'],
  mcp: ['name', 'transport', 'startupTimeoutSec', 'toolTimeoutSec', 'engines'],
}

/** 归一条目声明的目标设备集（空集表示不限制）。 */
export function skillTargetDevices(
  item: Pick<Skill | McpServer, 'onlyDevices'>,
): string[] | undefined {
  if (item.onlyDevices === undefined || item.onlyDevices.length === 0) return undefined
  return [...new Set(item.onlyDevices)]
}

/**
 * 判断某 Skill 是否被指定设备订阅（不含单设备 off 覆写）：
 * 1. 仓库托管 Skill 若所属仓库源设置了 `devices`（非 undefined）且不含该设备 → 未订阅；
 * 2. Skill 自身 `onlyDevices` 非空且不含该设备 → 未订阅。
 */
export function isSkillSubscribedOnDevice(
  config: Pick<AgentConfig, 'skillSources'>,
  skill: Pick<Skill, 'source' | 'onlyDevices'>,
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

/** 平面键值合并 Skill 全局 env 与单设备覆写 env（无剩余键时返回 undefined）。 */
export function mergeSkillEnv(
  base: Record<string, SkillEnvValue> | undefined,
  patch: Record<string, SkillEnvValue> | undefined,
): Record<string, SkillEnvValue> | undefined {
  if (patch === undefined) {
    return base !== undefined && Object.keys(base).length > 0 ? base : undefined
  }
  const merged: Record<string, SkillEnvValue> = { ...(base ?? {}), ...patch }
  return Object.keys(merged).length > 0 ? merged : undefined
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
 * 字段级合并。只复制白名单字段；未知键（可能误放明文）不会进入有效配置。
 */
function mergeItemFields<T extends Skill | McpServer>(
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
        value as Record<string, SkillEnvValue> | undefined,
      )
      if (mergedEnv === undefined) delete copy.env
      else copy.env = mergedEnv
      continue
    }
    copy[key] = value
  }
  return copy as T
}

interface ResolvedItem<T> {
  item: T
  fields?: Record<string, unknown>
}

function resolveItemList<T extends Skill | McpServer>(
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
    }
    const targets = skillTargetDevices(item)
    if (targets !== undefined && !targets.includes(deviceId)) continue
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
 * 固定顺序：通用值 → 设备字段 patch → 引擎启用裁决 → 兼容裁决。
 * 输出保持输入数组顺序，确保同一输入产生同一结果。
 */
function resolveEffectiveItems<T extends Skill | McpServer>(
  kind: AgentConfigItemKind,
  resolved: readonly ResolvedItem<T>[],
  resolvedEngines: EnginesConfig,
): T[] {
  const items: T[] = []
  for (const entry of resolved) {
    const merged =
      entry.fields === undefined ? entry.item : mergeItemFields(kind, entry.item, entry.fields)
    const engines = { ...merged.engines } as Record<string, EngineUse | undefined>
    let anyEnabled = false
    for (const engine of ENGINE_NAMES) {
      const itemUse = merged.engines[engine]
      if (itemUse === undefined) continue
      const compat = engineCompat(kind, merged, engine)
      const enabled =
        resolvedEngines[engine].enabled &&
        itemUse.enabled &&
        compat.level !== 'off' &&
        !(compat.level === 'confirm' && itemUse.confirmed !== true)
      if (enabled) anyEnabled = true
      engines[engine] = {
        enabled,
        ...(itemUse.confirmed !== undefined ? { confirmed: itemUse.confirmed } : {}),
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
  deviceAppend?: AgentText
}

function resolveInstructions(
  config: AgentConfig,
  override: DeviceOverride | undefined,
): ResolvedInstructions {
  if (override?.mode === 'off') return { text: '' }
  if (override?.mode !== 'custom' || override.fields === undefined) {
    return { text: config.instructions.text }
  }
  const fields = override.fields
  const text = (fields.text as AgentText | undefined) ?? ''
  const operation = fields.operation === 'replace' ? 'replace' : 'append'
  if (operation === 'replace') {
    return { text }
  }
  if (typeof config.instructions.text === 'string' && typeof text === 'string') {
    const joined = joinInlineInstructions(config.instructions.text, text)
    if (utf8ByteLength(joined) <= MAX_AGENT_INLINE_CONTENT_BYTES) {
      return { text: joined }
    }
  }
  return {
    text: config.instructions.text,
    deviceAppend: text,
  }
}

function resolveEnginesForDevice(
  config: AgentConfig,
  overrides: Record<string, DeviceOverride>,
): EnginesConfig {
  const resolveSingle = (engine: EngineName): EngineConfig => {
    const base = config.engines[engine]
    const override = overrides[`engine:${engine}`]
    if (override?.mode === 'off') {
      return { ...base, enabled: false }
    }
    if (override?.mode !== 'custom' || override.fields === undefined) {
      return { ...base }
    }
    const fields = override.fields
    const enabled = typeof fields.enabled === 'boolean' ? fields.enabled : base.enabled
    const authMode =
      engine === 'agy'
        ? 'subscription'
        : ((fields.authMode as EngineConfig['authMode'] | undefined) ?? base.authMode)
    const sameMode = authMode === base.authMode
    const baseProviderId = 'providerId' in base ? base.providerId : undefined
    const providerId =
      authMode === 'provider'
        ? ((fields.providerId as string | undefined) ??
          (sameMode ? baseProviderId : undefined))
        : undefined
    const defaultModel =
      (fields.defaultModel as string | undefined) ??
      (sameMode ? base.defaultModel : undefined)
    const merged: EngineConfig = {
      enabled,
      authMode,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    }
    const schema = engine === 'agy' ? agyEngineConfigSchema : engineConfigSchema
    const parsed = schema.safeParse(merged)
    return parsed.success ? parsed.data : { ...base }
  }

  return {
    agy: resolveSingle('agy') as EnginesConfig['agy'],
    codex: resolveSingle('codex'),
    dsh: resolveSingle('dsh'),
  }
}

/**
 * 解析设备的有效 Agent 配置。
 *
 * - inherit 继承全局；custom 做字段级合并；off 剔除。
 * - onlyDevices 条目不出现在其他设备上。
 * - 兼容为 off 的项把对应引擎置为 enabled:false；confirm 未确认同理。
 * - 输出只含 SecretRef，不读取、不生成任何明文密钥；条目只保留一份，用 engines 标志区分。
 */
export function resolveAgentConfig(config: AgentConfig, deviceId: string): EffectiveAgentConfig {
  const overrides = config.deviceOverrides[deviceId] ?? {}
  const instructions = resolveInstructions(config, overrides.instructions)
  const resolvedEngines = resolveEnginesForDevice(config, overrides)

  const skillSourceById = new Map((config.skillSources ?? []).map(source => [source.id, source]))
  const skills = resolveItemList('skill', config.skills, deviceId, overrides, skillSourceById)
  const mcp = resolveItemList('mcp', config.mcp, deviceId, overrides)

  return {
    rev: config.rev,
    updatedAt: config.updatedAt,
    deviceId,
    engines: resolvedEngines,
    ...(config.providers === undefined ? {} : { providers: config.providers }),
    ...(config.accounts === undefined ? {} : { accounts: config.accounts }),
    ...(config.hostAgent === undefined ? {} : { hostAgent: config.hostAgent }),
    instructions,
    skills: resolveEffectiveItems('skill', skills, resolvedEngines),
    mcp: resolveEffectiveItems('mcp', mcp, resolvedEngines),
  }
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
    return item.engines.codex?.enabled === true || item.engines.dsh?.enabled === true
  })
}

function effectiveInstructionBytes(effective: EffectiveAgentConfig): number {
  const parts: AgentText[] = [effective.instructions.text]
  if (effective.instructions.deviceAppend !== undefined) {
    parts.push(effective.instructions.deviceAppend)
  }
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
 * 写库前的总校验：解析全局配置与每台有覆盖的设备，再用最终 schema 校验输出，
 * 并检查合并指令 ≤ MAX_EFFECTIVE_INSTRUCTIONS。返回结构化错误（不抛异常）。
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
    const bytes = effectiveInstructionBytes(effective)
    if (bytes > MAX_EFFECTIVE_INSTRUCTIONS) {
      errors.push({
        path: `devices.${deviceId}.instructions`,
        message: `effective instructions exceed ${MAX_EFFECTIVE_INSTRUCTIONS} bytes`,
      })
    }
  }
  return errors.length === 0 ? { ok: true } : { ok: false, errors }
}
