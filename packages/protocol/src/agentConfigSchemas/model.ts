import { z } from 'zod'

import { ENGINE_NPM_DIST_TAGS } from '../agentPlugins/types.js'
import {
  filePathSchema,
  httpUrlSchema,
  nonEmptyStringSchema,
  safeRelativePathSchema,
  sha256HexSchema,
  timestampSchema,
} from '../common.js'
import { MAX_AGENT_SKILL_FILE_BYTES } from '../constants.js'
import {
  agentConfigValueSchema,
  agentTextSchema,
  engineUseMapPatchSchema,
  engineUseMapSchema,
  secretRefSchema,
  skillEnvMapSchema,
} from './common.js'
import { skillRepoSourceSchema, skillSourceRefSchema } from './skillSourceModel.js'
import { subscriptionAccountsSchema } from './accounts.js'

export * from './common.js'
export * from './accounts.js'
export * from './skillSourceModel.js'

/**
 * Agent 配置中心极简协议模型（v2）。
 *
 * 配置里永不出现明文：密钥一律用 SecretRef，真实值只走独立加密密钥通道，
 * broker 只在内存持有、不落盘、不写日志。
 */

/** 百万 Token 单价（USD），用于用量与费用估算。 */
export const modelPricingSchema = z
  .object({
    inputPer1M: z.number().finite().nonnegative(),
    outputPer1M: z.number().finite().nonnegative(),
    cacheReadPer1M: z.number().finite().nonnegative().optional(),
    cacheWritePer1M: z.number().finite().nonnegative().optional(),
  })
  .strict()

export type ModelPricing = z.infer<typeof modelPricingSchema>

export const MODEL_PROTOCOLS = [
  'anthropic-messages',
  'openai-responses',
  'openai-chat',
] as const

export const modelProtocolSchema = z.enum(MODEL_PROTOCOLS)

export type ModelProtocol = z.infer<typeof modelProtocolSchema>

/** 拍平后的 Provider 级模型条目（仅保留 id / label / contextWindow / pricing）。 */
export const modelEntrySchema = z
  .object({
    id: nonEmptyStringSchema.max(200),
    label: z.string().max(200).optional(),
    contextWindow: z.number().int().positive().optional(),
    pricing: modelPricingSchema.optional(),
  })
  .strict()

export type ModelEntry = z.infer<typeof modelEntrySchema>

/** Provider 网络代理策略（auto=内网/本地自动直连、公网跟随设备代理；direct=强制直连；proxy=强制走代理）。 */
export const PROVIDER_PROXY_MODES = ['auto', 'direct', 'proxy'] as const

export const providerProxyModeSchema = z.enum(PROVIDER_PROXY_MODES)

export type ProviderProxyMode = z.infer<typeof providerProxyModeSchema>

/** 统一 Provider 定义；每个 Provider 共用 1 个 Key 与扁平模型目录。 */
export const providerConfigSchema = z
  .object({
    id: nonEmptyStringSchema.max(64).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'invalid provider id'),
    name: nonEmptyStringSchema.max(128),
    baseUrl: z.string().url(),
    keySecret: secretRefSchema,
    protocols: z.array(modelProtocolSchema).max(8).optional(),
    models: z.array(modelEntrySchema).max(256).optional(),
    proxyMode: providerProxyModeSchema.optional(),
    proxyUrl: httpUrlSchema.optional(),
  })
  .strict()

export type ProviderConfig = z.infer<typeof providerConfigSchema>

/** 引擎接入方式（走 Provider vs 官方订阅登录）。 */
export const ENGINE_AUTH_MODES = ['provider', 'subscription'] as const

export const engineAuthModeSchema = z.enum(ENGINE_AUTH_MODES)

export type EngineAuthMode = z.infer<typeof engineAuthModeSchema>

/** 单引擎统一配置项（codex / dsh）。 */
export const engineConfigSchema = z
  .object({
    enabled: z.boolean(),
    authMode: engineAuthModeSchema,
    providerId: nonEmptyStringSchema.max(64).optional(),
    defaultModel: z.string().min(1).max(200).optional(),
  })
  .strict()

export type EngineConfig = z.infer<typeof engineConfigSchema>

/** Antigravity 引擎配置项：仅允许官方订阅模式。 */
export const agyEngineConfigSchema = z
  .object({
    enabled: z.boolean(),
    authMode: z.literal('subscription'),
    defaultModel: z.string().min(1).max(200).optional(),
  })
  .strict()

