/**
 * `TodoService` — proposals, the human decision state machine, and explicit
 * dispatch to Tasks (docs/21 §1.1, §3; INV-2).
 *
 * Decision discipline: `decide()` reads the row, checks the contracts guard
 * (`canTransitionTodo`) and writes with an optimistic `WHERE status = <from>`
 * inside one `store.withTx()`, so a stale caller cannot skip terminal states.
 *
 * Dispatch discipline (INV-2): a Todo may spawn **many** Tasks. `dispatchTodo()`
 * delegates execution to `tasks.submit(entry='direct')` and then appends the
 * Task id to `dispatched_task_ids_json` in a separate transaction (the store
 * rejects nested transactions). There is no reverse Task→Todo field, so
 * `dismiss`/`reject` only change the Todo row and can never cancel a Task.
 *
 * @module @starhive/control/todo/service
 */
import { createHash } from 'node:crypto'
import {
  TODO_ACTION_TARGETS,
  canTransitionTodo,
  isTodoSubjectKind,
  newMessageId,
  newTodoId,
  requestKeySchema,
  scenarioIdSchema,
  taskIdSchema,
  todoDecisionActionSchema,
  todoDtoSchema,
  todoProposalDtoSchema,
  todoStatusSchema,
  type AgentId,
  type DeviceId,
  type Principal,
  type TaskId,
  type TaskRuntime,
  type TodoDecisionAction,
  type TodoDto,
  type TodoProposalDto,
  type TodoStatus,
  type TodoSubjectKind,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import type { TaskService, TaskView } from '../tasks/index.js'
import { TodoError } from './errors.js'
import {
  TODO_MIGRATIONS,
  TODO_REPOSITORY,
  TODO_STATEMENTS,
} from './repository.js'
import { ROADMAP_SEEDS, type RoadmapSeedInput } from './seed.js'

type TodoRepository = RepositoryHandle<typeof TODO_STATEMENTS>

/** Narrow tasks port; tests pass a spy, production passes TaskService. */
export type TodoTaskDispatcher = Pick<TaskService, 'submit'>

export interface TodoServiceOptions {
  readonly store: StoreService
  /** Tasks domain port. Optional so M1 proposal-only tests need no wiring. */
  readonly tasks?: TodoTaskDispatcher
  /** Milliseconds clock; injectable for deterministic rows/tests. */
  readonly now?: () => number
}

export interface ProposeTodoInput {
  readonly subject: string
  /** Display bucket; inferred from a known `<kind>:` subject prefix otherwise. */
  readonly subjectKind?: TodoSubjectKind
  readonly subjectId?: string
  readonly title: string
  readonly body: string
  /** Caller-owned dedupe key (e.g. `review:<runId>:<findingId>`). */
  readonly dedupKey: string
  /** Real Scenario association (v3 roadmap grouping). */
  readonly scenarioId?: string
  /** Flow reference; omitted while no real Flow association exists. */
  readonly flowRef?: string
  /** Read-only delivery fact; delivered rows never enter the decision flow. */
  readonly delivered?: boolean
  /** Seed-only initial state; normal proposals always start `proposed`. */
  readonly initialStatus?: TodoStatus
  /** Proposal timestamp; defaults to the service clock. */
  readonly proposedAt?: string
}

/**
 * Kept as the minimal M1 proposal surface: the returned object is a full
 * {@link TodoDto} at runtime, but the legacy type stays assignable for callers
 * (mainagent tool, M1 web view) that only read proposal fields.
 */
export interface ProposeTodoResult {
  readonly todo: TodoProposalDto
  readonly created: boolean
}

export interface TodoListFilter {
  readonly subjectKind?: TodoSubjectKind
  readonly status?: TodoStatus
  /** Match any of these Scenario ids (same-dimension OR); empty = no limit. */
  readonly scenarioIds?: readonly string[]
  /** Flow association state; omitted = either. */
  readonly flowState?: 'linked' | 'unlinked'
}

/** Outcome of the idempotent roadmap seed. */
export interface TodoSeedResult {
  readonly created: number
  readonly existing: number
  readonly total: number
}

/**
 * Observation hook for domains that wait on a human decision (docs/21 §3
 * flow `human_approval`). Invoked after the decision transaction commits, so a
 * listener may open its own transaction (e.g. advancing a FlowRun).
 */
export type TodoDecisionListener = (
  todo: TodoDto,
  action: TodoDecisionAction,
) => void

/**
 * Dispatch input. `version`/`runtime` come from the resolved AgentDefinition:
 * the todo domain deliberately does not depend on the agents domain (docs/21
 * §1.1 whitelist), so the API adapter resolves the definition and passes the
 * frozen execution facts here.
 */
export interface DispatchTodoInput {
  readonly agentDefId: AgentId
  readonly version: string
  readonly deviceId: DeviceId
  readonly runtime?: TaskRuntime
  /** Explicit dispatch prompt; falls back to promptSupplement, then body. */
  readonly prompt?: string
}

export interface TodoDispatchResult {
  readonly todo: TodoDto
  readonly task: TaskView
  readonly taskCreated: boolean
}

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new TodoError('invalid_proposal', `todo row has a non-string "${key}"`)
  }
  return value
}

function nullableStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

/** Human-readable principal label used for `decidedBy` and dispatch scope. */
export function principalLabel(principal: Principal): string {
  switch (principal.kind) {
    case 'web_user':
      return `web_user:${principal.userId}`
    case 'mainagent_session':
      return `mainagent_session:${principal.conversationId}`
    case 'agent':
      return `agent:${principal.agentId}`
    case 'flow_run':
      return `flow_run:${principal.flowRunId}`
  }
}

function inferSubjectKind(subject: string): TodoSubjectKind {
  const colon = subject.indexOf(':')
  const prefix = colon > 0 ? subject.slice(0, colon) : undefined
  return isTodoSubjectKind(prefix) ? prefix : 'system'
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export class TodoService {
  readonly store: StoreService

  readonly #repo: TodoRepository
  readonly #tasks: TodoTaskDispatcher | undefined
  readonly #now: () => number
  readonly #decisionListeners = new Set<TodoDecisionListener>()

  constructor(options: TodoServiceOptions) {
    this.store = options.store
    this.#tasks = options.tasks
    this.#now = options.now ?? Date.now
    this.#repo = options.store.registerRepository(TODO_REPOSITORY, {
      migrations: TODO_MIGRATIONS,
      statements: TODO_STATEMENTS,
    })
  }

  /** Persist one proposal, idempotently by `dedupKey`. */
  propose(input: ProposeTodoInput): ProposeTodoResult {
    const proposedAt = input.proposedAt ?? this.#at()
    const subjectKind =
      input.subjectKind ?? inferSubjectKind(input.subject)
    const dto = todoProposalDtoSchema.safeParse({
      id: newTodoId(),
      subject: input.subject,
      title: input.title,
      body: input.body,
      dedupKey: input.dedupKey,
      proposedAt,
    })
    if (!dto.success) {
      const message = dto.error.issues
        .map((issue) => `${issue.path.join('.') || '<todo>'}: ${issue.message}`)
        .join('; ')
      throw new TodoError('invalid_proposal', `invalid todo proposal: ${message}`, {
        issues: dto.error.issues,
      })
    }
    const scenarioId = this.#scenarioRef(input.scenarioId)
    const flowRef = this.#flowRef(input.flowRef)
    const status = input.initialStatus ?? 'proposed'
    if (!todoStatusSchema.safeParse(status).success) {
      throw new TodoError('invalid_proposal', `unknown initial todo status: ${String(status)}`)
    }

    const createdAt = this.#at()
    return this.store.withTx(() => {
      const existing = this.#repo.get('get_by_dedup_key', dto.data.dedupKey)
      if (existing !== undefined) {
        return { todo: this.#view(existing), created: false }
      }

      this.#repo.run(
        'insert_todo',
        dto.data.id,
        dto.data.subject,
        subjectKind,
        input.subjectId ?? null,
        dto.data.title,
        dto.data.body,
        dto.data.dedupKey,
        dto.data.proposedAt,
        status,
        null,
        null,
        null,
        '[]',
        scenarioId ?? null,
        flowRef ?? null,
        input.delivered === true ? 1 : 0,
        createdAt,
      )
      this.store.audit('control:todo', 'todo.propose', `todo:${dto.data.id}`, {
        subject: dto.data.subject,
        subjectKind,
        dedupKey: dto.data.dedupKey,
        proposedAt: dto.data.proposedAt,
        ...(scenarioId === undefined ? {} : { scenarioId }),
        ...(flowRef === undefined ? {} : { flowRef }),
        ...(input.delivered === true ? { delivered: true } : {}),
      })
      return { todo: this.#view(this.#repo.get('get_todo', dto.data.id) as Row), created: true }
    })
  }

  /**
   * Idempotently seed the v3 roadmap rows (DESIGN.md §4.2).
   *
   * `dedupKey` is the gate, so re-applying the plugin or an existing database
   * keeps the original rows and any human decisions already made on them.
   * Delivered rows are persisted with `delivered=1` and never enter the
   * decision state machine.
   */
  seedRoadmap(inputs: readonly RoadmapSeedInput[] = ROADMAP_SEEDS): TodoSeedResult {
    if (inputs.length === 0) return { created: 0, existing: 0, total: 0 }
    return this.store.withTx(() => {
      let created = 0
      let existing = 0
      const createdAt = this.#at()
      for (const input of inputs) {
        if (this.#repo.get('get_by_dedup_key', input.dedupKey) !== undefined) {
          existing += 1
          continue
        }
        const scenarioId = this.#scenarioRef(input.scenarioId)
        const flowRef = this.#flowRef(input.flowRef)
        const id = newTodoId()
        this.#repo.run(
          'insert_todo',
          id,
          input.subject,
          'roadmap',
          null,
          input.title,
          input.body,
          input.dedupKey,
          input.proposedAt,
          input.status,
          null,
          null,
          null,
          '[]',
          scenarioId ?? null,
          flowRef ?? null,
          input.delivered === true ? 1 : 0,
          createdAt,
        )
        this.store.audit('control:todo', 'todo.seed', `todo:${id}`, {
          dedupKey: input.dedupKey,
          status: input.status,
          ...(scenarioId === undefined ? {} : { scenarioId }),
          ...(input.delivered === true ? { delivered: true } : {}),
        })
        created += 1
      }
      return { created, existing, total: inputs.length }
    })
  }

  /**
   * Apply one human decision. The action→status mapping is 1:1; legality
   * (including terminal irreversibility and the deferred restart) is owned by
   * `canTransitionTodo()` in contracts.
   */
  decide(
    todoId: string,
    action: TodoDecisionAction,
    principal: Principal,
    promptSupplement?: string,
  ): TodoDto {
    if (!todoDecisionActionSchema.safeParse(action).success) {
      throw new TodoError('invalid_decision', `unknown todo decision action: ${String(action)}`)
    }
    if (promptSupplement !== undefined && promptSupplement.length === 0) {
      throw new TodoError('invalid_decision', 'promptSupplement must not be empty')
    }

    const decided = this.store.withTx(() => {
      const row = this.#repo.get('get_todo', todoId)
      if (row === undefined) {
        throw new TodoError('todo_not_found', 'Todo does not exist', { todoId })
      }
      const current = this.#view(row)
      const to = TODO_ACTION_TARGETS[action]
      if (!canTransitionTodo(current.status, to, action)) {
        throw new TodoError(
          'illegal_transition',
          `illegal todo transition ${current.status} → ${to} (${action})`,
          { todoId, from: current.status, to, action },
        )
      }

      const decidedAt = this.#at()
      const decidedBy = principalLabel(principal)
      const supplement = promptSupplement ?? current.promptSupplement ?? null
      const result = this.#repo.run(
        'decide_todo',
        to,
        decidedAt,
        decidedBy,
        supplement,
        todoId,
        current.status,
      )
      if (Number(result.changes) !== 1) {
        throw new TodoError(
          'illegal_transition',
          'todo changed while deciding; re-read before retrying',
          { todoId, from: current.status, to, action },
        )
      }

      this.store.audit('control:todo', 'todo.decide', `todo:${todoId}`, {
        action,
        from: current.status,
        to,
        decidedBy,
        ...(supplement === null ? {} : { promptSupplement: supplement }),
      })
      return this.#view(this.#repo.get('get_todo', todoId) as Row)
    })

    for (const listener of [...this.#decisionListeners]) {
      try {
        listener(decided, action)
      } catch {
        // The decision is already committed; an observer failure must not
        // turn a successful human decision into an error for the caller.
      }
    }
    return decided
  }

  /**
   * Observe committed decisions (docs/21 §3 human_approval orchestration).
   * Returns an idempotent unsubscribe function.
   */
  onDecision(listener: TodoDecisionListener): () => void {
    this.#decisionListeners.add(listener)
    return () => {
      this.#decisionListeners.delete(listener)
    }
  }

  /**
   * Dispatch an accepted Todo to a Task and link the Task id back.
   *
   * One Todo → many Tasks (INV-2): every call uses a fresh RequestKey, so
   * re-dispatching with a new prompt/agent creates a new Task rather than
   * replaying the previous acceptance.
   */
  dispatchTodo(
    todoId: string,
    input: DispatchTodoInput,
    principal: Principal,
  ): TodoDispatchResult {
    const row = this.#repo.get('get_todo', todoId)
    if (row === undefined) {
      throw new TodoError('todo_not_found', 'Todo does not exist', { todoId })
    }
    const current = this.#view(row)
    if (current.status !== 'accepted') {
      throw new TodoError(
        'todo_not_accepted',
        'only an accepted Todo can be dispatched',
        { todoId, status: current.status },
      )
    }
    if (this.#tasks === undefined) {
      throw new TodoError('tasks_unavailable', 'todo dispatch requires the tasks service', {
        todoId,
      })
    }

    const runtime = input.runtime ?? 'dsh'
    const prompt = input.prompt ?? current.promptSupplement ?? current.body
    const callerScope = principalLabel(principal)
    const requestKey = requestKeySchema.parse({
      key: `todo:${todoId}:${newMessageId()}`,
      requestHash: sha256(
        JSON.stringify({
          todoId,
          agentDefId: input.agentDefId,
          version: input.version,
          deviceId: input.deviceId,
          runtime,
          prompt,
        }),
      ),
      callerScope,
    })

    const submitted = this.#tasks.submit({
      entry: 'direct',
      principal,
      kind: 'job',
      runtime,
      dispatchTarget: {
        agentDefId: input.agentDefId,
        version: input.version,
        deviceId: input.deviceId,
      },
      prompt,
      requestKey,
    })

    return this.store.withTx(() => {
      const latest = this.#repo.get('get_todo', todoId)
      if (latest === undefined) {
        throw new TodoError('todo_not_found', 'Todo disappeared after dispatch', { todoId })
      }
      const view = this.#view(latest)
      if (view.status !== 'accepted') {
        throw new TodoError(
          'dispatch_conflict',
          'Todo left the accepted state while dispatching',
          { todoId, status: view.status },
        )
      }
      const taskId = submitted.task.task.taskId
      const ids: TaskId[] = view.dispatchedTaskIds.includes(taskId)
        ? view.dispatchedTaskIds
        : [...view.dispatchedTaskIds, taskId]
      this.#repo.run('set_dispatched_tasks', JSON.stringify(ids), todoId)
      this.store.audit('control:todo', 'todo.dispatch', `todo:${todoId}`, {
        taskId,
        agentDefId: input.agentDefId,
        deviceId: input.deviceId,
        taskCreated: submitted.created,
      })
      return {
        todo: this.#view(this.#repo.get('get_todo', todoId) as Row),
        task: submitted.task,
        taskCreated: submitted.created,
      }
    })
  }

  /** All todos (newest proposal first), optionally filtered by the v3 dimensions. */
  list(filter: TodoListFilter = {}): TodoDto[] {
    const scenarioIds =
      filter.scenarioIds === undefined || filter.scenarioIds.length === 0
        ? undefined
        : new Set(filter.scenarioIds)
    return this.#repo
      .all('list_todos')
      .map((row) => this.#view(row))
      .filter(
        (todo) =>
          (filter.subjectKind === undefined || todo.subjectKind === filter.subjectKind) &&
          (filter.status === undefined || todo.status === filter.status) &&
          (scenarioIds === undefined ||
            (todo.scenarioId !== undefined && scenarioIds.has(todo.scenarioId))) &&
          (filter.flowState === undefined ||
            (filter.flowState === 'linked'
              ? todo.flowRef !== undefined
              : todo.flowRef === undefined)),
      )
  }

  get(todoId: string): TodoDto | undefined {
    const row = this.#repo.get('get_todo', todoId)
    return row === undefined ? undefined : this.#view(row)
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }

  /** Validate an optional Scenario reference (`scn_*`); storage stays a plain id. */
  #scenarioRef(value: string | undefined): string | undefined {
    if (value === undefined) return undefined
    const parsed = scenarioIdSchema.safeParse(value)
    if (!parsed.success) {
      throw new TodoError('invalid_proposal', 'scenarioId must be a scn_* identifier', {
        scenarioId: value,
      })
    }
    return parsed.data
  }

  /** Validate an optional Flow reference; empty strings are rejected. */
  #flowRef(value: string | undefined): string | undefined {
    if (value === undefined) return undefined
    if (value.length === 0) {
      throw new TodoError('invalid_proposal', 'flowRef must not be empty')
    }
    return value
  }

  #view(row: Row): TodoDto {
    let dispatched: unknown
    try {
      dispatched = JSON.parse(str(row, 'dispatched_task_ids_json'))
    } catch {
      throw new TodoError('invalid_proposal', 'stored dispatchedTaskIds is not valid JSON')
    }
    if (!Array.isArray(dispatched)) {
      throw new TodoError('invalid_proposal', 'stored dispatchedTaskIds is not an array')
    }
    const subjectId = nullableStr(row, 'subject_id')
    const scenarioId = nullableStr(row, 'scenario_id')
    const flowRef = nullableStr(row, 'flow_ref')
    const decidedAt = nullableStr(row, 'decided_at')
    const decidedBy = nullableStr(row, 'decided_by')
    const promptSupplement = nullableStr(row, 'prompt_supplement')
    const deliveredRaw = row['delivered']
    const delivered = Number(deliveredRaw ?? 0) === 1
    const parsed = todoDtoSchema.safeParse({
      id: str(row, 'id'),
      subject: str(row, 'subject'),
      subjectKind: str(row, 'subject_kind'),
      ...(subjectId === undefined ? {} : { subjectId }),
      ...(scenarioId === undefined ? {} : { scenarioId }),
      ...(flowRef === undefined ? {} : { flowRef }),
      ...(delivered ? { delivered: true } : {}),
      title: str(row, 'title'),
      body: str(row, 'body'),
      dedupKey: str(row, 'dedup_key'),
      proposedAt: str(row, 'proposed_at'),
      status: str(row, 'status'),
      ...(decidedAt === undefined ? {} : { decidedAt }),
      ...(decidedBy === undefined ? {} : { decidedBy }),
      ...(promptSupplement === undefined ? {} : { promptSupplement }),
      dispatchedTaskIds: dispatched.map((taskId) => taskIdSchema.parse(taskId)),
    })
    if (!parsed.success) {
      const message = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '<todo>'}: ${issue.message}`)
        .join('; ')
      throw new TodoError('invalid_proposal', `stored todo is invalid: ${message}`, {
        issues: parsed.error.issues,
      })
    }
    return parsed.data
  }
}
