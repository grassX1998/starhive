/**
 * Cross-process envelope v2 (oracle-plan §3.1–§3.2, §5.1).
 *
 * v2 is a separate **strict** schema on purpose: v1's `.strict()` cannot accept
 * additive fields, and the plan forbids `.passthrough()` or optional-field
 * "compatibility". `envelopeV1Schema` stays exported for offline migration
 * reads only; the new listener parses with {@link parseEnvelopeV2}.
 *
 * The delivery class is not a wire field. Both ends derive it from `type` via
 * {@link deliveryClass}; the same table also pins the legal direction, so a
 * sender cannot relabel a volatile message as durable.
 *
 * @module @starhive/contracts/envelope-v2
 */
import { z } from 'zod'
import { agentIdSchema, deviceIdSchema } from './ids.js'
import {
  correlationIdSchema,
  messageIdSchema,
} from './identity.js'
import {
  agentSessionDtoSchema,
  bootIdSchema,
  connectionEpochSchema,
  enrollmentIdSchema,
  envelopeErrorSchema,
  fsIdentitySchema,
  instanceIdSchema,
  metricsPayloadSchema,
  operationIdSchema,
  pathSchema,
  sha256HexSchema,
  toolStatusSchema,
  workspaceIdSchema,
  utf8ByteLength,
} from './deviceV2.js'
import {
  cancelPayloadSchema,
  dispatchPayloadSchema,
  receiptPayloadSchema,
} from './envelope.js'
import { eventBatchPayloadSchema, reconcilePayloadSchema } from './event.js'
import {
  ttyAttachRequestV2Schema,
  ttyControlRequestV2Schema,
  ttyInputRequestV2Schema,
  ttyStreamIdV2Schema,
  ttyStreamPayloadV2Schema,
} from './ttyV2.js'
import {
  ttyGenerationSchema,
  ttyInputGenerationSchema,
} from './tty.js'

/** Wire protocol version for the TLS listener. */
export const ENVELOPE_V2_VERSION = 2 as const

/** v2 message types; every entry must be classified below. */
export const ENVELOPE_V2_TYPES = [
  'device.register',
  'device.admission',
  'device.ready',
  'device.heartbeat',
  'device.metrics',
  'device.query',
  'device.query.result',
  'agent.command',
  'agent.result',
  'task.dispatch',
  'task.cancel',
  'task.receipt',
  'event.batch',
  'sync.reconcile',
  'tty.attach',
  'tty.input',
  'tty.control',
  'tty.stream',
  'tty.result',
] as const
export type EnvelopeV2Type = (typeof ENVELOPE_V2_TYPES)[number]

// ---------------------------------------------------------------------------
// Device lifecycle payloads (§3.2)
// ---------------------------------------------------------------------------

/** A register payload is capped at 8KiB before it reaches the inbox. */
export const REGISTER_MAX_BYTES = 8 * 1024

/** broker→control registration. `publicKey` is gone: TLS supplies the SPKI. */
export const registerV2PayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    bootId: bootIdSchema,
    protocolVersion: z.literal(2),
    releaseDigest: sha256HexSchema,
    hostname: z.string().min(1).max(255),
    platform: z.string().min(1).max(64),
    arch: z.string().min(1).max(64),
    /**
     * Max applied migration in the broker's own store (its real schema
     * version). Optional so older brokers stay parseable; absent means "not
     * reported", never a fabricated 0.
     */
    stateVersion: z.number().int().nonnegative().optional(),
    capabilities: z.record(z.string(), z.unknown()),
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (utf8ByteLength(payload) > REGISTER_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: `device.register payload exceeds ${REGISTER_MAX_BYTES} bytes`,
      })
    }
  })
export type RegisterV2Payload = z.infer<typeof registerV2PayloadSchema>

export const DEVICE_ADMISSION_PHASES = [
  'pending',
  'approved',
  'active',
  'rejected',
  'revoked',
] as const
export type DeviceAdmissionPhase = (typeof DEVICE_ADMISSION_PHASES)[number]

/** control→broker admission gate; `connectionEpoch` scopes volatile traffic. */
export const admissionV2PayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    approvalRevision: z.number().int().nonnegative(),
    phase: z.enum(DEVICE_ADMISSION_PHASES),
    connectionEpoch: connectionEpochSchema,
    heartbeatIntervalMs: z.literal(30000),
    reasonCode: z.string().min(1).max(128).optional(),
  })
  .strict()
