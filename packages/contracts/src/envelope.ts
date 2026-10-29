/**
 * Cross-process envelope (plan §4.2, docs/06-MVP实施计划.md §5).
 *
 * All control↔node (and control↔vault) traffic shares one envelope. The
 * receiver parses with {@link parseEnvelope}, which never throws: a version
 * mismatch or unknown message type comes back as structured data so the gateway
 * can reject and audit instead of guessing compatibility.
 *
 * @module @starhive/contracts/envelope
 */
import { z } from 'zod'
import {
  artifactIdSchema,
  attemptIdSchema,
  deviceIdSchema,
  taskIdSchema,
} from './ids.js'
import {
  correlationIdSchema,
  messageIdSchema,
} from './identity.js'
import {
  dispatchTargetSchema,
  taskKindSchema,
  taskRuntimeSchema,
} from './task.js'

/** Wire protocol version. Bump only with a deliberate compatibility decision. */
export const ENVELOPE_VERSION = 1 as const

export const ENVELOPE_TYPES = [
  'device.register',
  'device.heartbeat',
  'task.dispatch',
  'task.cancel',
  'task.receipt',
  'event.batch',
  'sync.reconcile',
] as const
export type EnvelopeType = (typeof ENVELOPE_TYPES)[number]

// ---------------------------------------------------------------------------
// Payloads
// ---------------------------------------------------------------------------

export const registerPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    publicKey: z.string().min(1),
    capabilities: z.record(z.string(), z.unknown()),
  })
  .strict()
export type RegisterPayload = z.infer<typeof registerPayloadSchema>

export const heartbeatPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    status: z.enum(['online', 'offline', 'degraded']),
    capacity: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()
export type HeartbeatPayload = z.infer<typeof heartbeatPayloadSchema>

export const dispatchPayloadSchema = z
  .object({
    taskId: taskIdSchema,
    attemptId: attemptIdSchema,
    kind: taskKindSchema,
    runtime: taskRuntimeSchema,
    dispatchTarget: dispatchTargetSchema,
    prompt: z.string().min(1).max(64 * 1024),
  })
  .strict()
export type DispatchPayload = z.infer<typeof dispatchPayloadSchema>

export const cancelPayloadSchema = z
  .object({
    taskId: taskIdSchema,
    attemptId: attemptIdSchema,
    reason: z.string().min(1).optional(),
  })
  .strict()
export type CancelPayload = z.infer<typeof cancelPayloadSchema>

export const RECEIPT_KINDS = [
  'started',
  'succeeded',
  'failed',
  'cancelled',
  'uncertain',
] as const
export type ReceiptKind = (typeof RECEIPT_KINDS)[number]

export const receiptPayloadSchema = z
  .object({
    taskId: taskIdSchema,
    attemptId: attemptIdSchema,
    receipt: z.enum(RECEIPT_KINDS),
    result: z.record(z.string(), z.unknown()).optional(),
    artifacts: z.array(artifactIdSchema).optional(),
  })
  .strict()
export type ReceiptPayload = z.infer<typeof receiptPayloadSchema>

export const streamEventSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    kind: z.string().min(1),
    at: z.string().datetime(),
    payload: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

export const eventsPayloadSchema = z
  .object({
    stream: z.string().min(1),
    fromSeq: z.number().int().nonnegative(),
    toSeq: z.number().int().nonnegative(),
    events: z.array(streamEventSchema).min(1),
  })
  .strict()
export type EventsPayload = z.infer<typeof eventsPayloadSchema>

export const reconcileStreamSchema = z
  .object({
    stream: z.string().min(1),
    lastContiguousSeq: z.number().int().nonnegative(),
  })
  .strict()

export const reconcilePayloadSchema = z
  .object({
    streams: z.array(reconcileStreamSchema).min(1),
  })
  .strict()
export type ReconcilePayload = z.infer<typeof reconcilePayloadSchema>

/** Payload schema per envelope type; completeness is checked below. */
export const messagePayloadSchemas = {
  'device.register': registerPayloadSchema,
  'device.heartbeat': heartbeatPayloadSchema,
  'task.dispatch': dispatchPayloadSchema,
  'task.cancel': cancelPayloadSchema,
  'task.receipt': receiptPayloadSchema,
  'event.batch': eventsPayloadSchema,
  'sync.reconcile': reconcilePayloadSchema,
} as const

