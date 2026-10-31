/**
 * Public types for the tasks domain (docs/21 §4.2, §4.3, §5).
 *
 * The acceptance contract is deliberately narrower than the wire envelope:
 * `submit()` is the single entry point for all four call paths, and the only
 * things a caller may choose are the request payload, its `requestKey`, and the
 * policy scope (peer-policy segments for `agent_message`). Causality roots are
 * derived by control, not supplied by a model.
 *
 * @module @starhive/control/tasks/types
 */
import type {
  ConversationId,
  DeviceId,
  EnvelopeOfType,
  FlowRunId,
  Principal,
  ReceiptEvidence,
  RequestKey,
  ReplyToTaskId,
  RootInteractionId,
  TaskDto,
  TaskKind,
  TaskRuntime,
  TaskStatus,
  TaskId,
  DispatchTarget,
  PeerPolicy,
  AttemptId,
  TerminalTaskStatus,
} from '@starhive/contracts'
import type { Decision } from '../core/policy/index.js'
import type { DeliveryEvent } from '../transport/index.js'

/**
 * The four accepted call paths (docs/21 §4.4).
 *
 * Policy's M1 rule table has three `task.submit` entries (`direct`, `relay`,
 * `agent_message`); `tool_dispatch` is the mainagent tool form of a relayed
 * submission and therefore authorizes as `relay` while staying distinct in the
 * stored origin/audit trail.
 */
export const TASK_ENTRIES = ['direct', 'relay', 'tool_dispatch', 'agent_message'] as const
export type TaskEntry = (typeof TASK_ENTRIES)[number]

/** The `task.submit` entry a call path authorizes as. */
export type TaskPolicyEntry = 'direct' | 'relay' | 'agent_message'

/** Narrow policy surface tasks needs (PolicyService is injected in production). */
export interface TaskPolicy {
  authorize(principal: Principal, action: string, scope: unknown): Decision
}

/** Narrow transport surface tasks needs; the gateway owns sockets and acks. */
export interface TaskTransport {
  drain(): Promise<unknown> | unknown
  /**
   * Outbound delivery observations (docs/21 §4.2). tasks matches them to the
   * Task by outbox row id and advances `delivery`.
   */
  onDelivered(listener: (event: DeliveryEvent) => void): () => void
  /**
   * Approval revision of the device's live authenticated connection. New v2
   * authoring echoes it; an offline device may return `undefined` and the
   * transport binds the live epoch at delivery.
   */
  getAdmissionRevision?(deviceId: string): number | undefined
}

/** What the resolver receives when control freezes an execution target. */
export interface TargetResolutionRequest {
  readonly taskId: TaskId
  readonly kind: TaskKind
  readonly runtime: TaskRuntime
  readonly dispatchTarget: DispatchTarget
  /** Caller-selected Conversation; the resolver binds inside it when present. */
  readonly conversationId?: ConversationId
}

/**
 * Frozen execution target (docs/21 §5: bind B's native session + generation at
 * acceptance time, then queue turns on that session).
 */
export interface ResolvedTarget {
  readonly kind: 'native_session' | 'new_session'
  readonly deviceId: DeviceId
  readonly sessionGeneration: string
  /** Required when `kind === 'native_session'`. */
  readonly nativeSessionId?: string
  /** Conversation the target belongs to (native-session binding or caller-selected). */
  readonly conversationId?: ConversationId
}

/**
 * agents-domain injection point. M1 ships a local default; when agents lands it
 * supplies the real native-session/generation binding through
 * {@link TaskService.setTargetResolver}.
 */
export type TargetResolver = (request: TargetResolutionRequest) => ResolvedTarget

/** Evidence handed to the agents-domain session linker after a started receipt. */
export interface SessionLinkInput {
  readonly taskId: TaskId
  readonly conversationId: ConversationId
  readonly nativeSessionId: string
  readonly deviceId: DeviceId
}

/**
 * agents-domain back-link port: map an executed native session onto its
 * Conversation. Implementations are idempotent per (conversation, session).
 */
export type SessionLinker = (input: SessionLinkInput) => void

/** Frozen execution snapshot: definition revision + normalized input hash. */
export interface ExecutionSnapshot {
  readonly definitionVersion: string
  readonly inputSnapshotHash: string
  readonly resolvedTarget: ResolvedTarget
  /** Effective Conversation frozen at acceptance (`input` wins over resolver). */
  readonly conversationId?: ConversationId
  readonly frozenAt: string
}

/** Provenance kept alongside the Task DTO (root/reply identifiers never merge). */
export interface TaskOrigin {
  readonly entry: TaskEntry
  readonly policyEntry: TaskPolicyEntry
  readonly rootInteractionId: RootInteractionId
  readonly replyToTaskId?: ReplyToTaskId
  /**
   * FlowRun that produced this Task (docs/21 §3). M3 records it as provenance
   * while the Task principal stays the initiating web user (policy unchanged).
   */
  readonly flowRunId?: FlowRunId
}