export type AdmissionV2Payload = z.infer<typeof admissionV2PayloadSchema>

/** Fixed five-plugin broker assembly; order is not significant on the wire. */
export const NODE_PLUGIN_NAMES = [
  'node-core',
  'node-exec',
  'node-agentd',
  'node-tty',
  'node-metrics',
] as const
export type NodePluginName = (typeof NODE_PLUGIN_NAMES)[number]

export const nodePluginStatusSchema = z
  .object({
    name: z.enum(NODE_PLUGIN_NAMES),
    version: z.string().min(1).max(64),
  })
  .strict()
export type NodePluginStatus = z.infer<typeof nodePluginStatusSchema>

/** broker→control readiness after plugins and checks pass (still pre-active). */
export const readyV2PayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    connectionEpoch: connectionEpochSchema,
    approvalRevision: z.number().int().nonnegative(),
    releaseDigest: sha256HexSchema,
    plugins: z.array(nodePluginStatusSchema).length(NODE_PLUGIN_NAMES.length),
    checksPassed: z.boolean(),
    failureCode: z.string().min(1).max(64).optional(),
  })
  .strict()
  .superRefine((payload, ctx) => {
    const names = new Set(payload.plugins.map((plugin) => plugin.name))
    if (names.size !== NODE_PLUGIN_NAMES.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['plugins'],
        message: 'plugins must name each of the five broker plugins exactly once',
      })
    }
  })
export type ReadyV2Payload = z.infer<typeof readyV2PayloadSchema>

export const DEVICE_HEARTBEAT_PHASES = ['quarantined', 'ready', 'active'] as const
export type DeviceHeartbeatPhase = (typeof DEVICE_HEARTBEAT_PHASES)[number]

/**
 * v2 heartbeat is deliberately minimal: metrics moved to its own message, and
 * legacy `status`/`capacity` are rejected by strictness (v1 remains readable
 * through `heartbeatPayloadSchema` for offline migration).
 */
export const heartbeatV2PayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    bootId: bootIdSchema,
    phase: z.enum(DEVICE_HEARTBEAT_PHASES),
  })
  .strict()
export type HeartbeatV2Payload = z.infer<typeof heartbeatV2PayloadSchema>

// ---------------------------------------------------------------------------
// device.query / device.query.result (§3.2)
// ---------------------------------------------------------------------------

const requestIdSchema = z.string().min(1).max(128)

