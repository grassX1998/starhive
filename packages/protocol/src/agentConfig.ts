import { z } from 'zod'

import { chatErrorKindSchema, type ChatEngine } from './chat.js'
import {
  chunkedDataResponseSchema,
  filePathSchema,
  nonEmptyStringSchema,
  safeRelativePathSchema,
  sha256HexSchema,
  timestampSchema,
} from './common.js'
import {
  MAX_AGENT_BLOB_CHUNK_BYTES,
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_EFFECTIVE_INSTRUCTIONS,
  MAX_TEXT_FRAME_BYTES,
} from './constants.js'
import { engineModelMapSchema, MANAGED_ENGINES, type ManagedEngine } from './engines.js'
import type { ProtocolError } from './errors.js'
import { encodedFrameBytes, encodedJsonBytes, type FrameId } from './frames.js'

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
  })
  .strict()

export const engineUseMapSchema = engineUseMapObjectSchema

export type EngineUseMap = z.infer<typeof engineUseMapSchema>

/** 设备覆盖里的 engines 允许按引擎 partial patch（例如只写 codex.enabled=false）。 */
export const engineUsePatchSchema = engineUseSchema.partial()

export const engineUseMapPatchSchema = z
  .object({
    claude: engineUsePatchSchema.optional(),
    codex: engineUsePatchSchema.optional(),
    opencode: engineUsePatchSchema.optional(),
  })
  .strict()

export type EngineUseMapPatch = z.infer<typeof engineUseMapPatchSchema>

/**
 * chat.v3 / agentConfig.v2：单个可选的模型目录条目（V7）。
 * 只描述展示与可选参数；默认模型仍只由 `defaultModels` 决定。
 */
