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
import { engineLockEntrySchema, engineModelMapSchema } from '../engines.js'
import {
  agentConfigValueSchema,
  agentTextSchema,
  engineUseMapPatchSchema,
  engineUseMapSchema,
  secretRefSchema,
  skillEnvMapSchema,
  skillEnvOverrideMapSchema,
} from './common.js'
import { skillRepoSourceSchema, skillSourceRefSchema } from './skillSourceModel.js'

export * from './common.js'
export * from './skillSourceModel.js'

/**
 * Agent 配置中心协议（Phase C W1.1）。
 *
 * 配置里永不出现明文：密钥一律用 SecretRef，真实值只走 `PUT /api/agent-config/secrets/:id`
 * 与 broker 的 `agentConfig.apply{secrets}`，broker 只在内存持有、不落盘、不写日志。
 */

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
    dsh: z.array(modelEntrySchema).max(256).optional(),
    omo: z.array(modelEntrySchema).max(256).optional(),
  })
  .strict()

export type ModelCatalog = z.infer<typeof modelCatalogSchema>

/** agentConfig.v6：Provider 网络代理策略（auto=内网/本地自动直连、公网跟随设备代理；direct=强制直连；proxy=强制走代理）。 */
export const PROVIDER_PROXY_MODES = ['auto', 'direct', 'proxy'] as const

export const providerProxyModeSchema = z.enum(PROVIDER_PROXY_MODES)

export type ProviderProxyMode = z.infer<typeof providerProxyModeSchema>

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
    /** agentConfig.v6：Provider 网络代理策略，缺省等同 auto。 */
    proxyMode: providerProxyModeSchema.optional(),
    /** agentConfig.v6：proxyMode=proxy 时可选的专用 HTTP(S) 代理地址（留空则使用设备代理）。 */
    proxyUrl: httpUrlSchema.optional(),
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
    dsh: engineAuthConfigSchema.optional(),
    omo: engineAuthConfigSchema.optional(),
  })
  .strict()

export type EngineAuthMap = z.infer<typeof engineAuthMapSchema>

/** agentConfig.v3：动态引擎版本锁定清单（按平台存储官方校验条目）。 */
export const engineVersionTargetSchema = z
  .object({
    version: z.string().min(1).max(64),
    entries: z
      .object({
        'linux-x64': engineLockEntrySchema.optional(),
        'darwin-arm64': engineLockEntrySchema.optional(),
        'darwin-x64': engineLockEntrySchema.optional(),
        'win32-x64': engineLockEntrySchema.optional(),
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
    dsh: engineVersionTargetSchema.optional(),
    omo: engineVersionTargetSchema.optional(),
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
        agy: engineAppendSchema.optional(),
        dsh: engineAppendSchema.optional(),
        omo: engineAppendSchema.optional(),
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
    /** agentConfig.v6：多设备生效范围（与 onlyDevice 共存，解析时统一归一）。 */
    onlyDevices: z.array(nonEmptyStringSchema.max(128)).max(256).optional(),
    /** agentConfig.v6：全局默认配套环境变量与密钥引用。 */
    env: skillEnvMapSchema.optional(),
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

export const builtinSkillEnginesMapSchema = z.object({
  claude: builtinSkillEngineSettingSchema.optional(), codex: builtinSkillEngineSettingSchema.optional(),
  opencode: builtinSkillEngineSettingSchema.optional(), agy: builtinSkillEngineSettingSchema.optional(),
  dsh: builtinSkillEngineSettingSchema.optional(), omo: builtinSkillEngineSettingSchema.optional(),
}).strict()

export const builtinSkillSettingSchema = z
  .object({ enabled: z.boolean().optional(), engines: builtinSkillEnginesMapSchema.optional() })
  .strict()

export type BuiltinSkillSetting = z.infer<typeof builtinSkillSettingSchema>

export const builtinSkillsConfigSchema = z.record(nonEmptyStringSchema.max(128), builtinSkillSettingSchema)

export type BuiltinSkillsConfig = z.infer<typeof builtinSkillsConfigSchema>

export const effectiveBuiltinSkillSchema = z.object({
  enabled: z.boolean(),
  engines: z.object({
    claude: z.boolean().optional(), codex: z.boolean().optional(), opencode: z.boolean().optional(),
    agy: z.boolean().optional(), dsh: z.boolean().optional(), omo: z.boolean().optional(),
  }).strict(),
}).strict()

export type EffectiveBuiltinSkill = z.infer<typeof effectiveBuiltinSkillSchema>

export const effectiveBuiltinSkillsSchema = z.record(nonEmptyStringSchema.max(128), effectiveBuiltinSkillSchema)

export type EffectiveBuiltinSkills = z.infer<typeof effectiveBuiltinSkillsSchema>

/** agentConfig.v4：Agent 版本自动热更新与下发策略（缺省关闭；开启总开关时默认启用声明了 autoUpdateDefault 的插件）。 */
export const engineNpmDistTagSchema = z.enum(ENGINE_NPM_DIST_TAGS)

export const engineAutoUpdateEngineSchema = z
  .object({
    enabled: z.boolean().optional(),
    /** 支持多通道的 npm-package 托管引擎发布通道（如 dsh 的 latest / next / alpha）。 */
    distTag: engineNpmDistTagSchema.optional(),
  })
  .strict()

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
        dsh: engineAutoUpdateEngineSchema.optional(),
        omo: engineAutoUpdateEngineSchema.optional(),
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
  .omit({ id: true, onlyDevice: true, onlyDevices: true, engines: true, source: true, env: true })
  .partial()
  .extend({
    engines: engineUseMapPatchSchema.optional(),
    env: skillEnvOverrideMapSchema.optional(),
  })
  .strict()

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

/** agentConfig.v7：Host Agent 全局默认模型配置（各 Host Agent 未显式选择模型时默认走此路由）。 */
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
    dreamModelSelection: hostAgentDefaultModelSchema.optional(),
  })
  .strict()

export type HostAgentConfig = z.infer<typeof hostAgentConfigSchema>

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
    /** agentConfig.v7：Host Agent 全局默认模型配置。 */
    hostAgent: hostAgentConfigSchema.optional(),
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

