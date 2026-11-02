/**
 * OTA operation state and release transport catalog (gateway-plan §7.2, §7.7).
 *
 * This module extends the v1 deployment vocabulary without changing it: the
 * existing `DEPLOYMENT_STATES`/`DEPLOYMENT_KINDS` in `deviceV2.ts` remain the
 * projection for the historical SSH path, while the OTA lifecycle uses the
 * states below. The new terminal/blocked states (`recovery_required`,
 * `awaiting_final_receipt`) and `cleanupState` exist to keep three facts apart:
 * transport ack, business execution and final cleanup.
 *
 * The release transport catalog is deliberately separate from the canonical
 * release digest (§7.2): adding blob/chunk metadata must not change any
 * existing release identity.
 *
 * @module @starhive/contracts/operations-v2
 */
import { z } from 'zod'
import { deviceIdSchema } from './ids.js'
import {
  byteCountSchema,
  enrollmentIdSchema,
  operationIdSchema,
  sha256HexSchema,
} from './deviceV2.js'
import { gatewayErrorCodeSchema } from './gatewayErrors.js'

// ---------------------------------------------------------------------------
// Operation state machine (§7.7)
// ---------------------------------------------------------------------------

/** Kinds a web_user may request over `/maintenance`. */
export const MAINTENANCE_OPERATION_KINDS = [
  'upgrade',
  'rollback',
  'rotate-identity',
  'uninstall',
  /**
   * Independent supervisor self-upgrade (§7.4/§13). The payload shape matches
   * `upgrade`; `targetDigest` is the supervisor release to publish under
   * `supervisor/releases/<digest>`. The business broker keeps running.
   */
  'supervisor-upgrade',
] as const
export type MaintenanceOperationKind = (typeof MAINTENANCE_OPERATION_KINDS)[number]

/** First installation additionally uses `install`; it is provisioning-only. */
export const OTA_OPERATION_KINDS = [
  'install',
  ...MAINTENANCE_OPERATION_KINDS,
] as const
export type OtaOperationKind = (typeof OTA_OPERATION_KINDS)[number]

/**
 * OTA operation states (§7.7 table).
 *
 * - `awaiting_connection` keeps the mutation slot while the target broker waits
 *   for active; it is not terminal.
 * - `recovery_required` means remote intent/local marker/manifest/state
 *   disagree, or an external side effect is unknown.
 * - `awaiting_final_receipt` means uninstall was handed to the cleanup capsule
 *   and final evidence is missing; an offline device never implies success.
 */
export const OTA_OPERATION_STATES = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'recovery_required',
  'awaiting_final_receipt',
  'succeeded',
  'failed',
] as const
export type OtaOperationState = (typeof OTA_OPERATION_STATES)[number]

export const otaOperationStateSchema = z.enum(OTA_OPERATION_STATES)

/** Final cleanup evidence is a separate dimension from `succeeded` (§7.6). */
export const CLEANUP_STATES = ['confirmed', 'pending', 'unverified'] as const
export type CleanupState = (typeof CLEANUP_STATES)[number]
export const cleanupStateSchema = z.enum(CLEANUP_STATES)

/**
 * States that still occupy the per-device mutation slot. Recovery-blocked and
 * final-receipt-pending operations must not admit a second mutation.
 */
export const OTA_ACTIVE_OPERATION_STATES = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
  'recovery_required',
  'awaiting_final_receipt',
] as const
export type OtaActiveOperationState = (typeof OTA_ACTIVE_OPERATION_STATES)[number]

/** Identity generation sequence number (`deviceId` → monotonically increasing). */
export const identityGenerationSchema = z.number().int().positive()
export type IdentityGeneration = z.infer<typeof identityGenerationSchema>

/** Lifecycle of one persisted identity generation (§7.5). */
export const IDENTITY_GENERATION_STATES = [
  'pending',
  'issued',
  'current',
  'retired',
] as const
export type IdentityGenerationState = (typeof IDENTITY_GENERATION_STATES)[number]

// ---------------------------------------------------------------------------
// Idempotency (§7.1, §7.7)
// ---------------------------------------------------------------------------

/**
 * Common idempotency tuple. `requestHash` covers only public request fields;
 * a repeated `operationId` with the same hash is the same operation, while a
 * different hash is a conflict (`OPERATION_CONFLICT`).
 */
