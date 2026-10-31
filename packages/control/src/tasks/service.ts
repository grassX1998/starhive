/**
 * `TaskService` — the single acceptance point for every Task-producing path
 * (docs/21 §1.1, §4.2, §4.3, §5).
 *
 * Transaction discipline mirrors core-policy: every public mutation owns
 * exactly one `store.withTx()`. `policy.authorize()` is called **before** the
 * transaction because it opens its own transaction and the store rejects
 * nesting (same pattern as policy's own callers).
 *
 * Reducer discipline (D-8): the only function that writes `tasks.status` is
 * `#applyEvidence`, and it always checks the contracts transition table via
 * `canApplyReceipt()` first. Late or stale evidence is audited, never applied.
 *
 * @module @starhive/control/tasks/service
 */
import { createHash } from 'node:crypto'
import {
  attemptIdSchema,
  canApplyReceipt,
  conversationIdSchema,
  deviceIdSchema,
  dispatchTargetSchema,
  envelopeV2Schema,
  flowRunIdSchema,
  isTerminalStatus,
  newAttemptId,
  newCorrelationId,
  newMessageId,
  newRootInteractionId,
  newTaskId,
  peerPolicySchema,
  principalSchema,
  receiptEvidenceSchema,
  replyToTaskIdSchema,
  requestKeySchema,
  rootInteractionIdSchema,
  taskDeliverySchema,
  taskDtoSchema,
  taskIdSchema,
  taskKindSchema,
  taskRuntimeSchema,
  taskStatusSchema,
  type DispatchTarget,
  type EnvelopeV2OfType,
  type FlowRunId,
  type PeerPolicy,
  type Principal,
  type ReceiptEvidence,
  type RequestKey,
  type ConversationId,
  type TaskDto,
  type TaskId,
  type TaskKind,
  type TaskRuntime,
  type TaskStatus,
  type TerminalTaskStatus,
} from '@starhive/contracts'
import { principalActor, type Decision } from '../core/policy/index.js'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import {
  TRANSPORT_V2_OUTBOX_TOPIC,
  type DeliveryEvent,
  type TransportV2OutboxPayload,
} from '../transport/index.js'
import { TaskError } from './errors.js'
import {
  TASKS_REPOSITORY,
  TASKS_STATEMENTS,
  TASKS_MIGRATIONS,
} from './repository.js'
import {
  TASK_ENTRIES,
  type CancelResult,
  type ExecutionSnapshot,
  type ReceiptInput,
  type ReceiptResult,
  type ResolvedTarget,
  type SessionLinker,
  type SubmitInput,
  type SubmitResult,
  type TargetResolutionRequest,
  type TargetResolver,
  type TaskAttemptState,
  type TaskAttemptView,
  type TaskListFilter,
  type TaskOrigin,
  type TaskPolicy,
  type TaskPolicyEntry,
  type TaskTerminalListener,
  type TaskTransport,
  type TaskView,
} from './types.js'

/** Default `list()` bound; callers may pass a smaller positive limit. */
export const DEFAULT_LIST_LIMIT = 100

type TasksRepository = RepositoryHandle<typeof TASKS_STATEMENTS>

export interface TaskServiceOptions {
  readonly store: StoreService
  readonly policy: TaskPolicy
  readonly transport: TaskTransport
  /** Milliseconds clock; injectable for deadline tests. */
  readonly now?: () => number
  /** agents-domain injection point; defaults to the M1 local resolver. */
  readonly targetResolver?: TargetResolver
  /** agents-domain back-link port; unset until agents wires it. */
  readonly sessionLinker?: SessionLinker
}

interface ParsedSubmit {
  readonly entry: SubmitInput['entry']
  readonly policyEntry: TaskPolicyEntry
  readonly principal: Principal
  readonly kind: TaskKind
  readonly runtime: TaskRuntime
  readonly dispatchTarget: DispatchTarget
  readonly prompt: string
  readonly conversationId?: ConversationId
  readonly command?: SubmitInput['command']
  readonly requestKey: RequestKey
  readonly peerPolicy?: PeerPolicy
  readonly rootInteractionId: ReturnType<typeof newRootInteractionId>
  readonly replyToTaskId?: TaskOrigin['replyToTaskId']
  readonly flowRunId?: FlowRunId
  readonly deadline?: string
  readonly policyScope: Record<string, unknown>
}

interface TaskState {
  readonly taskId: TaskId
  readonly status: TaskStatus
  readonly cancelRequested: boolean
  readonly attemptId: string
  readonly attemptToken: number
}

interface ApplyContext {
  readonly actor: string
  readonly appliedAction: string
  readonly attemptId: string
}

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') {
    throw new Error(`tasks row has a non-string "${key}"`)
  }
  return value
}

function optionalStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function num(row: Row, key: string): number {
  const value = row[key]
  if (typeof value !== 'number') {
    throw new Error(`tasks row has a non-number "${key}"`)
  }
  return value
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** Deterministic normalized input hash stored in the execution snapshot. */
function inputSnapshotHash(input: SubmitInput): string {
  return sha256(
    JSON.stringify({
      kind: input.kind,
      runtime: input.runtime,
      dispatchTarget: {
        agentDefId: input.dispatchTarget.agentDefId,
        version: input.dispatchTarget.version,
        deviceId: input.dispatchTarget.deviceId,
      },
      prompt: input.prompt,
      conversationId: input.conversationId,
      command: input.command === undefined
        ? undefined
        : { command: input.command.command, args: input.command.args, cwd: input.command.cwd },
    }),
  )
}

/**
 * M1 default resolver: the dispatch target's device is the executable device,
 * every dispatch opens a fresh native session, and `message`→`tty` is refused
 * rather than degraded into send-keys (docs/21 §5 runtime capability).
 */
export const defaultTargetResolver: TargetResolver = (request) => {
  if (request.kind === 'message' && request.runtime === 'tty') {
    throw new TaskError(
      'unsupported_runtime',
      'message tasks cannot target a tty runtime in M1',
      { kind: request.kind, runtime: request.runtime },
    )
  }
  return {
    kind: 'new_session',
    deviceId: request.dispatchTarget.deviceId,
    sessionGeneration: 'gen-1',
  }
}

function policyEntryFor(entry: SubmitInput['entry']): TaskPolicyEntry {
  switch (entry) {
    case 'direct':
      return 'direct'
    case 'relay':
    case 'tool_dispatch':
      return 'relay'
    case 'agent_message':
      return 'agent_message'
  }
}

function targetStatus(evidence: ReceiptEvidence): TaskStatus {
  switch (evidence.kind) {
    case 'started':
      return 'running'
    case 'result':
      return evidence.outcome
    case 'stop':
    case 'cancel_before_execution':
      return 'cancelled'
    case 'uncertainty':
      return 'uncertain'
    case 'resolution':
      return evidence.to
  }
}

function attemptStateAfter(evidence: ReceiptEvidence): TaskAttemptState {
  return evidence.kind === 'started' ? 'started' : 'finished'
}

function parseResolvedTarget(
  request: TargetResolutionRequest,
  value: ResolvedTarget,
): ResolvedTarget {
  const record = asRecord(value)
  const deviceId = deviceIdSchema.safeParse(record?.deviceId)
  const generation = record?.sessionGeneration
  if (!deviceId.success) {
    throw new TaskError('invalid_request', 'target resolver returned an invalid deviceId')
  }
  if (typeof generation !== 'string' || generation.length === 0) {
    throw new TaskError(
      'invalid_request',
      'target resolver returned an empty sessionGeneration',
    )
  }
  let conversationId: ConversationId | undefined
  if (record?.conversationId !== undefined) {
    const parsed = conversationIdSchema.safeParse(record.conversationId)
    if (!parsed.success) {
      throw new TaskError(
        'invalid_request',
        'target resolver returned an invalid conversationId',
        { taskId: request.taskId },
      )
    }
    conversationId = parsed.data
  }
  if (record?.kind === 'native_session') {
    const nativeSessionId = record.nativeSessionId
    if (typeof nativeSessionId !== 'string' || nativeSessionId.length === 0) {
      throw new TaskError(
        'invalid_request',
        'native_session resolution requires nativeSessionId',
        { taskId: request.taskId },
      )
    }
    return {
      kind: 'native_session',
      deviceId: deviceId.data,
      sessionGeneration: generation,
      nativeSessionId,
      ...(conversationId === undefined ? {} : { conversationId }),
    }
  }
  if (record?.kind !== 'new_session') {
    throw new TaskError(
      'invalid_request',
      'target resolver must return kind "native_session" or "new_session"',
      { taskId: request.taskId },
    )
  }
  if (record.nativeSessionId !== undefined) {
    throw new TaskError(
      'invalid_request',
      'new_session resolution must not carry nativeSessionId',
      { taskId: request.taskId },
    )
  }
  return {
    kind: 'new_session',
    deviceId: deviceId.data,
    sessionGeneration: generation,
    ...(conversationId === undefined ? {} : { conversationId }),
  }
}

function parseTaskId(value: unknown): TaskId {
  const parsed = taskIdSchema.safeParse(value)
  if (!parsed.success) {
    throw new TaskError('invalid_request', 'taskId is not a valid TaskId')
  }
  return parsed.data
}

function parsePrincipal(value: unknown): Principal {
  const parsed = principalSchema.safeParse(value)
  if (!parsed.success) {
    throw new TaskError('invalid_request', 'principal is not a valid Principal')
  }
  return parsed.data
}

export class TaskService {
  readonly store: StoreService

  readonly #policy: TaskPolicy
  readonly #transport: TaskTransport
  readonly #repo: TasksRepository
  readonly #now: () => number
  #targetResolver: TargetResolver
  #sessionLinker: SessionLinker | undefined
  #unsubscribeDelivery: (() => void) | undefined
  readonly #terminalListeners = new Set<TaskTerminalListener>()

  constructor(options: TaskServiceOptions) {
    this.store = options.store
    this.#policy = options.policy
    this.#transport = options.transport
    this.#now = options.now ?? Date.now
    this.#targetResolver = options.targetResolver ?? defaultTargetResolver
    this.#sessionLinker = options.sessionLinker
    this.#repo = options.store.registerRepository(TASKS_REPOSITORY, {
      migrations: TASKS_MIGRATIONS,
      statements: TASKS_STATEMENTS,
    })
  }

  /** agents-domain wiring point; replaces the M1 local default resolver. */
  setTargetResolver(resolver: TargetResolver): void {
    this.#targetResolver = resolver
  }

  /**
   * agents-domain back-link wiring. The linker is invoked after a `started`
   * receipt carrying `nativeSessionId`; agents implementations are idempotent.
   */
  setSessionLinker(linker: SessionLinker | undefined): void {
    this.#sessionLinker = linker
  }

  /**
   * Subscribe to transport delivery observations (idempotent). Each event is
   * matched to its Task by outbox row id and advances `delivery`; events for
   * other domains' rows (e.g. `task.cancel`) are ignored.
   */
  start(): void {
    if (this.#unsubscribeDelivery !== undefined) return
    this.#unsubscribeDelivery = this.#transport.onDelivered((event) => {
      this.#applyDelivery(event)
    })
  }

  /** Unsubscribe from transport delivery observations. */
  stop(): void {
    this.#unsubscribeDelivery?.()
    this.#unsubscribeDelivery = undefined
  }

  /**
   * Observe applied status transitions (docs/21 §3 flow orchestration).
   *
   * Notification happens only after the evidence transaction commits, so a
   * listener may safely call back into services that open their own
   * `store.withTx()`. Listener failures never roll back or alter Task state.
   * Returns an idempotent unsubscribe function.
   */
  onTaskTerminal(listener: TaskTerminalListener): () => void {
    this.#terminalListeners.add(listener)
    return () => {
      this.#terminalListeners.delete(listener)
    }
  }

  #notifyTerminal(task: TaskView): void {
    for (const listener of [...this.#terminalListeners]) {
      try {
        listener(task)
      } catch {
        // An observer must never break the Task state machine; the transition
        // is already committed and observers can re-read via tasks.get().
      }
    }
  }

  // -------------------------------------------------------------------------
  // acceptance
  // -------------------------------------------------------------------------

  /**
   * Accept one Task from any of the four call paths.
   *
   * Order is deliberate: validate → authorize (outside our transaction) →
   * requestKey resolution → freeze target/insert/outbox/audit.
   */
  submit(input: SubmitInput): SubmitResult {
    const parsed = this.#parseSubmit(input)

    const decision: Decision = this.#policy.authorize(
      parsed.principal,
      'task.submit',
      { ...parsed.policyScope, entry: parsed.policyEntry },
    )
    if (!decision.allowed) {
      throw new TaskError('policy_denied', decision.reason, {
        action: 'task.submit',
        entry: parsed.policyEntry,
        code: decision.code,
      })
    }

    const existing = this.#repo.get(
      'find_by_request_key',
      parsed.requestKey.callerScope,
      parsed.requestKey.key,
    )
    if (existing !== undefined) {
      return this.#replayOrConflict(existing, parsed.requestKey)
    }

    const taskId = newTaskId()
    const resolutionRequest: TargetResolutionRequest = {
      taskId,
      kind: parsed.kind,
      runtime: parsed.runtime,
      dispatchTarget: parsed.dispatchTarget,
      ...(parsed.conversationId === undefined
        ? {}
        : { conversationId: parsed.conversationId }),
    }
    const resolvedTarget = parseResolvedTarget(
      resolutionRequest,
      this.#targetResolver(resolutionRequest),
    )
    // Caller-selected Conversation wins over the resolver's binding.
    const conversationId = parsed.conversationId ?? resolvedTarget.conversationId

    const now = this.#at()
    const attemptId = newAttemptId()
    const origin: TaskOrigin = {
      entry: parsed.entry,
      policyEntry: parsed.policyEntry,
      rootInteractionId: parsed.rootInteractionId,
      ...(parsed.replyToTaskId === undefined
        ? {}
        : { replyToTaskId: parsed.replyToTaskId }),
      ...(parsed.flowRunId === undefined ? {} : { flowRunId: parsed.flowRunId }),
    }
    const snapshot: ExecutionSnapshot = {
      definitionVersion: parsed.dispatchTarget.version,
      inputSnapshotHash: inputSnapshotHash(parsed),
      resolvedTarget,
      ...(conversationId === undefined ? {} : { conversationId }),
      frozenAt: now,
    }

    let replayed: SubmitResult | undefined
    this.store.withTx(() => {
      // Re-check inside the write transaction: a concurrent submit may have won.
      const raced = this.#repo.get(
        'find_by_request_key',
        parsed.requestKey.callerScope,
        parsed.requestKey.key,
      )
      if (raced !== undefined) {
        replayed = this.#replayOrConflict(raced, parsed.requestKey)
        return
      }

      const token = Number(
        (
          this.#repo.get('next_token', taskId) ?? { max_token: 0 }
        ).max_token ?? 0,
      ) + 1

      // Append the dispatch row first so its id can be stored on the Task;
      // delivery events are correlated back to this Task by that id.
      const payload: TransportV2OutboxPayload = {
        deviceId: resolvedTarget.deviceId,
        channel: 'node',
        envelope: this.#dispatchEnvelope(parsed, taskId, attemptId, now, resolvedTarget),
      }
      const outboxRowId = this.store.outbox.append({
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        payload,
      })
      this.#repo.run(
        'insert_task',
        taskId,
        parsed.kind,
        parsed.runtime,
        attemptId,
        token,
        parsed.requestKey.callerScope,
        parsed.requestKey.key,
        parsed.requestKey.requestHash,
        origin.rootInteractionId,
        parsed.replyToTaskId ?? null,
        JSON.stringify(parsed.dispatchTarget),
        JSON.stringify(parsed.principal),
        JSON.stringify(origin),
        parsed.peerPolicy === undefined ? null : JSON.stringify(parsed.peerPolicy),
        JSON.stringify(snapshot),
        parsed.prompt,
        parsed.deadline ?? null,
        outboxRowId,
        now,
        now,
      )
      this.#repo.run('insert_attempt', attemptId, taskId, token, now, now)
      this.store.audit(principalActor(parsed.principal), 'task.submit', `task:${taskId}`, {
        entry: parsed.entry,
        policyEntry: parsed.policyEntry,
        kind: parsed.kind,
        runtime: parsed.runtime,
        deviceId: resolvedTarget.deviceId,
        attemptId,
        token,
        outboxRowId,
      })
    })

    if (replayed !== undefined) return replayed

    this.#kickDrain()
    const task = this.get(taskId)
    if (task === undefined) {
      throw new Error(`task ${taskId} vanished immediately after insert`)
    }
    return { created: true, task }
  }

  #replayOrConflict(row: Row, requestKey: RequestKey): SubmitResult {
    const storedHash = str(row, 'request_hash')
    if (storedHash !== requestKey.requestHash) {
      throw new TaskError(
        'conflict',
        'requestKey was reused with a different request hash',
        {
          callerScope: requestKey.callerScope,
          key: requestKey.key,
          storedHash,
          receivedHash: requestKey.requestHash,
        },
      )
    }
    // Same key + same hash: return the original Task, never re-dispatch.
    const task = this.#view(row)
    return { created: false, task }
  }

  #parseSubmit(input: SubmitInput): ParsedSubmit {
    const record = asRecord(input)
    if (record === undefined) {
      throw new TaskError('invalid_request', 'submit input must be an object')
    }
    if (!(TASK_ENTRIES as readonly string[]).includes(record.entry as string)) {
      throw new TaskError('invalid_request', `unknown task entry: ${String(record.entry)}`)
    }
    const entry = record.entry as SubmitInput['entry']

    const principal = parsePrincipal(record.principal)
    const kind = taskKindSchema.safeParse(record.kind)
    if (!kind.success) throw new TaskError('invalid_request', 'kind is not a valid TaskKind')
    const runtime = taskRuntimeSchema.safeParse(record.runtime)
    if (!runtime.success) {
      throw new TaskError('invalid_request', 'runtime is not a valid TaskRuntime')
    }
    const dispatchTarget = dispatchTargetSchema.safeParse(record.dispatchTarget)
    if (!dispatchTarget.success) {
      throw new TaskError('invalid_request', 'dispatchTarget is not valid')
    }
    const requestKey = requestKeySchema.safeParse(record.requestKey)
    if (!requestKey.success) {
      throw new TaskError('invalid_request', 'requestKey is not valid')
    }
    const prompt = record.prompt
    if (typeof prompt !== 'string' || prompt.length === 0 || prompt.length > 64 * 1024) {
      throw new TaskError('invalid_request', 'prompt must be 1..64KiB')
    }

    let command: SubmitInput['command'] | undefined
    if (record.command !== undefined) {
      const cmd = asRecord(record.command)
      if (cmd === undefined || typeof cmd.command !== 'string' || cmd.command.length === 0) {
        throw new TaskError('invalid_request', 'command must be { command: non-empty string, args?, cwd? }')
      }
      if (cmd.args !== undefined && (!Array.isArray(cmd.args) || cmd.args.some((a) => typeof a !== 'string'))) {
        throw new TaskError('invalid_request', 'command.args must be string[]')
      }
      if (cmd.cwd !== undefined && typeof cmd.cwd !== 'string') {
        throw new TaskError('invalid_request', 'command.cwd must be a string')
      }
      command = {
        command: cmd.command,
        args: cmd.args as readonly string[] | undefined,
        cwd: cmd.cwd as string | undefined,
      }
    }

    let conversationId: ConversationId | undefined
    if (record.conversationId !== undefined) {
      const parsed = conversationIdSchema.safeParse(record.conversationId)
      if (!parsed.success) {
        throw new TaskError(
          'invalid_request',
          'conversationId is not a valid ConversationId',
        )
      }
      conversationId = parsed.data
    }

    let peerPolicy: PeerPolicy | undefined
    if (record.peerPolicy !== undefined) {      const parsed = peerPolicySchema.safeParse(record.peerPolicy)
      if (!parsed.success) {
        throw new TaskError('invalid_request', 'peerPolicy is not valid')
      }
      peerPolicy = parsed.data
    }

    let rootInteractionId = newRootInteractionId()
    if (record.rootInteractionId !== undefined) {
      const parsed = rootInteractionIdSchema.safeParse(record.rootInteractionId)
      if (!parsed.success) {
        throw new TaskError('invalid_request', 'rootInteractionId is not valid')
      }
      rootInteractionId = parsed.data
    }

    let replyToTaskId: TaskOrigin['replyToTaskId']
    if (record.replyToTaskId !== undefined) {
      const parsed = replyToTaskIdSchema.safeParse(record.replyToTaskId)
      if (!parsed.success) {
        throw new TaskError('invalid_request', 'replyToTaskId is not valid')
      }
      replyToTaskId = parsed.data
    }

    let flowRunId: FlowRunId | undefined
    if (record.flowRunId !== undefined) {
      const parsed = flowRunIdSchema.safeParse(record.flowRunId)
      if (!parsed.success) {
        throw new TaskError('invalid_request', 'flowRunId must be flr_*')
      }
      flowRunId = parsed.data
    }

    let deadline: string | undefined
    if (record.deadline !== undefined) {
      if (typeof record.deadline !== 'string') {
        throw new TaskError('invalid_request', 'deadline must be an ISO timestamp')
      }
      const millis = Date.parse(record.deadline)
      if (!Number.isFinite(millis)) {
        throw new TaskError('invalid_request', 'deadline must be an ISO timestamp')
      }
      deadline = new Date(millis).toISOString()
    }

    let policyScope: Record<string, unknown> = {}
    if (record.policyScope !== undefined) {
      const scope = asRecord(record.policyScope)
      if (scope === undefined) {
        throw new TaskError('invalid_request', 'policyScope must be an object')
      }
      policyScope = { ...scope }
    }

    return {
      entry,
      policyEntry: policyEntryFor(entry),
      principal,
      kind: kind.data,
      runtime: runtime.data,
      dispatchTarget: dispatchTarget.data,
      prompt,
      ...(conversationId === undefined ? {} : { conversationId }),
      ...(command === undefined ? {} : { command }),
      requestKey: requestKey.data,
      ...(peerPolicy === undefined ? {} : { peerPolicy }),
      rootInteractionId,
      ...(replyToTaskId === undefined ? {} : { replyToTaskId }),
      ...(flowRunId === undefined ? {} : { flowRunId }),
      ...(deadline === undefined ? {} : { deadline }),
      policyScope,
    }
  }

  #dispatchEnvelope(
    input: ParsedSubmit,
    taskId: TaskId,
    attemptId: ReturnType<typeof newAttemptId>,
    now: string,
    resolvedTarget: ResolvedTarget,
  ): EnvelopeV2OfType<'task.dispatch'> {
    const execInput =
      input.command !== undefined
        ? {
            mode: 'command' as const,
            command: input.command.command,
            ...(input.command.args === undefined ? {} : { args: [...input.command.args] }),
            ...(input.command.cwd === undefined ? {} : { cwd: input.command.cwd }),
          }
        : input.kind === 'message'
          ? { mode: 'message' as const, body: input.prompt }
          : {
              mode: 'session' as const,
              prompt: input.prompt,
              ...(resolvedTarget.kind === 'native_session' && resolvedTarget.nativeSessionId !== undefined
                ? { sessionId: resolvedTarget.nativeSessionId }
                : {}),
            }
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'task.dispatch',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: now,
      admissionRevision: this.#admissionRevisionFor(resolvedTarget.deviceId),
      ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
      payload: {
        taskId,
        attemptId,
        kind: input.kind,
        runtime: input.runtime,
        dispatchTarget: input.dispatchTarget,
        prompt: input.prompt,
        input: execInput,
      },
    })
    if (envelope.type !== 'task.dispatch') {
      throw new Error('dispatch envelope built with the wrong type')
    }
    return envelope
  }

  #cancelEnvelope(
    taskId: TaskId,
    deviceId: DispatchTarget['deviceId'],
    attemptId: string,
    now: string,
    reason?: string,
  ): EnvelopeV2OfType<'task.cancel'> {
    const parsedAttempt = attemptIdSchema.parse(attemptId)
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'task.cancel',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: now,
      admissionRevision: this.#admissionRevisionFor(deviceId),
      payload: {
        taskId,
        attemptId: parsedAttempt,
        ...(reason === undefined || reason.length === 0 ? {} : { reason }),
      },
    })
    if (envelope.type !== 'task.cancel') {
      throw new Error('cancel envelope built with the wrong type')
    }
    return envelope
  }

  #kickDrain(): void {
    try {
      const result = this.#transport.drain()
      if (result !== null && typeof result === 'object' && 'then' in result) {
        void (result as Promise<unknown>).catch(() => {
          // The outbox row stays pending and is retried by transport.
        })
      }
    } catch {
      // Transport may be stopping; pending rows survive in the outbox.
    }
  }

  // -------------------------------------------------------------------------
  // delivery observations (transport → tasks)
  // -------------------------------------------------------------------------

  /**
   * Advance `delivery` from one transport observation (docs/21 §4.2).
   *
   * Correlation is by outbox row id, so rows belonging to another domain (e.g.
   * a `task.cancel` envelope) are ignored. `sent` and `acked` are idempotent;
   * an `acked` observation may also advance `pending` directly when the `sent`
   * event was emitted before this service subscribed (plugin start ordering).
   */
  #applyDelivery(event: DeliveryEvent): void {
    const row = this.#repo.get('find_by_outbox_row_id', event.outboxRowId)
    if (row === undefined) return
    const taskId = taskIdSchema.parse(str(row, 'task_id'))
    if (event.deviceId !== this.#deviceId(row)) return

    const at = this.#at()
    this.store.withTx(() => {
      const updated =
        event.phase === 'sent'
          ? this.#repo.run('set_delivery_sent', at, taskId)
          : this.#repo.run('set_delivery_acked', at, taskId)
      if (Number(updated.changes) !== 1) return

      this.store.audit(
        'transport:delivery',
        event.phase === 'sent' ? 'task.delivery.sent' : 'task.delivery.acked',
        `task:${taskId}`,
        {
          outboxRowId: event.outboxRowId,
          deviceId: event.deviceId,
          envelopeType: event.envelopeType,
          messageId: event.messageId,
          ...(event.phase === 'acked' ? { result: event.result } : {}),
          attemptId: str(row, 'attempt_id'),
        },
      )
    })
  }

  // -------------------------------------------------------------------------
  // receipts + state machine
  // -------------------------------------------------------------------------

  /**
   * Apply one `task.receipt` payload.
   *
   * Fencing is checked before evidence: the receipt must name the Task's
   * current attempt and (when supplied) the attempt's token. Stale evidence is
   * audited and leaves the state untouched.
   */
  receiveReceipt(input: ReceiptInput): ReceiptResult {
    const evidence = receiptEvidenceSchema.safeParse(input.evidence)
    if (!evidence.success) {
      throw new TaskError('invalid_request', 'receipt evidence is not valid')
    }
    const taskId = parseTaskId(input.taskId)
    const attemptId = attemptIdSchema.safeParse(input.attemptId)
    if (!attemptId.success) {
      throw new TaskError('invalid_request', 'receipt attemptId is not valid')
    }

    const result = this.store.withTx(() => {
      const row = this.#repo.get('get_task', taskId)
      if (row === undefined) {
        this.store.audit('node:receipt', 'task.receipt.unknown', `task:${taskId}`, {
          attemptId: attemptId.data,
          evidence: evidence.data.kind,
        })
        return { applied: false, outcome: 'unknown_task' as const }
      }

      const state = this.#state(row)
      const attemptRow = this.#repo.get('get_attempt', attemptId.data)
      if (
        attemptRow === undefined ||
        str(attemptRow, 'task_id') !== taskId ||
        state.attemptId !== attemptId.data
      ) {
        this.store.audit(
          `node:${attemptId.data}`,
          'task.receipt.stale_attempt',
          `task:${taskId}`,
          {
            receivedAttemptId: attemptId.data,
            currentAttemptId: state.attemptId,
            evidence: evidence.data.kind,
          },
        )
        return {
          applied: false,
          outcome: 'stale_attempt' as const,
          task: this.#view(row),
        }
      }

      const attemptToken = num(attemptRow, 'token')
      if (
        (input.token !== undefined && input.token !== attemptToken) ||
        attemptToken !== state.attemptToken
      ) {
        this.store.audit(
          `node:${attemptId.data}`,
          'task.receipt.stale_token',
          `task:${taskId}`,
          {
            receivedToken: input.token ?? null,
            attemptToken,
            currentToken: state.attemptToken,
            evidence: evidence.data.kind,
          },
        )
        return {
          applied: false,
          outcome: 'stale_token' as const,
          task: this.#view(row),
        }
      }

      return this.#applyEvidence(row, evidence.data, {
        actor: `node:${attemptId.data}`,
        appliedAction: 'task.receipt.applied',
        attemptId: attemptId.data,
      })
    })

    this.#linkStartedSession(taskId, evidence.data, result)
    if (result.applied && result.task !== undefined) {
      this.#notifyTerminal(result.task)
    }
    return result
  }

  /**
   * Back-link an executed native session to its frozen Conversation (docs/21
   * §4.4). Runs outside the receipt transaction because the agents domain owns
   * its own `store.withTx()`; duplicate started receipts are safe because the
   * linker is idempotent per (conversation, nativeSessionId).
   */
  #linkStartedSession(
    taskId: TaskId,
    evidence: ReceiptEvidence,
    result: ReceiptResult,
  ): void {
    if (
      evidence.kind !== 'started' ||
      evidence.nativeSessionId === undefined ||
      result.task === undefined ||
      result.outcome === 'stale_attempt'
    ) {
      return
    }
    const { conversationId, resolvedTarget } = result.task.executionSnapshot
    if (conversationId === undefined || this.#sessionLinker === undefined) return
    try {
      this.#sessionLinker({
        taskId,
        conversationId,
        nativeSessionId: evidence.nativeSessionId,
        deviceId: resolvedTarget.deviceId,
      })
    } catch (error) {
      this.store.withTx(() => {
        this.store.audit('control:tasks', 'task.session.link_failed', `task:${taskId}`, {
          conversationId,
          nativeSessionId: evidence.nativeSessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      })
    }
  }

  /**
   * The only status writer (D-8). Callers must already be inside `withTx()`.
   *
   * Returns `applied: false` with an audit row for terminal-late, illegal, or
   * cancel-race evidence. Cancel races follow "first evidence wins": a result
   * that lands after `cancelRequested` is applied and audited as a failed
   * cancellation; a result after cancellation is late and ignored.
   */
  #applyEvidence(
    row: Row,
    evidence: ReceiptEvidence,
    context: ApplyContext,
  ): ReceiptResult {
    const state = this.#state(row)
    const to = targetStatus(evidence)
    const now = this.#at()

    if (!canApplyReceipt(state.status, to, evidence)) {
      if (evidence.kind === 'result' && state.status === 'cancelled') {
        this.store.audit(context.actor, 'task.receipt.after_cancel', `task:${state.taskId}`, {
          evidence: evidence.kind,
          attemptId: context.attemptId,
        })
        return { applied: false, outcome: 'late', task: this.#view(row) }
      }
      if (isTerminalStatus(state.status)) {
        this.store.audit(context.actor, 'task.receipt.late', `task:${state.taskId}`, {
          evidence: evidence.kind,
          status: state.status,
          attemptId: context.attemptId,
        })
        return { applied: false, outcome: 'late', task: this.#view(row) }
      }
      this.store.audit(context.actor, 'task.receipt.ignored', `task:${state.taskId}`, {
        evidence: evidence.kind,
        from: state.status,
        attemptedTo: to,
        attemptId: context.attemptId,
      })
      return { applied: false, outcome: 'illegal', task: this.#view(row) }
    }

    const updated = this.#repo.run('transition', to, now, state.taskId, state.status)
    if (Number(updated.changes) !== 1) {
      // The optimistic guard lost; treat it exactly like late evidence.
      this.store.audit(context.actor, 'task.receipt.late', `task:${state.taskId}`, {
        evidence: evidence.kind,
        status: state.status,
        reason: 'transition guard failed',
      })
      return { applied: false, outcome: 'late', task: this.#view(row) }
    }

    this.#repo.run(
      'update_attempt_state',
      attemptStateAfter(evidence),
      now,
      context.attemptId,
    )

    if (evidence.kind === 'result' && state.cancelRequested) {
      this.store.audit(context.actor, 'task.cancel.failed', `task:${state.taskId}`, {
        evidence: evidence.kind,
        outcome: evidence.outcome,
        status: to,
        attemptId: context.attemptId,
      })
    }
    if (
      (evidence.kind === 'stop' || evidence.kind === 'cancel_before_execution') &&
      state.cancelRequested
    ) {
      this.store.audit(context.actor, 'task.cancel.completed', `task:${state.taskId}`, {
        evidence: evidence.kind,
        status: to,
        attemptId: context.attemptId,
      })
    }

    this.store.audit(context.actor, context.appliedAction, `task:${state.taskId}`, {
      evidence: evidence.kind,
      from: state.status,
      to,
      attemptId: context.attemptId,
    })

    const fresh = this.#repo.get('get_task', state.taskId)
    if (fresh === undefined) {
      throw new Error(`task ${state.taskId} disappeared during evidence apply`)
    }
    return { applied: true, outcome: 'applied', task: this.#view(fresh) }
  }

  // -------------------------------------------------------------------------
  // cancellation
  // -------------------------------------------------------------------------

  /**
   * Request cancellation (docs/21 §4.3). This sets the fact flag and emits
   * `task.cancel`; it never sets `status`. The Task only becomes `cancelled`
   * when cancellation evidence arrives.
   */
  requestCancel(
    taskId: TaskId,
    principal: Principal,
    reason?: string,
  ): CancelResult {
    const id = parseTaskId(taskId)
    const actor = parsePrincipal(principal)

    const existing = this.get(id)
    if (existing === undefined) {
      throw new TaskError('not_found', 'task does not exist', { taskId: id })
    }

    const decision = this.#policy.authorize(actor, 'task.cancel', {
      entry: 'direct',
      targetPrincipal: existing.task.principal,
    })
    if (!decision.allowed) {
      throw new TaskError('policy_denied', decision.reason, {
        action: 'task.cancel',
        code: decision.code,
      })
    }

    let enqueued = false
    const result = this.store.withTx(() => {
      const row = this.#repo.get('get_task', id)
      if (row === undefined) {
        throw new TaskError('not_found', 'task does not exist', { taskId: id })
      }
      const state = this.#state(row)
      const now = this.#at()

      if (isTerminalStatus(state.status)) {
        this.store.audit(principalActor(actor), 'task.cancel.too_late', `task:${id}`, {
          status: state.status,
          attemptId: state.attemptId,
        })
        return {
          accepted: false,
          cancelRequested: state.cancelRequested,
          status: state.status,
        }
      }

      if (state.cancelRequested) {
        return { accepted: true, cancelRequested: true, status: state.status }
      }

      this.#repo.run('set_cancel_requested', now, id)
      const payload: TransportV2OutboxPayload = {
        deviceId: this.#deviceId(row),
        channel: 'node',
        envelope: this.#cancelEnvelope(id, this.#deviceId(row), state.attemptId, now, reason),
      }
      this.store.outbox.append({
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        payload,
      })
      this.store.audit(principalActor(actor), 'task.cancel.requested', `task:${id}`, {
        reason: reason ?? null,
        status: state.status,
        attemptId: state.attemptId,
      })
      enqueued = true
      return { accepted: true, cancelRequested: true, status: state.status }
    })

    if (enqueued) this.#kickDrain()
    return result
  }

  // -------------------------------------------------------------------------
  // manual resolution
  // -------------------------------------------------------------------------

  /**
   * Resolve an `uncertain` Task with human/verification evidence. Timeouts can
   * never infer this transition (docs/21 §4.3).
   */
  resolve(
    taskId: TaskId,
    to: TerminalTaskStatus,
    by: 'human' | 'verification',
    rationale: string,
    principal: Principal,
  ): TaskView {
    const id = parseTaskId(taskId)
    const actor = parsePrincipal(principal)
    const parsedEvidence = receiptEvidenceSchema.safeParse({
      kind: 'resolution',
      to,
      by,
      rationale,
    })
    if (!parsedEvidence.success) {
      throw new TaskError('invalid_request', 'resolution evidence is not valid', {
        to,
        by,
      })
    }

    const outcome = this.store.withTx(() => {
      const row = this.#repo.get('get_task', id)
      if (row === undefined) {
        return {
          ok: false as const,
          error: new TaskError('not_found', 'task does not exist', { taskId: id }),
        }
      }
      const state = this.#state(row)
      if (state.status !== 'uncertain') {
        this.store.audit(principalActor(actor), 'task.resolve.denied', `task:${id}`, {
          status: state.status,
          reason: 'only uncertain tasks may be resolved',
        })
        return {
          ok: false as const,
          error: new TaskError(
            'invalid_state',
            'only uncertain tasks may be resolved',
            { taskId: id, status: state.status },
          ),
        }
      }

      const result = this.#applyEvidence(row, parsedEvidence.data, {
        actor: principalActor(actor),
        appliedAction: 'task.resolve',
        attemptId: state.attemptId,
      })
      if (!result.applied || result.task === undefined) {
        return {
          ok: false as const,
          error: new TaskError('invalid_state', 'resolution was not applied', {
            taskId: id,
          }),
        }
      }
      return { ok: true as const, task: result.task }
    })

    if (!outcome.ok) throw outcome.error
    this.#notifyTerminal(outcome.task)
    return outcome.task
  }

  // -------------------------------------------------------------------------
  // stalled
  // -------------------------------------------------------------------------

  /**
   * Mark queued Tasks whose dispatch deadline passed while delivery is still
   * `pending` (never handed to a live socket). A `sent`-but-unacked Task is
   * held by the peer, not stalled (docs/21 §4.2, §4.3, §5). `stalled` is a
   * fact flag; status is untouched.
   */
  sweepStalled(now = new Date(this.#now())): TaskId[] {
    if (!Number.isFinite(now.getTime())) {
      throw new TaskError('invalid_request', 'stalled sweep time is invalid')
    }
    const at = now.toISOString()

    return this.store.withTx(() => {
      const rows = this.#repo.all('list_due_stalled', at)
      const stalled: TaskId[] = []
      for (const row of rows) {
        const taskId = taskIdSchema.parse(str(row, 'task_id'))
        const updated = this.#repo.run('set_stalled', at, taskId)
        if (Number(updated.changes) !== 1) continue
        this.store.audit('control:tasks', 'task.stalled', `task:${taskId}`, {
          deadline: optionalStr(row, 'deadline') ?? null,
          sweptAt: at,
          attemptId: str(row, 'attempt_id'),
        })
        stalled.push(taskId)
      }
      return stalled
    })
  }

  // -------------------------------------------------------------------------
  // queries
  // -------------------------------------------------------------------------

  get(taskId: TaskId): TaskView | undefined {
    const row = this.#repo.get('get_task', taskId)
    return row === undefined ? undefined : this.#view(row)
  }

  list(filter: TaskListFilter = {}): TaskView[] {
    const limit = filter.limit ?? DEFAULT_LIST_LIMIT
    if (!Number.isInteger(limit) || limit <= 0) {
      throw new TaskError('invalid_request', 'list limit must be a positive integer')
    }
    return this.#repo
      .all('list_tasks')
      .map((row) => this.#view(row))
      .filter((view) => {
        const task = view.task
        if (filter.status !== undefined && task.status !== filter.status) return false
        if (filter.kind !== undefined && task.kind !== filter.kind) return false
        if (filter.runtime !== undefined && task.runtime !== filter.runtime) return false
        if (filter.delivery !== undefined && task.delivery !== filter.delivery) return false
        if (filter.stalled !== undefined && task.stalled !== filter.stalled) return false
        if (
          filter.cancelRequested !== undefined &&
          task.cancelRequested !== filter.cancelRequested
        ) {
          return false
        }
        if (
          filter.deviceId !== undefined &&
          task.dispatchTarget.deviceId !== filter.deviceId
        ) {
          return false
        }
        return true
      })
      .slice(0, limit)
  }

  // -------------------------------------------------------------------------
  // row mapping
  // -------------------------------------------------------------------------

  #state(row: Row): TaskState {
    return {
      taskId: taskIdSchema.parse(str(row, 'task_id')),
      status: taskStatusSchema.parse(str(row, 'status')),
      cancelRequested: num(row, 'cancel_requested') === 1,
      attemptId: str(row, 'attempt_id'),
      attemptToken: num(row, 'attempt_token'),
    }
  }

  #deviceId(row: Row): DispatchTarget['deviceId'] {
    return dispatchTargetSchema.parse(
      JSON.parse(str(row, 'dispatch_target_json')),
    ).deviceId
  }

  /**
   * Approval epoch to echo on a newly authored v2 envelope. `0` means "offline
   * at authoring"; the transport binds the live epoch at delivery, which is an
   * anti-replay echo rather than an authorization decision.
   */
  #admissionRevisionFor(deviceId: string): number {
    return this.#transport.getAdmissionRevision?.(deviceId) ?? 0
  }

  #view(row: Row): TaskView {
    const taskId = taskIdSchema.parse(str(row, 'task_id'))
    const requestKey = requestKeySchema.parse({
      key: str(row, 'request_key'),
      requestHash: str(row, 'request_hash'),
      callerScope: str(row, 'caller_scope'),
    })
    const origin = JSON.parse(str(row, 'origin_json')) as TaskOrigin
    const executionSnapshot = JSON.parse(
      str(row, 'snapshot_json'),
    ) as ExecutionSnapshot
    const dispatchTarget = dispatchTargetSchema.parse(
      JSON.parse(str(row, 'dispatch_target_json')),
    )
    const principal = principalSchema.parse(
      JSON.parse(str(row, 'principal_json')),
    )
    const peerPolicyJson = optionalStr(row, 'peer_policy_json')
    const peerPolicy =
      peerPolicyJson === undefined
        ? undefined
        : peerPolicySchema.parse(JSON.parse(peerPolicyJson))
    const replyToTaskId = optionalStr(row, 'reply_to_task_id')
    const attemptId = attemptIdSchema.parse(str(row, 'attempt_id'))

    const attempts = this.#repo
      .all('list_attempts', taskId)
      .map((attemptRow) => this.#attemptView(attemptRow))
    const current = attempts.find((attempt) => attempt.attemptId === attemptId)
    if (current === undefined) {
      throw new Error(`task ${taskId} points at missing attempt ${attemptId}`)
    }

    const task = taskDtoSchema.parse({
      taskId,
      kind: str(row, 'kind'),
      runtime: str(row, 'runtime'),
      status: str(row, 'status'),
      delivery: taskDeliverySchema.parse(str(row, 'delivery')),
      cancelRequested: num(row, 'cancel_requested') === 1,
      stalled: num(row, 'stalled') === 1,
      attemptId,
      requestKey,
      rootInteractionId: str(row, 'root_interaction_id'),
      ...(replyToTaskId === undefined ? {} : { replyToTaskId }),
      dispatchTarget,
      principal,
      ...(peerPolicy === undefined ? {} : { peerPolicy }),
      prompt: str(row, 'prompt'),
      createdAt: str(row, 'created_at'),
      updatedAt: str(row, 'updated_at'),
    })

    const deadline = optionalStr(row, 'deadline')
    const outboxRowId = row.outbox_row_id
    return {
      task,
      origin,
      executionSnapshot,
      ...(deadline === undefined ? {} : { deadline }),
      ...(typeof outboxRowId === 'number' ? { outboxRowId } : {}),
      attempt: current,
      attempts,
    }
  }

  #attemptView(row: Row): TaskAttemptView {
    return {
      attemptId: attemptIdSchema.parse(str(row, 'attempt_id')),
      taskId: taskIdSchema.parse(str(row, 'task_id')),
      token: num(row, 'token'),
      state: str(row, 'state') as TaskAttemptState,
      createdAt: str(row, 'created_at'),
      updatedAt: str(row, 'updated_at'),
    }
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Re-export the DTO type for callers that only need the wire shape. */
export type { TaskDto }
