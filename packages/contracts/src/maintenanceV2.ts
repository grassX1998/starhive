/**
 * `/maintenance` channel contracts (gateway-plan §7.1, §7.7, §10.2 WP01).
 *
 * The supervisor talks to control over an end-to-end mTLS `/maintenance`
 * WebSocket, separate from the business `/node` channel. This module registers
 * the maintenance envelope types and their fixed delivery class/direction, and
 * defines the strict payload shapes.
 *
 * Classification rules (same discipline as `envelopeV2.ts`):
 *
 * - durable: `maintenance.command`, `.event`, `.result`, `.reconcile` — these
 *   enter the supervisor/control inbox and are never silently dropped;
 * - volatile: `maintenance.progress`, `.register`, `.admission`, `.ready`,
 *   `.heartbeat` — connection/handshake/telemetry only.
 *
 * The existing device message registries are intentionally untouched: both
 * tables stay complete for `EnvelopeV2Type`, and a maintenance envelope is only
 * accepted on the `/maintenance` path by the transport (WP02).
 *
 * Commands are closed enumerations. No field may carry a URL, shell command,
 * executable path or arbitrary argv: control selects a known operation, the
 * supervisor derives every local path. The forbidden-field list is exported so
 * tests and transports can assert the ban explicitly.
 *
 * @module @starhive/contracts/maintenance-v2
 */
import { z } from 'zod'
import { deviceIdSchema } from './ids.js'
import {
  bootIdSchema,
  byteCountSchema,
  enrollmentIdSchema,
  operationIdSchema,
  sha256HexSchema,
} from './deviceV2.js'
import {
  DEVICE_ADMISSION_PHASES,
  DEVICE_HEARTBEAT_PHASES,
  type DeliveryClass,
  type MessageDirection,
} from './envelopeV2.js'
import { gatewayErrorCodeSchema } from './gatewayErrors.js'
import {
  MAINTENANCE_OPERATION_KINDS,
  cleanupStateSchema,
  identityGenerationSchema,
  otaOperationStateSchema,
} from './operationsV2.js'

// ---------------------------------------------------------------------------
// Envelope type registry
// ---------------------------------------------------------------------------

export const MAINTENANCE_ENVELOPE_TYPES = [
  'maintenance.command',
  'maintenance.event',
  'maintenance.result',
  'maintenance.reconcile',
  'maintenance.progress',
  'maintenance.register',
  'maintenance.admission',
  'maintenance.ready',
  'maintenance.heartbeat',
] as const
export type MaintenanceEnvelopeType = (typeof MAINTENANCE_ENVELOPE_TYPES)[number]

/** Fixed `type → delivery class`; durable entries are persisted by both ends. */
export const MAINTENANCE_MESSAGE_DELIVERY: Readonly<
  Record<MaintenanceEnvelopeType, DeliveryClass>
> = {
  'maintenance.command': 'durable',
  'maintenance.event': 'durable',
  'maintenance.result': 'durable',
  'maintenance.reconcile': 'durable',
  'maintenance.progress': 'volatile',
  'maintenance.register': 'volatile',
  'maintenance.admission': 'volatile',
  'maintenance.ready': 'volatile',
  'maintenance.heartbeat': 'volatile',
}

/** Fixed direction; the transport rejects a message arriving the other way. */
export const MAINTENANCE_MESSAGE_DIRECTION: Readonly<
  Record<MaintenanceEnvelopeType, MessageDirection>
> = {
  'maintenance.command': 'c2n',
  'maintenance.event': 'n2c',
  'maintenance.result': 'n2c',
  'maintenance.reconcile': 'c2n',
  'maintenance.progress': 'n2c',
  'maintenance.register': 'n2c',
  'maintenance.admission': 'c2n',
  'maintenance.ready': 'n2c',
  'maintenance.heartbeat': 'n2c',
}

const deliveryCoversAllTypes: Record<
  MaintenanceEnvelopeType,
  DeliveryClass
> = MAINTENANCE_MESSAGE_DELIVERY
const directionCoversAllTypes: Record<
  MaintenanceEnvelopeType,
  MessageDirection
> = MAINTENANCE_MESSAGE_DIRECTION
void deliveryCoversAllTypes
void directionCoversAllTypes

