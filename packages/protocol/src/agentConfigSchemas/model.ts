import { z } from 'zod'
import {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  pluginCompat,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
} from '../agentPlugins/index.js'
import { type ChatEngine } from '../chat.js'
import { filePathSchema, nonEmptyStringSchema, safeRelativePathSchema, sha256HexSchema, timestampSchema } from '../common.js'
import { MAX_AGENT_INLINE_CONTENT_BYTES, MAX_AGENT_SKILL_FILE_BYTES, MAX_CHAT_TEXT_CHARS } from '../constants.js'
import { engineLockEntrySchema, engineModelMapSchema, MANAGED_ENGINES, type ManagedEngine } from '../engines.js'

/**
 * Agent 配置中心协议（Phase C W1.1）。
 *
 * 配置里永不出现明文：密钥一律用 SecretRef，真实值只走 `PUT /api/agent-config/secrets/:id`
 * 与 broker 的 `agentConfig.apply{secrets}`，broker 只在内存持有、不落盘、不写日志。
 */

const textEncoder = new TextEncoder()

/** 字符串的 UTF-8 字节数。 */
export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).length
}

/** 密钥引用；明文由 gateway 的独立密钥存储保管。 */
export const secretRefSchema = z
  .object({
    secretId: nonEmptyStringSchema.max(128),
  })
  .strict()

export type SecretRef = z.infer<typeof secretRefSchema>

/** 键值表里的单个值：普通字面量或密钥引用。 */
export const agentConfigValueSchema = z.union([
  z.object({ literal: z.string().max(MAX_CHAT_TEXT_CHARS) }).strict(),
  z.object({ secret: secretRefSchema }).strict(),
])

export type AgentConfigValue = z.infer<typeof agentConfigValueSchema>

/**
 * 大内容（Skill 正文、子代理 prompt、全局指令）：
 * ≤ 64 KiB（UTF-8）可内联字符串；超过则写 `{blob: sha256, size}`，内容存
 * `state/agent-blobs/<sha256>`，由 broker 经 `agentConfig.blobGet` 拉取并校验摘要。
 */
export const agentTextBlobSchema = z
  .object({
    blob: sha256HexSchema,
    size: z.number().int().nonnegative(),
  })
  .strict()

export type AgentTextBlob = z.infer<typeof agentTextBlobSchema>

export const inlineAgentTextSchema = z.string().refine(
  value => utf8ByteLength(value) <= MAX_AGENT_INLINE_CONTENT_BYTES,
  { message: `inline content must not exceed ${MAX_AGENT_INLINE_CONTENT_BYTES} bytes` },
)

export const agentTextSchema = z.union([inlineAgentTextSchema, agentTextBlobSchema])

export type AgentText = z.infer<typeof agentTextSchema>

/** 内联字符串的字节数，或 blob 声明的大小。 */
export function agentTextSize(value: AgentText): number {
  return typeof value === 'string' ? utf8ByteLength(value) : value.size
}

/** 单个引擎是否使用某条目；confirmed 记录用户对「放宽限制类降级」的显式确认。 */
export const engineUseSchema = z
  .object({
    enabled: z.boolean(),
    confirmed: z.boolean().optional(),
  })
  .strict()

export type EngineUse = z.infer<typeof engineUseSchema>

const engineUseMapObjectSchema = z
  .object({
    claude: engineUseSchema,
    codex: engineUseSchema,
    opencode: engineUseSchema,
    agy: engineUseSchema.optional(),
  })
  .strict()

export const engineUseMapSchema = engineUseMapObjectSchema

export type EngineUseMap = z.infer<typeof engineUseMapSchema>

/** 设备覆盖里的 engines 允许按引擎 partial patch（例如只写 codex.enabled=false 或 agy.enabled=true）。 */
export const engineUsePatchSchema = engineUseSchema.partial()

export const engineUseMapPatchSchema = z
  .object({
    claude: engineUsePatchSchema.optional(),
    codex: engineUsePatchSchema.optional(),
    opencode: engineUsePatchSchema.optional(),
    agy: engineUsePatchSchema.optional(),
  })
  .strict()

