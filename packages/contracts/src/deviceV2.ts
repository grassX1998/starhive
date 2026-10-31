/**
 * Device/broker v2 DTOs and shared wire scalars (oracle-plan §3.2/§3.3).
 *
 * v2 lives beside the v1 surface: `deviceDtoSchema` stays for the existing
 * control projection, while `deviceDtoV2Schema` is the richer shape the Device
 * page and deployment APIs use. Nothing here imports control/node/web modules;
 * the same schemas are used on both ends of the TLS envelope.
 *
 * Conventions pinned by the plan:
 *
 * - paths are ≤4096 chars and never contain NUL/newline;
 * - display names are ≤128 chars;
 * - percentages are numbers in 0..100 (never 0-1 fractions);
 * - byte counts are non-negative decimal strings (BigInt-safe on the wire);
 * - a second-level error is only `{code,message,retryable}`;
 * - metrics are one representation only: `{state,latest}` (no parallel
 *   `metricsState` field).
 *
 * @module @starhive/contracts/device-v2
 */
import { z } from 'zod'
import { agentIdSchema, deviceIdSchema } from './ids.js'
import { ttyGenerationSchema } from './tty.js'
import { ttyStreamIdV2Schema } from './ttyV2.js'

export const PATH_MAX_CHARS = 4096
export const DISPLAY_NAME_MAX_CHARS = 128
export const METRICS_MAX_BYTES = 8 * 1024
export const FS_LIST_MAX_ENTRIES = 200

const utf8Encoder = new TextEncoder()

/** Serialized UTF-8 size of a payload; used for the 8KiB wire caps. */
export function utf8ByteLength(value: unknown): number {
  return utf8Encoder.encode(JSON.stringify(value) ?? '').length
}

// ---------------------------------------------------------------------------
// Shared boundary scalars
// ---------------------------------------------------------------------------

/** Absolute/relative workspace path as used by fs.list and workspace.resolve. */
export const pathSchema = z
  .string()
  .min(1)
  .max(PATH_MAX_CHARS)
  .refine(
    (value) => !value.includes('\0') && !value.includes('\n') && !value.includes('\r'),
    'path must not contain NUL or newline characters',
  )
export type WorkspacePath = z.infer<typeof pathSchema>

/** User-facing alias (device name, tab name); never a key. */
export const displayNameSchema = z.string().min(1).max(DISPLAY_NAME_MAX_CHARS)
export type DisplayName = z.infer<typeof displayNameSchema>

/** Metrics percentage: 0..100 inclusive. */
export const percentSchema = z.number().min(0).max(100)
export type MetricsPercent = z.infer<typeof percentSchema>

/** BigInt-safe byte count encoded as a non-negative decimal string. */
export const byteCountSchema = z.string().regex(/^[0-9]+$/, 'expected non-negative decimal bytes')
export type ByteCount = z.infer<typeof byteCountSchema>

/** Lowercase SHA-256 hex (release digests, request hashes). */
export const sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected lowercase SHA-256 hex')
export type Sha256Hex = z.infer<typeof sha256HexSchema>

const opaqueIdSchema = z.string().min(1).max(128)

/** Enrollment identity minted by control when a device is registered. */
export const enrollmentIdSchema = opaqueIdSchema
export type EnrollmentId = z.infer<typeof enrollmentIdSchema>
/** Deployment/operation identity minted by control for idempotent acceptance. */
export const operationIdSchema = opaqueIdSchema
export type OperationId = z.infer<typeof operationIdSchema>
/** Registered remote workspace identity (deviceId × canonicalPath). */
export const workspaceIdSchema = opaqueIdSchema
export type WorkspaceId = z.infer<typeof workspaceIdSchema>
/** Opaque agent-session identity returned by discovery. */
export const agentSessionIdSchema = opaqueIdSchema
export type AgentSessionId = z.infer<typeof agentSessionIdSchema>
/** Managed tmux instance identity persisted by node-agentd. */
export const instanceIdSchema = opaqueIdSchema
export type InstanceId = z.infer<typeof instanceIdSchema>

