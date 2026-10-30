/**
 * Todo proposal + decision DTOs and state machine (docs/21 §3, docs/11 §4.12).
 *
 * INV-2 (Todo ≠ Task): a Todo is a human decision object, a Task is one
 * execution. Dismissing a Todo only changes the decision state; it **never**
 * cancels or otherwise touches Tasks already dispatched from it
 * (`dispatchedTaskIds`). Cancelling a running Task is the Task state machine's
 * job, a different action with a different owner.
 *
 * The decision state machine (`proposed → accepted/rejected/deferred/dismissed`,
 * plus `deferred → accepted` to restart later) is data and
 * {@link canTransitionTodo} is a pure guard over it. `propose` is part of the
 * action set so creation and re-proposal share the same guard.
 *
 * @module @starhive/contracts/todo
 */
import { z } from 'zod'
import { scenarioIdSchema, taskIdSchema, todoIdSchema } from './ids.js'

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export const TODO_STATUSES = [
  'proposed',
  'accepted',
  'rejected',
  'deferred',
  'dismissed',
] as const
export type TodoStatus = (typeof TODO_STATUSES)[number]

/**
 * Terminal decision states. `accepted` is deliberately absent: an accepted
 * Todo may already have spawned Tasks and can still be dismissed (需求#8
 * "手动取消/标记不需要"), which never touches those Tasks (INV-2). `deferred`
 * is also absent because it may be accepted later (restart).
 */
export const TERMINAL_TODO_STATUSES = ['rejected', 'dismissed'] as const
export type TerminalTodoStatus = (typeof TERMINAL_TODO_STATUSES)[number]

export const TODO_ACTIONS = ['accept', 'reject', 'defer', 'dismiss', 'propose'] as const
export type TodoAction = (typeof TODO_ACTIONS)[number]

/** What a human (or human-authorized caller) can decide; `propose` is creation. */
export const TODO_DECISION_ACTIONS = ['accept', 'reject', 'defer', 'dismiss'] as const
export type TodoDecisionAction = (typeof TODO_DECISION_ACTIONS)[number]

/**
 * Display grouping for todos (需求#6 "主体区分展示", 含 roadmap).
 *
 * `review`/`project` are kept for docs/11 §4.12 compatibility; `roadmap` is the
 * explicit project/current-roadmap bucket required by the requirement text.
 */
export const TODO_SUBJECT_KINDS = [
  'device',
  'agent',
  'scenario',
  'project',
  'roadmap',
  'review',
  'system',
] as const
export type TodoSubjectKind = (typeof TODO_SUBJECT_KINDS)[number]

export function isTodoSubjectKind(value: unknown): value is TodoSubjectKind {
  return (
    typeof value === 'string' && (TODO_SUBJECT_KINDS as readonly string[]).includes(value)
  )
}

export function isTerminalTodoStatus(status: TodoStatus): status is TerminalTodoStatus {
  return (TERMINAL_TODO_STATUSES as readonly string[]).includes(status)
}

export interface TodoTransition {
  readonly from: TodoStatus
  readonly to: TodoStatus
  readonly action: TodoAction
  readonly description: string
}

/**
 * The decision table as data. Every allowed edge is one row; anything absent is
 * illegal. Terminal decision states appear only as `to`, which is what makes
 * them irreversible; `deferred → accepted` is the one deliberate restart edge.
 */
export const todoTransitions: readonly TodoTransition[] = [
  {
    from: 'proposed',
    to: 'accepted',
    action: 'accept',
    description: 'human accepts the proposal; the Todo may now be dispatched',
  },
  {
    from: 'proposed',
    to: 'rejected',
    action: 'reject',
    description: 'human rejects the proposal (not needed)',
  },
  {
    from: 'proposed',
    to: 'deferred',
    action: 'defer',
    description: 'human postpones the decision; the Todo stays actionable',
  },
  {
    from: 'proposed',
    to: 'dismissed',
    action: 'dismiss',
    description: 'human dismisses the Todo; dispatched Tasks are untouched (INV-2)',
  },
  {
    from: 'deferred',
    to: 'accepted',
    action: 'accept',
    description: 'a deferred Todo is accepted later (restart)',
  },
  {
    from: 'accepted',
    to: 'dismissed',
    action: 'dismiss',
    description:
      'human cancels/marks an accepted Todo as not needed; dispatched Tasks are untouched (INV-2)',
  },
  {
    from: 'proposed',
    to: 'proposed',
    action: 'propose',
    description: 'idempotent (re-)proposal; dedupKey decides whether a row is created',
  },
]