/** True when `value` names a maintenance envelope type. */
export function isMaintenanceEnvelopeType(
  value: unknown,
): value is MaintenanceEnvelopeType {
  return (
    typeof value === 'string' &&
    (MAINTENANCE_ENVELOPE_TYPES as readonly string[]).includes(value)
  )
}

/** Delivery class for a known maintenance type; other types are rejected. */
export function maintenanceDeliveryClass(type: string): DeliveryClass {
  const value = (
    MAINTENANCE_MESSAGE_DELIVERY as Record<string, DeliveryClass | undefined>
  )[type]
  if (value === undefined) throw new Error(`unknown maintenance type: ${type}`)
  return value
}

/** Legal direction for a known maintenance type. */
export function maintenanceMessageDirection(type: string): MessageDirection {
  const value = (
    MAINTENANCE_MESSAGE_DIRECTION as Record<string, MessageDirection | undefined>
  )[type]
  if (value === undefined) throw new Error(`unknown maintenance type: ${type}`)
  return value
}

// ---------------------------------------------------------------------------
// maintenance.command (§7.1)
// ---------------------------------------------------------------------------

/**
 * Fields that would let a caller smuggle executable input. `.strict()` rejects
 * them as unknown keys; this list makes the ban explicit and testable.
 */
export const MAINTENANCE_COMMAND_FORBIDDEN_FIELDS = [
  'url',
  'uri',
  'command',
  'commandLine',
  'script',
  'shell',
  'argv',
  'args',
  'env',
  'executable',
  'executablePath',
  'targetHost',
  'targetPort',
  'downloadUrl',
] as const
export type MaintenanceCommandForbiddenField =
  (typeof MAINTENANCE_COMMAND_FORBIDDEN_FIELDS)[number]

/** Top-level forbidden field names present in an untrusted command object. */
export function findForbiddenMaintenanceCommandFields(
  input: unknown,
): MaintenanceCommandForbiddenField[] {
  if (typeof input !== 'object' || input === null) return []
  const keys = new Set(Object.keys(input))
  return MAINTENANCE_COMMAND_FORBIDDEN_FIELDS.filter((field) => keys.has(field))
}

const nonNegativeIntSchema = z.number().int().nonnegative()

/**
 * Durable lifecycle command. `kind` selects a known operation; digests are
 * references to already-published artifacts, never download locations.
 */
export const maintenanceCommandPayloadSchema = z
  .object({
    operationId: operationIdSchema,
    requestKey: z.string().min(1).max(256),
    requestHash: sha256HexSchema,
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    approvalRevision: nonNegativeIntSchema,
    identityGeneration: identityGenerationSchema,
    maintenanceEpoch: z.string().uuid(),
    kind: z.enum(MAINTENANCE_OPERATION_KINDS),
    expectedCurrentDigest: sha256HexSchema.nullable(),
    targetDigest: sha256HexSchema.nullable(),
    manifestDigest: sha256HexSchema.nullable(),
    expectedStateVersion: nonNegativeIntSchema,
    deadline: z.string().datetime(),
    purge: z.boolean(),
    force: z.boolean(),
    /** Identity rotation only; absent means `new-key`. */
    rotationPolicy: z.enum(['keep-key', 'new-key']).optional(),
  })
  .strict()
  .superRefine((command, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message })
    }

    if (command.kind === 'upgrade' || command.kind === 'supervisor-upgrade') {
      if (command.expectedCurrentDigest === null) {
        issue('expectedCurrentDigest', `${command.kind} requires expectedCurrentDigest`)
      }
      if (command.targetDigest === null) {
        issue('targetDigest', `${command.kind} requires targetDigest`)
      }
      if (command.manifestDigest === null) {
        issue('manifestDigest', `${command.kind} requires manifestDigest`)
      }
    }
    if (command.kind === 'rollback') {
      if (command.expectedCurrentDigest === null) {
        issue('expectedCurrentDigest', 'rollback requires expectedCurrentDigest')
      }
      if (command.targetDigest === null) {
        issue('targetDigest', 'rollback requires targetDigest')
      }
      if (command.manifestDigest !== null) {
        issue('manifestDigest', 'rollback must not carry manifestDigest')
      }
    }
    if (command.kind === 'rotate-identity' || command.kind === 'uninstall') {
      if (command.targetDigest !== null) {
        issue('targetDigest', `${command.kind} must not carry targetDigest`)
      }
      if (command.manifestDigest !== null) {
        issue('manifestDigest', `${command.kind} must not carry manifestDigest`)
      }
    }

    if (command.purge && command.kind !== 'uninstall') {
      issue('purge', 'purge is only valid for uninstall')
    }
    if (command.rotationPolicy !== undefined && command.kind !== 'rotate-identity') {
      issue('rotationPolicy', 'rotationPolicy is only valid for rotate-identity')
    }
  })