export const fsListQuerySchema = z
  .object({
    requestId: requestIdSchema,
    op: z.literal('fs.list'),
    path: pathSchema,
    showHidden: z.boolean(),
    limit: z.number().int().min(1).max(200),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict()
export type FsListQuery = z.infer<typeof fsListQuerySchema>

export const workspaceResolveQuerySchema = z
  .object({
    requestId: requestIdSchema,
    op: z.literal('workspace.resolve'),
    path: pathSchema,
  })
  .strict()
export type WorkspaceResolveQuery = z.infer<typeof workspaceResolveQuerySchema>

export const agentsListQuerySchema = z
  .object({
    requestId: requestIdSchema,
    op: z.literal('agents.list'),
    workspaceId: workspaceIdSchema,
    canonicalPath: pathSchema,
    fsIdentity: fsIdentitySchema,
  })
  .strict()
export type AgentsListQuery = z.infer<typeof agentsListQuerySchema>

export const toolsStatusQuerySchema = z
  .object({
    requestId: requestIdSchema,
    op: z.literal('tools.status'),
  })
  .strict()
export type ToolsStatusQuery = z.infer<typeof toolsStatusQuerySchema>

/** Strict discriminated union: an op may not carry another op's parameters. */
export const deviceQueryPayloadSchema = z.discriminatedUnion('op', [
  fsListQuerySchema,
  workspaceResolveQuerySchema,
  agentsListQuerySchema,
  toolsStatusQuerySchema,
])
export type DeviceQueryPayload = z.infer<typeof deviceQueryPayloadSchema>

export const fsListEntrySchema = z
  .object({
    name: z.string().min(1).max(255),
    canonicalPath: pathSchema,
    isSymlink: z.boolean(),
    isGitRepository: z.boolean(),
  })
  .strict()
export type FsListEntry = z.infer<typeof fsListEntrySchema>

const queryResultBase = {
  requestId: requestIdSchema,
  ok: z.literal(true),
}

export const fsListResultSchema = z
  .object({
    ...queryResultBase,
    op: z.literal('fs.list'),
    canonicalPath: pathSchema,
    parentPath: pathSchema.nullable(),
    entries: z.array(fsListEntrySchema).max(200),
    nextCursor: z.string().min(1).max(512).optional(),
  })
  .strict()
export type FsListResult = z.infer<typeof fsListResultSchema>

export const workspaceResolveResultSchema = z
  .object({
    ...queryResultBase,
    op: z.literal('workspace.resolve'),
    canonicalPath: pathSchema,
    fsIdentity: fsIdentitySchema,
    rootId: z.string().min(1).max(128),
  })
  .strict()
export type WorkspaceResolveResult = z.infer<typeof workspaceResolveResultSchema>

export const agentsListWarningSchema = z
  .object({
    code: z.string().min(1).max(64),
    socketId: z.string().min(1).max(128).optional(),
  })
  .strict()
export type AgentsListWarning = z.infer<typeof agentsListWarningSchema>

export const agentsListResultSchema = z
  .object({
    ...queryResultBase,
    op: z.literal('agents.list'),
    sessions: z.array(agentSessionDtoSchema),
    observedAt: z.string().datetime(),
    warnings: z.array(agentsListWarningSchema),
  })
  .strict()
export type AgentsListResult = z.infer<typeof agentsListResultSchema>

export const toolsStatusResultSchema = z
  .object({
    ...queryResultBase,
    op: z.literal('tools.status'),
    tools: z.array(toolStatusSchema),
    releaseDigest: sha256HexSchema,
  })
  .strict()
export type ToolsStatusResult = z.infer<typeof toolsStatusResultSchema>

function queryFailure(
  op: 'fs.list' | 'workspace.resolve' | 'agents.list' | 'tools.status',
) {
  return z
    .object({
      requestId: requestIdSchema,
      op: z.literal(op),
      ok: z.literal(false),
      error: envelopeErrorSchema,
    })
    .strict()
}

/**
 * Success carries the op-specific result; failure is the single
 * `{requestId,op,ok:false,error}` shape. Undeclared result types cannot parse.
 */
export const deviceQueryResultPayloadSchema = z.union([
  fsListResultSchema,
  queryFailure('fs.list'),
  workspaceResolveResultSchema,
  queryFailure('workspace.resolve'),
  agentsListResultSchema,
  queryFailure('agents.list'),
  toolsStatusResultSchema,
  queryFailure('tools.status'),
])
export type DeviceQueryResultPayload = z.infer<typeof deviceQueryResultPayloadSchema>

// ---------------------------------------------------------------------------
// agent.command / agent.result (§3.2)
// ---------------------------------------------------------------------------

const agentCommandBase = {
  operationId: operationIdSchema,
  requestKey: z.string().min(1).max(256),
  requestHash: sha256HexSchema,
}

/** Managed session creation; node derives session name/socket/command. */
export const agentCreateCommandSchema = z
  .object({
    ...agentCommandBase,
    action: z.literal('create'),
    instanceId: instanceIdSchema,
    agentDefinitionId: agentIdSchema,
    definitionRevision: z.string().min(1).max(64),
    workspaceId: workspaceIdSchema,
    canonicalPath: pathSchema,
    fsIdentity: fsIdentitySchema,
    agentKind: z.enum(['claude', 'codex']),
    templateVersion: z.string().min(1).max(64),
    releaseDigest: sha256HexSchema,
  })
  .strict()
export type AgentCreateCommand = z.infer<typeof agentCreateCommandSchema>

/** Managed termination only; external sessions must be rejected by node. */
export const agentTerminateCommandSchema = z
  .object({
    ...agentCommandBase,
    action: z.literal('terminate'),
    instanceId: instanceIdSchema,
    expectedGeneration: ttyGenerationSchema,
    reason: z.string().min(1).max(512).optional(),
  })
  .strict()
export type AgentTerminateCommand = z.infer<typeof agentTerminateCommandSchema>

/** Durable lifecycle command; `tty.control` no longer carries terminate. */
export const agentCommandPayloadSchema = z.discriminatedUnion('action', [
  agentCreateCommandSchema,
  agentTerminateCommandSchema,
])
export type AgentCommandPayload = z.infer<typeof agentCommandPayloadSchema>

export const AGENT_RESULT_STATUSES = ['succeeded', 'failed', 'uncertain'] as const
export type AgentResultStatus = (typeof AGENT_RESULT_STATUSES)[number]

/** Transport ack is not success evidence; `status` comes from node evidence. */
export const agentResultPayloadSchema = z
  .object({
    operationId: operationIdSchema,
    requestKey: z.string().min(1).max(256),
    status: z.enum(AGENT_RESULT_STATUSES),
    session: agentSessionDtoSchema.optional(),
    error: envelopeErrorSchema.optional(),
  })
  .strict()
export type AgentResultPayload = z.infer<typeof agentResultPayloadSchema>

// ---------------------------------------------------------------------------
// tty.result (§3.2)
// ---------------------------------------------------------------------------

export const TTY_RESULT_STATUSES = ['accepted', 'rejected', 'uncertain'] as const
export type TtyResultStatus = (typeof TTY_RESULT_STATUSES)[number]

/** Result for one `tty.input` request; "accepted" only proves bridge intake. */
export const ttyResultPayloadSchema = z
  .object({
    requestMessageId: messageIdSchema,
    connectionEpoch: connectionEpochSchema,
    streamId: ttyStreamIdV2Schema,
    generation: ttyGenerationSchema,
    inputGeneration: ttyInputGenerationSchema,
    status: z.enum(TTY_RESULT_STATUSES),
    errorCode: z.string().min(1).max(64).optional(),
  })
  .strict()
export type TtyResultPayload = z.infer<typeof ttyResultPayloadSchema>

// ---------------------------------------------------------------------------
// Payload map + envelope
// ---------------------------------------------------------------------------

/** Payload schema per v2 envelope type. */
export const messagePayloadSchemasV2 = {
  'device.register': registerV2PayloadSchema,
  'device.admission': admissionV2PayloadSchema,
  'device.ready': readyV2PayloadSchema,
  'device.heartbeat': heartbeatV2PayloadSchema,
  'device.metrics': metricsPayloadSchema,
  'device.query': deviceQueryPayloadSchema,
  'device.query.result': deviceQueryResultPayloadSchema,
  'agent.command': agentCommandPayloadSchema,
  'agent.result': agentResultPayloadSchema,
  'task.dispatch': dispatchPayloadSchema,
  'task.cancel': cancelPayloadSchema,
  'task.receipt': receiptPayloadSchema,
  'event.batch': eventBatchPayloadSchema,
  'sync.reconcile': reconcilePayloadSchema,
  'tty.attach': ttyAttachRequestV2Schema,
  'tty.input': ttyInputRequestV2Schema,
  'tty.control': ttyControlRequestV2Schema,
  'tty.stream': ttyStreamPayloadV2Schema,
  'tty.result': ttyResultPayloadSchema,
} as const

// Compile-time completeness: every EnvelopeV2Type must have exactly one schema.
const payloadSchemasV2CoverAllTypes: Record<EnvelopeV2Type, z.ZodTypeAny> =
  messagePayloadSchemasV2
void payloadSchemasV2CoverAllTypes

function envelopeV2SchemaFor<T extends EnvelopeV2Type, P extends z.ZodTypeAny>(
  type: T,
  payload: P,
) {
  return z
    .object({
      v: z.literal(ENVELOPE_V2_VERSION),
      type: z.literal(type),
      messageId: messageIdSchema,
      correlationId: correlationIdSchema,
      sentAt: z.string().datetime(),
      deadline: z.string().datetime().optional(),
      /** Attached to formal business messages; absent during registration. */
      admissionRevision: z.number().int().nonnegative().optional(),
      payload,
    })
    .strict()
}

/** Registration, admission handshake and quarantine heartbeat run pre-approval. */
export const ENVELOPE_V2_ADMISSION_FREE_TYPES = [
  'device.register',
  'device.admission',
  'device.ready',
  'device.heartbeat',
] as const

const envelopeV2Union = z.discriminatedUnion('type', [
  envelopeV2SchemaFor('device.register', registerV2PayloadSchema),
  envelopeV2SchemaFor('device.admission', admissionV2PayloadSchema),
  envelopeV2SchemaFor('device.ready', readyV2PayloadSchema),
  envelopeV2SchemaFor('device.heartbeat', heartbeatV2PayloadSchema),
  envelopeV2SchemaFor('device.metrics', metricsPayloadSchema),
  envelopeV2SchemaFor('device.query', deviceQueryPayloadSchema),
  envelopeV2SchemaFor('device.query.result', deviceQueryResultPayloadSchema),
  envelopeV2SchemaFor('agent.command', agentCommandPayloadSchema),
  envelopeV2SchemaFor('agent.result', agentResultPayloadSchema),
  envelopeV2SchemaFor('task.dispatch', dispatchPayloadSchema),
  envelopeV2SchemaFor('task.cancel', cancelPayloadSchema),
  envelopeV2SchemaFor('task.receipt', receiptPayloadSchema),
  envelopeV2SchemaFor('event.batch', eventBatchPayloadSchema),
  envelopeV2SchemaFor('sync.reconcile', reconcilePayloadSchema),
  envelopeV2SchemaFor('tty.attach', ttyAttachRequestV2Schema),
  envelopeV2SchemaFor('tty.input', ttyInputRequestV2Schema),
  envelopeV2SchemaFor('tty.control', ttyControlRequestV2Schema),
  envelopeV2SchemaFor('tty.stream', ttyStreamPayloadV2Schema),
  envelopeV2SchemaFor('tty.result', ttyResultPayloadSchema),
])

/**
 * v2 envelope. A formal business message must carry `admissionRevision`; the
 * registration/handshake path may omit it. The field itself is never used as
 * authorization by the schema — transport compares it to the live connection.
 */
export const envelopeV2Schema = envelopeV2Union.superRefine((envelope, ctx) => {
  const admissionFree = (ENVELOPE_V2_ADMISSION_FREE_TYPES as readonly string[]).includes(
    envelope.type,
  )
  if (!admissionFree && envelope.admissionRevision === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['admissionRevision'],
      message: 'formal business messages require admissionRevision',
    })
  }
})

