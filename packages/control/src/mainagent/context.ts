/**
 * Tool-invocation context, trusted causality and idempotency helpers
 * (docs/21 §5, §6; docs/09 §6).
 *
 * The model controls tool arguments, never the causal chain. Everything here
 * therefore reads only the execution identity (`exec`) or control-owned
 * services; `args` is never consulted for `rootInteractionId`, `parentTaskId`
 * or `hop`.
 *
 * @module @starhive/control/mainagent/context
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  ID_PREFIXES,
  newRootInteractionId,
  principalIdentity,
  replyToTaskIdSchema,
  requestKeySchema,
  rootInteractionIdSchema,
  taskIdSchema,
  type Principal,
  type RequestKey,
  type ReplyToTaskId,
  type RootInteractionId,
  type TaskId,
} from '@starhive/contracts'
import type {
  AgentsPort,
  AuditPort,
  MainagentConfig,
  PolicyPort,
  ResolvedMainagentConfig,
  TasksPort,
} from './ports.js'
import { DEFAULT_MAINAGENT_CONFIG } from './ports.js'

/** Stable machine-readable failure codes surfaced as tool errors. */
export type MainagentToolErrorCode =
  | 'invalid_arguments'
  | 'invalid_context'
  | 'invalid_tool_definition'
  | 'unauthenticated'
  | 'self_dispatch'
  | 'hop_exceeded'
  | 'reply_target_mismatch'
  | 'rate_limited'
  | 'agent_not_found'
  | 'device_mismatch'
  | 'invalid_cursor'
  | 'no_active_session'
  | 'unsupported_runtime'
  | 'policy_denied'
  | 'conflict'
  | 'not_found'
  | 'invalid_state'
  | 'internal_error'

/** A structured tool error: thrown, never returned as a business result. */
export class MainagentToolError extends Error {
  readonly code: MainagentToolErrorCode | string
  readonly details: Record<string, unknown>

  constructor(code: MainagentToolErrorCode | string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'MainagentToolError'
    this.code = code
    this.details = details
  }
}

export function toolError(
  code: MainagentToolErrorCode,
  message: string,
  details: Record<string, unknown> = {},
): MainagentToolError {
  return new MainagentToolError(code, message, details)
}

/** Any thrown value carrying a stable `code` becomes a tool error. */
export function asToolError(error: unknown): MainagentToolError {
  if (error instanceof MainagentToolError) return error
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    const message = error instanceof Error ? error.message : String(error)
    if (typeof code === 'string' && code.length > 0) {
      return new MainagentToolError(code, message)
    }
  }
  return new MainagentToolError(
    'internal_error',
    error instanceof Error ? error.message : String(error),
  )
}

// ---------------------------------------------------------------------------
// Execution identity
// ---------------------------------------------------------------------------

