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

/** agentConfig.v6：Skill 配套环境变量值（复用 MCP env 的 `{ literal } | { secret }` 结构）。 */
export const skillEnvValueSchema = agentConfigValueSchema

export type SkillEnvValue = AgentConfigValue

/** agentConfig.v6：单设备 Skill env 覆写值（`null` 表示在该设备显式屏蔽全局继承键）。 */
export const skillEnvOverrideValueSchema = z.union([skillEnvValueSchema, z.null()])

export type SkillEnvOverrideValue = z.infer<typeof skillEnvOverrideValueSchema>

/** 标准 POSIX 环境变量名（仅允许大写字母、数字与下划线，不能以数字开头）。 */
export const SKILL_ENV_KEY_RE = /^[A-Z_][A-Z0-9_]*$/

/** 禁止 Skill 配套环境变量覆写的系统与代理核心保留键名。 */
export const RESERVED_SKILL_ENV_KEYS = [
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TERM',
  'LANG',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
] as const

/** 禁止 Skill 配套环境变量覆写的系统与引擎保留前缀。 */
export const RESERVED_SKILL_ENV_PREFIXES = [
  'LC_',
  'ANTHROPIC_',
  'CLAUDE_',
  'CODEX_',
  'OPENCODE_',
  'GEMINI_',
  'AGY_',
  'DSH_',
  'OMO_',
  'STARHIVE_',
  'NODE_',
] as const

const RESERVED_SKILL_ENV_KEY_SET = new Set<string>(RESERVED_SKILL_ENV_KEYS)

export function isReservedSkillEnvKey(key: string): boolean {
  if (RESERVED_SKILL_ENV_KEY_SET.has(key)) return true
  return RESERVED_SKILL_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
}

export function validateSkillEnvKey(
  key: string,
): { ok: true } | { ok: false; reason: 'format' | 'reserved' } {
  if (key.length === 0 || key.length > 128 || !SKILL_ENV_KEY_RE.test(key)) {
    return { ok: false, reason: 'format' }
  }
  if (isReservedSkillEnvKey(key)) {
    return { ok: false, reason: 'reserved' }
  }
  return { ok: true }
}

export function isValidSkillEnvKey(key: string): boolean {
  return validateSkillEnvKey(key).ok
}

export const skillEnvKeySchema = z
  .string()
  .min(1)
  .max(128)
  .regex(SKILL_ENV_KEY_RE, 'env key must match ^[A-Z_][A-Z0-9_]*$')
  .refine(key => !isReservedSkillEnvKey(key), {
    message: 'env key is reserved by system or engine runtime',
  })

export const skillEnvMapSchema = z
  .record(skillEnvKeySchema, skillEnvValueSchema)
  .refine(record => Object.keys(record).length <= 128, {
    message: 'skill env must not exceed 128 entries',
  })

export const skillEnvOverrideMapSchema = z
  .record(skillEnvKeySchema, skillEnvOverrideValueSchema)
  .refine(record => Object.keys(record).length <= 128, {
    message: 'skill env override must not exceed 128 entries',
  })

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
    dsh: engineUseSchema.optional(),
    omo: engineUseSchema.optional(),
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
    dsh: engineUsePatchSchema.optional(),
    omo: engineUsePatchSchema.optional(),
  })
  .strict()

export type EngineUseMapPatch = z.infer<typeof engineUseMapPatchSchema>