/** Boot identity; control uses it to scope metrics sequence dedupe. */
export const bootIdSchema = z.string().uuid()
export type BootId = z.infer<typeof bootIdSchema>
/** Connection epoch minted by control per admission. */
export const connectionEpochSchema = z.string().uuid()
export type ConnectionEpoch = z.infer<typeof connectionEpochSchema>

/** Filesystem identity used to detect path replacement (dev/ino as decimals). */
export const fsIdentitySchema = z
  .object({
    dev: byteCountSchema,
    ino: byteCountSchema,
  })
  .strict()
export type FsIdentity = z.infer<typeof fsIdentitySchema>

/** Structured second-level error; never carries raw stderr or secrets. */
export const envelopeErrorSchema = z
  .object({
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(512),
    retryable: z.boolean(),
  })
  .strict()
export type EnvelopeError = z.infer<typeof envelopeErrorSchema>

// ---------------------------------------------------------------------------
// Metrics payload (§3.2)
// ---------------------------------------------------------------------------

export const METRIC_SAMPLE_STATUSES = ['ok', 'warming', 'unavailable'] as const
export type MetricSampleStatus = (typeof METRIC_SAMPLE_STATUSES)[number]

export const METRIC_UNAVAILABLE_STATUSES = ['ok', 'unavailable'] as const
export type MetricUnavailableStatus = (typeof METRIC_UNAVAILABLE_STATUSES)[number]

/** CPU: cumulative-time delta; warming/unavailable deliberately carry null. */
export const metricsCpuSchema = z
  .object({
    status: z.enum(METRIC_SAMPLE_STATUSES),
    logicalCpus: z.number().int().nonnegative(),
    usedPercent: percentSchema.nullable(),
  })
  .strict()
  .superRefine((cpu, ctx) => {
    if (cpu.status === 'ok' && cpu.usedPercent === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['usedPercent'],
        message: 'status ok requires usedPercent',
      })
    }
    if (cpu.status !== 'ok' && cpu.usedPercent !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['usedPercent'],
        message: 'warming/unavailable must report usedPercent = null',
      })
    }
  })
export type MetricsCpu = z.infer<typeof metricsCpuSchema>

/** Memory: total-minus-free, explicitly including cache (not MemAvailable). */
export const metricsMemorySchema = z
  .object({
    status: z.enum(METRIC_UNAVAILABLE_STATUSES),
    totalBytes: byteCountSchema.nullable(),
    usedBytes: byteCountSchema.nullable(),
    usedPercent: percentSchema.nullable(),
    semantics: z.literal('total-minus-free-including-cache'),
  })
  .strict()
  .superRefine((memory, ctx) => {
    const present = [
      memory.totalBytes,
      memory.usedBytes,
      memory.usedPercent,
    ].filter((value) => value !== null).length
    if (memory.status === 'ok' && present !== 3) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status ok requires totalBytes, usedBytes and usedPercent',
      })
    }
    if (memory.status === 'unavailable' && present !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status unavailable must report null values',
      })
    }
  })
export type MetricsMemory = z.infer<typeof metricsMemorySchema>

/** Disk: home filesystem by default; workspace changes do not move the lens. */
export const metricsDiskSchema = z
  .object({
    status: z.enum(METRIC_UNAVAILABLE_STATUSES),
    path: pathSchema,
    totalBytes: byteCountSchema.nullable(),
    usedBytes: byteCountSchema.nullable(),
    availableBytes: byteCountSchema.nullable(),
    usedPercent: percentSchema.nullable(),
    /** Bounded reason for `unavailable`; kept out of general logs. */
    reasonCode: z.string().min(1).max(4096).optional(),
  })
  .strict()
  .superRefine((disk, ctx) => {
    const present = [
      disk.totalBytes,
      disk.usedBytes,
      disk.availableBytes,
      disk.usedPercent,
    ].filter((value) => value !== null).length
    if (disk.status === 'ok' && present !== 4) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status ok requires totalBytes, usedBytes, availableBytes and usedPercent',
      })
    }
    if (disk.status === 'unavailable' && present !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message: 'status unavailable must report null values',
      })
    }
  })
