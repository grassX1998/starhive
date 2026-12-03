import { z } from 'zod'

import { nonEmptyStringSchema, sha256HexSchema } from '../common.js'
import {
  MAX_AGENT_INLINE_CONTENT_BYTES,
  MAX_AGENT_SKILL_FILE_BYTES,
  MAX_CHAT_TEXT_CHARS,
} from '../constants.js'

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
    size: z.number().int().nonnegative().max(MAX_AGENT_SKILL_FILE_BYTES),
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
