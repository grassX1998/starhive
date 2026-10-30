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
import { eventBatchPayloadSchema, reconcilePayloadSchema } from './event.js'
import {
  attemptIdSchema,
  deviceIdSchema,
  taskIdSchema,
} from './ids.js'
import {
  correlationIdSchema,
  messageIdSchema,
} from './identity.js'
import { receiptEvidenceSchema } from './receipt.js'
import {
  dispatchTargetSchema,
  taskKindSchema,
  taskRuntimeSchema,
} from './task.js'
import {
  ttyAttachRequestSchema,
  ttyControlRequestSchema,
  ttyInputRequestSchema,
  ttyStreamPayloadSchema,
} from './tty.js'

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
  'tty.attach',
  'tty.input',
  'tty.control',
  'tty.stream',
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

/**
 * Execution input carried by `task.dispatch`, discriminated by `mode`.
 *
 * `session` drives a DSH session (resume when `sessionId` is present, otherwise
 * create); `command` drives the supervised process runner; `message` is the
 * controlled agent-to-agent turn (`kind = message`). Keeping the input on the
 * wire is what lets command tasks be dispatched remotely.
 */
export const dispatchInputSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('session'),
      prompt: z.string().min(1).max(64 * 1024),
      sessionId: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('command'),
      command: z.string().min(1),
      args: z.array(z.string()).optional(),
      cwd: z.string().min(1).optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('message'),
      body: z.string().min(1).max(64 * 1024),
    })
    .strict(),
])
export type DispatchInput = z.infer<typeof dispatchInputSchema>

export const dispatchPayloadSchema = z
  .object({
    taskId: taskIdSchema,
    attemptId: attemptIdSchema,
    kind: taskKindSchema,
    runtime: taskRuntimeSchema,
    dispatchTarget: dispatchTargetSchema,
    prompt: z.string().min(1).max(64 * 1024),
    input: dispatchInputSchema,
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

/**
 * `task.receipt` payload. The `evidence` union carries the execution fact;
 * `taskId`/`attemptId` stay at the top level for correlation.
 */
export const receiptPayloadSchema = z
  .object({
    taskId: taskIdSchema,
    attemptId: attemptIdSchema,
    evidence: receiptEvidenceSchema,
  })
  .strict()
export type ReceiptPayload = z.infer<typeof receiptPayloadSchema>

/** Payload schema per envelope type; completeness is checked below. */
export const messagePayloadSchemas = {
  'device.register': registerPayloadSchema,
  'device.heartbeat': heartbeatPayloadSchema,
  'task.dispatch': dispatchPayloadSchema,
  'task.cancel': cancelPayloadSchema,
  'task.receipt': receiptPayloadSchema,
  'event.batch': eventBatchPayloadSchema,
  'sync.reconcile': reconcilePayloadSchema,
  'tty.attach': ttyAttachRequestSchema,
  'tty.input': ttyInputRequestSchema,
  'tty.control': ttyControlRequestSchema,
  'tty.stream': ttyStreamPayloadSchema,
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
  envelopeSchemaFor('event.batch', eventBatchPayloadSchema),
  envelopeSchemaFor('sync.reconcile', reconcilePayloadSchema),
  envelopeSchemaFor('tty.attach', ttyAttachRequestSchema),
  envelopeSchemaFor('tty.input', ttyInputRequestSchema),
  envelopeSchemaFor('tty.control', ttyControlRequestSchema),
  envelopeSchemaFor('tty.stream', ttyStreamPayloadSchema),
])

/**
 * v1 alias retained for offline migration reads only (oracle-plan §5.1).
 *
 * The TLS listener parses with `envelopeV2Schema`; v1 is never accepted on the
 * production wire and must not gain optional fields to fake compatibility.
 */
export const envelopeV1Schema = envelopeSchema
/** v1 type list, for offline migration tooling. */
export const ENVELOPE_V1_TYPES = ENVELOPE_TYPES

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