export type MetricsDisk = z.infer<typeof metricsDiskSchema>

/** One device.metrics sample; the whole payload is capped at 8KiB. */
export const metricsPayloadSchema = z
  .object({
    deviceId: deviceIdSchema,
    bootId: bootIdSchema,
    seq: z.number().int().nonnegative(),
    sampledAt: z.string().datetime(),
    intervalMs: z.number().int().positive(),
    cpu: metricsCpuSchema,
    memory: metricsMemorySchema,
    disk: metricsDiskSchema,
  })
  .strict()
  .superRefine((payload, ctx) => {
    if (utf8ByteLength(payload) > METRICS_MAX_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: `metrics payload exceeds ${METRICS_MAX_BYTES} bytes`,
      })
    }
  })
export type MetricsPayload = z.infer<typeof metricsPayloadSchema>

// ---------------------------------------------------------------------------
// Tool installation/authentication status (§3.3)
// ---------------------------------------------------------------------------

export const TOOL_KINDS = ['claude', 'codex'] as const
export type ToolKind = (typeof TOOL_KINDS)[number]
export const TOOL_AUTH_STATES = ['configured', 'login_required', 'unknown'] as const
export type ToolAuthState = (typeof TOOL_AUTH_STATES)[number]
export const TOOL_MODEL_CONNECTIVITY = ['untested', 'verified', 'failed'] as const
export type ToolModelConnectivity = (typeof TOOL_MODEL_CONNECTIVITY)[number]

/**
 * Program installation, CLI authentication and real model connectivity are
 * three separate facts; `installed` never implies `authState`.
 */
export const toolStatusSchema = z
  .object({
    kind: z.enum(TOOL_KINDS),
    version: z.string().min(1).max(64).optional(),
    installed: z.boolean(),
    authState: z.enum(TOOL_AUTH_STATES),
    modelConnectivity: z.enum(TOOL_MODEL_CONNECTIVITY),
    checkedAt: z.string().datetime().optional(),
  })
  .strict()
export type ToolStatus = z.infer<typeof toolStatusSchema>

// ---------------------------------------------------------------------------
// Device DTO (§3.3, §5.4)
// ---------------------------------------------------------------------------

export const DEVICE_APPROVAL_STATES = ['pending', 'approved', 'rejected', 'revoked'] as const
export type DeviceApprovalState = (typeof DEVICE_APPROVAL_STATES)[number]

export const DEVICE_CONNECTION_PHASES = [
  'disconnected',
  'quarantined',
  'ready',
  'active',
] as const
export type DeviceConnectionPhase = (typeof DEVICE_CONNECTION_PHASES)[number]

export const DEVICE_METRICS_STATES = ['missing', 'fresh', 'stale', 'offline'] as const
export type DeviceMetricsState = (typeof DEVICE_METRICS_STATES)[number]

export const DEPLOYMENT_KINDS = [
  'install',
  'upgrade',
  'rollback',
  'uninstall',
  'rotate-identity',
] as const
export type DeploymentKind = (typeof DEPLOYMENT_KINDS)[number]

/**
 * Deployment state machine (oracle-plan §2.4; OTA states added by WP13).
 *
 * `recovery_required` and `awaiting_final_receipt` are native OTA states from
 * `operationsV2.ts`. They are additive: older control builds may still map them
 * onto `failed`/`awaiting_connection`, but the DTO now accepts the real facts.
 */
export const DEPLOYMENT_STATES = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'succeeded',
  'failed',
  'rolling_back',
  'rolled_back',
  'rollback_failed',
  'recovery_required',
  'awaiting_final_receipt',
] as const
export type DeploymentState = (typeof DEPLOYMENT_STATES)[number]

/** Per-step state; success requires the step's own result code. */
export const DEPLOYMENT_STEP_STATES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'skipped',
] as const
export type DeploymentStepState = (typeof DEPLOYMENT_STEP_STATES)[number]

