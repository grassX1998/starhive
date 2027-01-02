import { z } from 'zod'

import {
  accountAuthStateSchema,
  accountQuotaSnapshotSchema,
  accountRuntimeSnapshotSchema,
} from '../accountRuntime.js'
import {
  accountShareScopeSchema,
  subscriptionAccountConfigSchema,
  subscriptionAccountEngineSchema,
  subscriptionAccountIdSchema,
} from '../agentConfigSchemas/accounts.js'
import { nonEmptyStringSchema, okResponseSchema } from '../common.js'
import {
  engineLoginMethodSchema,
  engineLoginSessionSnapshotSchema,
  engineStatusMapSchema,
} from '../engines.js'

/** 单账号在全集群的脱敏聚合视图（严禁携带任何 token 原文）。 */
export const accountClusterStatusSchema = z
  .object({
    account: subscriptionAccountConfigSchema,
    hostHostname: nonEmptyStringSchema.max(200),
    hostOnline: z.boolean(),
    authState: accountAuthStateSchema,
    authError: z.string().max(300).optional(),
    quota: accountQuotaSnapshotSchema.optional(),
    activeSessions: z.number().int().nonnegative(),
    updatedAtMs: z.number().int().nonnegative(),
  })
  .strict()

export type AccountClusterStatus = z.infer<typeof accountClusterStatusSchema>

/** 在线节点检测到既有本机登录（~/.gemini 或 ~/.codex）但尚未纳管为 host-home 账号的候选项。 */
export const localAdoptableAccountSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    hostname: nonEmptyStringSchema.max(200),
    engine: subscriptionAccountEngineSchema,
    account: z.string().min(1).max(200).optional(),
  })
  .strict()

export type LocalAdoptableAccount = z.infer<typeof localAdoptableAccountSchema>

/** GET /api/accounts：返回集群订阅账号列表（含实时聚合健康/Quota/活跃会话）与可一键纳管的本机登录。 */
export const accountsListResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    accounts: z.array(accountClusterStatusSchema).max(64),
    adoptable: z.array(localAdoptableAccountSchema).max(128),
  })
  .strict()

export type AccountsListResponse = z.infer<typeof accountsListResponseSchema>

/** POST /api/accounts/login/start：在指定宿主机发起隔离目录 OAuth 网页登录以新增或重登订阅账号。 */
export const accountLoginStartRequestSchema = z
  .object({
    hostDeviceId: nonEmptyStringSchema.max(128),
    engine: subscriptionAccountEngineSchema,
    method: engineLoginMethodSchema.optional(),
    accountId: subscriptionAccountIdSchema.optional(),
    label: nonEmptyStringSchema.max(128).optional(),
    sharedTo: accountShareScopeSchema.optional(),
    maxConcurrent: z.number().int().min(1).max(64).optional(),
    egressHint: z.string().max(128).optional(),
  })
  .strict()

export type AccountLoginStartRequest = z.infer<typeof accountLoginStartRequestSchema>

export const accountLoginStartResponseSchema = z
  .object({
    accountId: subscriptionAccountIdSchema,
    hostDeviceId: nonEmptyStringSchema.max(128),
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type AccountLoginStartResponse = z.infer<typeof accountLoginStartResponseSchema>

/** POST /api/accounts/login/poll：轮询账号网页登录进度；成功后自动幂等写入 NS2 账号池。 */
export const accountLoginPollRequestSchema = z
  .object({
    hostDeviceId: nonEmptyStringSchema.max(128),
    sessionId: nonEmptyStringSchema.max(128),
    accountId: subscriptionAccountIdSchema,
    engine: subscriptionAccountEngineSchema,
    label: nonEmptyStringSchema.max(128).optional(),
    sharedTo: accountShareScopeSchema.optional(),
    maxConcurrent: z.number().int().min(1).max(64).optional(),
    egressHint: z.string().max(128).optional(),
  })
  .strict()

export type AccountLoginPollRequest = z.infer<typeof accountLoginPollRequestSchema>

export const accountLoginPollResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
    account: subscriptionAccountConfigSchema.optional(),
    rev: z.number().int().nonnegative().optional(),
    engines: engineStatusMapSchema.optional(),
  })
  .strict()