export type EnvelopeV2 = z.infer<typeof envelopeV2Schema>
/** Envelope narrowed to one v2 message type. */
export type EnvelopeV2OfType<T extends EnvelopeV2Type> = Extract<EnvelopeV2, { type: T }>

// ---------------------------------------------------------------------------
// Delivery class and direction (fixed mapping, not a wire field)
// ---------------------------------------------------------------------------

export const DELIVERY_CLASSES = ['durable', 'volatile'] as const
export type DeliveryClass = (typeof DELIVERY_CLASSES)[number]

/**
 * Fixed `type → delivery class` table (§3.1/§5.1). Durable messages are
 * persisted by both ends; volatile messages never enter inbox/outbox.
 */
export const MESSAGE_DELIVERY: Readonly<Record<EnvelopeV2Type, DeliveryClass>> = {
  'device.register': 'volatile',
  'device.admission': 'volatile',
  'device.ready': 'volatile',
  'device.heartbeat': 'volatile',
  'device.metrics': 'volatile',
  'device.query': 'volatile',
  'device.query.result': 'volatile',
  'agent.command': 'durable',
  'agent.result': 'durable',
  'task.dispatch': 'durable',
  'task.cancel': 'durable',
  'task.receipt': 'durable',
  'event.batch': 'durable',
  'sync.reconcile': 'durable',
  'tty.attach': 'volatile',
  'tty.input': 'volatile',
  'tty.control': 'volatile',
  'tty.stream': 'volatile',
  'tty.result': 'volatile',
}

