/**
 * `starhive-api` handler — the thin, typed RPC surface the web client calls.
 *
 * This module is an adapter only: it validates wire input with the contracts
 * zod schemas, resolves the single M1 web principal, and forwards to the
 * domain services. It contains no business rules of its own (docs/21 §1.3,
 * §4.4).
 *
 * Transport facts (source evidence in `packages/web/README.md`):
 *   - Host: `ctx.connection.rpc.handle(channel, handler)`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:150-171`);
 *   - Client: `ctx.connection.rpc.call(channel, endpoint, payload)`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:255-283`);
 *   - the request envelope is `{type:'client-request', rpcId, method, payload}`
 *     and the response is `{type:'server-response', rpcId, result}`
 *     (`dsh-client-connection/lib/types/rpc.d.ts:45-72`).
 *
 * @module @starhive/control/api/handlers
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  agentIdSchema,
  agentSessionIdSchema,
  conversationIdSchema,
  conversationTitleSchema,
  deviceIdSchema,
  flowIdSchema,
  flowRunIdSchema,
  flowRunStatusSchema,
  flowTriggerSchema,
  memoryCandidateStatusSchema,
  memoryFactStatusSchema,
  memoryIdSchema,
  memoryKindSchema,
  memoryScopeSchema,
  nativeSessionIdSchema,
  projectIdSchema,
  requestKeySchema,
  resourceIdSchema,
  reviewConfigSchema,
  scenarioIdSchema,
  stepDefSchema,
  taskDeliverySchema,
  taskIdSchema,
  taskKindSchema,
  taskRuntimeSchema,
  taskStatusSchema,
  todoDecisionActionSchema,
  todoStatusSchema,
  todoSubjectKindSchema,
  ttyAttachModeSchema,
  ttyBase64Schema,
  ttyInputKeySchema,
  ttyStreamIdSchema,
  ttyStreamIdV2Schema,
  vaultIssueInputSchema,
  vaultProxyInputSchema,
  vaultPutInputSchema,
  vaultRevokeInputSchema,
  vaultUnlockInputSchema,
  workspaceIdSchema,
  type Principal,
  type RequestKey,
} from '@starhive/contracts'
import type { AgentsService } from '../agents/index.js'
import type { DeviceApiPort, DeviceService } from '../devices/index.js'
import type { DshKitService } from '../core/dshkit/index.js'
import type { FlowService } from '../flow/index.js'
import type { MemoryService } from '../memory/index.js'
import type { ReviewService } from '../review/index.js'
import type { SessionsMgmtService } from '../sessions-mgmt/index.js'
import type { StoreService } from '../core/store/index.js'
import type { ScenarioService } from '../scenarios/index.js'
import type { TaskListFilter, TaskService } from '../tasks/index.js'
import type { TodoService } from '../todo/index.js'
import type { VaultService } from '../vaultsvc/index.js'
import type { EnrollmentAdminPort } from './enrollment.js'
import { isTrustedOrigin } from './enrollment.js'
import type { GatewayApiPort } from './gateways.js'
import type { TtyApiService } from './tty.js'

/** Endpoint names; the web client mirrors this union in `src/api/client.ts`. */
export const STARHIVE_API_CHANNEL = '/starhive'

/** One RPC failure shape (matches ConnectionRpcFailure). */
export interface StarhiveApiFailure {
  readonly code: string
  readonly message: string
  readonly details: Record<string, unknown>
}

/** One RPC result shape (matches ConnectionRpcResult). */
export type StarhiveApiResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly error: StarhiveApiFailure }

/** Domain services the adapter reads; structural so tests can pass stubs. */
export interface StarhiveApiDeps {
  readonly devices: Pick<DeviceService, 'list' | 'get' | 'getMetrics'>
  /**
   * Device governance surface (enrollment/approval/deployment/workspace/agent
   * placeholders). Optional so adapter tests can omit it; production mounts it.
   */
  readonly deviceOps?: DeviceApiPort
  readonly agents: Pick<
    AgentsService,
    | 'listDefinitions'
    | 'listConversations'
    | 'getConversation'
    | 'getDefinition'
    | 'openConversation'
    | 'rename'
  >
  readonly tasks: Pick<TaskService, 'submit' | 'get' | 'list' | 'requestCancel' | 'resolve'>
  readonly scenarios: Pick<
    ScenarioService,
    | 'listScenarios'
    | 'getScenario'
    | 'upsertScenario'
    | 'deleteScenario'
    | 'listProjects'
    | 'upsertProject'
    | 'deleteProject'
    | 'registerResource'
    | 'listResources'
  >
  readonly todo: Pick<
    TodoService,
    'list' | 'get' | 'propose' | 'decide' | 'dispatchTodo'
  >
  readonly flow: Pick<
    FlowService,
    | 'publishDefinition'
    | 'getDefinition'
    | 'listDefinitions'
    | 'listDefinitionVersions'
    | 'deleteDefinition'
    | 'start'
    | 'getRun'
    | 'listRuns'
    | 'listTriggers'
    | 'fireTrigger'
  >
  readonly review?: Pick<ReviewService, 'configure' | 'list' | 'listResults'>
  /**
   * Session-management metadata (docs/21 §1.3). Optional so the adapter stays
   * usable in tests that only exercise other domains; the plugin injects it.
   */
  readonly sessionsMgmt?: Pick<
    SessionsMgmtService,
    | 'listProjects'
    | 'upsertProject'
    | 'deleteProject'
    | 'setProject'
    | 'listManaged'
    | 'recordClockReset'
  >
  readonly memory?: Pick<
    MemoryService,
    | 'listFacts'
    | 'getFact'
    | 'confirmCandidate'
    | 'rejectCandidate'
    | 'supersedeFact'
    | 'rebuildIndex'
    | 'listCandidates'
    | 'extractFromArchive'
    | 'listWatermarks'
  >
  readonly store: Pick<StoreService, 'listAudit'>
  readonly dshkit: Pick<DshKitService, 'readTranscript'>
  readonly vault: Pick<
    VaultService,
    'unlock' | 'lock' | 'status' | 'put' | 'list' | 'listGrants' | 'issue' | 'revoke' | 'useProxy'
  >
  readonly tty?: TtyApiService
  /**
   * Enrollment ticket management (gateway-plan §3, WP04b). Optional so adapter
   * tests stay small; production mounts it only when the bootstrap listener is
   * assembled.
   */
  readonly enrollmentAdmin?: EnrollmentAdminPort
  /**
   * Gateway management (gateway-plan §4, WP11). Optional so adapter tests stay
   * small; the default profile always mounts the gateways domain.
   */
  readonly gateways?: GatewayApiPort
}