// Compile-time completeness: every EnvelopeType must have exactly one schema.
const payloadSchemasCoverAllTypes: Record<EnvelopeType, z.ZodTypeAny> =
  messagePayloadSchemas
void payloadSchemasCoverAllTypes

// ---------------------------------------------------------------------------
// Envelope schema
// ---------------------------------------------------------------------------

function envelopeSchemaFor<T extends EnvelopeType, P extends z.ZodTypeAny>(
  type: T,
  payload: P,
) {
  return z
    .object({
      v: z.literal(ENVELOPE_VERSION),
      type: z.literal(type),
      messageId: messageIdSchema,
      correlationId: correlationIdSchema,
      sentAt: z.string().datetime(),
      deadline: z.string().datetime().optional(),
      payload,
    })
    .strict()
}

export const envelopeSchema = z.discriminatedUnion('type', [
  envelopeSchemaFor('device.register', registerPayloadSchema),
  envelopeSchemaFor('device.heartbeat', heartbeatPayloadSchema),
  envelopeSchemaFor('task.dispatch', dispatchPayloadSchema),
  envelopeSchemaFor('task.cancel', cancelPayloadSchema),
  envelopeSchemaFor('task.receipt', receiptPayloadSchema),
  envelopeSchemaFor('event.batch', eventsPayloadSchema),
  envelopeSchemaFor('sync.reconcile', reconcilePayloadSchema),
])

export type Envelope = z.infer<typeof envelopeSchema>
/** Envelope narrowed to one message type. */
export type EnvelopeOfType<T extends EnvelopeType> = Extract<Envelope, { type: T }>

// ---------------------------------------------------------------------------
// Structured rejection
// ---------------------------------------------------------------------------

export type EnvelopeRejection =
  | {
      ok: false
      code: 'unsupported_version'
      expected: typeof ENVELOPE_VERSION
      received: unknown
    }
  | {
      ok: false
      code: 'unknown_type'
      supported: readonly EnvelopeType[]
      received: unknown
    }
  | {
      ok: false
      code: 'invalid_envelope'
      issues: z.ZodIssue[]
    }
  | {
      ok: false
      code: 'invalid_payload'
      type: EnvelopeType
      issues: z.ZodIssue[]
    }

export type EnvelopeParseResult =
  | { ok: true; envelope: Envelope }
  | EnvelopeRejection

/**
 * Parse an untrusted wire value without throwing.
 *
 * Precedence: unsupported version → unknown type → invalid payload → invalid
 * envelope. "Payload" issues are reported separately so the gateway can record
 * a type-specific audit event while keeping the envelope authenticated.
 */
export function parseEnvelope(input: unknown): EnvelopeParseResult {
  let declaredVersion: unknown
  let declaredType: unknown
  if (typeof input === 'object' && input !== null) {
    const record = input as Record<string, unknown>
    declaredVersion = record.v
    declaredType = record.type
  }

  if (declaredVersion !== undefined && declaredVersion !== ENVELOPE_VERSION) {
    return {
      ok: false,
      code: 'unsupported_version',
      expected: ENVELOPE_VERSION,
      received: declaredVersion,
    }
  }

  const typeKnown =
    typeof declaredType === 'string' &&
    (ENVELOPE_TYPES as readonly string[]).includes(declaredType)
  if (declaredType !== undefined && !typeKnown) {
    return {
      ok: false,
      code: 'unknown_type',
      supported: ENVELOPE_TYPES,
      received: declaredType,
    }
  }

  const parsed = envelopeSchema.safeParse(input)
  if (parsed.success) return { ok: true, envelope: parsed.data }

  const payloadOnly = parsed.error.issues.every((issue) => issue.path[0] === 'payload')
  if (payloadOnly && typeKnown) {
    return {
      ok: false,
      code: 'invalid_payload',
      type: declaredType as EnvelopeType,
      issues: parsed.error.issues,
    }
  }

  return { ok: false, code: 'invalid_envelope', issues: parsed.error.issues }
}