export type AgyEngineConfig = z.infer<typeof agyEngineConfigSchema>

/** 对称三引擎统一配置表。 */
export const enginesConfigSchema = z
  .object({
    agy: agyEngineConfigSchema,
    codex: engineConfigSchema,
    dsh: engineConfigSchema,
  })
  .strict()

export type EnginesConfig = z.infer<typeof enginesConfigSchema>

/** 极简自动更新策略：全局自动保持最新 + 可选 dsh 发布通道。 */
export const engineNpmDistTagSchema = z.enum(ENGINE_NPM_DIST_TAGS)

export const engineUpdateConfigSchema = z
  .object({
    autoUpdate: z.boolean(),
    dshChannel: engineNpmDistTagSchema.optional(),
  })
  .strict()

export type EngineUpdateConfig = z.infer<typeof engineUpdateConfigSchema>

/** 全局指令：统一正文。 */
export const instructionsObjectSchema = z
  .object({
    text: agentTextSchema,
  })
  .strict()

export const instructionsSchema = instructionsObjectSchema

export type Instructions = z.infer<typeof instructionsSchema>

/** Skill 附件：内容按 sha256 寻址，元信息记录路径与大小（≤ 5 MiB）。 */
export const skillFileSchema = z
  .object({
    path: safeRelativePathSchema,
    size: z.number().int().nonnegative().max(MAX_AGENT_SKILL_FILE_BYTES),
    sha256: sha256HexSchema,
    executable: z.boolean(),
  })
  .strict()

export type SkillFile = z.infer<typeof skillFileSchema>

const skillObjectSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    body: agentTextSchema,
    files: z.array(skillFileSchema),
    engines: engineUseMapSchema,
    /** 多设备生效范围（缺省或空表示全部设备）。 */
    onlyDevices: z.array(nonEmptyStringSchema.max(128)).max(256).optional(),
    /** 全局默认配套环境变量与密钥引用。 */
    env: skillEnvMapSchema.optional(),
    /** 若该 Skill 由 Git 仓库源托管同步，记录其来源。 */
    source: skillSourceRefSchema.optional(),
  })
  .strict()

export const skillSchema = skillObjectSchema

export type Skill = z.infer<typeof skillSchema>

const mcpValueMapSchema = z.record(z.string().min(1).max(256), agentConfigValueSchema)

const mcpStdioTransportSchema = z
  .object({
    type: z.literal('stdio'),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(256).optional(),
    cwd: filePathSchema.optional(),
    env: mcpValueMapSchema.optional(),
  })
  .strict()

const mcpHttpTransportSchema = z
  .object({
    type: z.literal('http'),
    url: z.string().url(),
    headers: mcpValueMapSchema.optional(),
  })
  .strict()

const mcpSseTransportSchema = z
  .object({
    type: z.literal('sse'),
    url: z.string().url(),
    headers: mcpValueMapSchema.optional(),
  })
  .strict()

/**
 * MCP 传输判别联合。设备覆盖修改传输方式时整体替换，不保留另一种传输的字段。
 */
export const mcpTransportSchema = z.discriminatedUnion('type', [
  mcpStdioTransportSchema,
  mcpHttpTransportSchema,
  mcpSseTransportSchema,
])

export type McpTransport = z.infer<typeof mcpTransportSchema>

const mcpServerObjectSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    transport: mcpTransportSchema,
    startupTimeoutSec: z.number().int().positive().max(3600).optional(),
    toolTimeoutSec: z.number().int().positive().max(3600).optional(),
    engines: engineUseMapSchema,
    onlyDevices: z.array(nonEmptyStringSchema.max(128)).max(256).optional(),
  })
  .strict()

export const mcpServerSchema = mcpServerObjectSchema

export type McpServer = z.infer<typeof mcpServerSchema>

export const DEVICE_OVERRIDE_MODES = ['inherit', 'custom', 'off'] as const

export const deviceOverrideModeSchema = z.enum(DEVICE_OVERRIDE_MODES)

/**
 * 设备覆盖：inherit 完全跟随全局；custom 只保存改过的字段（字段级合并）；
 * off 表示这一项不出现在该设备上。fields 的具体形状由 itemKey 类型决定。
 */