/**
 * Pure guard: is `from → to` a legal Todo decision transition *for* `action`?
 *
 * Terminal states are irreversible even if a row were added by mistake.
 * The action must match the row: a caller cannot reach `accepted` with
 * `action = 'reject'`.
 */
export function canTransitionTodo(
  from: TodoStatus,
  to: TodoStatus,
  action: TodoAction,
): boolean {
  if (isTerminalTodoStatus(from)) return false
  return todoTransitions.some(
    (row) => row.from === from && row.to === to && row.action === action,
  )
}

/** Target status for one decision action (1:1 for the four decision actions). */
export const TODO_ACTION_TARGETS: Readonly<Record<TodoDecisionAction, TodoStatus>> = {
  accept: 'accepted',
  reject: 'rejected',
  defer: 'deferred',
  dismiss: 'dismissed',
}

// ---------------------------------------------------------------------------
// DTOs
// ---------------------------------------------------------------------------

export const todoStatusSchema = z.enum(TODO_STATUSES)
export const todoActionSchema = z.enum(TODO_ACTIONS)
export const todoDecisionActionSchema = z.enum(TODO_DECISION_ACTIONS)
export const todoSubjectKindSchema = z.enum(TODO_SUBJECT_KINDS)

/**
 * M1 proposal DTO. Kept as the minimal proposal surface (mainagent tool and
 * existing wire clients read it); the full decision DTO is {@link todoDtoSchema}.
 */
export const todoProposalDtoSchema = z
  .object({
    id: todoIdSchema,
    subject: z.string().min(1),
    title: z.string().min(1),
    body: z.string().min(1),
    dedupKey: z.string().min(1),
    proposedAt: z.string().datetime(),
  })
  .strict()
export type TodoProposalDto = z.infer<typeof todoProposalDtoSchema>

/**
 * Full Todo DTO (M2). `dispatchedTaskIds` is the only Todo→Task link; there is
 * no reverse field on Task, so a decision on the Todo cannot mutate a Task.
 */
export const todoDtoSchema = todoProposalDtoSchema
  .extend({
    status: todoStatusSchema.describe('Decision state; see canTransitionTodo()'),
    subjectKind: todoSubjectKindSchema.describe(
      'Display grouping: device/agent/scenario/project/roadmap/review/system',
    ),
    subjectId: z.string().min(1).optional(),
    /**
     * Real Scenario this Todo belongs to (v3 roadmap grouping). The Scenario
     * domain owns existence; this is a reference only, so the todo domain does
     * not depend on scenarios.
     */
    scenarioId: scenarioIdSchema.optional(),
    /** Optional Flow reference; omitted while no real Flow association exists. */
    flowRef: z.string().min(1).optional(),
    /**
     * Read-only delivery fact ("succeeded / 已交付"). It is deliberately not a
     * TodoStatus: delivered rows never enter the decision state machine.
     */
    delivered: z
      .boolean()
      .optional()
      .describe('Read-only delivered fact; not a TodoStatus and never decided'),
    decidedAt: z.string().datetime().optional(),
    decidedBy: z.string().min(1).optional(),
    promptSupplement: z.string().min(1).optional(),
    dispatchedTaskIds: z
      .array(taskIdSchema)
      .describe(
        'Tasks dispatched from this Todo. INV-2: dismissing the Todo never cancels them.',
      ),
  })
  .strict()
export type TodoDto = z.infer<typeof todoDtoSchema>