export const MESSAGE_DIRECTIONS = ['c2n', 'n2c'] as const
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number]

/** Fixed direction table; the transport rejects a message arriving the other way. */
export const MESSAGE_DIRECTION: Readonly<Record<EnvelopeV2Type, MessageDirection>> = {
  'device.register': 'n2c',
  'device.admission': 'c2n',
  'device.ready': 'n2c',
  'device.heartbeat': 'n2c',
  'device.metrics': 'n2c',
  'device.query': 'c2n',
  'device.query.result': 'n2c',
  'agent.command': 'c2n',
  'agent.result': 'n2c',
  'task.dispatch': 'c2n',
  'task.cancel': 'c2n',
  'task.receipt': 'n2c',
  'event.batch': 'n2c',
  'sync.reconcile': 'c2n',
  'tty.attach': 'c2n',
  'tty.input': 'c2n',
  'tty.control': 'c2n',
  'tty.stream': 'n2c',
  'tty.result': 'n2c',
}

// Compile-time completeness: both tables classify every v2 type.
const deliveryCoversAllTypes: Record<EnvelopeV2Type, DeliveryClass> = MESSAGE_DELIVERY
const directionCoversAllTypes: Record<EnvelopeV2Type, MessageDirection> = MESSAGE_DIRECTION
void deliveryCoversAllTypes
void directionCoversAllTypes