export type MaintenanceCommandPayload = z.infer<
  typeof maintenanceCommandPayloadSchema
>

// ---------------------------------------------------------------------------
// maintenance.event / .result (§7.7)
// ---------------------------------------------------------------------------

/** Progress/reconciliation event; device-reported progress never means success. */
export const maintenanceEventPayloadSchema = z
  .object({
    operationId: operationIdSchema,
    requestHash: sha256HexSchema,
    kind: z.enum(MAINTENANCE_OPERATION_KINDS),
    phase: otaOperationStateSchema,
    phaseSeq: nonNegativeIntSchema,
    currentDigest: sha256HexSchema.nullable(),
    stateVersion: nonNegativeIntSchema,
    identityGeneration: identityGenerationSchema,
    cleanupState: cleanupStateSchema.optional(),
    errorCode: gatewayErrorCodeSchema.optional(),
    detail: z.string().min(1).max(512).optional(),
  })
  .strict()
export type MaintenanceEventPayload = z.infer<
  typeof maintenanceEventPayloadSchema
>

/** Result statuses are kind-specific; `uncertain` must never be auto-replayed. */
export const MAINTENANCE_RESULT_STATUSES = [
  'succeeded',
  'failed',
  'uncertain',
  'rolled_back',
  'rollback_failed',
  'recovery_required',
] as const
export type MaintenanceResultStatus = (typeof MAINTENANCE_RESULT_STATUSES)[number]

/**
 * Durable result. `cleanupState` is required so an uninstall success can never
 * claim more than "the planned broker removal was confirmed by the device";
 * non-uninstall operations report `unverified`.
 */
export const maintenanceResultPayloadSchema = z
  .object({
    operationId: operationIdSchema,
    requestHash: sha256HexSchema,
    kind: z.enum(MAINTENANCE_OPERATION_KINDS),
    status: z.enum(MAINTENANCE_RESULT_STATUSES),
    phase: otaOperationStateSchema,
    phaseSeq: nonNegativeIntSchema,
    currentDigest: sha256HexSchema.nullable(),
    stateVersion: nonNegativeIntSchema,
    identityGeneration: identityGenerationSchema,
    cleanupState: cleanupStateSchema,
    errorCode: gatewayErrorCodeSchema.optional(),
    detail: z.string().min(1).max(512).optional(),
    completedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((result, ctx) => {
    if (result.kind !== 'uninstall' && result.cleanupState !== 'unverified') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cleanupState'],
        message: 'non-uninstall results must report cleanupState=unverified',
      })
    }
  })
export type MaintenanceResultPayload = z.infer<
  typeof maintenanceResultPayloadSchema
>

// ---------------------------------------------------------------------------
// maintenance.reconcile (§7.1, §7.7)
// ---------------------------------------------------------------------------

/** Metadata-only view of one unsettled operation sent on reconnect. */
export const maintenanceReconcileOperationSchema = z
  .object({
    operationId: operationIdSchema,
    requestHash: sha256HexSchema,
    kind: z.enum(MAINTENANCE_OPERATION_KINDS),
    state: otaOperationStateSchema,
    phaseSeq: nonNegativeIntSchema,
    currentDigest: sha256HexSchema.nullable(),
    targetDigest: sha256HexSchema.nullable(),
    stateVersion: nonNegativeIntSchema,
    identityGeneration: identityGenerationSchema,
  })
  .strict()
export type MaintenanceReconcileOperation = z.infer<
  typeof maintenanceReconcileOperationSchema
>

/**
 * control→supervisor reconciliation facts. Sent before any queued command on
 * reconnect; the supervisor compares generation/digest/epoch before resuming
 * an intent and never blind-executes a persisted inbox.
 */