export const modelEntrySchema = z
  .object({
    id: nonEmptyStringSchema.max(200),
    label: z.string().max(200).optional(),
    variants: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
    efforts: z.array(nonEmptyStringSchema.max(64)).max(16).optional(),
    thinking: z.boolean().optional(),
    contextWindow: z.number().int().positive().optional(),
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

const instructionsObjectSchema = z
  .object({
    text: agentTextSchema,
    byEngine: z
      .object({
        claude: engineAppendSchema.optional(),
        codex: engineAppendSchema.optional(),
        opencode: engineAppendSchema.optional(),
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

/** itemKey：model、instructions 或 `<skill|mcp|agent>:<id>`。 */
export const agentConfigItemKeySchema = z
  .string()
  .regex(/^(model|instructions|(?:skill|mcp|agent):[^:\s]+)$/, 'invalid agent config item key')

/** 设备覆盖只能改默认模型（V7）：models 目录不允许按设备覆盖。 */
const modelOverrideFieldsSchema = modelServiceObjectSchema.omit({ models: true }).partial().strict()

const skillOverrideFieldsSchema = skillObjectSchema
  .omit({ id: true, onlyDevice: true, engines: true })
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

// ---------------------------------------------------------------------------
// 兼容规则（web 提示与 broker 转换共用同一套纯函数）
// ---------------------------------------------------------------------------

export const AGENT_CONFIG_ITEM_KINDS = ['skill', 'mcp', 'agent'] as const

export type AgentConfigItemKind = (typeof AGENT_CONFIG_ITEM_KINDS)[number]

export const ENGINE_COMPAT_LEVELS = ['full', 'partial', 'off', 'confirm'] as const

export type EngineCompatLevel = (typeof ENGINE_COMPAT_LEVELS)[number]

/** 兼容原因码；界面文案由 web 的 copy.ts 映射。 */
export const ENGINE_COMPAT_REASONS = {
  /** Codex 子代理无法限制工具：限制失效可能做出超出预期的修改，需用户确认。 */
  codexAgentTools: 'codex.agent.tool-restriction',
  /** Claude 的 MCP 忽略单独的工作目录。 */
  claudeMcpCwd: 'claude.mcp.cwd-ignored',
  /** Codex 不支持旧式 SSE 远程 MCP。 */
  codexMcpSse: 'codex.mcp.sse-unsupported',
  /** OpenCode 不支持旧式 SSE 远程 MCP。 */
  opencodeMcpSse: 'opencode.mcp.sse-unsupported',
  /** agy（ACP）不支持旧式 SSE 远程 MCP。 */
  agyMcpSse: 'agy.mcp.sse-unsupported',
  /** agy 本期不下发 Skills / Subagents（仅展示）。 */
  agyUnsupported: 'agy.unsupported',
} as const

export type EngineCompatReason = (typeof ENGINE_COMPAT_REASONS)[keyof typeof ENGINE_COMPAT_REASONS]

export interface EngineCompatResult {
  level: EngineCompatLevel
  reasons: string[]
}

export function engineCompat(
  kind: AgentConfigItemKind,
  item: Skill | McpServer | Subagent,
  engine: ChatEngine,
): EngineCompatResult {
  if (engine === 'agy') {
    // A3：Skills / Subagents 本期不下发；MCP 只拒绝 SSE。
    if (kind !== 'mcp') return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.agyUnsupported] }
    if ((item as McpServer).transport.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.agyMcpSse] }
    }
    return { level: 'full', reasons: [] }
  }
  if (kind === 'agent' && engine === 'codex') {
    const agent = item as Subagent
    if (agent.tools !== 'all') {
      return { level: 'confirm', reasons: [ENGINE_COMPAT_REASONS.codexAgentTools] }
    }
  }
  if (kind === 'mcp') {
    const mcp = item as McpServer
    if (engine === 'claude' && mcp.transport.type === 'stdio' && mcp.transport.cwd !== undefined) {
      return { level: 'partial', reasons: [ENGINE_COMPAT_REASONS.claudeMcpCwd] }
    }
    if (engine === 'codex' && mcp.transport.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.codexMcpSse] }
    }
    if (engine === 'opencode' && mcp.transport.type === 'sse') {
      return { level: 'off', reasons: [ENGINE_COMPAT_REASONS.opencodeMcpSse] }
    }
  }
  return { level: 'full', reasons: [] }
}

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
  const merged = { ...base } as Record<string, EngineUse>
  for (const engine of MANAGED_ENGINES) {
    const value = (patch as Record<string, unknown>)[engine]
    if (value === undefined || value === null || typeof value !== 'object') continue
    merged[engine] = { ...merged[engine], ...(value as EngineUse) }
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
): T[] {
  const items: T[] = []
  for (const entry of resolved) {
    const merged =
      entry.fields === undefined ? entry.item : mergeItemFields(kind, entry.item, entry.fields)
    const engines = { ...merged.engines } as Record<string, EngineUse>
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

  return {
    rev: config.rev,
    updatedAt: config.updatedAt,
    deviceId,
    model,
    instructions,
    engines: config.engines,
    skills: resolveEffectiveItems('skill', skills, config.engines),
    mcp: resolveEffectiveItems('mcp', mcp, config.engines),
    agents: resolveEffectiveItems('agent', agents, config.engines),
    ...(systemEngines === undefined ? {} : { systemEngines }),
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
 * agy 的 MCP 集合（A3，派生而非单独存储）：有效配置里对任一托管引擎启用的条目，
 * 且 `engineCompat(mcp, agy)` 不为 off（SSE → `agy.mcp.sse-unsupported`）。保持输入顺序。
 */
export function resolveAgyMcpServers(config: Pick<EffectiveAgentConfig, 'mcp'>): McpServer[] {
  return config.mcp.filter(
    item =>
      MANAGED_ENGINES.some(engine => item.engines[engine].enabled) &&
      engineCompat('mcp', item, 'agy').level !== 'off',
  )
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

/** 未协商 engines.v2 的 Web GET：配置里去掉顶层 systemEngines（A3）。 */
export function projectAgentConfigWithoutSystemEngines(config: AgentConfig): AgentConfig {
  if (config.systemEngines === undefined) return config
  const { systemEngines: _systemEngines, ...rest } = config
  return rest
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

/**
 * 未协商 engines.v2 的 Web PUT（A3）：旧页面不认识 systemEngines，gateway 从磁盘配置保留，
 * 并删掉已不存在的设备键。磁盘上没有时保持缺省（不写入）。返回新对象，不修改输入。
 */
export function preserveSystemEnginesOnLegacyPut(
  incoming: AgentConfig,
  stored: Pick<AgentConfig, 'systemEngines'>,
  knownDeviceIds: Iterable<string>,
): AgentConfig {
  const { systemEngines: _dropped, ...rest } = incoming
  if (stored.systemEngines === undefined) return rest
  return { ...rest, systemEngines: pruneSystemEngineDevices(stored.systemEngines, knownDeviceIds) }
}


function effectiveInstructionBytes(
  config: AgentConfig,
  effective: EffectiveAgentConfig,
  engine: ManagedEngine,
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
    // agy 只用全局正文（A3），合并长度不超过任何托管引擎，只需检查托管引擎。
    for (const engine of MANAGED_ENGINES) {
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

// ---------------------------------------------------------------------------
// 导入扫描（broker 只读本机配置；不读密钥原文）
// ---------------------------------------------------------------------------

const importSecretNeedSchema = z.object({ needsSecret: z.literal(true) }).strict()

const importLiteralSchema = z
  .object({ literal: z.string().max(MAX_CHAT_TEXT_CHARS) })
  .strict()

/** 普通值返回 {literal}；敏感值返回 {needsSecret:true}，绝不带原值。 */
export const importKeyValueSchema = z
  .object({
    key: z.string().min(1).max(256),
    value: z.union([importLiteralSchema, importSecretNeedSchema]),
  })
  .strict()

export type ImportKeyValue = z.infer<typeof importKeyValueSchema>

export const importModelSchema = z
  .object({
    name: z.string().min(1).max(128).optional(),
    baseUrl: z.string().url().optional(),
    needsSecret: z.boolean(),
    defaultModels: engineModelMapSchema.optional(),
  })
  .strict()

export type ImportModel = z.infer<typeof importModelSchema>

export const importSkillSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    body: agentTextSchema,
    files: z.array(skillFileSchema),
  })
  .strict()

export type ImportSkill = z.infer<typeof importSkillSchema>

export const importSubagentSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    description: z.string().max(2000),
    prompt: agentTextSchema,
    model: z.string().min(1).max(128).optional(),
    modelByEngine: engineModelMapSchema.optional(),
    tools: z.union([z.literal('all'), z.array(z.string().min(1).max(128)).max(64)]),
  })
  .strict()

export type ImportSubagent = z.infer<typeof importSubagentSchema>

const importStdioTransportSchema = z
  .object({
    type: z.literal('stdio'),
    command: z.string().min(1).max(4096),
    args: z.array(z.string().max(4096)).max(256).optional(),
    cwd: filePathSchema.optional(),
    env: z.array(importKeyValueSchema).optional(),
  })
  .strict()

const importHttpTransportSchema = z
  .object({
    type: z.literal('http'),
    url: z.string().url(),
    headers: z.array(importKeyValueSchema).optional(),
  })
  .strict()

const importSseTransportSchema = z
  .object({
    type: z.literal('sse'),
    url: z.string().url(),
    headers: z.array(importKeyValueSchema).optional(),
  })
  .strict()

export const importMcpServerSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    name: nonEmptyStringSchema.max(128),
    transport: z.discriminatedUnion('type', [
      importStdioTransportSchema,
      importHttpTransportSchema,
      importSseTransportSchema,
    ]),
    startupTimeoutSec: z.number().int().positive().max(3600).optional(),
    toolTimeoutSec: z.number().int().positive().max(3600).optional(),
  })
  .strict()

export type ImportMcpServer = z.infer<typeof importMcpServerSchema>

/** 本期不管理的设备内容：只列名称并标记已跳过。 */
export const importSkippedSchema = z
  .object({
    name: nonEmptyStringSchema.max(256),
    skipped: z.literal(true),
  })
  .strict()

/**
 * 扫描结果。scanId 绑定扫描来源设备、有效期 10 分钟、只能 apply 一次；
 * 大内容已在上传时转成 blob 引用，清单因此保持在单帧预算内。
 */
export const importScanSchema = z
  .object({
    scanId: nonEmptyStringSchema.max(128),
    model: importModelSchema.optional(),
    instructions: instructionsSchema.optional(),
    skills: z.array(importSkillSchema),
    mcp: z.array(importMcpServerSchema),
    agents: z.array(importSubagentSchema),
    plugins: z.array(importSkippedSchema),
    hooks: z.array(importSkippedSchema),
  })
  .strict()

export type ImportScan = z.infer<typeof importScanSchema>

/** 导入选择项；overwrite=true 时才覆盖同名条目（默认不覆盖）。 */
export const importSelectionItemSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    overwrite: z.boolean().optional(),
  })
  .strict()