/** Options fixed when the plugin applies. */
export interface StarhiveApiOptions {
  /** The M1 single web user principal resolved by core-policy. */
  readonly principal: Principal
  /**
   * Explicit origins allowed to reach the management surface through a
   * URL-rewriting carrier (DSH rewrites to `http://dsh.internal`). Absent or
   * empty keeps the strict same-origin fence.
   */
  readonly trustedOrigins?: readonly string[]
}

/** Per-request facts the dispatcher may use (never durable state). */
export interface StarhiveApiRequestContext {
  /** The real `Origin` request header, before any carrier URL rewrite. */
  readonly origin?: string
}

/** Handler signature accepted by `connection.rpc.handle`. */
export type StarhiveApiHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal,
  peer: unknown,
  context?: StarhiveApiRequestContext,
) => Promise<StarhiveApiResult>

const emptySchema = z.object({}).strict()

const agentsListSchema = z
  .object({
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

const deviceMetricsSchema = z
  .object({
    deviceId: deviceIdSchema,
    /** Newest-last history window; the control ring holds at most 120. */
    limit: z.number().int().min(1).max(120).optional(),
  })
  .strict()

const conversationsOpenSchema = z
  .object({
    agentDefId: agentIdSchema,
    deviceId: deviceIdSchema,
    topicKey: z.string().min(1),
    title: conversationTitleSchema.optional(),
  })
  .strict()

const conversationsListSchema = z
  .object({
    agentDefId: agentIdSchema.optional(),
    deviceId: deviceIdSchema.optional(),
    activeOnly: z.boolean().optional(),
  })
  .strict()

const conversationsGetSchema = z
  .object({
    conversationId: conversationIdSchema,
  })
  .strict()

const conversationsRenameSchema = z
  .object({
    conversationId: conversationIdSchema,
    title: conversationTitleSchema,
  })
  .strict()

const commandSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
  })
  .strict()

const taskSubmitSchema = z
  .object({
    agentDefId: agentIdSchema,
    version: z.string().min(1),
    deviceId: deviceIdSchema,
    kind: taskKindSchema.optional(),
    prompt: z.string().min(1).max(64 * 1024),
    /** Web draft submission id; the server derives the contracts requestKey. */
    draftId: z.string().min(1),
    /** Selected Conversation; the task's target binds inside it. */
    conversationId: conversationIdSchema.optional(),
    command: commandSchema.optional(),
  })
  .strict()

const taskGetSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict()

const taskListSchema = z
  .object({
    status: taskStatusSchema.optional(),
    kind: taskKindSchema.optional(),
    runtime: taskRuntimeSchema.optional(),
    delivery: taskDeliverySchema.optional(),
    stalled: z.boolean().optional(),
    cancelRequested: z.boolean().optional(),
    deviceId: deviceIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const taskCancelSchema = z
  .object({
    taskId: taskIdSchema,
    reason: z.string().min(1).optional(),
  })
  .strict()

const taskResolveSchema = z
  .object({
    taskId: taskIdSchema,
    to: z.enum(['succeeded', 'failed', 'cancelled']),
    by: z.enum(['human', 'verification']),
    rationale: z.string().min(1),
  })
  .strict()

const scenarioUpsertSchema = z
  .object({
    scenarioId: scenarioIdSchema.optional(),
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    resourceRefs: z.array(resourceIdSchema).optional(),
    flowIds: z.array(flowIdSchema).optional(),
  })
  .strict()

const scenarioGetSchema = z
  .object({
    scenarioId: scenarioIdSchema,
  })
  .strict()

const projectListSchema = z
  .object({
    scenarioId: scenarioIdSchema.optional(),
  })
  .strict()

const projectUpsertSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    name: z.string().min(1),
    repoPath: z.string().min(1).optional(),
    scenarioId: scenarioIdSchema,
    lastReviewedAt: z.string().datetime().optional(),
  })
  .strict()

const projectDeleteSchema = z
  .object({
    projectId: projectIdSchema,
  })
  .strict()

/**
 * Session-management projects are a separate concept from the scenario-bound
 * `projects/*` review targets, so they get their own `sm-projects/*` namespace
 * instead of shadowing the existing endpoints.
 */
const smProjectUpsertSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    name: z.string().min(1).max(200),
  })
  .strict()

const smProjectDeleteSchema = z
  .object({
    projectId: projectIdSchema,
  })
  .strict()

const sessionProjectSetSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    projectId: projectIdSchema.nullable(),
  })
  .strict()

const clockResetRecordSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    kind: z.enum(['restore', 'unstar']),
  })
  .strict()

const scenarioDeleteSchema = z
  .object({
    scenarioId: scenarioIdSchema,
  })
  .strict()