export type AccountLoginPollResponse = z.infer<typeof accountLoginPollResponseSchema>

/** POST /api/accounts/login/submit：提交网页授权码或回调链接。 */
export const accountLoginSubmitRequestSchema = z
  .object({
    hostDeviceId: nonEmptyStringSchema.max(128),
    sessionId: nonEmptyStringSchema.max(128),
    input: z.string().min(1).max(4096),
  })
  .strict()

export type AccountLoginSubmitRequest = z.infer<typeof accountLoginSubmitRequestSchema>

export const accountLoginSubmitResponseSchema = z
  .object({
    session: engineLoginSessionSnapshotSchema,
  })
  .strict()

export type AccountLoginSubmitResponse = z.infer<typeof accountLoginSubmitResponseSchema>

/** POST /api/accounts/login/cancel：取消账号网页登录会话。 */
export const accountLoginCancelRequestSchema = z
  .object({
    hostDeviceId: nonEmptyStringSchema.max(128),
    sessionId: nonEmptyStringSchema.max(128),
  })
  .strict()

export type AccountLoginCancelRequest = z.infer<typeof accountLoginCancelRequestSchema>

export const accountLoginCancelResponseSchema = okResponseSchema

export type AccountLoginCancelResponse = z.infer<typeof accountLoginCancelResponseSchema>

/** POST /api/accounts/adopt-local：一键纳管目标节点既有 ~/.gemini 或 ~/.codex 登录态（默认全集群共享）。 */
export const accountAdoptLocalRequestSchema = z
  .object({
    hostDeviceId: nonEmptyStringSchema.max(128),
    engine: subscriptionAccountEngineSchema,
    label: nonEmptyStringSchema.max(128).optional(),
    sharedTo: accountShareScopeSchema.optional(),
    maxConcurrent: z.number().int().min(1).max(64).optional(),
    egressHint: z.string().max(128).optional(),
  })
  .strict()

export type AccountAdoptLocalRequest = z.infer<typeof accountAdoptLocalRequestSchema>

export const accountAdoptLocalResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    account: subscriptionAccountConfigSchema,
  })
  .strict()

export type AccountAdoptLocalResponse = z.infer<typeof accountAdoptLocalResponseSchema>

/** PATCH /api/accounts/:id：更新账号名称、启停、共享范围、并发上限或出口提示。 */
export const accountPatchRequestSchema = z
  .object({
    label: nonEmptyStringSchema.max(128).optional(),
    enabled: z.boolean().optional(),
    sharedTo: accountShareScopeSchema.optional(),
    maxConcurrent: z.number().int().min(1).max(64).nullable().optional(),
    egressHint: z.string().max(128).nullable().optional(),
  })
  .strict()

export type AccountPatchRequest = z.infer<typeof accountPatchRequestSchema>

export const accountPatchResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    account: subscriptionAccountConfigSchema,
  })
  .strict()

export type AccountPatchResponse = z.infer<typeof accountPatchResponseSchema>

/** DELETE /api/accounts/:id：从账号池移除并清理宿主机托管凭据与远端租约。 */
export const accountDeleteResponseSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    deleted: z.literal(true),
  })
  .strict()

export type AccountDeleteResponse = z.infer<typeof accountDeleteResponseSchema>

/** POST /api/accounts/:id/refresh-quota：触发宿主机单飞立即刷新 Quota 并返回最新运行态快照。 */
export const accountRefreshQuotaResponseSchema = z
  .object({
    snapshot: accountRuntimeSnapshotSchema,
  })
  .strict()

export type AccountRefreshQuotaResponse = z.infer<typeof accountRefreshQuotaResponseSchema>