/** 导入选择：布尔项表示整块导入，数组项按 id 选择并可逐个决定是否覆盖。 */
export const agentConfigImportSelectionSchema = z
  .object({
    model: z.boolean().optional(),
    instructions: z.boolean().optional(),
    skills: z.array(importSelectionItemSchema).optional(),
    mcp: z.array(importSelectionItemSchema).optional(),
    agents: z.array(importSelectionItemSchema).optional(),
  })
  .strict()

export type AgentConfigImportSelection = z.infer<typeof agentConfigImportSelectionSchema>

/**
 * 导入落点：global 写全局；{deviceId} 时 model / instructions 写成该设备覆盖，
 * skills / mcp / agents 写入并标 onlyDevice。
 */
export const agentConfigImportScopeSchema = z.union([
  z.literal('global'),
  z.object({ deviceId: nonEmptyStringSchema.max(128) }).strict(),
])

export type AgentConfigImportScope = z.infer<typeof agentConfigImportScopeSchema>

// ---------------------------------------------------------------------------
// 内容寻址 blob 拉取（agentConfig.blobGet / scanBlobGet）
// ---------------------------------------------------------------------------

const blobRangeShape = {
  sha256: sha256HexSchema,
  offset: z.number().int().nonnegative(),
  length: z.number().int().positive().max(MAX_AGENT_BLOB_CHUNK_BYTES),
}