const resourceRegisterSchema = z
  .object({
    resourceId: resourceIdSchema.optional(),
    description: z.string().min(1).optional(),
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

const auditListSchema = z
  .object({
    subject: z.string().min(1).optional(),
    action: z.string().min(1).optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const todoListSchema = z
  .object({
    subjectKind: todoSubjectKindSchema.optional(),
    status: todoStatusSchema.optional(),
    /** Same-dimension OR over real Scenario ids. */
    scenarioIds: z.array(scenarioIdSchema).optional(),
    /** Flow association state; v3 roadmap filters use linked/unlinked. */
    flowState: z.enum(['linked', 'unlinked']).optional(),
  })
  .strict()

const todoGetSchema = z
  .object({
    todoId: z.string().min(1),
  })
  .strict()

const todoProposeSchema = z
  .object({
    subject: z.string().min(1),
    subjectKind: todoSubjectKindSchema.optional(),
    subjectId: z.string().min(1).optional(),
    scenarioId: scenarioIdSchema.optional(),
    flowRef: z.string().min(1).optional(),
    title: z.string().min(1),
    body: z.string().min(1),
    dedupKey: z.string().min(1),
    proposedAt: z.string().datetime().optional(),
  })
  .strict()

const todoDecideSchema = z
  .object({
    todoId: z.string().min(1),
    action: todoDecisionActionSchema,
    promptSupplement: z.string().min(1).max(64 * 1024).optional(),
  })
  .strict()

const todoDispatchSchema = z
  .object({
    todoId: z.string().min(1),
    agentDefId: agentIdSchema,
    deviceId: deviceIdSchema,
    /** Omit to use the latest AgentDefinition revision. */
    version: z.string().min(1).optional(),
    prompt: z.string().min(1).max(64 * 1024).optional(),
  })
  .strict()

const transcriptReadSchema = z
  .object({
    conversationId: conversationIdSchema,
    /** Opaque composite cursor returned by a previous page. */
    cursor: z.string().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()

const ttySessionsSchema = z
  .object({
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

/** v2 attach: discovery identity; stream id is minted by the node. */
const ttyAttachV2Schema = z
  .object({
    deviceId: deviceIdSchema,
    workspaceId: workspaceIdSchema,
    agentSessionId: agentSessionIdSchema,
    expectedGeneration: z.number().int().nonnegative(),
    mode: ttyAttachModeSchema.optional(),
  })
  .strict()

/**
 * v1 attach kept for the M3 harness and offline/v1 transports.
 *
 * On the secure (v2) transport the node-minted identity is
 * `tty:<socketId>:<sessionId>:<paneId>`; the service's v1 branch lifts it into a
 * v2 envelope, so both wire shapes are accepted here. Policy and the node's
 * target check still decide, so this does not widen authorization.
 */
const ttyAttachV1Schema = z
  .object({
    deviceId: deviceIdSchema,
    streamId: z.union([ttyStreamIdV2Schema, ttyStreamIdSchema]),
    mode: ttyAttachModeSchema.optional(),
    sessionGeneration: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyAttachSchema = z.union([ttyAttachV2Schema, ttyAttachV1Schema])

const ttyControlSchema = z
  .object({
    attachId: z.string().min(1),
    action: z.enum(['acquire', 'release']),
    inputGeneration: z.number().int().nonnegative().optional(),
    generation: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyDetachSchema = z
  .object({
    attachId: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict()

const ttyInputSchema = z
  .object({
    attachId: z.string().min(1),
    op: z.enum(['input', 'key', 'resize', 'snapshot']),
    data: ttyBase64Schema.optional(),
    key: ttyInputKeySchema.optional(),
    cols: z.number().int().min(1).max(1000).optional(),
    rows: z.number().int().min(1).max(1000).optional(),
    generation: z.number().int().nonnegative().optional(),
    inputGeneration: z.number().int().nonnegative().optional(),
  })
  .strict()

const ttyTerminateSchema = z
  .object({
    deviceId: deviceIdSchema,
    streamId: z.union([ttyStreamIdV2Schema, ttyStreamIdSchema]),
    generation: z.number().int().nonnegative().optional(),
    reason: z.string().min(1).optional(),
  })
  .strict()

const ttyStreamSchema = z
  .object({
    attachId: z.string().min(1),
    cursor: z.string().min(1).optional(),
  })
  .strict()

const flowDefinitionPublishSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    name: z.string().min(1),
    kind: z.enum(['automation', 'review', 'memory_maint']),
    version: z.string().min(1).optional(),
    stepDefs: z.array(stepDefSchema).min(1),
    trigger: flowTriggerSchema.optional(),
    scenarioIds: z.array(scenarioIdSchema).optional(),
  })
  .strict()

const flowDefinitionGetSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
  })
  .strict()

const flowDefinitionVersionsSchema = z
  .object({
    definitionId: flowIdSchema,
  })
  .strict()

const flowDefinitionDeleteSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
  })
  .strict()

const flowStartSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const flowRunGetSchema = z
  .object({
    runId: flowRunIdSchema,
  })
  .strict()

const flowRunListSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    status: flowRunStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const flowTriggerFireSchema = z
  .object({
    triggerId: z.string().min(1),
  })
  .strict()

const reviewConfigureSchema = z
  .object({
    reviewId: flowIdSchema.optional(),
    name: z.string().min(1).max(200).optional(),
    config: reviewConfigSchema,
  })
  .strict()

const reviewResultsSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryFactListSchema = z
  .object({
    scope: memoryScopeSchema.optional(),
    kind: memoryKindSchema.optional(),
    status: memoryFactStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryFactGetSchema = z
  .object({
    factId: memoryIdSchema,
  })
  .strict()

const memoryCandidateDecideSchema = z
  .object({
    candidateId: z.string().min(1),
  })
  .strict()

const memorySupersedeSchema = z
  .object({
    factId: memoryIdSchema,
    content: z.string().min(1).max(16 * 1024),
  })
  .strict()

const memoryQueueListSchema = z
  .object({
    status: memoryCandidateStatusSchema.optional(),
    conversationId: conversationIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const memoryExtractSchema = z
  .object({
    conversationId: conversationIdSchema,
    fromSeq: z.number().int().nonnegative().optional(),
    toSeq: z.number().int().nonnegative().optional(),
    scope: memoryScopeSchema.optional(),
    scopeId: z.string().min(1).max(200).optional(),
    kind: memoryKindSchema.optional(),
  })
  .strict()

interface TranscriptCursor {
  readonly v: 1
  readonly conversationId: string
  readonly nativeSessionId: string
  readonly nextSeq: number
}

function encodeCursor(cursor: TranscriptCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): TranscriptCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new ApiError('invalid_cursor', 'transcript cursor is not decodable')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new ApiError('invalid_cursor', 'transcript cursor is malformed')
  }
  const record = parsed as Record<string, unknown>
  if (
    record.v !== 1 ||
    typeof record.conversationId !== 'string' ||
    typeof record.nativeSessionId !== 'string' ||
    typeof record.nextSeq !== 'number' ||
    !Number.isInteger(record.nextSeq) ||
    record.nextSeq < 0
  ) {
    throw new ApiError('invalid_cursor', 'transcript cursor has an unsupported shape')
  }
  return {
    v: 1,
    conversationId: record.conversationId,
    nativeSessionId: record.nativeSessionId,
    nextSeq: record.nextSeq,
  }
}

/** Adapter-level failure with a stable machine-readable code. */
export class ApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = details
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function parse<S extends z.ZodTypeAny>(schema: S, payload: unknown, endpoint: string): z.output<S> {
  const result = schema.safeParse(payload)
  if (!result.success) {
    throw new ApiError('invalid_request', `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}

function requestKeyFor(
  principal: Principal,
  input: z.infer<typeof taskSubmitSchema>,
): RequestKey {
  const requestHash = sha256(
    JSON.stringify({
      agentDefId: input.agentDefId,
      version: input.version,
      deviceId: input.deviceId,
      kind: input.kind ?? 'job',
      prompt: input.prompt,
      command: input.command ?? null,
      conversationId: input.conversationId ?? null,
    }),
  )
  return requestKeySchema.parse({
    key: input.draftId,
    requestHash,
    callerScope: `web_user:${principal.kind === 'web_user' ? principal.userId : 'web'}`,
  })
}

function requireTty(deps: StarhiveApiDeps): TtyApiService {
  if (deps.tty === undefined) {
    throw new ApiError('not_configured', 'tty surface is not mounted')
  }
  return deps.tty
}

function requireGateways(deps: StarhiveApiDeps): GatewayApiPort {
  if (deps.gateways === undefined) {
    throw new ApiError('not_configured', 'gateway management surface is not mounted')
  }
  return deps.gateways
}

function requireDeviceOps(deps: StarhiveApiDeps): DeviceApiPort {
  if (deps.deviceOps === undefined) {
    throw new ApiError('not_configured', 'device governance surface is not mounted')
  }
  return deps.deviceOps
}

function requireReview(deps: StarhiveApiDeps): NonNullable<StarhiveApiDeps['review']> {
  if (deps.review === undefined) {
    throw new ApiError('not_configured', 'review surface is not mounted')
  }
  return deps.review
}

function requireMemory(deps: StarhiveApiDeps): NonNullable<StarhiveApiDeps['memory']> {
  if (deps.memory === undefined) {
    throw new ApiError('not_configured', 'memory surface is not mounted')
  }
  return deps.memory
}

function requireSessionsMgmt(
  deps: StarhiveApiDeps,
): NonNullable<StarhiveApiDeps['sessionsMgmt']> {
  if (deps.sessionsMgmt === undefined) {
    throw new ApiError('not_configured', 'session-management surface is not mounted')
  }
  return deps.sessionsMgmt
}

function requireEnrollmentAdmin(deps: StarhiveApiDeps): EnrollmentAdminPort {
  if (deps.enrollmentAdmin === undefined) {
    throw new ApiError('not_configured', 'enrollment ticket surface is not mounted')
  }
  return deps.enrollmentAdmin
}

function failureFrom(error: unknown): StarhiveApiFailure {  if (error instanceof ApiError) {
    return { code: error.code, message: error.message, details: error.details }
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    if (typeof record.code === 'string' && record.code.length > 0) {
      return {
        code: record.code,
        message: typeof record.message === 'string' ? record.message : record.code,
        details:
          typeof record.details === 'object' && record.details !== null
            ? (record.details as Record<string, unknown>)
            : {},
      }
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}

/**
 * Build the endpoint dispatcher bound to the domain services and one principal.
 * The returned function matches `ConnectionRpcHandler` so the plugin can hand
 * it straight to `ctx.connection.rpc.handle`.
 */
export function createStarhiveApiHandler(
  deps: StarhiveApiDeps,
  options: StarhiveApiOptions,
): StarhiveApiHandler {
  const { principal } = options

  const endpoints: Record<
    string,
    (
      payload: unknown,
      signal: AbortSignal,
      context: StarhiveApiRequestContext,
    ) => unknown | Promise<unknown>
  > = {
    'gateways/list': (payload, _signal, context) => ({
      ...requireGateways(deps).list(payload ?? {}),
      // Authoritative answer for the web preflight: does this real request
      // Origin pass the configured allowlist? Local loopback/HTTPS remains a
      // client-side fast path.
      enrollmentOriginTrusted: isTrustedOrigin(context.origin, options.trustedOrigins ?? []),
    }),

    'gateways/get': (payload) => requireGateways(deps).get(payload),

    'gateways/create': (payload) => requireGateways(deps).create(payload),

    'gateways/deploy': (payload) => requireGateways(deps).deploy(payload),

    'gateways/upgrade': (payload) => requireGateways(deps).upgrade(payload),

    'gateways/rollback': (payload) => requireGateways(deps).rollback(payload),

    'gateways/set-config': (payload) => requireGateways(deps).setConfig(payload),

    'gateways/status': (payload) => requireGateways(deps).status(payload),

    'devices/list': (payload) => {
      if (deps.deviceOps !== undefined) return deps.deviceOps.list(payload)
      // Legacy adapter path (tests without the governance surface).
      parse(emptySchema, payload ?? {}, 'devices/list')
      return deps.devices.list()
    },

    'devices/get': (payload) => requireDeviceOps(deps).get(payload),

    'devices/manifests': (payload) => requireDeviceOps(deps).manifests(payload),

    'devices/approve': (payload) => requireDeviceOps(deps).approve(payload),

    'devices/reject': (payload) => requireDeviceOps(deps).reject(payload),

    'devices/revoke': (payload) => requireDeviceOps(deps).revoke(payload),

    'deployments/get': (payload) => requireDeviceOps(deps).deploymentGet(payload),

    'deployments/retry': (payload) => requireDeviceOps(deps).deploymentRetry(payload),

    'deployments/upgrade': (payload) => requireDeviceOps(deps).deploymentUpgrade(payload),

    'deployments/rollback': (payload) => requireDeviceOps(deps).deploymentRollback(payload),

    'deployments/uninstall': (payload) => requireDeviceOps(deps).deploymentUninstall(payload),

    'devices/rotate-identity': (payload) => requireDeviceOps(deps).rotateIdentity(payload),

    'devices/metrics': (payload) => {
      if (deps.deviceOps !== undefined) return deps.deviceOps.metrics(payload)
      const input = parse(deviceMetricsSchema, payload ?? {}, 'devices/metrics')
      if (deps.devices.get(input.deviceId) === undefined) {
        throw new ApiError('device_not_found', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      return deps.devices.getMetrics(input.deviceId, input.limit)
    },

    'devices/tools-status': (payload) => requireDeviceOps(deps).toolsStatus(payload),

    // Enrollment tickets (gateway-plan §3, WP04b). The rendered command is
    // never part of these DTOs; it leaves only through the reveal route.
    'enrollment-tickets/create': (payload) => requireEnrollmentAdmin(deps).create(payload),

    'enrollment-tickets/list': (payload) => requireEnrollmentAdmin(deps).list(payload),

    'enrollment-tickets/get': (payload) => requireEnrollmentAdmin(deps).get(payload),

    'enrollment-tickets/revoke': (payload) => requireEnrollmentAdmin(deps).revoke(payload),

    'workspaces/roots': (payload) => requireDeviceOps(deps).workspaceRoots(payload),

    'workspaces/list': (payload) => requireDeviceOps(deps).workspaceList(payload),

    'workspaces/select': (payload) => requireDeviceOps(deps).workspaceSelect(payload),

    'fs/list': (payload) => requireDeviceOps(deps).fsList(payload),

    'agents/sessions/list': (payload) => requireDeviceOps(deps).agentList(payload),

    'agents/sessions/create': (payload) => requireDeviceOps(deps).agentCreate(payload),

    'agents/sessions/get': (payload) => requireDeviceOps(deps).agentGet(payload),

    'agents/sessions/rename': (payload) => requireDeviceOps(deps).agentRename(payload),

    'agents/sessions/terminate': (payload) =>
      requireDeviceOps(deps).agentTerminate(payload),

    'agents/list': (payload) => {
      const input = parse(agentsListSchema, payload ?? {}, 'agents/list')
      return deps.agents.listDefinitions(
        input.deviceId === undefined ? {} : { deviceId: input.deviceId },
      )
    },

    'conversations/open': (payload) => {
      const input = parse(conversationsOpenSchema, payload, 'conversations/open')
      const definition = deps.agents.getDefinition(input.agentDefId)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition does not exist', {
          agentDefId: input.agentDefId,
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.agents.openConversation({
        agentDefId: input.agentDefId,
        deviceId: input.deviceId,
        topicKey: input.topicKey,
        ...(input.title === undefined ? {} : { title: input.title }),
        origin: 'direct',
      })
    },

    'conversations/list': (payload) => {
      const input = parse(conversationsListSchema, payload ?? {}, 'conversations/list')
      return deps.agents.listConversations({
        ...(input.agentDefId === undefined ? {} : { agentDefId: input.agentDefId }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
        ...(input.activeOnly === undefined ? {} : { activeOnly: input.activeOnly }),
      })
    },

    'conversations/get': (payload) => {
      const input = parse(conversationsGetSchema, payload, 'conversations/get')
      return deps.agents.getConversation(input.conversationId) ?? null
    },

    'conversations/rename': (payload) => {
      const input = parse(conversationsRenameSchema, payload, 'conversations/rename')
      return deps.agents.rename(input.conversationId, input.title, principal)
    },

    'tasks/submit': (payload) => {
      const input = parse(taskSubmitSchema, payload, 'tasks/submit')
      const definition = deps.agents.getDefinition(input.agentDefId, input.version)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition version does not exist', {
          agentDefId: input.agentDefId,
          version: input.version,
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.tasks.submit({
        entry: 'direct',
        principal,
        kind: input.kind ?? 'job',
        runtime: definition.runtime,
        dispatchTarget: {
          agentDefId: input.agentDefId,
          version: input.version,
          deviceId: input.deviceId,
        },
        prompt: input.prompt,
        ...(input.command === undefined ? {} : { command: input.command }),
        ...(input.conversationId === undefined
          ? {}
          : { conversationId: input.conversationId }),
        requestKey: requestKeyFor(principal, input),
      })
    },

    'tasks/get': (payload) => {
      const input = parse(taskGetSchema, payload, 'tasks/get')
      return deps.tasks.get(input.taskId) ?? null
    },

    'tasks/list': (payload) => {
      const input = parse(taskListSchema, payload ?? {}, 'tasks/list')
      const filter: TaskListFilter = {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        ...(input.stalled === undefined ? {} : { stalled: input.stalled }),
        ...(input.cancelRequested === undefined ? {} : { cancelRequested: input.cancelRequested }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      }
      return deps.tasks.list(filter)
    },

    'tasks/cancel': (payload) => {
      const input = parse(taskCancelSchema, payload, 'tasks/cancel')
      return deps.tasks.requestCancel(
        input.taskId,
        principal,
        ...(input.reason === undefined ? [] : [input.reason]),
      )
    },

    'tasks/resolve': (payload) => {
      const input = parse(taskResolveSchema, payload, 'tasks/resolve')
      return deps.tasks.resolve(input.taskId, input.to, input.by, input.rationale, principal)
    },

    'scenarios/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'scenarios/list')
      return deps.scenarios.listScenarios()
    },

    'scenarios/get': (payload) => {
      const input = parse(scenarioGetSchema, payload, 'scenarios/get')
      return deps.scenarios.getScenario(input.scenarioId) ?? null
    },

    'scenarios/upsert': (payload) => {
      const input = parse(scenarioUpsertSchema, payload, 'scenarios/upsert')
      return deps.scenarios.upsertScenario({
        ...(input.scenarioId === undefined ? {} : { id: input.scenarioId }),
        name: input.name,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.resourceRefs === undefined ? {} : { resourceRefs: input.resourceRefs }),
        ...(input.flowIds === undefined ? {} : { flowIds: input.flowIds }),
      })
    },

    'projects/list': (payload) => {
      const input = parse(projectListSchema, payload ?? {}, 'projects/list')
      return deps.scenarios.listProjects(
        input.scenarioId === undefined ? {} : { scenarioId: input.scenarioId },
      )
    },

    'projects/upsert': (payload) => {
      const input = parse(projectUpsertSchema, payload, 'projects/upsert')
      return deps.scenarios.upsertProject({
        ...(input.projectId === undefined ? {} : { id: input.projectId }),
        name: input.name,
        ...(input.repoPath === undefined ? {} : { repoPath: input.repoPath }),
        scenarioId: input.scenarioId,
        ...(input.lastReviewedAt === undefined
          ? {}
          : { lastReviewedAt: input.lastReviewedAt }),
      })
    },

    'projects/delete': (payload) => {
      const input = parse(projectDeleteSchema, payload, 'projects/delete')
      return { deleted: deps.scenarios.deleteProject(input.projectId) }
    },

    'sm-projects/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'sm-projects/list')
      return requireSessionsMgmt(deps).listProjects()
    },

    'sm-projects/upsert': (payload) => {
      const input = parse(smProjectUpsertSchema, payload, 'sm-projects/upsert')
      return requireSessionsMgmt(deps).upsertProject({
        ...(input.projectId === undefined ? {} : { id: input.projectId }),
        name: input.name,
      })
    },

    'sm-projects/delete': (payload) => {
      const input = parse(smProjectDeleteSchema, payload, 'sm-projects/delete')
      return { deleted: requireSessionsMgmt(deps).deleteProject(input.projectId) }
    },

    'session-project/set': (payload) => {
      const input = parse(sessionProjectSetSchema, payload, 'session-project/set')
      return requireSessionsMgmt(deps).setProject(input.nativeSessionId, input.projectId)
    },

    'sessions-managed/list': async (payload, signal) => {
      parse(emptySchema, payload ?? {}, 'sessions-managed/list')
      return { sessions: await requireSessionsMgmt(deps).listManaged({ signal }) }
    },

    'clock-reset/record': (payload) => {
      const input = parse(clockResetRecordSchema, payload, 'clock-reset/record')
      return requireSessionsMgmt(deps).recordClockReset(input.nativeSessionId, input.kind)
    },

    'scenarios/delete': (payload) => {
      const input = parse(scenarioDeleteSchema, payload, 'scenarios/delete')
      return { deleted: deps.scenarios.deleteScenario(input.scenarioId) }
    },

    'resources/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'resources/list')
      return deps.scenarios.listResources()
    },

    'resources/register': (payload) => {
      const input = parse(resourceRegisterSchema, payload, 'resources/register')
      return deps.scenarios.registerResource({
        ...(input.resourceId === undefined ? {} : { id: input.resourceId }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
      })
    },

    'audit/list': (payload) => {
      const input = parse(auditListSchema, payload ?? {}, 'audit/list')
      return deps.store.listAudit({
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.action === undefined ? {} : { action: input.action }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
    },

    'todo/list': (payload) => {
      const input = parse(todoListSchema, payload ?? {}, 'todo/list')
      return deps.todo.list({
        ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.scenarioIds === undefined ? {} : { scenarioIds: input.scenarioIds }),
        ...(input.flowState === undefined ? {} : { flowState: input.flowState }),
      })
    },

    'todo/get': (payload) => {
      const input = parse(todoGetSchema, payload, 'todo/get')
      return deps.todo.get(input.todoId) ?? null
    },

    'todo/propose': (payload) => {
      const input = parse(todoProposeSchema, payload, 'todo/propose')
      return deps.todo.propose({
        subject: input.subject,
        ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
        ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
        ...(input.scenarioId === undefined ? {} : { scenarioId: input.scenarioId }),
        ...(input.flowRef === undefined ? {} : { flowRef: input.flowRef }),
        title: input.title,
        body: input.body,
        dedupKey: input.dedupKey,
        ...(input.proposedAt === undefined ? {} : { proposedAt: input.proposedAt }),
      })
    },

    'todo/decide': (payload) => {
      const input = parse(todoDecideSchema, payload, 'todo/decide')
      return deps.todo.decide(
        input.todoId,
        input.action,
        principal,
        ...(input.promptSupplement === undefined ? [] : [input.promptSupplement]),
      )
    },

    'todo/dispatch': (payload) => {
      const input = parse(todoDispatchSchema, payload, 'todo/dispatch')
      const definition =
        input.version === undefined
          ? deps.agents.getDefinition(input.agentDefId)
          : deps.agents.getDefinition(input.agentDefId, input.version)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition does not exist', {
          agentDefId: input.agentDefId,
          ...(input.version === undefined ? {} : { version: input.version }),
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.todo.dispatchTodo(
        input.todoId,
        {
          agentDefId: input.agentDefId,
          version: definition.version,
          deviceId: input.deviceId,
          runtime: definition.runtime,
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        },
        principal,
      )
    },

    'flow/definitions/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'flow/definitions/list')
      return deps.flow.listDefinitions()
    },

    'flow/definitions/get': (payload) => {
      const input = parse(flowDefinitionGetSchema, payload, 'flow/definitions/get')
      return deps.flow.getDefinition(input.definitionId, input.version) ?? null
    },

    'flow/definitions/versions': (payload) => {
      const input = parse(flowDefinitionVersionsSchema, payload, 'flow/definitions/versions')
      return deps.flow.listDefinitionVersions(input.definitionId)
    },

    'flow/definitions/publish': (payload) => {
      const input = parse(flowDefinitionPublishSchema, payload, 'flow/definitions/publish')
      return deps.flow.publishDefinition({
        ...(input.definitionId === undefined ? {} : { id: input.definitionId }),
        name: input.name,
        kind: input.kind,
        ...(input.version === undefined ? {} : { version: input.version }),
        stepDefs: input.stepDefs,
        ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
        ...(input.scenarioIds === undefined ? {} : { scenarioIds: input.scenarioIds }),
      })
    },

    'flow/definitions/delete': (payload) => {
      const input = parse(flowDefinitionDeleteSchema, payload, 'flow/definitions/delete')
      return { deleted: deps.flow.deleteDefinition(input.definitionId, input.version) }
    },

    'flow/start': (payload) => {
      const input = parse(flowStartSchema, payload, 'flow/start')
      return deps.flow.start(input.definitionId, input.version, input.inputs ?? {})
    },

    'flow/runs/get': (payload) => {
      const input = parse(flowRunGetSchema, payload, 'flow/runs/get')
      return deps.flow.getRun(input.runId) ?? null
    },

    'flow/runs/list': (payload) => {
      const input = parse(flowRunListSchema, payload ?? {}, 'flow/runs/list')
      return deps.flow.listRuns({
        ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
    },

    'flow/triggers/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'flow/triggers/list')
      return deps.flow.listTriggers()
    },

    'flow/trigger/fire': (payload) => {
      const input = parse(flowTriggerFireSchema, payload, 'flow/trigger/fire')
      return deps.flow.fireTrigger(input.triggerId)
    },

    'review/configure': (payload) => {
      const input = parse(reviewConfigureSchema, payload, 'review/configure')
      return requireReview(deps).configure({
        ...(input.reviewId === undefined ? {} : { flowId: input.reviewId }),
        ...(input.name === undefined ? {} : { name: input.name }),
        config: input.config,
      })
    },

    'review/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'review/list')
      return requireReview(deps).list()
    },

    'review/results': (payload) => {
      const input = parse(reviewResultsSchema, payload ?? {}, 'review/results')
      return requireReview(deps).listResults(
        input.definitionId === undefined && input.limit === undefined
          ? {}
          : {
              ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/facts/list': (payload) => {
      const input = parse(memoryFactListSchema, payload ?? {}, 'memory/facts/list')
      return requireMemory(deps).listFacts(
        input.scope === undefined &&
          input.kind === undefined &&
          input.status === undefined &&
          input.limit === undefined
          ? {}
          : {
              ...(input.scope === undefined ? {} : { scope: input.scope }),
              ...(input.kind === undefined ? {} : { kind: input.kind }),
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/facts/get': (payload) => {
      const input = parse(memoryFactGetSchema, payload, 'memory/facts/get')
      const fact = requireMemory(deps).getFact(input.factId)
      if (fact === undefined) {
        throw new ApiError('not_found', 'memory fact does not exist', { factId: input.factId })
      }
      return fact
    },

    'memory/facts/confirm': (payload) => {
      const input = parse(memoryCandidateDecideSchema, payload, 'memory/facts/confirm')
      return requireMemory(deps).confirmCandidate(input.candidateId, 'web_user')
    },

    'memory/facts/reject': (payload) => {
      const input = parse(memoryCandidateDecideSchema, payload, 'memory/facts/reject')
      return requireMemory(deps).rejectCandidate(input.candidateId, 'web_user')
    },

    'memory/facts/supersede': (payload) => {
      const input = parse(memorySupersedeSchema, payload, 'memory/facts/supersede')
      return requireMemory(deps).supersedeFact(input.factId, { content: input.content })
    },

    'memory/index/rebuild': (payload) => {
      parse(emptySchema, payload ?? {}, 'memory/index/rebuild')
      return requireMemory(deps).rebuildIndex()
    },

    'memory/queue/list': (payload) => {
      const input = parse(memoryQueueListSchema, payload ?? {}, 'memory/queue/list')
      return requireMemory(deps).listCandidates(
        input.status === undefined &&
          input.conversationId === undefined &&
          input.limit === undefined
          ? {}
          : {
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.conversationId === undefined
                ? {}
                : { conversationId: input.conversationId }),
              ...(input.limit === undefined ? {} : { limit: input.limit }),
            },
      )
    },

    'memory/extract': (payload) => {
      const input = parse(memoryExtractSchema, payload, 'memory/extract')
      return requireMemory(deps).extractFromArchive({
        conversationId: input.conversationId,
        ...(input.fromSeq === undefined ? {} : { fromSeq: input.fromSeq }),
        ...(input.toSeq === undefined ? {} : { toSeq: input.toSeq }),
        ...(input.scope === undefined ? {} : { scope: input.scope }),
        ...(input.scopeId === undefined ? {} : { scopeId: input.scopeId }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
      })
    },

    'memory/watermarks': (payload) => {
      parse(emptySchema, payload ?? {}, 'memory/watermarks')
      return requireMemory(deps).listWatermarks()
    },

    'tty/sessions': (payload) => {
      const input = parse(ttySessionsSchema, payload ?? {}, 'tty/sessions')
      return requireTty(deps).sessions(input, principal)
    },

    'tty/attach': (payload) => {
      const input = parse(ttyAttachSchema, payload, 'tty/attach')
      if ('agentSessionId' in input) {
        return requireTty(deps).attachV2(input, principal)
      }
      return requireTty(deps).attach(input, principal)
    },

    'tty/control': (payload) => {
      const input = parse(ttyControlSchema, payload, 'tty/control')
      return requireTty(deps).control(input, principal)
    },

    'tty/detach': (payload) => {
      const input = parse(ttyDetachSchema, payload, 'tty/detach')
      return requireTty(deps).detach(input, principal)
    },

    'tty/input': (payload) => {
      const input = parse(ttyInputSchema, payload, 'tty/input')
      return requireTty(deps).input(input, principal)
    },

    'tty/terminate': (payload) => {
      const input = parse(ttyTerminateSchema, payload, 'tty/terminate')
      return requireTty(deps).terminate(input, principal)
    },

    'tty/stream': (payload) => {
      const input = parse(ttyStreamSchema, payload, 'tty/stream')
      return requireTty(deps).stream(input, principal)
    },

    'vault/unlock': (payload) => {
      const input = parse(vaultUnlockInputSchema, payload, 'vault/unlock')
      const resume = deps.vault.unlock(input.passphrase)
      return { unlocked: true, ...resume }
    },

    'vault/lock': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/lock')
      deps.vault.lock()
      return { unlocked: false }
    },

    'vault/status': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/status')
      return deps.vault.status()
    },

    'vault/put': (payload) => {
      const input = parse(vaultPutInputSchema, payload, 'vault/put')
      return deps.vault.put(principal, input)
    },

    'vault/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/list')
      return { credentials: deps.vault.list(principal) }
    },

    'vault/grants': (payload) => {
      parse(emptySchema, payload ?? {}, 'vault/grants')
      return { grants: deps.vault.listGrants(principal) }
    },

    'vault/issue': (payload) => {
      const input = parse(vaultIssueInputSchema, payload, 'vault/issue')
      return deps.vault.issue(principal, input)
    },

    'vault/revoke': (payload) => {
      const input = parse(vaultRevokeInputSchema, payload, 'vault/revoke')
      return deps.vault.revoke(principal, input.grantId, input.reason)
    },

    'vault/proxy': async (payload) => {
      const input = parse(vaultProxyInputSchema, payload, 'vault/proxy')
      return deps.vault.useProxy(principal, input)
    },

    'transcript/read': async (payload, signal) => {
      const input = parse(transcriptReadSchema, payload, 'transcript/read')
      const conversation = deps.agents.getConversation(input.conversationId)
      if (conversation === undefined) {
        throw new ApiError('not_found', 'conversation does not exist', {
          conversationId: input.conversationId,
        })
      }
      const activeIndex = conversation.activeSessionIndex
      const ref = activeIndex === undefined ? undefined : conversation.sessionRefs[activeIndex]
      if (ref === undefined) {
        throw new ApiError('no_active_session', 'conversation has no active native session', {
          conversationId: input.conversationId,
        })
      }

      let fromSeq = 0
      if (input.cursor !== undefined) {
        const cursor = decodeCursor(input.cursor)
        if (
          cursor.conversationId !== input.conversationId ||
          cursor.nativeSessionId !== ref.nativeSessionId
        ) {
          throw new ApiError('invalid_cursor', 'cursor belongs to another session')
        }
        fromSeq = cursor.nextSeq
      }

      const page = await deps.dshkit.readTranscript({
        sessionId: ref.nativeSessionId,
        fromSeq,
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        signal,
      })
      const nextCursor = page.hasMore
        ? encodeCursor({
            v: 1,
            conversationId: input.conversationId,
            nativeSessionId: ref.nativeSessionId,
            nextSeq: page.nextSeq,
          })
        : undefined
      return {
        sessionId: page.sessionId,
        fromSeq: page.fromSeq,
        nextSeq: page.nextSeq,
        hasMore: page.hasMore,
        events: page.events.map((event) => ({
          streamId: `session:${ref.nativeSessionId}`,
          epoch: activeIndex ?? 0,
          seq: event.seq,
          type: event.type,
          occurredAt: new Date(event.time).toISOString(),
          data: event.data,
        })),
        ...(nextCursor === undefined ? {} : { nextCursor }),
      }
    },
  }

  return async (endpoint, payload, signal, _peer, context = {}) => {
    const handler = endpoints[endpoint]
    if (handler === undefined) {
      return {
        ok: false,
        error: {
          code: 'unknown_endpoint',
          message: `unknown starhive endpoint: ${endpoint}`,
          details: { endpoint },
        },
      }
    }
    try {
      return { ok: true, value: await handler(payload, signal, context) }
    } catch (error) {
      return { ok: false, error: failureFrom(error) }
    }
  }
}
