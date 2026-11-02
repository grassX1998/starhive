/**
 * Strict endpoint payload schemas and request-hash derivation for the device
 * governance API.
 *
 * Every mutating endpoint validates here before any policy check or domain
 * call; the request hash is derived from the already-validated input so an
 * idempotent replay carries the same public hash.
 *
 * @module @starhive/control/devices/api/schemas
 */
import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  agentIdSchema,
  agentSessionIdSchema,
  deviceIdSchema,
  displayNameSchema,
  instanceIdSchema,
  operationIdSchema,
  pathSchema,
  sha256HexSchema,
  workspaceIdSchema,
} from '@starhive/contracts'
import { DeviceApiError } from './types.js'

/** Request-key shape used by every mutating device endpoint. */
export const requestKeySchema = z.string().min(1).max(256)
export const revisionSchema = z.number().int().nonnegative()

export const emptySchema = z.object({}).strict()
export const listSchema = z.object({ includePending: z.boolean().optional() }).strict()
export const deviceSchema = z.object({ deviceId: deviceIdSchema }).strict()
export const approveSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: revisionSchema,
    expectedFingerprint: z.string().min(1).max(256),
  })
  .strict()
export const rejectSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: revisionSchema,
    reason: z.string().min(1).max(512),
  })
  .strict()
export const operationSchema = z.object({ operationId: operationIdSchema }).strict()
export const retrySchema = z.object({ requestKey: requestKeySchema, operationId: operationIdSchema }).strict()
export const upgradeSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    toolchainManifestId: z.string().min(1).max(128),
  })
  .strict()
export const rollbackSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    releaseDigest: sha256HexSchema,
  })
  .strict()
export const uninstallSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    purge: z.boolean(),
  })
  .strict()
export const rotateSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    expectedRevision: z.number().int().nonnegative(),
    expectedFingerprint: z.string().min(1).max(256),
    policy: z.enum(['keep-key', 'new-key']).optional(),
  })
  .strict()
export const metricsSchema = z
  .object({
    deviceId: deviceIdSchema,
    limit: z.number().int().min(1).max(120).optional(),
  })
  .strict()
export const toolsSchema = z
  .object({ deviceId: deviceIdSchema, refresh: z.boolean().optional() })
  .strict()
export const workspaceSelectSchema = z
  .object({ deviceId: deviceIdSchema, path: pathSchema })
  .strict()
export const workspaceListSchema = deviceSchema
export const fsListSchema = z
  .object({
    deviceId: deviceIdSchema,
    path: pathSchema,
    showHidden: z.boolean().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).optional(),
  })
  .strict()
export const agentListSchema = z
  .object({ deviceId: deviceIdSchema, workspaceId: workspaceIdSchema })
  .strict()
export const agentCreateSchema = z
  .object({
    requestKey: requestKeySchema,
    deviceId: deviceIdSchema,
    workspaceId: workspaceIdSchema,
    agentKind: z.enum(['claude', 'codex']),
  })
  .strict()
export const agentGetSchema = z.object({ operationId: operationIdSchema }).strict()
export const agentRenameSchema = z
  .object({
    requestKey: requestKeySchema,
    instanceId: instanceIdSchema,
    displayName: displayNameSchema,
  })
  .strict()
export const agentTerminateSchema = z
  .object({
    requestKey: requestKeySchema,
    instanceId: instanceIdSchema,
    expectedGeneration: revisionSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict()
export const agentSessionSchema = z.object({ agentSessionId: agentSessionIdSchema }).strict()

export function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown, endpoint: string): z.output<S> {
  const result = schema.safeParse(payload ?? {})
  if (!result.success) {
    throw new DeviceApiError('INVALID_REQUEST', `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Control-minted managed-instance identity for one create command. */
export function newInstanceId(): string {
  return `ins_${randomUUID().replaceAll('-', '')}`
}

/** Deterministic request hash for one already-validated input object. */
export function requestHash(fields: Record<string, unknown>): string {
  return sha256(JSON.stringify(fields))
}