/** broker → gateway：拉取配置引用的 blob。 */
export const agentConfigBlobGetBodySchema = z.object(blobRangeShape).strict()

export type AgentConfigBlobGetBody = z.infer<typeof agentConfigBlobGetBodySchema>

export const agentConfigBlobGetResponseSchema = chunkedDataResponseSchema

/** gateway → 源 broker：拉取扫描到的正文/附件。 */
export const agentConfigScanBlobGetBodySchema = z
  .object({
    scanId: nonEmptyStringSchema.max(128),
    ...blobRangeShape,
  })
  .strict()

export type AgentConfigScanBlobGetBody = z.infer<typeof agentConfigScanBlobGetBodySchema>

export const agentConfigScanBlobGetResponseSchema = chunkedDataResponseSchema

// ---------------------------------------------------------------------------
// broker op：modelTest / scan / apply / applied
// ---------------------------------------------------------------------------

/** broker op body：由 broker 使用当前配置的模型服务做一次连通测试。 */
export const agentConfigModelTestBodySchema = z.object({}).strict()

/** 脱敏的连通测试结果；不借用通用 exec 通道。 */
export const agentConfigModelTestResponseSchema = z
  .object({
    ok: z.boolean(),
    kind: chatErrorKindSchema.optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    latencyMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type AgentConfigModelTestResponse = z.infer<typeof agentConfigModelTestResponseSchema>

export const agentConfigScanBodySchema = z.object({}).strict()

/**
 * 有效配置引用的全部 secretId（model.keySecret 与 MCP env/header 的 secret 值）。
 * apply 的 secrets 必须是它的子集；缺失引用允许（由 host 报 auth）。
 */
export function collectSecretRefs(config: EffectiveAgentConfig): string[] {
  const refs = new Set<string>()
  if (config.model !== null) refs.add(config.model.keySecret.secretId)
  for (const server of config.mcp) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if ('secret' in value) refs.add(value.secret.secretId)
    }
  }
  return [...refs].sort()
}