export const operationIdempotencySchema = z
  .object({
    operationId: operationIdSchema,
    requestKey: z.string().min(1).max(256),
    requestHash: sha256HexSchema,
    phaseSeq: z.number().int().nonnegative(),
    expectedStateVersion: z.number().int().nonnegative(),
  })
  .strict()
export type OperationIdempotency = z.infer<typeof operationIdempotencySchema>

// ---------------------------------------------------------------------------
// Release transport catalog (§7.2)
// ---------------------------------------------------------------------------

/** Component taxonomy recommended by §7.2. */
export const RELEASE_COMPONENT_NAMES = [
  'node',
  'dsh-host',
  'cli',
  'plugins',
  'launcher',
  'supervisor',
] as const
export type ReleaseComponentName = (typeof RELEASE_COMPONENT_NAMES)[number]

/** Bounded download chunk; larger requests are rejected by the artifact HTTP. */
export const RELEASE_CHUNK_MAX_BYTES = 8 * 1024 * 1024

/**
 * Upper bound on one release manifest: 1 GiB (user ruling 2026-11-02). The
 * transport is mTLS-authenticated and Content-Length/digest bound the actual
 * bytes; the separate 131072-file bound keeps the parsed shape small.
 */
export const MAX_RELEASE_MANIFEST_BYTES = 1024 * 1024 * 1024

/** Shared single-source manifest byte bound (file on disk or HTTP body). */
export function isReleaseManifestSizeAllowed(size: number): boolean {
  return Number.isSafeInteger(size) && size > 0 && size <= MAX_RELEASE_MANIFEST_BYTES
}

const positiveByteCountSchema = byteCountSchema.refine(
  (value) => !/^0+$/.test(value),
  'size must be greater than zero',
)

/** One content-addressed blob component of a release. */
export const releaseComponentSchema = z
  .object({
    name: z.enum(RELEASE_COMPONENT_NAMES),
    blobSha256: sha256HexSchema,
    size: positiveByteCountSchema,
    chunkSize: z.number().int().min(1).max(RELEASE_CHUNK_MAX_BYTES),
  })
  .strict()
export type ReleaseComponent = z.infer<typeof releaseComponentSchema>

/** Well-formed, component-unique component list for one release. */
export const releaseComponentSetSchema = z
  .array(releaseComponentSchema)
  .min(1)
  .superRefine((components, ctx) => {
    const names = new Set<string>()
    components.forEach((component, index) => {
      if (names.has(component.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index, 'name'],
          message: 'duplicate release component name',
        })
      }
      names.add(component.name)
    })
  })
export type ReleaseComponentSet = z.infer<typeof releaseComponentSetSchema>

/**
 * `releaseDigest → components`. Keys are canonical release digests; values are
 * transport-only blob metadata. Sharing the same blob across releases is
 * represented by referencing the same `blobSha256`, not by diffing.
 */
export const releaseTransportCatalogSchema = z
  .object({
    schemaVersion: z.literal(1),
    releases: z.record(sha256HexSchema, releaseComponentSetSchema),
  })
  .strict()
export type ReleaseTransportCatalog = z.infer<
  typeof releaseTransportCatalogSchema
>

// ---------------------------------------------------------------------------
// OTA operation DTO (§7.7)
// ---------------------------------------------------------------------------

/** Public OTA projection; no local paths, commands or artifact bodies. */
export const otaOperationDtoSchema = z
  .object({
    operationId: operationIdSchema,
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema.optional(),
    kind: z.enum(OTA_OPERATION_KINDS),
    requestKey: z.string().min(1).max(256),
    requestHash: sha256HexSchema,
    state: otaOperationStateSchema,
    phaseSeq: z.number().int().nonnegative(),
    expectedStateVersion: z.number().int().nonnegative(),
    identityGeneration: identityGenerationSchema.optional(),
    approvalRevision: z.number().int().nonnegative().optional(),
    expectedCurrentDigest: sha256HexSchema.nullable(),
    targetDigest: sha256HexSchema.nullable(),
    manifestDigest: sha256HexSchema.nullable(),
    cleanupState: cleanupStateSchema,
    deadline: z.string().datetime().optional(),
    force: z.boolean(),
    purge: z.boolean(),
    errorCode: gatewayErrorCodeSchema.optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict()
export type OtaOperationDto = z.infer<typeof otaOperationDtoSchema>