export const maintenanceReconcilePayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    approvalRevision: nonNegativeIntSchema,
    identityGeneration: identityGenerationSchema,
    maintenanceEpoch: z.string().uuid(),
    currentDigest: sha256HexSchema.nullable(),
    stateVersion: nonNegativeIntSchema,
    operations: z.array(maintenanceReconcileOperationSchema),
    generatedAt: z.string().datetime(),
  })
  .strict()
export type MaintenanceReconcilePayload = z.infer<
  typeof maintenanceReconcilePayloadSchema
>

// ---------------------------------------------------------------------------
// Volatile maintenance messages
// ---------------------------------------------------------------------------

/** High-frequency download progress; never enters the durable inbox. */
export const maintenanceProgressPayloadSchema = z
  .object({
    operationId: operationIdSchema,
    phase: otaOperationStateSchema,
    phaseSeq: nonNegativeIntSchema,
    downloadedBytes: byteCountSchema,
    totalBytes: byteCountSchema,
    chunkDigest: sha256HexSchema.optional(),
    updatedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((progress, ctx) => {
    if (BigInt(progress.downloadedBytes) > BigInt(progress.totalBytes)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['downloadedBytes'],
        message: 'downloadedBytes must not exceed totalBytes',
      })
    }
  })
export type MaintenanceProgressPayload = z.infer<
  typeof maintenanceProgressPayloadSchema
>

/** supervisor→control registration; TLS supplies the key material. */
export const maintenanceRegisterPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    bootId: bootIdSchema,
    protocolVersion: z.literal(2),
    maintenanceEpoch: z.string().uuid(),
    releaseDigest: sha256HexSchema,
    supervisorVersion: z.string().min(1).max(64),
  })
  .strict()
export type MaintenanceRegisterPayload = z.infer<
  typeof maintenanceRegisterPayloadSchema
>

/** control→supervisor admission; pending supervisors may only register. */
export const maintenanceAdmissionPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    approvalRevision: nonNegativeIntSchema,
    phase: z.enum(DEVICE_ADMISSION_PHASES),
    maintenanceEpoch: z.string().uuid(),
    heartbeatIntervalMs: z.literal(30000),
  })
  .strict()
export type MaintenanceAdmissionPayload = z.infer<
  typeof maintenanceAdmissionPayloadSchema
>

/** `ready` proves supervisor intake/log/consumers, not broker readiness. */
export const maintenanceReadyPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    maintenanceEpoch: z.string().uuid(),
    approvalRevision: nonNegativeIntSchema,
    releaseDigest: sha256HexSchema,
    checksPassed: z.boolean(),
    failureCode: z.string().min(1).max(64).optional(),
  })
  .strict()
export type MaintenanceReadyPayload = z.infer<
  typeof maintenanceReadyPayloadSchema
>

/** Volatile heartbeat; quarantine is the only phase before approval. */
export const maintenanceHeartbeatPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    bootId: bootIdSchema,
    phase: z.enum(DEVICE_HEARTBEAT_PHASES),
  })
  .strict()
export type MaintenanceHeartbeatPayload = z.infer<
  typeof maintenanceHeartbeatPayloadSchema
>

// ---------------------------------------------------------------------------
// Payload map
// ---------------------------------------------------------------------------

/** Payload schema per maintenance envelope type. */
export const maintenancePayloadSchemas = {
  'maintenance.command': maintenanceCommandPayloadSchema,
  'maintenance.event': maintenanceEventPayloadSchema,
  'maintenance.result': maintenanceResultPayloadSchema,
  'maintenance.reconcile': maintenanceReconcilePayloadSchema,
  'maintenance.progress': maintenanceProgressPayloadSchema,
  'maintenance.register': maintenanceRegisterPayloadSchema,
  'maintenance.admission': maintenanceAdmissionPayloadSchema,
  'maintenance.ready': maintenanceReadyPayloadSchema,
  'maintenance.heartbeat': maintenanceHeartbeatPayloadSchema,
} as const

// Compile-time completeness: every type has exactly one payload schema.
const payloadSchemasCoverAllTypes: Record<
  MaintenanceEnvelopeType,
  z.ZodTypeAny
> = maintenancePayloadSchemas
void payloadSchemasCoverAllTypes