const agentConfigApplyBodyObjectSchema = z
  .object({
    deliveryId: nonEmptyStringSchema.max(128),
    config: effectiveAgentConfigSchema,
    /** secretId → 明文；broker 只在内存持有，不落盘、不写日志。 */
    secrets: z.record(z.string().min(1).max(128), z.string().max(MAX_CHAT_TEXT_CHARS)),
  })
  .strict()

/**
 * apply 只带清单 + blob 引用 + 该设备需要的密钥；rev 取 config.rev。
 * secrets 只允许配置实际引用的 secretId，多余键拒绝；缺失引用允许（host 报 auth）。
 */
export const agentConfigApplyBodySchema = agentConfigApplyBodyObjectSchema.superRefine(
  (value, ctx) => {
    const allowed = new Set(collectSecretRefs(value.config))
    for (const secretId of Object.keys(value.secrets)) {
      if (allowed.has(secretId)) continue
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['secrets', secretId],
        message: `secret ${secretId} is not referenced by the effective config`,
      })
    }
  },
)

export type AgentConfigApplyBody = z.infer<typeof agentConfigApplyBodySchema>

export const agentConfigAppliedErrorSchema = z
  .object({
    kind: chatErrorKindSchema,
    message: z.string().min(1).max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export type AgentConfigAppliedError = z.infer<typeof agentConfigAppliedErrorSchema>

/**
 * applied 语义：只有当前 connGen 收到对应 deliveryId 的成功响应时才推进 appliedRev；
 * 只轮换密钥也会生成新的 deliveryId。按 ok 判别：成功禁 error，失败必带脱敏 error。
 */
export const agentConfigAppliedBodySchema = z.discriminatedUnion('ok', [
  z
    .object({
      deliveryId: nonEmptyStringSchema.max(128),
      rev: z.number().int().nonnegative(),
      ok: z.literal(true),
    })
    .strict(),
  z
    .object({
      deliveryId: nonEmptyStringSchema.max(128),
      rev: z.number().int().nonnegative(),
      ok: z.literal(false),
      error: agentConfigAppliedErrorSchema,
    })
    .strict(),
])

export type AgentConfigAppliedBody = z.infer<typeof agentConfigAppliedBodySchema>

/** 便于帧预算断言：apply 清单的完整信封字节数。 */
export function agentConfigApplyFrameBytes(body: AgentConfigApplyBody): number {
  return encodedJsonBytes({ t: 'req', id: 1, op: 'agentConfig.apply', body })
}

// ---------------------------------------------------------------------------
// 构帧助手：保证不产出超过 MAX_TEXT_FRAME_BYTES 的完整信封
// ---------------------------------------------------------------------------

export interface AgentConfigApplyFrame {
  t: 'req'
  id: FrameId
  op: 'agentConfig.apply'
  body: AgentConfigApplyBody
}

export interface ImportScanResponseFrame {
  t: 'res'
  id: FrameId
  ok: true
  body: ImportScan
}

export type FrameBuildResult<T> =
  | { ok: true; frame: T }
  | { ok: false; error: ProtocolError }

interface InlineTextSlot {
  read: () => string
  write: (blob: AgentTextBlob) => void
}

function effectiveTextSlots(config: EffectiveAgentConfig): InlineTextSlot[] {
  const slots: InlineTextSlot[] = []
  if (typeof config.instructions.text === 'string') {
    slots.push({
      read: () => config.instructions.text as string,
      write: blob => {
        config.instructions.text = blob
      },
    })
  }
  if (typeof config.instructions.deviceAppend === 'string') {
    slots.push({
      read: () => config.instructions.deviceAppend as string,
      write: blob => {
        config.instructions.deviceAppend = blob
      },
    })
  }
  for (const engine of MANAGED_ENGINES) {
    const append = config.instructions.byEngine?.[engine]
    if (append === undefined || typeof append.append !== 'string') continue
    slots.push({
      read: () => append.append as string,
      write: blob => {
        append.append = blob
      },
    })
  }
  for (const skill of config.skills) {
    if (typeof skill.body !== 'string') continue
    slots.push({
      read: () => skill.body as string,
      write: blob => {
        skill.body = blob
      },
    })
  }
  for (const agent of config.agents) {
    if (typeof agent.prompt !== 'string') continue
    slots.push({
      read: () => agent.prompt as string,
      write: blob => {
        agent.prompt = blob
      },
    })
  }
  return slots
}

function scanTextSlots(scan: ImportScan): InlineTextSlot[] {
  const slots: InlineTextSlot[] = []
  if (scan.instructions !== undefined && typeof scan.instructions.text === 'string') {
    slots.push({
      read: () => scan.instructions!.text as string,
      write: blob => {
        scan.instructions!.text = blob
      },
    })
  }
  if (scan.instructions !== undefined) {
    for (const engine of MANAGED_ENGINES) {
      const append = scan.instructions.byEngine?.[engine]
      if (append === undefined || typeof append.append !== 'string') continue
      slots.push({
        read: () => append.append as string,
        write: blob => {
          append.append = blob
        },
      })
    }
  }
  for (const skill of scan.skills) {
    if (typeof skill.body !== 'string') continue
    slots.push({
      read: () => skill.body as string,
      write: blob => {
        skill.body = blob
      },
    })
  }
  for (const agent of scan.agents) {
    if (typeof agent.prompt !== 'string') continue
    slots.push({
      read: () => agent.prompt as string,
      write: blob => {
        agent.prompt = blob
      },
    })
  }
  return slots
}

function fitFrame<T>(
  build: () => T,
  slots: InlineTextSlot[],
  blobify: (text: string) => AgentTextBlob,
): FrameBuildResult<T> {
  let frame = build()
  if (encodedFrameBytes(frame) <= MAX_TEXT_FRAME_BYTES) return { ok: true, frame }
  const candidates = slots
    .map(slot => ({ slot, size: utf8ByteLength(slot.read()) }))
    .filter(candidate => candidate.size > 0)
    .sort((left, right) => right.size - left.size)
  for (const { slot } of candidates) {
    const text = slot.read()
    if (text.length === 0) continue
    slot.write(blobify(text))
    frame = build()
    if (encodedFrameBytes(frame) <= MAX_TEXT_FRAME_BYTES) return { ok: true, frame }
  }
  return {
    ok: false,
    error: {
      code: 'AGENT_CONFIG_TOO_LARGE',
      message: `agent config frame exceeds ${MAX_TEXT_FRAME_BYTES} bytes after blob conversion`,
    },
  }
}

/**
 * 构造 agentConfig.apply 完整帧。超过单帧预算时按内联文本大小降序转 blob 引用；
 * 仍超限则返回 AGENT_CONFIG_TOO_LARGE，绝不产出超限帧。
 */
export function buildAgentConfigApplyFrame(input: {
  id: FrameId
  body: AgentConfigApplyBody
  blobify: (text: string) => AgentTextBlob
}): FrameBuildResult<AgentConfigApplyFrame> {
  const body = structuredClone(input.body)
  return fitFrame(
    () => ({ t: 'req', id: input.id, op: 'agentConfig.apply', body }),
    effectiveTextSlots(body.config),
    input.blobify,
  )
}

/** 构造 import/scan 响应完整帧；降级与失败语义同 apply。 */
export function buildImportScanResponse(input: {
  id: FrameId
  scan: ImportScan
  blobify: (text: string) => AgentTextBlob
}): FrameBuildResult<ImportScanResponseFrame> {
  const scan = structuredClone(input.scan)
  return fitFrame(
    () => ({ t: 'res', id: input.id, ok: true, body: scan }),
    scanTextSlots(scan),
    input.blobify,
  )
}
