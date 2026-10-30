/**
 * Task state machine and M1 DTOs (plan §3, §4.2, §4.3, §5).
 *
 * `status` and `delivery` are two independent axes: an acked envelope only
 * proves delivery, never execution. The legal transition table is data
 * (`legalTransitions`) and `canTransition` is a pure guard over it.
 *
 * @module @starhive/contracts/task
 */
import { z } from 'zod'
import {
  agentIdSchema,
  attemptIdSchema,
  conversationIdSchema,
  deviceIdSchema,
  flowRunIdSchema,
  resourceIdSchema,
  taskIdSchema,
} from './ids.js'
import {
  requestKeySchema,
  rootInteractionIdSchema,
  replyToTaskIdSchema,
} from './identity.js'

export const TASK_STATUSES = [
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'uncertain',
] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

/** `uncertain` is deliberately not terminal: it needs a resolution event. */
export const TERMINAL_TASK_STATUSES = ['succeeded', 'failed', 'cancelled'] as const
export type TerminalTaskStatus = (typeof TERMINAL_TASK_STATUSES)[number]

export const TASK_DELIVERIES = ['pending', 'sent', 'acked'] as const
export type TaskDelivery = (typeof TASK_DELIVERIES)[number]

export const TASK_KINDS = ['job', 'message'] as const
export type TaskKind = (typeof TASK_KINDS)[number]

export const TASK_RUNTIMES = ['dsh', 'tty'] as const
export type TaskRuntime = (typeof TASK_RUNTIMES)[number]

export function isTerminalStatus(status: TaskStatus): status is TerminalTaskStatus {
  return (TERMINAL_TASK_STATUSES as readonly string[]).includes(status)
}

/**
 * Evidence required to justify a transition. Evidence shapes mirror plan §4.3:
 * receipts prove execution facts, cancellation-before-execution proves no side
 * effect happened, uncertainty comes from lease/node failures, and resolution
 * is the only way out of `uncertain`.
 */
export type TransitionEvidence =
  | { kind: 'receipt.started' }
  | { kind: 'receipt.result'; outcome: 'succeeded' | 'failed' }
  | { kind: 'receipt.stop' }
  | { kind: 'cancel.before_execution' }
  | { kind: 'uncertainty' }
  | { kind: 'resolution'; to: TerminalTaskStatus; by: 'human' | 'verification' }

export type TransitionEvidenceKind = TransitionEvidence['kind']

export interface LegalTransition {
  readonly from: TaskStatus
  readonly to: TaskStatus
  readonly evidence: TransitionEvidenceKind
  readonly description: string
}

/**
 * The transition table as data. Every allowed edge is one row; anything absent
 * is illegal. Terminal statuses appear only as `to`, which is what makes them
 * irreversible.
 */
export const legalTransitions: readonly LegalTransition[] = [
  {
    from: 'queued',
    to: 'running',
    evidence: 'receipt.started',
    description: 'started receipt after the lease was acquired',
  },
  {
    from: 'queued',
    to: 'cancelled',
    evidence: 'cancel.before_execution',
    description: 'cancellation persisted before dispatch; a late dispatch must not start',
  },
  {
    from: 'running',
    to: 'succeeded',
    evidence: 'receipt.result',
    description: 'result receipt (llm: turn end; command: supervised exit code)',
  },
  {
    from: 'running',
    to: 'failed',
    evidence: 'receipt.result',
    description: 'result receipt reporting failure',
  },
  {
    from: 'running',
    to: 'cancelled',
    evidence: 'receipt.stop',
    description: 'stop evidence (llm: turn/end aborted; command: supervised termination)',
  },
  {
    from: 'running',
    to: 'uncertain',
    evidence: 'uncertainty',
    description: 'lease lost, node crash, or unknown side effects',
  },
  {
    from: 'uncertain',
    to: 'succeeded',
    evidence: 'resolution',
    description: 'human/verification resolution only',
  },
  {
    from: 'uncertain',
    to: 'failed',
    evidence: 'resolution',
    description: 'human/verification resolution only',
  },
  {
    from: 'uncertain',
    to: 'cancelled',
    evidence: 'resolution',
    description: 'human/verification resolution only',
  },
]

/** Pure guard: is `from → to` legal *and* backed by `evidence`? */
export function canTransition(
  from: TaskStatus,
  to: TaskStatus,
  evidence: TransitionEvidence,
): boolean {
  // Terminal states are irreversible even if a row were added by mistake.
  if (isTerminalStatus(from)) return false

  const rule = legalTransitions.find((row) => row.from === from && row.to === to)
  if (rule === undefined || rule.evidence !== evidence.kind) return false

  switch (evidence.kind) {
    case 'receipt.result':
      return evidence.outcome === to
    case 'resolution':
      return (
        evidence.to === to &&
        (evidence.by === 'human' || evidence.by === 'verification')
      )
    default:
      return true
  }
}

// ---------------------------------------------------------------------------
// M1 DTOs
// ---------------------------------------------------------------------------