export const deviceOverrideSchema = z
  .object({
    mode: deviceOverrideModeSchema,
    fields: z.record(z.string().min(1).max(128), z.unknown()).optional(),
  })
  .strict()

export type DeviceOverride = z.infer<typeof deviceOverrideSchema>

/** itemKey：instructions 或 `<engine|skill|mcp>:<id>`。 */
export const agentConfigItemKeySchema = z
  .string()
  .regex(
    /^(instructions|engine:(?:agy|codex|dsh)|(?:skill|mcp):[^:\s]+)$/,
    'invalid agent config item key',
  )

const agyEngineOverrideFieldsSchema = agyEngineConfigSchema.partial().strict()

const engineOverrideFieldsSchema = engineConfigSchema.partial().strict()

const skillOverrideFieldsSchema = skillObjectSchema
  .omit({ id: true, onlyDevices: true, engines: true, source: true, env: true })
  .partial()
  .extend({
    engines: engineUseMapPatchSchema.optional(),
    env: skillEnvMapSchema.optional(),
  })
  .strict()

const mcpOverrideFieldsSchema = mcpServerObjectSchema
  .omit({ id: true, onlyDevices: true, engines: true })
  .partial()
  .strict()
  .extend({ engines: engineUseMapPatchSchema.optional() })

const instructionsOverrideFieldsSchema = z
  .object({
    text: agentTextSchema.optional(),
    operation: z.enum(['append', 'replace']).optional(),
  })
  .strict()

/** 按 itemKey 取覆盖字段 schema；未知形态返回 undefined。 */
export function overrideFieldsSchemaFor(
  itemKey: string,
): z.ZodType<Record<string, unknown>> | undefined {
  if (itemKey === 'instructions') {
    return instructionsOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  }
  if (itemKey === 'engine:agy') {
    return agyEngineOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  }
  const [kind] = itemKey.split(':')
  if (kind === 'engine') return engineOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (kind === 'skill') return skillOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (kind === 'mcp') return mcpOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  return undefined
}

const deviceOverridesSchema = z.record(
  nonEmptyStringSchema.max(128),
  z.record(agentConfigItemKeySchema, deviceOverrideSchema),
)

/** Host Agent / Bot 模型路由引用。 */
export const hostAgentDefaultModelSchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64).optional(),
    model: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type HostAgentDefaultModel = z.infer<typeof hostAgentDefaultModelSchema>

export const hostAgentConfigSchema = z
  .object({
    defaultModel: hostAgentDefaultModelSchema.optional(),
    /** 可选：后台 Dreaming 记忆巩固专用低成本模型覆盖；留空则默认复用当前 Agent 自身模型路由。 */
    dreamModel: hostAgentDefaultModelSchema.optional(),
  })
  .strict()

export type HostAgentConfig = z.infer<typeof hostAgentConfigSchema>

const agentConfigObjectSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
    engines: enginesConfigSchema,
    engineUpdate: engineUpdateConfigSchema.optional(),
    providers: z.array(providerConfigSchema).max(32).optional(),
    accounts: subscriptionAccountsSchema.optional(),
    hostAgent: hostAgentConfigSchema.optional(),
    instructions: instructionsSchema,
    skills: z.array(skillSchema),
    skillSources: z.array(skillRepoSourceSchema).max(32).optional(),
    mcp: z.array(mcpServerSchema),
    deviceOverrides: deviceOverridesSchema,
  })
  .strict()

/** 逐条校验 deviceOverrides.fields 的严格形状（未知键、null、错误类型都被拒）。 */
function validateOverrideFields(
  config: {
    deviceOverrides: Record<string, Record<string, DeviceOverride>>
  },
  ctx: z.RefinementCtx,
): void {
  for (const [deviceId, overrides] of Object.entries(config.deviceOverrides)) {
    for (const [itemKey, override] of Object.entries(overrides)) {
      if (override.fields === undefined) continue
      const schema = overrideFieldsSchemaFor(itemKey)
      if (schema === undefined) continue
      const parsed = schema.safeParse(override.fields)
      if (parsed.success) continue
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['deviceOverrides', deviceId, itemKey, 'fields', ...issue.path],
          message: issue.message,
        })
      }
    }
  }
}

export const agentConfigSchema = agentConfigObjectSchema.superRefine(validateOverrideFields)

export type AgentConfig = z.infer<typeof agentConfigSchema>