/** `submit()` input shared by direct/relay/tool_dispatch/agent_message. */
export interface SubmitCommand {
  readonly command: string
  readonly args?: readonly string[]
  readonly cwd?: string
}

export interface SubmitInput {
  readonly entry: TaskEntry
  readonly principal: Principal
  readonly kind: TaskKind
  readonly runtime: TaskRuntime
  readonly dispatchTarget: DispatchTarget
  readonly prompt: string
  /**
   * Conversation the execution belongs to (docs/21 §4.4 back-link). Frozen in
   * the execution snapshot; wins over the resolver's conversation binding.
   */
  readonly conversationId?: ConversationId
  /** Command execution input; present → dispatch input mode 'command' (prompt stays as the human label). */
  readonly command?: SubmitCommand
  readonly requestKey: RequestKey
  /** Optional AgentDefinition peer policy snapshot (agent_message). */
  readonly peerPolicy?: PeerPolicy
  /** Control-derived causal root; generated when absent. */
  readonly rootInteractionId?: RootInteractionId
  readonly replyToTaskId?: ReplyToTaskId
  /**
   * FlowRun provenance for flow-originated steps. The flow domain keeps the web
   * principal for authorization (policy has no flowRun rule in M3) and uses this
   * field to correlate the Task back to its StepAttempt.
   */
  readonly flowRunId?: FlowRunId
  /** Dispatch ack deadline; expiry marks the Task `stalled` (never a status). */
  readonly deadline?: string
  /** Entry-specific policy scope (agent_message peer segments). */
  readonly policyScope?: Record<string, unknown>
}

export interface SubmitResult {
  readonly created: boolean
  readonly task: TaskView
}

/** Attempt lifecycle recorded for lease/fencing accounting. */
export const TASK_ATTEMPT_STATES = ['dispatched', 'started', 'finished'] as const
export type TaskAttemptState = (typeof TASK_ATTEMPT_STATES)[number]

export interface TaskAttemptView {
  readonly attemptId: AttemptId
  readonly taskId: TaskId
  readonly token: number
  readonly state: TaskAttemptState
  readonly createdAt: string
  readonly updatedAt: string
}

/** Query shape: the wire DTO plus domain-only bookkeeping. */
export interface TaskView {
  readonly task: TaskDto
  readonly origin: TaskOrigin
  readonly executionSnapshot: ExecutionSnapshot
  readonly deadline?: string
  /** Shared-outbox row carrying the dispatch envelope (delivery correlation). */
  readonly outboxRowId?: number
  /** Current attempt and its fencing token. */
  readonly attempt: TaskAttemptView
  /** Every attempt recorded for this Task, oldest token first. */
  readonly attempts: TaskAttemptView[]
}

/** Receipt payload plus an optional fencing token for direct service callers. */
export interface ReceiptInput {
  readonly taskId: TaskId
  readonly attemptId: AttemptId
  readonly evidence: ReceiptEvidence
  /** Wire `task.receipt` has no token field; used when supplied in-process. */
  readonly token?: number
}

export type ReceiptOutcome =
  | 'applied'
  | 'late'
  | 'illegal'
  | 'stale_attempt'
  | 'stale_token'
  | 'unknown_task'

/** Receipts reject as data, never as exceptions (audit + ignore). */
export interface ReceiptResult {
  readonly applied: boolean
  readonly outcome: ReceiptOutcome
  readonly task?: TaskView
}

export interface CancelResult {
  readonly accepted: boolean
  readonly cancelRequested: boolean
  readonly status: TaskStatus
}

export interface TaskListFilter {
  readonly status?: TaskStatus
  readonly kind?: TaskKind
  readonly runtime?: TaskRuntime
  readonly delivery?: TaskDto['delivery']
  readonly stalled?: boolean
  readonly cancelRequested?: boolean
  readonly deviceId?: DeviceId
  readonly limit?: number
}

/** Inbound receipt envelope type used by the plugin bridge. */
export type ReceiptEnvelope = EnvelopeOfType<'task.receipt'>

/** Terminal statuses accepted by manual resolution. */
export type ResolveTo = TerminalTaskStatus

/**
 * Observation hook for domains that orchestrate around Task execution
 * (docs/21 §3 flow). Listeners are invoked **after** the state-changing
 * transaction commits, with the fresh view, for every applied evidence
 * transition; flow ignores non-terminal transitions itself.
 */
export type TaskTerminalListener = (task: TaskView) => void

/** Narrow port a downstream domain needs to observe terminal transitions. */
export interface TaskTerminalSource {
  onTaskTerminal(listener: TaskTerminalListener): () => void
}