export const taskStatusSchema = z.enum(TASK_STATUSES)
export const taskDeliverySchema = z.enum(TASK_DELIVERIES)
export const taskKindSchema = z.enum(TASK_KINDS)
export const taskRuntimeSchema = z.enum(TASK_RUNTIMES)

/** Where a Task executes: definition revision + device. */
export const dispatchTargetSchema = z
  .object({
    agentDefId: agentIdSchema,
    version: z.string().min(1),
    deviceId: deviceIdSchema,
  })
  .strict()
export type DispatchTarget = z.infer<typeof dispatchTargetSchema>

/**
 * Upper bound for a DSH-native session id (docs/21 §4.4). The host mints these
 * ids (`session-…`); contracts deliberately does not pin the prefix so a host
 * format change cannot silently turn every main session unauthenticated.
 */
export const NATIVE_SESSION_ID_MAX_CHARS = 256

/** Native DSH session id: non-empty, bounded, no prefix coupling. */
export const nativeSessionIdSchema = z
  .string()
  .min(1)
  .max(NATIVE_SESSION_ID_MAX_CHARS)
export type NativeSessionId = z.infer<typeof nativeSessionIdSchema>

const principalBaseSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('web_user'),
      userId: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('mainagent_session'),
      /** Platform conversation id (`cnv_…`); mutually exclusive with native. */
      conversationId: conversationIdSchema.optional(),
      /** DSH native session id (`session-…`); mutually exclusive with cnv. */
      nativeSessionId: nativeSessionIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('agent'),
      agentId: agentIdSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('flow_run'),
      flowRunId: flowRunIdSchema,
      stepAttemptId: z.string().min(1).optional(),
    })
    .strict(),
])

/**
 * Execution principal (plan §3): who caused the Task. Kept as a discriminated
 * union so policy code must handle each case explicitly.
 *
 * `mainagent_session` has two mutually exclusive identity branches: a platform
 * Conversation (`conversationId`) and a DSH-native session (`nativeSessionId`,
 * docs/21 §4.4). Exactly one must be present; the cross-field check lives here
 * so every consumer gets the same guarantee.
 */
export const principalSchema = principalBaseSchema.superRefine((principal, ctx) => {
  if (principal.kind !== 'mainagent_session') return
  const hasConversation = principal.conversationId !== undefined
  const hasNative = principal.nativeSessionId !== undefined
  if (hasConversation === hasNative) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['conversationId'],
      message: hasConversation
        ? 'mainagent_session must not carry both conversationId and nativeSessionId'
        : 'mainagent_session requires conversationId or nativeSessionId',
    })
  }
})
export type Principal = z.infer<typeof principalSchema>

/**
 * Stable principal identity used by audit rows, Grant subjects and idempotency
 * caller scopes. Native main sessions use `mainagent:native:<id>` so they stay
 * distinguishable from platform conversations (`mainagent_session:<cnv_…>`).
 */
export function principalIdentity(principal: Principal): string {
  switch (principal.kind) {
    case 'web_user':
      return `web_user:${principal.userId}`
    case 'mainagent_session':
      if (principal.conversationId !== undefined) {
        return `mainagent_session:${principal.conversationId}`
      }
      return principal.nativeSessionId === undefined
        ? 'mainagent_session:unknown'
        : `mainagent:native:${principal.nativeSessionId}`
    case 'agent':
      return `agent:${principal.agentId}`
    case 'flow_run':
      return principal.stepAttemptId === undefined
        ? `flow_run:${principal.flowRunId}`
        : `flow_run:${principal.flowRunId}:${principal.stepAttemptId}`
  }
}

/** What a reply may carry back to the sender. */
export const peerReplyDataClassSchema = z.enum([
  'summary',
  'artifact_refs',
  'transcript_excerpt',
])

/**
 * Peer communication policy, four independent segments (plan §5): deliverable
 * conversations, wakeable targets, requestable actions/resources, reply data.
 */
export const peerPolicySchema = z
  .object({
    deliverableConversations: z.array(conversationIdSchema),
    wakeableTargets: z.array(agentIdSchema),
    requestableActions: z
      .object({
        actions: z.array(z.string().min(1)),
        resourceIds: z.array(resourceIdSchema),
      })
      .strict(),
    replyableData: z
      .object({
        classes: z.array(peerReplyDataClassSchema),
        maxBytes: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict()
export type PeerPolicy = z.infer<typeof peerPolicySchema>

/** Task DTO shared by control, node, and web projections. */
export const taskDtoSchema = z
  .object({
    taskId: taskIdSchema,
    kind: taskKindSchema,
    runtime: taskRuntimeSchema,
    status: taskStatusSchema,
    delivery: taskDeliverySchema,
    cancelRequested: z.boolean(),
    stalled: z.boolean(),
    attemptId: attemptIdSchema.optional(),
    requestKey: requestKeySchema,
    rootInteractionId: rootInteractionIdSchema,
    replyToTaskId: replyToTaskIdSchema.optional(),
    dispatchTarget: dispatchTargetSchema,
    principal: principalSchema,
    peerPolicy: peerPolicySchema.optional(),
    prompt: z.string().min(1).max(64 * 1024),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict()
export type TaskDto = z.infer<typeof taskDtoSchema>