export type EngineUseMapPatch = z.infer<typeof engineUseMapPatchSchema>

/**
 * chat.v3 / agentConfig.v2：单个可选的模型目录条目（V7）；
 * agentConfig.v3：增加可选百万 Token 单价（USD），用于用量与费用估算。
 */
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

export const modelEntrySchema = z
  .object({
    id: nonEmptyStringSchema.max(200),
    label: z.string().max(200).optional(),
    variants: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
    efforts: z.array(nonEmptyStringSchema.max(64)).max(16).optional(),
    thinking: z.boolean().optional(),
    contextWindow: z.number().int().positive().optional(),
    pricing: modelPricingSchema.optional(),
    protocols: z.array(modelProtocolSchema).max(8).optional(),
  })
  .strict()

export type ModelEntry = z.infer<typeof modelEntrySchema>

/** 按引擎区分的模型目录；未列出的引擎表示没有额外条目（只列默认模型）。 */
export const modelCatalogSchema = z
  .object({
    claude: z.array(modelEntrySchema).max(256).optional(),
    codex: z.array(modelEntrySchema).max(256).optional(),
    opencode: z.array(modelEntrySchema).max(256).optional(),
  })
  .strict()

export type ModelCatalog = z.infer<typeof modelCatalogSchema>

/** agentConfig.v3：统一 Provider 定义；每个 Provider 共用 1 个 Key。 */
export const providerConfigSchema = z
  .object({
    id: nonEmptyStringSchema.max(64).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'invalid provider id'),
    name: nonEmptyStringSchema.max(128),
    baseUrl: z.string().url(),
    anthropicBaseUrl: z.string().url().optional(),
    openaiBaseUrl: z.string().url().optional(),
    keySecret: secretRefSchema,
    protocols: z.array(modelProtocolSchema).max(8).optional(),
    models: modelCatalogSchema.optional(),
  })
  .strict()

export type ProviderConfig = z.infer<typeof providerConfigSchema>

/** agentConfig.v3：按引擎选择的接入方式（走 Provider vs 官方订阅登录）。 */
export const ENGINE_AUTH_MODES = ['provider', 'subscription'] as const

export const engineAuthModeSchema = z.enum(ENGINE_AUTH_MODES)

export type EngineAuthMode = z.infer<typeof engineAuthModeSchema>

export const engineAuthConfigSchema = z
  .object({
    mode: engineAuthModeSchema,
    providerId: nonEmptyStringSchema.max(64).optional(),
    defaultModel: z.string().min(1).max(200).optional(),
  })
  .strict()

export type EngineAuthConfig = z.infer<typeof engineAuthConfigSchema>

export const engineAuthMapSchema = z
  .object({
    claude: engineAuthConfigSchema.optional(),
    codex: engineAuthConfigSchema.optional(),
    opencode: engineAuthConfigSchema.optional(),
  })
  .strict()

export type EngineAuthMap = z.infer<typeof engineAuthMapSchema>

/** agentConfig.v3：动态引擎版本锁定清单（按三平台存储 npm 校验条目）。 */
export const engineVersionTargetSchema = z
  .object({
    version: z.string().min(1).max(64),
    entries: z
      .object({
        'linux-x64': engineLockEntrySchema.optional(),
        'darwin-arm64': engineLockEntrySchema.optional(),
        'darwin-x64': engineLockEntrySchema.optional(),
      })
      .strict(),
  })
  .strict()

export type EngineVersionTarget = z.infer<typeof engineVersionTargetSchema>

export const engineVersionTargetMapSchema = z
  .object({
    claude: engineVersionTargetSchema.optional(),
    codex: engineVersionTargetSchema.optional(),
    opencode: engineVersionTargetSchema.optional(),
    agy: engineVersionTargetSchema.optional(),
  })
  .strict()

export type EngineVersionTargetMap = z.infer<typeof engineVersionTargetMapSchema>

const modelServiceObjectSchema = z
  .object({
    name: nonEmptyStringSchema.max(128),
    baseUrl: z.string().url(),
    keySecret: secretRefSchema,
    defaultModels: engineModelMapSchema,
    /** agentConfig.v2：可选模型目录；未协商的 broker/Web 投影掉。 */
    models: modelCatalogSchema.optional(),
  })
  .strict()

