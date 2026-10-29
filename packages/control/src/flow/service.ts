/**
 * `FlowService` — FlowDefinition versioning, Run/StepAttempt orchestration and
 * persistent triggers (docs/21 §1.1, §3, §3.11, §4.6).
 *
 * Design invariants:
 *
 * 1. **Freeze before execute.** `start(definitionId)` resolves templates and writes a
 *    snapshot (revision + resolved steps + inputs + hash) in the same
 *    transaction that creates the Run and its StepAttempt rows. Every later
 *    step, resume and restart reads the snapshot, never the current definition.
 * 2. **One status writer.** Run/Step statuses change only in the private
 *    helpers below, each inside one `store.withTx()`. Callbacks from `tasks`
 *    and `todo` arrive after their own transaction commits, so the flow
 *    transaction never nests.
 * 3. **Sequential M3 orchestration.** `llm_task`/`command` dispatch a Task and
 *    wait; `human_approval` opens a Todo and parks the Run in
 *    `waiting_approval`. A terminal Task success advances, failure/cancel fails
 *    the Run and skips remaining steps, `uncertain` marks the attempt and waits
 *    for the human resolution (the Run status is deliberately untouched).
 * 4. **Retry-safe steps.** Request keys (`flow:<run>:step:<n>`) and Todo dedupe
 *    keys are deterministic, so resume after a crash without the attempt row
 *    updating reuses the same Task/Todo instead of duplicating work.
 *
 * `flowRun` credentials are still a policy slot (docs/21 §1.1); M3 lands step
 * Tasks under the initiating web principal and records `origin.flowRunId`.
 *
 * @module @starhive/control/flow/service
 */
import { createHash } from 'node:crypto'
import {
  flowDefinitionDtoSchema,
  flowIdSchema,
  flowRunDtoSchema,
  flowRunIdSchema,
  flowTriggerRecordSchema,
  flowTriggerSchema,
  isTerminalFlowRunStatus,
  newFlowId,
  newFlowRunId,
  requestKeySchema,
  stepAttemptDtoSchema,
  type FlowDefinitionDto,
  type FlowId,
  type FlowRunDto,
  type FlowRunId,
  type FlowRunStatus,
  type FlowTriggerRecord,
  type Principal,
  type StepAttemptDto,
  type StepDef,
  type StepPrompt,
  type TaskId,
  type TodoDecisionAction,
  type TodoDto,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import type { Decision } from '../core/policy/index.js'
import type { SubmitInput, TaskView } from '../tasks/index.js'
import { FlowError } from './errors.js'
import { dueOccurrences } from './cron.js'
import {
  FLOW_MIGRATIONS,
  FLOW_REPOSITORY,
  FLOW_STATEMENTS,
} from './repository.js'
import type {
  FlowPolicyPort,
  FlowRunListFilter,
  FlowScheduleReport,
  FlowServiceOptions,
  FlowSnapshot,
  FlowStepSnapshot,
  FlowTasksPort,
  FlowTodoPort,
  PublishFlowDefinitionInput,
} from './types.js'

type FlowRepository = RepositoryHandle<typeof FLOW_STATEMENTS>

/** Fallback principal for step Tasks (M3: initiating web user). */
export const DEFAULT_FLOW_PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }

/**
 * Step `version` is optional in the DTO; without an agents-domain resolver the
 * execution layer hands this sentinel to TaskService. P1 replaces it with a
 * real AgentDefinition revision resolution.
 */
export const LATEST_AGENT_VERSION = 'latest'

export const DEFAULT_RUN_LIST_LIMIT = 100

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new FlowError('invalid_definition', `flow row has a non-string "${key}"`)
  }
  return value
}

function nullableStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' ? value : undefined
}

