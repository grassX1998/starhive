import { z } from 'zod'

import { accountRuntimeSnapshotSchema } from './accountRuntime.js'
import {
  accountIdentityFingerprintSchema,
  accountShareScopeSchema,
  subscriptionAccountConfigSchema,
  subscriptionAccountEngineSchema,
  subscriptionAccountIdSchema,
} from './agentConfigSchemas/accounts.js'
import { nonEmptyStringSchema, sha256HexSchema } from './common.js'

/** `account.lend` 精确领域错误码子集（已在全局 `ERROR_CODES` 中注册）。 */
export const ACCOUNT_LEND_ERROR_CODES = [
  'ACCOUNT_NOT_FOUND',
  'ACCOUNT_DISABLED',
  'NOT_ALLOWED',
  'HOST_AUTH_EXPIRED',
  'RENEW_IN_PROGRESS',
  'RENEW_TRANSIENT_FAILED',
] as const

export type AccountLendErrorCode = (typeof ACCOUNT_LEND_ERROR_CODES)[number]

/** 敏感 Peer RPC 集合：响应体包含短期凭据，日志、错误堆栈与 `/ws/ui` 通道严禁记录或透传。 */
export const SENSITIVE_PEER_RPC_OPS = new Set<string>([
  'account.lend',
  'proxy.issueUpstreamAuth',
])

/** 递归检查对象中是否包含任意 refresh_token 键（防协议层/序列化层意外泄露）。 */
export function containsRefreshTokenField(value: unknown, depth = 0): boolean {
  if (depth > 8 || value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) {
    return value.some(item => containsRefreshTokenField(item, depth + 1))
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    const normalized = key.toLowerCase()
    if (normalized === 'refresh_token' || normalized === 'refreshtoken') {
      if (nested !== undefined && nested !== null && nested !== '') return true
    }
    if (containsRefreshTokenField(nested, depth + 1)) return true
  }
  return false
}

const MAX_MIN_VALID_MS = 7 * 24 * 60 * 60 * 1000

/** `account.lend` 请求体（Borrower → Host，经 :8445 mTLS）。 */
export const accountLendBodySchema = z
  .object({
    accountId: subscriptionAccountIdSchema,
    engine: subscriptionAccountEngineSchema,
    /** 可选：上游刚拒收的旧 access_token 单向 SHA-256（通知 Host 强制刷新）。 */
    rejectedTokenHash: sha256HexSchema.optional(),
    /** 可选：借用方期望的最小剩余有效期（毫秒）。 */
    minValidMs: z.number().int().positive().max(MAX_MIN_VALID_MS).optional(),
  })
  .strict()

export type AccountLendBody = z.infer<typeof accountLendBodySchema>

/** `account.lend` 响应体（agy）：必须为合法 JSON 对象且绝不含 `refresh_token`。 */
export const accountLendAgyResponseSchema = z
  .object({
    engine: z.literal('agy'),
    tokenPayloadJson: nonEmptyStringSchema.max(64 * 1024).superRefine((raw, ctx) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'tokenPayloadJson must be valid JSON',
        })
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'tokenPayloadJson must decode to a JSON object',
        })
        return
      }
      if (containsRefreshTokenField(parsed)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'tokenPayloadJson must never contain refresh_token',
        })
      }
    }),
    expiresAtMs: z.number().int().positive(),
    accountEmail: z.string().max(200).optional(),
    identityFingerprint: accountIdentityFingerprintSchema.optional(),
    waitedMs: z.number().int().nonnegative(),
  })
  .strict()

export type AccountLendAgyResponse = z.infer<typeof accountLendAgyResponseSchema>

/** `account.lend` 响应体（codex）：严格禁止 `refresh_token` 字段。 */
export const accountLendCodexTokensSchema = z
  .object({
    access_token: nonEmptyStringSchema.max(16 * 1024),
    id_token: nonEmptyStringSchema.max(16 * 1024).optional(),
    account_id: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export const accountLendCodexResponseSchema = z
  .object({
    engine: z.literal('codex'),
    tokens: accountLendCodexTokensSchema,
    expiresAtMs: z.number().int().positive(),
    accountEmail: z.string().max(200).optional(),
    identityFingerprint: accountIdentityFingerprintSchema.optional(),
    waitedMs: z.number().int().nonnegative(),
  })
  .strict()

export type AccountLendCodexResponse = z.infer<typeof accountLendCodexResponseSchema>

export const accountLendResponseSchema = z.discriminatedUnion('engine', [
  accountLendAgyResponseSchema,
  accountLendCodexResponseSchema,
])

export type AccountLendResponse = z.infer<typeof accountLendResponseSchema>

/** `account.status` 请求体（Borrower → Host）。 */
export const accountStatusBodySchema = z
  .object({
    accountId: subscriptionAccountIdSchema,
    forceQuotaRefresh: z.boolean().optional(),
    rateLimitHitAtMs: z.number().int().nonnegative().optional(),
  })
  .strict()

export type AccountStatusBody = z.infer<typeof accountStatusBodySchema>

/** `account.status` 响应体（不含任何凭据）。 */
export const accountStatusResponseSchema = z
  .object({
    snapshot: accountRuntimeSnapshotSchema,
  })
  .strict()

export type AccountStatusResponse = z.infer<typeof accountStatusResponseSchema>

export const ACCOUNT_REVOKE_REASONS = ['disabled', 'unshared', 'deleted', 'expired'] as const

export const accountRevokeReasonSchema = z.enum(ACCOUNT_REVOKE_REASONS)

export type AccountRevokeReason = z.infer<typeof accountRevokeReasonSchema>

/** `account.revoke` 请求体（Host → Borrower 主动撤回租约通知）。 */
export const accountRevokeBodySchema = z
  .object({
    accountId: subscriptionAccountIdSchema,
    reason: accountRevokeReasonSchema,
  })
  .strict()

export type AccountRevokeBody = z.infer<typeof accountRevokeBodySchema>

/** `account.revoke` 响应体。 */
export const accountRevokeResponseSchema = z
  .object({
    cleaned: z.boolean(),
  })
  .strict()

export type AccountRevokeResponse = z.infer<typeof accountRevokeResponseSchema>

/** `account.adoptLocal` 请求体（一键纳管目标宿主机既有 ~/.gemini 或 ~/.codex 登录态）。 */
export const accountAdoptLocalBodySchema = z
  .object({
    engine: subscriptionAccountEngineSchema,
    label: nonEmptyStringSchema.max(128).optional(),
    accountId: subscriptionAccountIdSchema.optional(),
    sharedTo: accountShareScopeSchema.optional(),
    maxConcurrent: z.number().int().min(1).max(64).optional(),
    egressHint: z.string().max(128).optional(),
  })
  .strict()

export type AccountAdoptLocalBody = z.infer<typeof accountAdoptLocalBodySchema>

/** `account.adoptLocal` 响应体（仅返回不含任何凭据的 NS2 账号元数据）。 */
export const accountAdoptLocalPeerResponseSchema = z
  .object({
    account: subscriptionAccountConfigSchema,
  })
  .strict()

export type AccountAdoptLocalPeerResponse = z.infer<typeof accountAdoptLocalPeerResponseSchema>