export const deviceApprovalSchema = z
  .object({
    state: z.enum(DEVICE_APPROVAL_STATES),
    revision: z.number().int().nonnegative(),
    enrollmentId: enrollmentIdSchema,
    requestedAt: z.string().datetime(),
    decidedAt: z.string().datetime().optional(),
    reason: z.string().min(1).max(512).optional(),
  })
  .strict()
export type DeviceApproval = z.infer<typeof deviceApprovalSchema>

/** Public certificate identity only; private keys never appear in DTOs. */
export const deviceIdentitySchema = z
  .object({
    spkiSha256: z.string().min(1).max(256).optional(),
    serial: z.string().min(1).max(128).optional(),
    notAfter: z.string().datetime().optional(),
    tlsVersion: z.literal('TLSv1.3').optional(),
  })
  .strict()
export type DeviceIdentity = z.infer<typeof deviceIdentitySchema>

export const deviceConnectionSchema = z
  .object({
    phase: z.enum(DEVICE_CONNECTION_PHASES),
    connectedAt: z.string().datetime().optional(),
  })
  .strict()
export type DeviceConnection = z.infer<typeof deviceConnectionSchema>

export const deviceDeploymentSchema = z
  .object({
    operationId: operationIdSchema.optional(),
    state: z.enum(DEPLOYMENT_STATES),
    releaseDigest: sha256HexSchema.optional(),
    rebootPersistent: z.boolean().optional(),
  })
  .strict()
export type DeviceDeployment = z.infer<typeof deviceDeploymentSchema>

const deviceMetricsLatestSchema = z
  .object({
    value: metricsPayloadSchema,
    receivedAt: z.string().datetime(),
    ageMs: z.number().int().nonnegative(),
  })
  .strict()

/**
 * Single metrics representation (§5.4): `{state,latest}`.
 *
 * Offline wins over missing when a connection is down; `missing` means online
 * but no sample has ever been received.
 */
export const deviceMetricsViewSchema = z
  .object({
    state: z.enum(DEVICE_METRICS_STATES),
    latest: deviceMetricsLatestSchema.nullable(),
  })
  .strict()
  .superRefine((view, ctx) => {
    if (view.state === 'missing' && view.latest !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['latest'],
        message: 'missing metrics must not carry a sample',
      })
    }
    if ((view.state === 'fresh' || view.state === 'stale') && view.latest === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['latest'],
        message: 'fresh/stale metrics require a latest sample',
      })
    }
  })
export type DeviceMetricsView = z.infer<typeof deviceMetricsViewSchema>

export const deviceDtoV2Schema = z
  .object({
    id: deviceIdSchema,
    name: displayNameSchema,
    capabilities: z.record(z.string(), z.unknown()),
    lastSeenAt: z.string().datetime().optional(),
    /** Derived, never persisted (docs/21 §3). */
    online: z.boolean(),
    approval: deviceApprovalSchema,
    identity: deviceIdentitySchema,
    connection: deviceConnectionSchema,
    /** approved + active + valid heartbeat; never inferred from deployment. */
    dispatchable: z.boolean(),
    deployment: deviceDeploymentSchema,
    metrics: deviceMetricsViewSchema,
    tools: z.array(toolStatusSchema),
    /**
     * Current identity generation (WP09). Absent for observed devices that
     * never completed a key-owning enrollment; zero means none.
     */
    identityGeneration: z.number().int().nonnegative().optional(),
    /**
     * True only while the supervisor `/maintenance` channel is admitted and
     * ready. Absent means unknown; the UI must not treat business online as
     * maintenance readiness.
     */
    maintenanceReady: z.boolean().optional(),
  })
  .strict()
export type DeviceDtoV2 = z.infer<typeof deviceDtoV2Schema>

// ---------------------------------------------------------------------------
// Workspace DTO (§3.3)
// ---------------------------------------------------------------------------

export const workspaceDtoSchema = z
  .object({
    id: workspaceIdSchema,
    deviceId: deviceIdSchema,
    canonicalPath: pathSchema,
    displayPath: pathSchema,
    rootId: z.string().min(1).max(128),
    fsIdentity: fsIdentitySchema,
    lastUsedAt: z.string().datetime(),
  })
  .strict()