function num(row: Row, key: string): number {
  const value = row[key]
  if (typeof value !== 'number') {
    throw new FlowError('invalid_definition', `flow row has a non-number "${key}"`)
  }
  return value
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function parseJson(value: string, label: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    throw new FlowError('invalid_definition', `stored ${label} is not valid JSON`)
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function issueMessage(prefix: string, issues: readonly { path: (string | number)[]; message: string }[]): string {
  return `${prefix}: ${issues
    .map((issue) => `${issue.path.join('.') || '<flow>'}: ${issue.message}`)
    .join('; ')}`
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Resolve `{{name}}` placeholders from the frozen Run inputs. */
export function renderPrompt(prompt: StepPrompt, inputs: Record<string, unknown>): string {
  if (prompt.kind === 'literal') return prompt.text
  return prompt.template.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_match: string, key: string) => {
    const value = inputs[key]
    if (value === undefined) return ''
    return typeof value === 'string' ? value : JSON.stringify(value)
  })
}

function newTriggerId(): string {
  return `trg_${globalThis.crypto.randomUUID().replaceAll('-', '')}`
}

export class FlowService {
  readonly store: StoreService
  /** Kept for §1.1 parity; no M3 flow policy rule is consulted yet. */
  readonly policy: FlowPolicyPort | undefined

  readonly #tasks: FlowTasksPort
  readonly #todo: FlowTodoPort
  readonly #repo: FlowRepository
  readonly #now: () => number
  readonly #principal: Principal
  readonly #advancing = new Set<FlowRunId>()
  readonly #revisit = new Set<FlowRunId>()
  #unsubscribeTasks: (() => void) | undefined
  #unsubscribeTodo: (() => void) | undefined
  #started = false

  constructor(options: FlowServiceOptions) {
    this.store = options.store
    this.#tasks = options.tasks
    this.#todo = options.todo
    this.policy = options.policy
    this.#now = options.now ?? Date.now
    this.#principal = options.principal ?? DEFAULT_FLOW_PRINCIPAL
    this.#repo = options.store.registerRepository(FLOW_REPOSITORY, {
      migrations: FLOW_MIGRATIONS,
      statements: FLOW_STATEMENTS,
    })
  }

  /**
   * Subscribe to Task terminal evidence and Todo decisions, then run one
   * catch-up pass over persisted triggers (docs/21 §3.11). Idempotent.
   */
  open(): FlowScheduleReport {
    if (this.#started) {
      return { fired: [], skippedOccurrences: 0, triggersScanned: 0 }
    }
    this.#started = true
    this.#unsubscribeTasks = this.#tasks.onTaskTerminal((view: TaskView) => {
      this.#handleTaskTerminal(view)
    })
    this.#unsubscribeTodo = this.#todo.onDecision((todo: TodoDto, action: TodoDecisionAction) => {
      this.#handleTodoDecision(todo, action)
    })
    return this.runScheduler()
  }

  close(): void {
    this.#unsubscribeTasks?.()
    this.#unsubscribeTodo?.()
    this.#unsubscribeTasks = undefined
    this.#unsubscribeTodo = undefined
    this.#started = false
  }

  // -------------------------------------------------------------------------
  // definitions (versioned, immutable revisions)
  // -------------------------------------------------------------------------

  /**
   * Create a definition or publish a new revision of an existing id.
   *
   * An existing `(id, version)` pair is never overwritten: a caller-supplied
   * version that already exists raises `definition_version_exists`, and an
   * omitted version auto-increments `v1`, `v2`, … in publication order.
   */
  publishDefinition(input: PublishFlowDefinitionInput): FlowDefinitionDto {
    const id = input.id === undefined ? newFlowId() : flowIdSchema.parse(input.id)
    return this.store.withTx(() => {
      const versions = this.#repo.all('list_definition_versions', id)
      const version = input.version ?? this.#nextVersion(versions)
      if (this.#repo.get('get_definition', id, version) !== undefined) {
        throw new FlowError(
          'definition_version_exists',
          `FlowDefinition ${id} already has version ${version}`,
          { definitionId: id, version },
        )
      }

      const now = this.#at()
      const parsed = flowDefinitionDtoSchema.safeParse({
        id,
        name: input.name,
        kind: input.kind,
        version,
        stepDefs: [...input.stepDefs],
        ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
        scenarioIds: input.scenarioIds === undefined ? [] : [...input.scenarioIds],
        createdAt: now,
      })
      if (!parsed.success) {
        throw new FlowError(
          'invalid_definition',
          issueMessage('invalid FlowDefinition', parsed.error.issues),
          { issues: parsed.error.issues },
        )
      }
      const definition = parsed.data
      const configHash = sha256(
        JSON.stringify({
          name: definition.name,
          kind: definition.kind,
          stepDefs: definition.stepDefs,
          trigger: definition.trigger,
          scenarioIds: definition.scenarioIds,
        }),
      )
      this.#repo.run(
        'insert_definition',
        id,
        version,
        definition.name,
        definition.kind,
        JSON.stringify(definition.stepDefs),
        definition.trigger === undefined ? null : JSON.stringify(definition.trigger),
        JSON.stringify(definition.scenarioIds),
        configHash,
        now,
        now,
      )

      // One active trigger per definition id; republishing replaces the config
      // but keeps the trigger identity and last-fired baseline.
      if (definition.trigger !== undefined) {
        const existing = this.#triggerRow(id)
        this.#repo.run(
          'upsert_trigger',
          existing === undefined ? newTriggerId() : str(existing, 'id'),
          id,
          version,
          JSON.stringify(definition.trigger),
          now,
          now,
        )
      } else {
        this.#repo.run('delete_trigger_by_definition', id)
      }

      this.store.audit('control:flow', 'flow.definition.publish', `flow:${id}`, {
        version,
        kind: definition.kind,
        stepCount: definition.stepDefs.length,
        trigger: definition.trigger?.kind ?? null,
        configHash,
      })
      return this.#definitionView(this.#repo.get('get_definition', id, version) as Row)
    })
  }

  /** Latest revision by default; an explicit version reads that immutable row. */
  getDefinition(flowId: string, version?: string): FlowDefinitionDto | undefined {
    const id = flowIdSchema.safeParse(flowId)
    if (!id.success) return undefined
    const row =
      version === undefined
        ? this.#repo.get('latest_definition', id.data)
        : this.#repo.get('get_definition', id.data, version)
    return row === undefined ? undefined : this.#definitionView(row)
  }

  /** Latest revision of every definition id, in publication order. */
  listDefinitions(): FlowDefinitionDto[] {
    const latest = new Map<string, FlowDefinitionDto>()
    for (const row of this.#repo.all('list_definitions')) {
      latest.set(str(row, 'id'), this.#definitionView(row))
    }
    return [...latest.values()]
  }

  /** Every immutable revision of one id, oldest first. */
  listDefinitionVersions(flowId: string): FlowDefinitionDto[] {
    const id = flowIdSchema.safeParse(flowId)
    if (!id.success) return []
    return this.#repo
      .all('list_definition_versions', id.data)
      .map((row) => this.#definitionView(row))
  }

  /**
   * Delete one revision or (without `version`) every revision of the id.
   * Existing Runs keep their snapshots and are unaffected.
   */
  deleteDefinition(flowId: string, version?: string): boolean {
    const id = flowIdSchema.safeParse(flowId)
    if (!id.success) return false
    return this.store.withTx(() => {
      const exists =
        version === undefined
          ? this.#repo.get('latest_definition', id.data) !== undefined
          : this.#repo.get('get_definition', id.data, version) !== undefined
      if (!exists) return false

      if (version === undefined) {
        this.#repo.run('delete_definition_all', id.data)
        this.#repo.run('delete_trigger_by_definition', id.data)
      } else {
        this.#repo.run('delete_definition_version', id.data, version)
        const trigger = this.#triggerRow(id.data)
        if (trigger !== undefined && str(trigger, 'definition_version') === version) {
          this.#repo.run('delete_trigger_by_definition', id.data)
        }
      }
      this.store.audit('control:flow', 'flow.definition.delete', `flow:${id.data}`, {
        version: version ?? null,
      })
      return true
    })
  }

  #nextVersion(rows: readonly Row[]): string {
    let max = 0
    for (const row of rows) {
      const match = /^v(\d+)$/.exec(str(row, 'version'))
      if (match !== null) max = Math.max(max, Number(match[1]))
    }
    return `v${max + 1}`
  }

  #definitionView(row: Row): FlowDefinitionDto {
    const stepDefs = parseJson(str(row, 'step_defs_json'), 'stepDefs')
    const scenarioIds = parseJson(str(row, 'scenario_ids_json'), 'scenarioIds')
    const triggerJson = nullableStr(row, 'trigger_json')
    const parsed = flowDefinitionDtoSchema.safeParse({
      id: str(row, 'id'),
      name: str(row, 'name'),
      kind: str(row, 'kind'),
      version: str(row, 'version'),
      stepDefs,
      ...(triggerJson === undefined
        ? {}
        : { trigger: flowTriggerSchema.parse(JSON.parse(triggerJson)) }),
      scenarioIds,
      createdAt: str(row, 'created_at'),
    })
    if (!parsed.success) {
      throw new FlowError(
        'invalid_definition',
        issueMessage('stored FlowDefinition is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return parsed.data
  }

  // -------------------------------------------------------------------------
  // runs
  // -------------------------------------------------------------------------

  /**
   * Freeze the definition revision + resolved steps + inputs, create the Run
   * and execute the first step.
   */
  start(definitionId: string, version?: string, inputs: Record<string, unknown> = {}): FlowRunDto {
    return this.#startInternal(definitionId, version, inputs, undefined)
  }

  getRun(runId: string): FlowRunDto | undefined {
    const id = flowRunIdSchema.safeParse(runId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_run', id.data)
    return row === undefined ? undefined : this.#runView(row)
  }

  listRuns(filter: FlowRunListFilter = {}): FlowRunDto[] {
    const limit = filter.limit ?? DEFAULT_RUN_LIST_LIMIT
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new FlowError('invalid_definition', 'run list limit must be a positive integer')
    }
    return this.#repo
      .all('list_runs')
      .map((row) => this.#runView(row))
      .filter(
        (run) =>
          (filter.definitionId === undefined || run.definitionId === filter.definitionId) &&
          (filter.status === undefined || run.status === filter.status),
      )
      .slice(0, limit)
  }

  /**
   * Continue a Run from its stored snapshot (restart/recovery path).
   *
   * A step whose Task already reached a terminal/uncertain state is reconciled
   * first (the callback may have been lost while control was down); unfinished
   * pending steps then re-execute with their deterministic request keys.
   */
  resume(runId: string): FlowRunDto | undefined {
    const id = flowRunIdSchema.safeParse(runId)
    if (!id.success) return undefined
    const row = this.#repo.get('get_run', id.data)
    if (row === undefined) return undefined
    if (isTerminalFlowRunStatus(str(row, 'status') as FlowRunStatus)) {
      return this.#runView(row)
    }

    for (const attempt of this.#attemptViews(id.data)) {
      if (attempt.status !== 'running' || attempt.taskId === undefined) continue
      const view = this.#tasks.get(attempt.taskId)
      if (view === undefined) continue
      const status = view.task.status
      if (
        status === 'succeeded' ||
        status === 'failed' ||
        status === 'cancelled' ||
        status === 'uncertain'
      ) {
        this.#handleTaskTerminal(view)
      }
    }

    this.#advance(id.data)
    return this.getRun(id.data)
  }

  #startInternal(
    definitionId: string,
    version: string | undefined,
    inputs: Record<string, unknown>,
    triggerId: string | undefined,
  ): FlowRunDto {
    const definition = this.getDefinition(definitionId, version)
    if (definition === undefined) {
      throw new FlowError(
        'definition_not_found',
        'FlowDefinition revision does not exist',
        { definitionId, version: version ?? null },
      )
    }
    const frozenAt = this.#at()
    const inputRecord = { ...inputs }
    const snapshot: FlowSnapshot = {
      definitionId: definition.id,
      definitionVersion: definition.version,
      kind: definition.kind,
      name: definition.name,
      inputs: inputRecord,
      steps: definition.stepDefs.map((step, index) => this.#freezeStep(step, index, inputRecord)),
      frozenAt,
    }
    const snapshotHash = sha256(JSON.stringify(snapshot))
    const runId = newFlowRunId()

    this.store.withTx(() => {
      this.#repo.run(
        'insert_run',
        runId,
        definition.id,
        definition.version,
        JSON.stringify(snapshot),
        snapshotHash,
        'pending',
        JSON.stringify(inputRecord),
        triggerId ?? null,
        frozenAt,
        frozenAt,
      )
      for (const step of snapshot.steps) {
        this.#repo.run('insert_attempt', runId, step.stepIndex, frozenAt)
      }
      this.store.audit('control:flow', 'flow.run.start', `flowRun:${runId}`, {
        definitionId: definition.id,
        definitionVersion: definition.version,
        snapshotHash,
        triggerId: triggerId ?? null,
        stepCount: snapshot.steps.length,
      })
    })

    this.#advance(runId)
    const run = this.getRun(runId)
    if (run === undefined) {
      throw new FlowError('run_not_found', 'FlowRun vanished immediately after insert', {
        runId,
      })
    }
    return run
  }

  #freezeStep(
    step: StepDef,
    stepIndex: number,
    inputs: Record<string, unknown>,
  ): FlowStepSnapshot {
    switch (step.kind) {
      case 'llm_task':
        return {
          stepIndex,
          kind: step.kind,
          prompt: renderPrompt(step.prompt, inputs),
          agentDefId: step.agentDefId,
          ...(step.version === undefined ? {} : { version: step.version }),
          deviceId: step.deviceId,
          runtime: step.runtime,
        }
      case 'command':
        return {
          stepIndex,
          kind: step.kind,
          prompt: [step.command, ...(step.args ?? [])].join(' '),
          agentDefId: step.agentDefId,
          ...(step.version === undefined ? {} : { version: step.version }),
          deviceId: step.deviceId,
          runtime: step.runtime,
          command: {
            command: step.command,
            ...(step.args === undefined ? {} : { args: [...step.args] }),
            ...(step.cwd === undefined ? {} : { cwd: step.cwd }),
          },
        }
      case 'human_approval':
        return {
          stepIndex,
          kind: step.kind,
          prompt: step.prompt,
          ...(step.timeoutMs === undefined ? {} : { timeoutMs: step.timeoutMs }),
        }
    }
  }

  #runView(row: Row): FlowRunDto {
    const runId = flowRunIdSchema.parse(str(row, 'id'))
    const inputs = asRecord(parseJson(str(row, 'inputs_json'), 'inputs'))
    if (inputs === undefined) {
      throw new FlowError('invalid_definition', 'stored run inputs are not an object')
    }
    const triggerId = nullableStr(row, 'trigger_id')
    const finishedAt = nullableStr(row, 'finished_at')
    const error = nullableStr(row, 'error')
    const parsed = flowRunDtoSchema.safeParse({
      id: runId,
      definitionId: str(row, 'definition_id'),
      definitionVersion: str(row, 'definition_version'),
      snapshotHash: str(row, 'snapshot_hash'),
      status: str(row, 'status'),
      inputs,
      ...(triggerId === undefined ? {} : { triggerId }),
      startedAt: str(row, 'started_at'),
      updatedAt: str(row, 'updated_at'),
      ...(finishedAt === undefined ? {} : { finishedAt }),
      ...(error === undefined ? {} : { error }),
      stepAttempts: this.#attemptViews(runId),
    })
    if (!parsed.success) {
      throw new FlowError(
        'invalid_definition',
        issueMessage('stored FlowRun is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return parsed.data
  }

  #attemptViews(runId: FlowRunId): StepAttemptDto[] {
    return this.#repo.all('list_attempts', runId).map((row) => {
      const taskId = nullableStr(row, 'task_id')
      const todoId = nullableStr(row, 'todo_id')
      const startedAt = nullableStr(row, 'started_at')
      const finishedAt = nullableStr(row, 'finished_at')
      const error = nullableStr(row, 'error')
      const parsed = stepAttemptDtoSchema.safeParse({
        stepIndex: num(row, 'step_index'),
        status: str(row, 'status'),
        ...(taskId === undefined ? {} : { taskId }),
        ...(todoId === undefined ? {} : { todoId }),
        ...(startedAt === undefined ? {} : { startedAt }),
        ...(finishedAt === undefined ? {} : { finishedAt }),
        ...(error === undefined ? {} : { error }),
      })
      if (!parsed.success) {
        throw new FlowError(
          'invalid_definition',
          issueMessage('stored StepAttempt is invalid', parsed.error.issues),
          { issues: parsed.error.issues },
        )
      }
      return parsed.data
    })
  }

  #snapshot(runRow: Row): FlowSnapshot {
    const value = parseJson(str(runRow, 'snapshot_json'), 'flow snapshot')
    const record = asRecord(value)
    if (record === undefined) {
      throw new FlowError('invalid_definition', 'stored flow snapshot is not an object')
    }
    return value as FlowSnapshot
  }

  // -------------------------------------------------------------------------
  // orchestration
  // -------------------------------------------------------------------------

  /**
   * Advance one Run as far as it can go without new external evidence.
   * Re-entrant callbacks are deferred until the current pass unwinds.
   */
  #advance(runId: FlowRunId): void {
    if (this.#advancing.has(runId)) {
      this.#revisit.add(runId)
      return
    }
    this.#advancing.add(runId)
    try {
      this.#advanceOnce(runId)
    } finally {
      this.#advancing.delete(runId)
      if (this.#revisit.delete(runId)) this.#advance(runId)
    }
  }

  #advanceOnce(runId: FlowRunId): void {
    const row = this.#repo.get('get_run', runId)
    if (row === undefined) return
    const status = str(row, 'status') as FlowRunStatus
    if (isTerminalFlowRunStatus(status)) return

    const attempts = this.#attemptViews(runId)
    const current = attempts.find(
      (attempt) =>
        attempt.status === 'pending' ||
        attempt.status === 'running' ||
        attempt.status === 'uncertain',
    )
    if (current === undefined) {
      this.#finishRun(runId, 'succeeded')
      return
    }
    // Running waits for task evidence; uncertain waits for human resolution.
    if (current.status !== 'pending') return

    const snapshot = this.#snapshot(row)
    const step = snapshot.steps[current.stepIndex]
    if (step === undefined) {
      this.#failRun(runId, current.stepIndex, 'failed', 'snapshot has no step for attempt')
      return
    }
    this.#executeStep(runId, snapshot, step)
  }

  #executeStep(runId: FlowRunId, snapshot: FlowSnapshot, step: FlowStepSnapshot): void {
    const now = this.#at()
    if (step.kind === 'human_approval') {
      let todoId: string
      try {
        const proposed = this.#todo.propose({
          subject: `flow:${runId}:step:${step.stepIndex}`,
          subjectKind: snapshot.kind === 'review' ? 'review' : 'system',
          subjectId: runId,
          title: `Flow "${snapshot.name}" step ${step.stepIndex + 1} approval`,
          body: step.prompt,
          dedupKey: `flow:${runId}:step:${step.stepIndex}`,
        })
        todoId = proposed.todo.id
      } catch (error) {
        this.#failRun(runId, step.stepIndex, 'failed', errorMessage(error))
        return
      }
      this.store.withTx(() => {
        this.#repo.run('set_attempt_running', null, todoId, now, now, runId, step.stepIndex)
        this.#repo.run('set_run_status', 'waiting_approval', null, now, null, runId)
        this.store.audit('control:flow', 'flow.step.approval_requested', `flowRun:${runId}`, {
          stepIndex: step.stepIndex,
          todoId,
        })
      })
      return
    }

    let taskId: TaskId
    try {
      const submitted = this.#tasks.submit(this.#submitInputFor(runId, snapshot, step))
      taskId = submitted.task.task.taskId
    } catch (error) {
      this.#failRun(runId, step.stepIndex, 'failed', errorMessage(error))
      return
    }
    this.store.withTx(() => {
      this.#repo.run('set_attempt_running', taskId, null, now, now, runId, step.stepIndex)
      this.#repo.run('set_run_status', 'running', null, now, null, runId)
      this.store.audit('control:flow', 'flow.step.task_dispatched', `flowRun:${runId}`, {
        stepIndex: step.stepIndex,
        kind: step.kind,
        taskId,
      })
    })
  }

  #submitInputFor(
    runId: FlowRunId,
    snapshot: FlowSnapshot,
    step: FlowStepSnapshot,
  ): SubmitInput {
    if (step.agentDefId === undefined || step.deviceId === undefined) {
      throw new FlowError('invalid_definition', 'executable step is missing its frozen target', {
        runId,
        stepIndex: step.stepIndex,
      })
    }
    const dispatchTarget = {
      agentDefId: step.agentDefId,
      version: step.version ?? LATEST_AGENT_VERSION,
      deviceId: step.deviceId,
    }
    const requestHash = sha256(
      JSON.stringify({
        runId,
        stepIndex: step.stepIndex,
        kind: step.kind,
        prompt: step.prompt,
        command: step.command ?? null,
        dispatchTarget,
        inputs: snapshot.inputs,
      }),
    )
    const requestKey = requestKeySchema.parse({
      key: `flow:${runId}:step:${step.stepIndex}`,
      requestHash,
      callerScope: `flow_run:${runId}`,
    })
    const base = {
      entry: 'direct' as const,
      principal: this.#principal,
      kind: 'job' as const,
      runtime: step.runtime ?? 'dsh',
      dispatchTarget,
      prompt: step.prompt,
      requestKey,
      flowRunId: runId,
    }
    if (step.kind === 'command') {
      if (step.command === undefined) {
        throw new FlowError('invalid_definition', 'command step lost its command payload')
      }
      return {
        ...base,
        command: {
          command: step.command.command,
          ...(step.command.args === undefined ? {} : { args: step.command.args }),
          ...(step.command.cwd === undefined ? {} : { cwd: step.command.cwd }),
        },
      }
    }
    return base
  }

  /** Terminal Task evidence → StepAttempt/Run transition (post-commit callback). */
  #handleTaskTerminal(view: TaskView): void {
    const task = view.task
    const attempt = this.#repo.get('find_attempt_by_task', task.taskId)
    if (attempt === undefined) return
    const runId = flowRunIdSchema.parse(str(attempt, 'flow_run_id'))
    const runRow = this.#repo.get('get_run', runId)
    if (runRow === undefined) return
    if (isTerminalFlowRunStatus(str(runRow, 'status') as FlowRunStatus)) return

    const stepIndex = num(attempt, 'step_index')
    const attemptStatus = str(attempt, 'status')
    const now = this.#at()

    if (task.status === 'uncertain') {
      if (attemptStatus === 'uncertain') return
      this.store.withTx(() => {
        this.#repo.run('mark_attempt_uncertain', 'task execution uncertain', now, runId, stepIndex)
        this.store.audit('control:flow', 'flow.step.uncertain', `flowRun:${runId}`, {
          stepIndex,
          taskId: task.taskId,
        })
      })
      return
    }

    if (task.status === 'succeeded') {
      if (attemptStatus === 'succeeded') return
      this.store.withTx(() => {
        const updated = this.#repo.run(
          'finish_attempt',
          'succeeded',
          null,
          now,
          now,
          runId,
          stepIndex,
        )
        if (Number(updated.changes) !== 1) return
        this.store.audit('control:flow', 'flow.step.succeeded', `flowRun:${runId}`, {
          stepIndex,
          taskId: task.taskId,
        })
      })
      this.#advance(runId)
      return
    }

    if (task.status === 'failed' || task.status === 'cancelled') {
      if (attemptStatus === 'failed' || attemptStatus === 'skipped') return
      this.#failRun(runId, stepIndex, 'failed', `task ${task.status}`)
    }
  }

  /** Human decision → continue on accept, cancel on dismiss/reject. */
  #handleTodoDecision(todo: TodoDto, action: TodoDecisionAction): void {
    const attempt = this.#repo.get('find_attempt_by_todo', todo.id)
    if (attempt === undefined) return
    const runId = flowRunIdSchema.parse(str(attempt, 'flow_run_id'))
    const runRow = this.#repo.get('get_run', runId)
    if (runRow === undefined) return
    if (isTerminalFlowRunStatus(str(runRow, 'status') as FlowRunStatus)) return
    const stepIndex = num(attempt, 'step_index')
    const now = this.#at()

    if (action === 'accept') {
      const attemptStatus = str(attempt, 'status')
      if (attemptStatus === 'succeeded') return
      this.store.withTx(() => {
        const updated = this.#repo.run(
          'finish_attempt',
          'succeeded',
          null,
          now,
          now,
          runId,
          stepIndex,
        )
        if (Number(updated.changes) !== 1) return
        this.store.audit('control:flow', 'flow.step.approved', `flowRun:${runId}`, {
          stepIndex,
          todoId: todo.id,
        })
      })
      this.#advance(runId)
      return
    }

    if (action === 'dismiss' || action === 'reject') {
      this.#failRun(runId, stepIndex, 'cancelled', `approval ${action}`)
    }
    // `defer` keeps the Run parked in waiting_approval.
  }

  #finishRun(runId: FlowRunId, status: 'succeeded'): void {
    const now = this.#at()
    this.store.withTx(() => {
      const updated = this.#repo.run('set_run_status', status, null, now, now, runId)
      if (Number(updated.changes) !== 1) return
      this.store.audit('control:flow', 'flow.run.succeeded', `flowRun:${runId}`, {})
    })
  }

  /** Fail/cancel the Run, fail the current attempt and skip every later step. */
  #failRun(
    runId: FlowRunId,
    stepIndex: number,
    status: 'failed' | 'cancelled',
    message: string,
  ): void {
    const now = this.#at()
    this.store.withTx(() => {
      this.#repo.run('finish_attempt', 'failed', message, now, now, runId, stepIndex)
      this.#repo.run('skip_pending_after', now, now, runId, stepIndex)
      this.#repo.run('set_run_status', status, message, now, now, runId)
      this.store.audit(
        'control:flow',
        status === 'failed' ? 'flow.run.failed' : 'flow.run.cancelled',
        `flowRun:${runId}`,
        { stepIndex, reason: message },
      )
    })
  }

  // -------------------------------------------------------------------------
  // persistent triggers (docs/21 §3.11)
  // -------------------------------------------------------------------------

  listTriggers(): FlowTriggerRecord[] {
    return this.#repo.all('list_triggers').map((row) => this.#triggerView(row))
  }

  /**
   * Manual fire: start the definition revision bound to the trigger now,
   * independent of `catchUp`.
   */
  fireTrigger(triggerId: string): FlowRunDto {
    const row = this.#repo.get('get_trigger', triggerId)
    if (row === undefined) {
      throw new FlowError('trigger_not_found', 'Flow trigger does not exist', { triggerId })
    }
    const definitionId = str(row, 'definition_id')
    const version = str(row, 'definition_version')
    const run = this.#startInternal(definitionId, version, {}, triggerId)
    const now = this.#at()
    this.store.withTx(() => {
      this.#repo.run('set_trigger_fired', this.#at(), now, triggerId)
      this.store.audit('control:flow', 'flow.trigger.fired', `flow:${definitionId}`, {
        triggerId,
        runId: run.id,
        mode: 'manual',
      })
    })
    return run
  }

  /**
   * One scheduled pass. For every non-manual trigger, enumerate occurrences in
   * `(last_fired_at, now]` and apply the configured catch-up policy:
   *
   * - `skip`: start nothing, advance the baseline to `now`;
   * - `once`: start one Run for the most recent missed occurrence;
   * - `all`: start one Run per missed occurrence.
   *
   * The baseline always advances, so a crash during a pass cannot replay the
   * same occurrences indefinitely (at-least-once at the trigger level; each
   * Run's snapshot/request keys keep step execution idempotent).
   */
  runScheduler(nowMs: number = this.#now()): FlowScheduleReport {
    if (!Number.isFinite(nowMs)) {
      throw new FlowError('invalid_trigger', 'scheduler clock must be finite')
    }
    const rows = this.#repo.all('list_triggers')
    const fired: FlowRunId[] = []
    let skippedOccurrences = 0
    const nowIso = new Date(nowMs).toISOString()

    for (const row of rows) {
      const trigger = this.#triggerView(row)
      if (trigger.trigger.kind === 'manual') continue
      const baseline = Date.parse(trigger.lastFiredAt ?? trigger.createdAt)
      if (!Number.isFinite(baseline)) continue
      const due = dueOccurrences(trigger.trigger, baseline, nowMs)
      if (due.length === 0) continue

      const policy = trigger.trigger.catchUp
      if (policy === 'skip') {
        skippedOccurrences += due.length
      } else {
        const occurrences = policy === 'once' ? due.slice(-1) : due
        for (const _occurrence of occurrences) {
          try {
            const run = this.#startInternal(
              trigger.definitionId,
              trigger.definitionVersion,
              {},
              trigger.triggerId,
            )
            fired.push(run.id)
          } catch (error) {
            // A deleted revision or an invalid step must not wedge the
            // scheduler; the audit row records why this occurrence was lost.
            skippedOccurrences += 1
            this.store.withTx(() => {
              this.store.audit(
                'control:flow',
                'flow.trigger.skipped',
                `flow:${trigger.definitionId}`,
                { triggerId: trigger.triggerId, reason: errorMessage(error) },
              )
            })
          }
        }
      }

      this.store.withTx(() => {
        this.#repo.run('set_trigger_fired', nowIso, nowIso, trigger.triggerId)
        this.store.audit('control:flow', 'flow.trigger.catchup', `flow:${trigger.definitionId}`, {
          triggerId: trigger.triggerId,
          policy,
          dueCount: due.length,
          fired: policy === 'skip' ? 0 : policy === 'once' ? Math.min(1, due.length) : due.length,
        })
      })
    }

    return { fired, skippedOccurrences, triggersScanned: rows.length }
  }

  #triggerRow(definitionId: FlowId): Row | undefined {
    const rows = this.#repo.all('list_triggers')
    return rows.find((row) => str(row, 'definition_id') === definitionId)
  }

  #triggerView(row: Row): FlowTriggerRecord {
    const lastFiredAt = nullableStr(row, 'last_fired_at')
    const parsed = flowTriggerRecordSchema.safeParse({
      triggerId: str(row, 'id'),
      definitionId: str(row, 'definition_id'),
      definitionVersion: str(row, 'definition_version'),
      trigger: flowTriggerSchema.parse(parseJson(str(row, 'trigger_json'), 'trigger')),
      ...(lastFiredAt === undefined ? {} : { lastFiredAt }),
      createdAt: str(row, 'created_at'),
    })
    if (!parsed.success) {
      throw new FlowError(
        'invalid_trigger',
        issueMessage('stored FlowTrigger is invalid', parsed.error.issues),
        { issues: parsed.error.issues },
      )
    }
    return parsed.data
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Re-exported for callers that only need the port/decision shapes. */
export type { Decision, FlowPolicyPort, FlowTasksPort, FlowTodoPort }