/**
 * 模型服务：三个引擎共用地址，默认模型按引擎区分。
 * 生效边界：新会话绑定启动那一刻的配置 rev；缺少密钥时该引擎不可用（chat error kind auth），
 * 绝不回退到设备本机凭据。
 */
export const modelServiceSchema = modelServiceObjectSchema

export type ModelService = z.infer<typeof modelServiceSchema>

const engineAppendSchema = z.object({ append: agentTextSchema }).strict()

export const instructionsObjectSchema = z
  .object({
    text: agentTextSchema,
    byEngine: z
      .object({
        claude: engineAppendSchema.optional(),
        codex: engineAppendSchema.optional(),
        opencode: engineAppendSchema.optional(),
        /** agentConfig.v4：系统引擎（如 agy）同样支持按插件追加统一指令。 */
        agy: engineAppendSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

/** 全局指令：通用正文 + 各引擎追加正文。 */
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

/** agentConfig.v5：托管 Skill 仓库源溯源元信息。 */
export const skillSourceRefSchema = z
  .object({
    sourceId: nonEmptyStringSchema.max(128),
    relDir: safeRelativePathSchema,
    commit: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type SkillSourceRef = z.infer<typeof skillSourceRefSchema>

/** agentConfig.v5：Skill Git 仓库源鉴权方式（SSH 复用本机密钥，或 HTTPS Token 引用 SecretRef）。 */
export const skillRepoAuthSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ssh') }).strict(),
  z
    .object({
      type: z.literal('token'),
      secret: secretRefSchema,
    })
    .strict(),
])

export type SkillRepoAuth = z.infer<typeof skillRepoAuthSchema>

export const skillRepoSyncResultSchema = z
  .object({
    commit: nonEmptyStringSchema.max(128).optional(),
    syncedAt: timestampSchema,
    skillIds: z.array(nonEmptyStringSchema.max(128)).max(512),
    error: z.string().max(2000).optional(),
  })
  .strict()

export type SkillRepoSyncResult = z.infer<typeof skillRepoSyncResultSchema>

export const skillRepoUrlSchema = nonEmptyStringSchema
  .max(2048)
  .refine(value => !/[\r\n\0]/.test(value), { message: 'repository url must not contain control chars' })
  .refine(value => !value.trim().startsWith('-'), { message: 'repository url must not start with -' })

export const skillRepoRefSchema = nonEmptyStringSchema
  .max(256)
  .refine(value => !/[\r\n\0\s]/.test(value), { message: 'git ref must not contain whitespace' })
  .refine(value => !value.startsWith('-'), { message: 'git ref must not start with -' })

/** agentConfig.v5：声明式 Git Skill 仓库源配置。 */
export const skillRepoSourceSchema = z
  .object({
    id: nonEmptyStringSchema.max(128).regex(/^[a-z0-9][a-z0-9_-]*$/i, 'invalid skill source id'),
    name: nonEmptyStringSchema.max(128),
    url: skillRepoUrlSchema,
    ref: skillRepoRefSchema.optional(),
    subdir: safeRelativePathSchema.optional(),
    auth: skillRepoAuthSchema.optional(),
    defaultEngines: engineUseMapSchema,
    /** 自动同步间隔（分钟），缺省不开启定时轮询。 */
    autoSyncIntervalMin: z.number().int().min(5).max(10080).optional(),
    lastSync: skillRepoSyncResultSchema.optional(),
  })
  .strict()

export type SkillRepoSource = z.infer<typeof skillRepoSourceSchema>

const skillObjectSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    body: agentTextSchema,
    files: z.array(skillFileSchema),
    engines: engineUseMapSchema,
    /** 只属于某台设备；其他设备解析时剔除。 */
    onlyDevice: nonEmptyStringSchema.max(128).optional(),
    /** agentConfig.v5：若该 Skill 由 Git 仓库源托管同步，记录其来源。 */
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
    onlyDevice: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const mcpServerSchema = mcpServerObjectSchema

export type McpServer = z.infer<typeof mcpServerSchema>

const subagentObjectSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    prompt: agentTextSchema,
    model: z.string().min(1).max(128).optional(),
    /** 按引擎覆盖模型；未设置的引擎继续继承 model。 */
    modelByEngine: engineModelMapSchema.optional(),
    /** 'all' 或工具键列表；Codex 只支持名称/说明/指令，带限制会触发 confirm。 */
    tools: z.union([z.literal('all'), z.array(z.string().min(1).max(128)).max(64)]),
    engines: engineUseMapSchema,
    onlyDevice: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const subagentSchema = subagentObjectSchema

export type Subagent = z.infer<typeof subagentSchema>

export const DEVICE_OVERRIDE_MODES = ['inherit', 'custom', 'off'] as const

export const deviceOverrideModeSchema = z.enum(DEVICE_OVERRIDE_MODES)

/**
 * 设备覆盖：inherit 完全跟随全局；custom 只保存改过的字段（字段级合并）；
 * off 表示这一项不出现在该设备的图形对话里。fields 的具体形状由 itemKey 类型决定，
 * 由 agentConfigSchema 的 superRefine 严格校验（禁止未知键与 null）。
 */
export const deviceOverrideSchema = z
  .object({
    mode: deviceOverrideModeSchema,
    fields: z.record(z.string().min(1).max(128), z.unknown()).optional(),
  })
  .strict()

export type DeviceOverride = z.infer<typeof deviceOverrideSchema>

/** agentConfig.v4：内置 Skill 按插件开关与启停配置（缺省 = 全部启用）。 */
export const builtinSkillEngineSettingSchema = z.object({ enabled: z.boolean() }).strict()

export const builtinSkillEnginesMapSchema = z
  .object({
    claude: builtinSkillEngineSettingSchema.optional(),
    codex: builtinSkillEngineSettingSchema.optional(),
    opencode: builtinSkillEngineSettingSchema.optional(),
    agy: builtinSkillEngineSettingSchema.optional(),
  })
  .strict()

export const builtinSkillSettingSchema = z
  .object({
    enabled: z.boolean().optional(),
    engines: builtinSkillEnginesMapSchema.optional(),
  })
  .strict()

export type BuiltinSkillSetting = z.infer<typeof builtinSkillSettingSchema>

export const builtinSkillsConfigSchema = z.record(
  nonEmptyStringSchema.max(128),
  builtinSkillSettingSchema,
)

export type BuiltinSkillsConfig = z.infer<typeof builtinSkillsConfigSchema>

export const effectiveBuiltinSkillSchema = z
  .object({
    enabled: z.boolean(),
    engines: z
      .object({
        claude: z.boolean().optional(),
        codex: z.boolean().optional(),
        opencode: z.boolean().optional(),
        agy: z.boolean().optional(),
      })
      .strict(),
  })
  .strict()

export type EffectiveBuiltinSkill = z.infer<typeof effectiveBuiltinSkillSchema>

export const effectiveBuiltinSkillsSchema = z.record(
  nonEmptyStringSchema.max(128),
  effectiveBuiltinSkillSchema,
)

export type EffectiveBuiltinSkills = z.infer<typeof effectiveBuiltinSkillsSchema>

/** agentConfig.v4：Agent 版本自动热更新与下发策略（缺省关闭）。 */
export const engineAutoUpdateEngineSchema = z.object({ enabled: z.boolean() }).strict()

export const engineAutoUpdateConfigSchema = z
  .object({
    enabled: z.boolean(),
    /** 自动检查周期（分钟），默认 360（6 小时）。 */
    checkIntervalMin: z.number().int().min(15).max(10080).optional(),
    byEngine: z
      .object({
        claude: engineAutoUpdateEngineSchema.optional(),
        codex: engineAutoUpdateEngineSchema.optional(),
        opencode: engineAutoUpdateEngineSchema.optional(),
        agy: engineAutoUpdateEngineSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

export type EngineAutoUpdateConfig = z.infer<typeof engineAutoUpdateConfigSchema>

/** itemKey：model、instructions 或 `<skill|mcp|agent|engineAuth|builtinSkill>:<id>`。 */
export const agentConfigItemKeySchema = z
  .string()
  .regex(
    /^(model|instructions|(?:skill|mcp|agent|engineAuth|builtinSkill):[^:\s]+)$/,
    'invalid agent config item key',
  )

const engineAuthOverrideFieldsSchema = engineAuthConfigSchema
  .partial()
  .extend({ enabled: z.boolean().optional() })
  .strict()

/** 设备覆盖只能改默认模型（V7）：models 目录不允许按设备覆盖。 */
const modelOverrideFieldsSchema = modelServiceObjectSchema.omit({ models: true }).partial().strict()

const skillOverrideFieldsSchema = skillObjectSchema
  .omit({ id: true, onlyDevice: true, engines: true, source: true })
  .partial()
  .strict()
  .extend({ engines: engineUseMapPatchSchema.optional() })

const mcpOverrideFieldsSchema = mcpServerObjectSchema
  .omit({ id: true, onlyDevice: true, engines: true })
  .partial()
  .strict()
  .extend({ engines: engineUseMapPatchSchema.optional() })

const agentOverrideFieldsSchema = subagentObjectSchema
  .omit({ id: true, onlyDevice: true, engines: true })
  .partial()
  .strict()
  .extend({ engines: engineUseMapPatchSchema.optional() })

const instructionsOverrideFieldsSchema = z
  .object({
    text: agentTextSchema.optional(),
    operation: z.enum(['append', 'replace']).optional(),
  })
  .strict()

/** 按 itemKey 取覆盖字段 schema；未知形态返回 undefined（由 itemKey 正则先挡住）。 */
export function overrideFieldsSchemaFor(
  itemKey: string,
): z.ZodType<Record<string, unknown>> | undefined {
  if (itemKey === 'model') return modelOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (itemKey === 'instructions') {
    return instructionsOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  }
  const [kind] = itemKey.split(':')
  if (kind === 'skill') return skillOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (kind === 'mcp') return mcpOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (kind === 'agent') return agentOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  if (kind === 'engineAuth') {
    return engineAuthOverrideFieldsSchema as z.ZodType<Record<string, unknown>>
  }
  if (kind === 'builtinSkill') {
    return builtinSkillSettingSchema as z.ZodType<Record<string, unknown>>
  }
  return undefined
}

const deviceOverridesSchema = z.record(
  nonEmptyStringSchema.max(128),
  z.record(agentConfigItemKeySchema, deviceOverrideSchema),
)

/** 单台设备对系统引擎的开关覆盖。 */
export const systemEngineDeviceSettingSchema = z.object({ enabled: z.boolean() }).strict()

/** 单个系统引擎的全局开关与按设备覆盖。 */
export const systemEngineSettingSchema = z
  .object({
    enabled: z.boolean(),
    devices: z.record(nonEmptyStringSchema.max(128), systemEngineDeviceSettingSchema).optional(),
  })
  .strict()

export type SystemEngineSetting = z.infer<typeof systemEngineSettingSchema>

/**
 * 系统引擎开关（A3，顶层可选键）。agy 的开关**不进入** `engines` / 条目 `engines` /
 * `deviceOverrides`：旧 gateway 的兼容读者对这些 map 里的未知键会整体退化为空配置，
 * 而顶层未知键会被剥离读取、写回时保留。缺省 = 启用。
 */
export const systemEnginesConfigSchema = z
  .object({
    agy: systemEngineSettingSchema.optional(),
  })
  .strict()

export type SystemEnginesConfig = z.infer<typeof systemEnginesConfigSchema>

/** 有效配置里的系统引擎开关（已按设备解析）。 */
export const effectiveSystemEnginesSchema = z
  .object({
    agy: z.object({ enabled: z.boolean() }).strict().optional(),
  })
  .strict()

export type EffectiveSystemEngines = z.infer<typeof effectiveSystemEnginesSchema>

/** oh-my-opencode-slim 单角色附加选项（skills/mcps 白名单、只读禁编辑、orchestrator 提示）。 */
export const opencodeOmoAgentOverrideSchema = z
  .object({
    skills: z.array(nonEmptyStringSchema.max(128)).max(64).optional(),
    mcps: z.array(nonEmptyStringSchema.max(128)).max(64).optional(),
    editDeny: z.boolean().optional(),
    orchestratorPrompt: z.string().max(4000).optional(),
  })
  .strict()

export type OpencodeOmoAgentOverride = z.infer<typeof opencodeOmoAgentOverrideSchema>

/** OpenCode oh-my-opencode-slim 插件配置。 */
export const opencodeOmoSlimConfigSchema = z
  .object({
    enabled: z.boolean(),
    version: nonEmptyStringSchema.max(64).optional(),
    orchestratorAppend: agentTextSchema.optional(),
    disabledAgents: z.array(nonEmptyStringSchema.max(128)).max(64).optional(),
    orchestratorMcps: z.array(nonEmptyStringSchema.max(128)).max(64).optional(),
    agentOverrides: z.record(nonEmptyStringSchema.max(128), opencodeOmoAgentOverrideSchema).optional(),
  })
  .strict()

export type OpencodeOmoSlimConfig = z.infer<typeof opencodeOmoSlimConfigSchema>

/** OpenCode @tarquinen/opencode-dcp 动态上下文裁剪插件配置。 */
export const opencodeDcpConfigSchema = z
  .object({
    enabled: z.boolean(),
    version: nonEmptyStringSchema.max(64).optional(),
    allowSubAgents: z.boolean().optional(),
    minContextLimit: z.number().int().positive().max(10_000_000).optional(),
    maxContextLimit: z.number().int().positive().max(10_000_000).optional(),
  })
  .strict()

export type OpencodeDcpConfig = z.infer<typeof opencodeDcpConfigSchema>

/** OpenCode 权限策略：auto 默认给所有 agent 写入 `"*": "allow"`（显式 deny 保持不变）；ask 保留默认询问。 */
export const OPENCODE_PERMISSION_MODES = ['auto', 'ask'] as const

export const opencodePermissionModeSchema = z.enum(OPENCODE_PERMISSION_MODES)

export type OpencodePermissionMode = z.infer<typeof opencodePermissionModeSchema>

/** OpenCode 引擎扩展配置（small_model、权限模式、oh-my-opencode-slim、opencode-dcp）。 */
export const opencodePluginConfigSchema = z
  .object({
    smallModel: nonEmptyStringSchema.max(128).optional(),
    permissionMode: opencodePermissionModeSchema.optional(),
    omoSlim: opencodeOmoSlimConfigSchema.optional(),
    dcp: opencodeDcpConfigSchema.optional(),
  })
  .strict()

export type OpencodePluginConfig = z.infer<typeof opencodePluginConfigSchema>

const agentConfigObjectSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    updatedAt: timestampSchema,
    model: modelServiceSchema,
    instructions: instructionsSchema,
    skills: z.array(skillSchema),
    mcp: z.array(mcpServerSchema),
    agents: z.array(subagentSchema),
    engines: engineUseMapSchema,
    deviceOverrides: deviceOverridesSchema,
    /** engines.v2：系统引擎开关；未协商的 Web GET 时投影掉、PUT 时从磁盘保留（A3）。 */
    systemEngines: systemEnginesConfigSchema.optional(),
    /** agentConfig.v3：多 Provider 列表、按引擎接入方式、动态版本目标与 OpenCode 插件配置。 */
    providers: z.array(providerConfigSchema).max(32).optional(),
    engineAuth: engineAuthMapSchema.optional(),
    engineVersions: engineVersionTargetMapSchema.optional(),
    opencode: opencodePluginConfigSchema.optional(),
    /** agentConfig.v4：内置 Skills 启停与按插件开关、Agent 版本自动热更新策略。 */
    builtinSkills: builtinSkillsConfigSchema.optional(),
    engineAutoUpdate: engineAutoUpdateConfigSchema.optional(),
    /** agentConfig.v5：声明式 Git Skill 仓库源列表。 */
    skillSources: z.array(skillRepoSourceSchema).max(32).optional(),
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

function deriveProviderId(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return normalized.length > 0 ? normalized.slice(0, 64) : 'magpie'
}

/**
 * 读取生效的 Provider 列表（向后兼容旧 `config.model`）：
 * 优先返回 `config.providers`（非空时）；否则若 `model` 已配置（非占位 `'未配置'`），
 * 自动把 `model` 派生为第 1 个 Provider；空配置返回 `[]`。
 */
export function effectiveProvidersOf(
  config: Pick<AgentConfig, 'model' | 'providers'>,
): ProviderConfig[] {
  if (config.providers !== undefined && config.providers.length > 0) {
    return config.providers
  }
  if (config.model.name === '未配置' && Object.keys(config.model.defaultModels).length === 0) {
    return []
  }
  return [
    {
      id: deriveProviderId(config.model.name),
      name: config.model.name,
      baseUrl: config.model.baseUrl,
      keySecret: config.model.keySecret,
      ...(config.model.models !== undefined ? { models: config.model.models } : {}),
    },
  ]
}

/**
 * 解析每个托管引擎的接入模式（`provider` | `subscription`）：
 * 优先使用 `config.engineAuth?.[engine]`；缺失时回退为走第 1 个 Provider + `model.defaultModels[engine]`。
 */
export function effectiveEngineAuthOf(
  config: Pick<AgentConfig, 'model' | 'providers' | 'engineAuth'>,
): Record<ManagedEngine, EngineAuthConfig> {
  const providers = effectiveProvidersOf(config)
  const primaryId = providers[0]?.id
  const result = {} as Record<ManagedEngine, EngineAuthConfig>
  for (const engine of MANAGED_ENGINES) {
    const explicit = config.engineAuth?.[engine]
    if (explicit !== undefined) {
      result[engine] = {
        mode: explicit.mode,
        ...(explicit.mode === 'provider' && (explicit.providerId ?? primaryId) !== undefined
          ? { providerId: explicit.providerId ?? primaryId }
          : {}),
        ...(explicit.defaultModel !== undefined ? { defaultModel: explicit.defaultModel } : {}),
      }
      continue
    }
    const defaultModel = config.model.defaultModels[engine]
    result[engine] = {
      mode: 'provider',
      ...(primaryId !== undefined ? { providerId: primaryId } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    }
  }
  return result
}

/**
 * 同步回写兼容字段 `config.model`：保持未升级的旧 Broker / 旧 Web 与主 Provider 一致。
 * `providers` 缺失或为空时原样返回。
 */
export function syncLegacyModelFromProviders(config: AgentConfig): AgentConfig {
  const providers = config.providers
  if (providers === undefined || providers.length === 0) return config
  const auth = effectiveEngineAuthOf(config)
  const preferredProviderId = MANAGED_ENGINES.map(engine => auth[engine]).find(
    item => item.mode === 'provider' && item.providerId !== undefined,
  )?.providerId
  const primary = providers.find(item => item.id === preferredProviderId) ?? providers[0]!
  const defaultModels: AgentConfig['model']['defaultModels'] = {}
  for (const engine of MANAGED_ENGINES) {
    const entry = auth[engine]
    if (entry.mode === 'provider' && entry.providerId === primary.id) {
      if (entry.defaultModel !== undefined) defaultModels[engine] = entry.defaultModel
    } else if (
      config.engineAuth?.[engine] === undefined &&
      config.model.defaultModels[engine] !== undefined
    ) {
      defaultModels[engine] = config.model.defaultModels[engine]
    }
  }
  return {
    ...config,
    model: {
      name: primary.name,
      baseUrl: primary.baseUrl,
      keySecret: primary.keySecret,
      defaultModels,
      ...(primary.models !== undefined ? { models: primary.models } : {}),
    },
  }
}

// ---------------------------------------------------------------------------
// 兼容规则（委托给各 Agent 插件描述；web 提示与 broker 转换共用同一套纯函数）
// ---------------------------------------------------------------------------

export {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
}

export function engineCompat(
  kind: AgentConfigItemKind,
  item: Skill | McpServer | Subagent,
  engine: ChatEngine,
): EngineCompatResult {
  return pluginCompat(kind, item, engine)
}

