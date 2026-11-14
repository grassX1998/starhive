import { z } from 'zod'

import {
  deviceStatusSchema,
  deviceSummarySchema,
  nonEmptyStringSchema,
  sessionInfoSchema,
  sessionKindSchema,
  timestampSchema,
  updateRecordSchema,
  updateStatusSchema,
} from './common.js'

/** POST /api/login */
export const loginRequestSchema = z
  .object({
    token: nonEmptyStringSchema,
  })
  .strict()

export type LoginRequest = z.infer<typeof loginRequestSchema>

export const loginResponseSchema = z
  .object({
    expiresAt: timestampSchema,
  })
  .strict()

export type LoginResponse = z.infer<typeof loginResponseSchema>

/** POST /api/join-tokens：明文 token 只在创建响应里出现一次。 */
export const createJoinTokenRequestSchema = z
  .object({
    ttlMs: z.number().int().positive().optional(),
  })
  .strict()

export type CreateJoinTokenRequest = z.infer<typeof createJoinTokenRequestSchema>

export const createJoinTokenResponseSchema = z
  .object({
    token: nonEmptyStringSchema,
    expiresAt: timestampSchema,
  })
  .strict()

export type CreateJoinTokenResponse = z.infer<typeof createJoinTokenResponseSchema>

/** POST /api/enroll（设备携带 join token 换取长期凭据）。 */
export const enrollRequestSchema = z
  .object({
    token: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: z.number().int().positive(),
  })
  .strict()

export type EnrollRequest = z.infer<typeof enrollRequestSchema>

export const enrollResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    deviceSecret: nonEmptyStringSchema,
  })
  .strict()

export type EnrollResponse = z.infer<typeof enrollResponseSchema>

/** GET /api/devices */
export const deviceListResponseSchema = z.object({ devices: z.array(deviceSummarySchema) }).strict()

export type DeviceListResponse = z.infer<typeof deviceListResponseSchema>

/** 设备详情/状态查询复用 deviceSummarySchema；status 过滤用于列表。 */
export const deviceListQuerySchema = z
  .object({
    status: deviceStatusSchema.optional(),
  })
  .strict()

export type DeviceListQuery = z.infer<typeof deviceListQuerySchema>

/** POST /api/devices/:deviceId/exec */
export const execRequestSchema = z
  .object({
    cmd: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict()

export type ExecRequest = z.infer<typeof execRequestSchema>

export const execResponseSchema = z.object({ execId: nonEmptyStringSchema }).strict()

export type ExecResponse = z.infer<typeof execResponseSchema>

/** POST /api/devices/:deviceId/sessions */
export const createSessionRequestSchema = z
  .object({
    kind: sessionKindSchema,
    cwd: nonEmptyStringSchema,
    name: nonEmptyStringSchema.optional(),
  })
  .strict()

export type CreateSessionRequest = z.infer<typeof createSessionRequestSchema>

/** GET /api/devices/:deviceId/sessions */
export const listSessionsResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) }).strict()

export type ListSessionsResponse = z.infer<typeof listSessionsResponseSchema>

export const createSessionResponseSchema = z.object({ session: sessionInfoSchema }).strict()

export type CreateSessionResponse = z.infer<typeof createSessionResponseSchema>

/** DELETE /api/devices/:deviceId/sessions/:name */
export const killSessionResponseSchema = z.object({ ok: z.literal(true) }).strict()

export type KillSessionResponse = z.infer<typeof killSessionResponseSchema>

/** GET /api/updates?target=&status=&limit= */
export const updatesQuerySchema = z
  .object({
    target: nonEmptyStringSchema.optional(),
    status: updateStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

export type UpdatesQuery = z.infer<typeof updatesQuerySchema>

export const updateListResponseSchema = z.object({ updates: z.array(updateRecordSchema) }).strict()

export type UpdateListResponse = z.infer<typeof updateListResponseSchema>

/** GET /api/updates/:updateId */
export const updateResponseSchema = z.object({ update: updateRecordSchema }).strict()

export type UpdateResponse = z.infer<typeof updateResponseSchema>

/** 制品 sha256：64 位小写十六进制。 */
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex chars')

/** 制品协议区间：gateway/broker 只接受 [min, max] 内的 PROTOCOL_VERSION。 */
export const protocolRangeSchema = z
  .object({
    min: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
  })
  .strict()
  .refine(range => range.min <= range.max, {
    message: 'protocol.min must be <= protocol.max',
    path: ['protocol'],
  })

export type ProtocolRange = z.infer<typeof protocolRangeSchema>

/**
 * 外置制品 manifest（与 tgz 同目录，另有 .manifest.sig）。
 * 字段以 architecture.md §3 为准：name、version、protocol 区间、sha256、node、platform。
 */
export const artifactManifestSchema = z
  .object({
    name: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: protocolRangeSchema,
    sha256: sha256Schema,
    node: nonEmptyStringSchema,
    platform: nonEmptyStringSchema,
  })
  .strict()

export type ArtifactManifest = z.infer<typeof artifactManifestSchema>