/** Delivery class for `type`; unknown types are a programmer error. */
export function deliveryClass(type: string): DeliveryClass {
  const value = (MESSAGE_DELIVERY as Record<string, DeliveryClass | undefined>)[type]
  if (value === undefined) throw new Error(`unknown envelope type: ${type}`)
  return value
}

/** Legal direction for `type`; unknown types are a programmer error. */
export function messageDirection(type: string): MessageDirection {
  const value = (MESSAGE_DIRECTION as Record<string, MessageDirection | undefined>)[type]
  if (value === undefined) throw new Error(`unknown envelope type: ${type}`)
  return value
}

/** True only when `type` may travel in `direction` (and is known). */
export function isMessageDirection(type: string, direction: MessageDirection): boolean {
  const expected = (MESSAGE_DIRECTION as Record<string, MessageDirection | undefined>)[type]
  return expected !== undefined && expected === direction
}

// ---------------------------------------------------------------------------
// Structured rejection
// ---------------------------------------------------------------------------

export type EnvelopeV2Rejection =
  | {
      ok: false
      code: 'unsupported_version'
      expected: typeof ENVELOPE_V2_VERSION
      received: unknown
    }
  | {
      ok: false
      code: 'unknown_type'
      supported: readonly EnvelopeV2Type[]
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
      type: EnvelopeV2Type
      issues: z.ZodIssue[]
    }

export type EnvelopeV2ParseResult =
  | { ok: true; envelope: EnvelopeV2 }
  | EnvelopeV2Rejection

/**
 * Parse an untrusted v2 wire value without throwing.
 *
 * Precedence mirrors v1: unsupported version → unknown type → invalid payload →
 * invalid envelope. A schema-level `admissionRevision` failure is reported as
 * `invalid_envelope` (it is an envelope field, not payload).
 */
export function parseEnvelopeV2(input: unknown): EnvelopeV2ParseResult {
  let declaredVersion: unknown
  let declaredType: unknown
  if (typeof input === 'object' && input !== null) {
    const record = input as Record<string, unknown>
    declaredVersion = record.v
    declaredType = record.type
  }

  if (declaredVersion !== undefined && declaredVersion !== ENVELOPE_V2_VERSION) {
    return {
      ok: false,
      code: 'unsupported_version',
      expected: ENVELOPE_V2_VERSION,
      received: declaredVersion,
    }
  }

  const typeKnown =
    typeof declaredType === 'string' &&
    (ENVELOPE_V2_TYPES as readonly string[]).includes(declaredType)
  if (declaredType !== undefined && !typeKnown) {
    return {
      ok: false,
      code: 'unknown_type',
      supported: ENVELOPE_V2_TYPES,
      received: declaredType,
    }
  }

  const parsed = envelopeV2Schema.safeParse(input)
  if (parsed.success) return { ok: true, envelope: parsed.data }

  const payloadOnly = parsed.error.issues.every((issue) => issue.path[0] === 'payload')
  if (payloadOnly && typeKnown) {
    return {
      ok: false,
      code: 'invalid_payload',
      type: declaredType as EnvelopeV2Type,
      issues: parsed.error.issues,
    }
  }

  return { ok: false, code: 'invalid_envelope', issues: parsed.error.issues }
}