/** Structural view of the DSH tool execution context consumed here. */
export interface ToolExecutionLike {
  readonly callId?: unknown
  readonly rootCallId?: unknown
  readonly correlationId?: unknown
  readonly turnId?: unknown
  readonly rootInteractionId?: unknown
  readonly parentTaskId?: unknown
  readonly signal?: unknown
  readonly agent?: {
    readonly id?: unknown
    readonly agentId?: unknown
    readonly deviceId?: unknown
    readonly session?: { readonly id?: unknown }
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Read the execution context without trusting any model-supplied value. */
export function readExecution(exec: unknown): ToolExecutionLike {
  const record = asRecord(exec)
  if (record === undefined) return {}
  const agent = asRecord(record.agent)
  const session = asRecord(agent?.session)
  return {
    ...(record.callId === undefined ? {} : { callId: record.callId }),
    ...(record.rootCallId === undefined ? {} : { rootCallId: record.rootCallId }),
    ...(record.correlationId === undefined ? {} : { correlationId: record.correlationId }),
    ...(record.turnId === undefined ? {} : { turnId: record.turnId }),
    ...(record.rootInteractionId === undefined
      ? {}
      : { rootInteractionId: record.rootInteractionId }),
    ...(record.parentTaskId === undefined ? {} : { parentTaskId: record.parentTaskId }),
    ...(record.signal === undefined ? {} : { signal: record.signal }),
    ...(agent === undefined
      ? {}
      : {
          agent: {
            ...(agent.id === undefined ? {} : { id: agent.id }),
            ...(agent.agentId === undefined ? {} : { agentId: agent.agentId }),
            ...(agent.deviceId === undefined ? {} : { deviceId: agent.deviceId }),
            ...(session === undefined || session.id === undefined
              ? {}
              : { session: { id: session.id } }),
          },
        }),
  }
}

/**
 * Resolve the calling principal through policy.
 *
 * A transport-authenticated agent context is preferred. Otherwise the DSH
 * session id decides the branch (docs/21 §4.4):
 *
 * - `cnv_…` is a platform Conversation: when it maps to a registered
 *   AgentDefinition, policy re-authenticates the agent (so peer policy
 *   applies); conversations without a definition use the `mainagent_session`
 *   principal's conversation branch.
 * - Anything else is a DSH-native session id and uses the `nativeSessionId`
 *   branch. The main agent does not create a platform Conversation, so no
 *   conversation lookup is attempted for it.
 */
export function resolvePrincipal(
  exec: ToolExecutionLike,
  policy: PolicyPort,
  agents?: AgentsPort,
): Principal {
  const agent = exec.agent
  const agentId = readString(agent?.agentId)
  const deviceId = readString(agent?.deviceId)
  if (agentId !== undefined && deviceId !== undefined) {
    return policy.authenticate('agent', {
      kind: 'agent',
      channel: 'transport',
      agentId,
      deviceId,
    })
  }

  const sessionId = readString(agent?.session?.id) ?? readString(agent?.id)
  if (sessionId === undefined) {
    throw toolError('unauthenticated', 'tool execution has no agent/session identity')
  }

  if (sessionId.startsWith(ID_PREFIXES.conversation)) {
    const conversation = agents?.getConversation(sessionId)
    if (
      conversation !== undefined &&
      agents?.getDefinition(conversation.agentDefId) !== undefined
    ) {
      return policy.authenticate('agent', {
        kind: 'agent',
        channel: 'transport',
        agentId: conversation.agentDefId,
        deviceId: conversation.deviceId,
      })
    }

    return policy.authenticate('mainagent_session', {
      kind: 'mainagent_session',
      sessionId,
    })
  }

  return policy.authenticate('mainagent_session', {
    kind: 'mainagent_session',
    nativeSessionId: sessionId,
  })
}

/** Principal identity used for rate-limit buckets and requestKey callerScope. */
export function principalKey(principal: Principal): string {
  return principalIdentity(principal)
}

// ---------------------------------------------------------------------------
// Request keys
// ---------------------------------------------------------------------------

/** Deterministic JSON with sorted object keys (hash stability). */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(',')}}`
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export interface IdempotencyIdentity {
  /** DSH turn id when the host exposes one. */
  readonly turnId?: string
  /** Control-owned correlation id used when there is no turn id. */
  readonly correlationId: string
  readonly source: 'turn' | 'correlation'
}

/** Derive the idempotency identity from the execution context only. */
export function deriveIdempotency(exec: ToolExecutionLike): IdempotencyIdentity {
  const turnId = readString(exec.turnId)
  const correlationId =
    readString(exec.correlationId) ??
    String(exec.rootCallId ?? exec.callId ?? randomUUID())
  return turnId === undefined
    ? { correlationId, source: 'correlation' }
    : { turnId, correlationId, source: 'turn' }
}

export interface DerivedRequestKey {
  readonly requestKey: RequestKey
  readonly idempotency: IdempotencyIdentity
}

/**
 * `turnId + toolName + payloadHash` (docs/21 §4.2). Falls back to the control
 * correlation id and reports the fallback so the model can see it.
 */
export function deriveRequestKey(
  exec: ToolExecutionLike,
  toolName: string,
  payload: unknown,
  callerScope: string,
): DerivedRequestKey {
  const idempotency = deriveIdempotency(exec)
  const payloadHash = sha256Hex(stableStringify(payload))
  const idPart = idempotency.turnId ?? idempotency.correlationId
  const key = `${idPart}:${toolName}:${payloadHash}`
  return {
    idempotency,
    requestKey: requestKeySchema.parse({
      key,
      requestHash: payloadHash,
      callerScope,
    }),
  }
}

// ---------------------------------------------------------------------------
// Trusted causal chain
// ---------------------------------------------------------------------------

export interface Causality {
  readonly rootInteractionId: RootInteractionId
  readonly parentTaskId?: TaskId
  /** Hop count including the message being submitted (first message = 1). */
  readonly hop: number
  readonly correlationId: string
  readonly replyToTaskId?: ReplyToTaskId
}

function readRoot(value: unknown): RootInteractionId | undefined {
  const parsed = rootInteractionIdSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

function readParent(value: unknown): TaskId | undefined {
  const parsed = taskIdSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/**
 * Derive the chain from control-owned context.
 *
 * `parentTaskId` is read from the execution identity (never from tool args);
 * the hop count is recomputed from the stored Task chain so a model cannot
 * reset or inflate its depth. A missing parent is a context error, not a new
 * root: only a root execution may start a chain.
 */
export function deriveCausality(exec: ToolExecutionLike, tasks: TasksPort): Causality {
  const correlationId =
    readString(exec.correlationId) ??
    String(exec.rootCallId ?? exec.callId ?? randomUUID())
  const parentTaskId = readParent(exec.parentTaskId)
  const declaredRoot = readRoot(exec.rootInteractionId)

  if (parentTaskId === undefined) {
    return {
      rootInteractionId: declaredRoot ?? newRootInteractionId(),
      hop: 1,
      correlationId,
    }
  }

  const parent = tasks.get(parentTaskId)
  if (parent === undefined) {
    throw toolError('invalid_context', 'parent task does not exist', { parentTaskId })
  }
  const rootInteractionId = declaredRoot ?? parent.origin.rootInteractionId

  const chain = tasks
    .list({ limit: 500 })
    .filter(
      (view) =>
        view.origin.rootInteractionId === rootInteractionId &&
        view.task.kind === 'message',
    )
  const hop = chain.length + 1
  const replyToTaskId = replyToTaskIdSchema.safeParse(parentTaskId)
  return {
    rootInteractionId,
    parentTaskId,
    hop,
    correlationId,
    ...(replyToTaskId.success ? { replyToTaskId: replyToTaskId.data } : {}),
  }
}

// ---------------------------------------------------------------------------
// Guards
// ---------------------------------------------------------------------------

/** Record a denied guard in the audit stream; never breaks the tool call. */
export function auditDenied(
  audit: AuditPort | undefined,
  actor: string,
  action: string,
  detail: Record<string, unknown>,
): void {
  if (audit === undefined) return
  try {
    audit.withTx(() => {
      audit.audit(actor, action, 'mainagent:tool', detail)
    })
  } catch {
    // Audit failures must not mask the structured tool error.
  }
}

/** Sliding-window rate limiter (per principal, defaults 10 / 60 s). */
export class RateLimiter {
  readonly #max: number
  readonly #windowMs: number
  readonly #now: () => number
  readonly #hits = new Map<string, number[]>()

  constructor(config: ResolvedMainagentConfig, now: () => number) {
    this.#max = config.rateLimitMax
    this.#windowMs = config.rateLimitWindowMs
    this.#now = now
  }

  /** Returns false when `key` has exhausted its budget. */
  take(key: string): boolean {
    const now = this.#now()
    const cutoff = now - this.#windowMs
    const recent = (this.#hits.get(key) ?? []).filter((at) => at > cutoff)
    if (recent.length >= this.#max) {
      this.#hits.set(key, recent)
      return false
    }
    recent.push(now)
    this.#hits.set(key, recent)
    return true
  }

  reset(): void {
    this.#hits.clear()
  }
}

/** Resolve and clamp runtime config. */
export function resolveMainagentConfig(config: MainagentConfig = {}): ResolvedMainagentConfig {
  const maxHop = config.maxHop ?? DEFAULT_MAINAGENT_CONFIG.maxHop
  const rateLimitMax = config.rateLimitMax ?? DEFAULT_MAINAGENT_CONFIG.rateLimitMax
  const rateLimitWindowMs =
    config.rateLimitWindowMs ?? DEFAULT_MAINAGENT_CONFIG.rateLimitWindowMs
  const transcriptPageSize =
    config.transcriptPageSize ?? DEFAULT_MAINAGENT_CONFIG.transcriptPageSize
  if (!Number.isInteger(maxHop) || maxHop < 1) {
    throw toolError('invalid_tool_definition', 'maxHop must be a positive integer')
  }
  if (!Number.isInteger(rateLimitMax) || rateLimitMax < 1) {
    throw toolError('invalid_tool_definition', 'rateLimitMax must be a positive integer')
  }
  if (!Number.isFinite(rateLimitWindowMs) || rateLimitWindowMs <= 0) {
    throw toolError('invalid_tool_definition', 'rateLimitWindowMs must be positive')
  }
  return {
    maxHop,
    rateLimitMax,
    rateLimitWindowMs,
    transcriptPageSize: Math.min(Math.max(transcriptPageSize, 1), 200),
  }
}
