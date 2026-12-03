import { z } from 'zod'
import { chatErrorKindSchema } from '../chat.js'
import { chunkedDataResponseSchema, emptyObjectSchema, filePathSchema, nonEmptyStringSchema, sha256HexSchema } from '../common.js'
import { MAX_AGENT_BLOB_CHUNK_BYTES, MAX_CHAT_TEXT_CHARS, MAX_TEXT_FRAME_BYTES } from '../constants.js'
import { ENGINE_NAMES, engineModelMapSchema } from '../engines.js'
import { type ProtocolError } from '../errors.js'
import { encodedFrameBytes, encodedJsonBytes, type FrameId } from '../frames.js'
import {
  agentTextSchema,
  instructionsSchema,
  modelProtocolSchema,
  skillFileSchema,
  utf8ByteLength,
  type AgentConfig,
  type AgentTextBlob,
  type McpTransport,
  type SkillEnvOverrideValue,
} from './model.js'
import {
  effectiveAgentConfigSchema,
  type EffectiveAgentConfig,
} from './effective.js'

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

/** broker op body：由 broker 使用当前配置的模型服务（或指定 providerId / protocol）做连通测试。 */
export const agentConfigModelTestBodySchema = z
  .object({
    providerId: nonEmptyStringSchema.max(64).optional(),
    protocol: modelProtocolSchema.optional(),
  })
  .strict()

/** 单协议连通测试明细（区分 Anthropic Messages / OpenAI Responses / OpenAI Chat）。 */
export const agentConfigModelTestCheckSchema = z
  .object({
    protocol: modelProtocolSchema,
    model: nonEmptyStringSchema.max(200),
    ok: z.boolean(),
    status: z.number().int().nonnegative().optional(),
    latencyMs: z.number().int().nonnegative().optional(),
    kind: chatErrorKindSchema.optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type AgentConfigModelTestCheck = z.infer<typeof agentConfigModelTestCheckSchema>

/** 脱敏的连通测试结果；不借用通用 exec 通道。 */
export const agentConfigModelTestResponseSchema = z
  .object({
    ok: z.boolean(),
    kind: chatErrorKindSchema.optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    latencyMs: z.number().int().nonnegative().optional(),
    checks: z.array(agentConfigModelTestCheckSchema).max(8).optional(),
  })
  .strict()

export type AgentConfigModelTestResponse = z.infer<typeof agentConfigModelTestResponseSchema>

export const agentConfigScanBodySchema = emptyObjectSchema

/**
 * 有效配置引用的全部 secretId（model.keySecret、providers[*].keySecret、MCP env/header 与 Skill env 的 secret 值）。
 * apply 的 secrets 必须是它的子集；缺失引用允许（由 host 报 auth）。
 */
export function collectSecretRefs(config: EffectiveAgentConfig): string[] {
  const refs = new Set<string>()
  if (config.model !== null) refs.add(config.model.keySecret.secretId)
  for (const provider of config.providers ?? []) {
    refs.add(provider.keySecret.secretId)
  }
  for (const server of config.mcp) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if ('secret' in value) refs.add(value.secret.secretId)
    }
  }
  for (const skill of config.skills) {
    if (skill.env === undefined) continue
    for (const value of Object.values(skill.env)) {
      if ('secret' in value) refs.add(value.secret.secretId)
    }
  }
  return [...refs].sort()
}

/**
 * 收集整份 `AgentConfig`（含全局、按设备筛选的 Skill 与所有 `deviceOverrides`）引用的全部 secretId，
 * 供控制面/Web 列出密钥状态与清理未引用密钥。
 */
export function collectAllAgentConfigSecretRefs(config: AgentConfig): string[] {
  const refs = new Set<string>()
  refs.add(config.model.keySecret.secretId)
  for (const provider of config.providers ?? []) {
    refs.add(provider.keySecret.secretId)
  }
  for (const server of config.mcp) {
    const values =
      server.transport.type === 'stdio' ? server.transport.env : server.transport.headers
    if (values === undefined) continue
    for (const value of Object.values(values)) {
      if ('secret' in value) refs.add(value.secret.secretId)
    }
  }
  for (const skill of config.skills) {
    if (skill.env === undefined) continue
    for (const value of Object.values(skill.env)) {
      if ('secret' in value) refs.add(value.secret.secretId)
    }
  }
  for (const source of config.skillSources ?? []) {
    if (source.auth?.type === 'token') {
      refs.add(source.auth.secret.secretId)
    }
  }
  for (const overrides of Object.values(config.deviceOverrides)) {
    for (const [key, override] of Object.entries(overrides)) {
      if (override.mode !== 'custom' || override.fields === undefined) continue
      if (key === 'model') {
        const keySecret = override.fields.keySecret as { secretId?: unknown } | undefined
        if (typeof keySecret?.secretId === 'string') refs.add(keySecret.secretId)
      } else if (key.startsWith('mcp:')) {
        const transport = override.fields.transport as McpTransport | undefined
        if (transport !== undefined) {
          const values = transport.type === 'stdio' ? transport.env : transport.headers
          if (values !== undefined) {
            for (const value of Object.values(values)) {
              if ('secret' in value) refs.add(value.secret.secretId)
            }
          }
        }
      } else if (key.startsWith('skill:')) {
        const env = override.fields.env as Record<string, SkillEnvOverrideValue> | undefined
        if (env !== undefined) {
          for (const value of Object.values(env)) {
            if (value !== null && 'secret' in value) refs.add(value.secret.secretId)
          }
        }
      }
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
  for (const engine of ENGINE_NAMES) {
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
  const omoSlim = config.opencode?.omoSlim
  if (omoSlim !== undefined && typeof omoSlim.orchestratorAppend === 'string') {
    slots.push({
      read: () => omoSlim.orchestratorAppend as string,
      write: blob => {
        omoSlim.orchestratorAppend = blob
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
    for (const engine of ENGINE_NAMES) {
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