export type WorkspaceDto = z.infer<typeof workspaceDtoSchema>

// ---------------------------------------------------------------------------
// Agent session DTO (§3.3, §5.3)
// ---------------------------------------------------------------------------

export const AGENT_SESSION_OWNERSHIPS = ['managed', 'external', 'isolated'] as const
export type AgentSessionOwnership = (typeof AGENT_SESSION_OWNERSHIPS)[number]

export const AGENT_KINDS = ['claude', 'codex'] as const
export type AgentKind = (typeof AGENT_KINDS)[number]

export const AGENT_SESSION_KINDS = ['claude', 'codex', 'unknown'] as const
export type AgentSessionKind = (typeof AGENT_SESSION_KINDS)[number]

export const AGENT_SESSION_STATES = ['running', 'exited', 'lost', 'uncertain'] as const
export type AgentSessionState = (typeof AGENT_SESSION_STATES)[number]

/** Four authorization segments; external sessions default to all false. */
export const agentSessionPermissionsSchema = z
  .object({
    view: z.boolean(),
    input: z.boolean(),
    resize: z.boolean(),
    terminate: z.boolean(),
    rename: z.boolean(),
  })
  .strict()
export type AgentSessionPermissions = z.infer<typeof agentSessionPermissionsSchema>

/**
 * `socketId` is part of identity: `$0`/`%0` collide across tmux sockets, so a
 * stream id alone is never enough to address a pane.
 */
export const agentSessionDtoSchema = z
  .object({
    id: agentSessionIdSchema,
    deviceId: deviceIdSchema,
    workspaceId: workspaceIdSchema,
    ownership: z.enum(AGENT_SESSION_OWNERSHIPS),
    agentKind: z.enum(AGENT_SESSION_KINDS),
    instanceId: instanceIdSchema.optional(),
    agentDefinitionId: agentIdSchema.optional(),
    definitionRevision: z.string().min(1).max(64).optional(),
    socketId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    paneId: z.string().min(1).max(64),
    streamId: ttyStreamIdV2Schema,
    generation: ttyGenerationSchema,
    /** Canonical path frozen at creation (managed) or observed (external). */
    sessionPath: pathSchema,
    /** Display-only; never used to decide workspace membership. */
    paneCurrentPath: pathSchema,
    displayName: displayNameSchema,
    state: z.enum(AGENT_SESSION_STATES),
    releaseDigest: sha256HexSchema.optional(),
    permissions: agentSessionPermissionsSchema,
    observedAt: z.string().datetime(),
  })
  .strict()
export type AgentSessionDto = z.infer<typeof agentSessionDtoSchema>

// ---------------------------------------------------------------------------
// Deployment operation DTO (§3.3)
// ---------------------------------------------------------------------------

export const deploymentStepSchema = z
  .object({
    name: z.string().min(1).max(128),
    state: z.enum(DEPLOYMENT_STEP_STATES),
    startedAt: z.string().datetime().optional(),
    finishedAt: z.string().datetime().optional(),
    code: z.string().min(1).max(64).optional(),
  })
  .strict()
export type DeploymentStep = z.infer<typeof deploymentStepSchema>

/** No raw SSH stdout/stderr or full environment is ever exposed. */
export const deploymentOperationDtoSchema = z
  .object({
    id: operationIdSchema,
    deviceId: deviceIdSchema,
    kind: z.enum(DEPLOYMENT_KINDS),
    requestKey: z.string().min(1).max(256),
    requestHash: sha256HexSchema,
    state: z.enum(DEPLOYMENT_STATES),
    phase: z.string().min(1).max(64),
    releaseDigest: sha256HexSchema.optional(),
    previousReleaseDigest: sha256HexSchema.optional(),
    /** True only when a user-level systemd unit owns the launcher. */
    rebootPersistent: z.boolean().optional(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    steps: z.array(deploymentStepSchema),
    error: envelopeErrorSchema.optional(),
  })
  .strict()
export type DeploymentOperationDto = z.infer<typeof deploymentOperationDtoSchema>
