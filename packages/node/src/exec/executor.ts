/**
 * `starhive-node-exec` execution service (docs/21 §1.2, §4.2, §4.3, §5).
 *
 * Responsibilities:
 *   - lease acquisition and replay-idempotency per taskId;
 *   - `started` receipt before any side effect, then dsh/command execution;
 *   - cancellation evidence (aborted turn / supervised process exit) and
 *     uncertainty when the stop cannot be observed;
 *   - startup recovery: a `started`/`running` lease with no live execution
 *     becomes `uncertainty` and is never retried or taken over;
 *   - `event.batch` projection with a last-contiguous-seq cursor per stream.
 *
 * Receipts always go through node-core `send()` so the outbox persists them and
 * reconnects replay them. Message identities are deterministic
 * (`receipt:<task>:<attempt>:<kind>`) so replay cannot mint duplicate evidence.
 *
 * @module @starhive/node/exec/executor
 */
import { mkdirSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import {
  projectedEventSchema,
  streamCursorSchema,
  type EnvelopeOfType,
  type EventGap,
  type ReceiptEvidence,
  type ReconcileRequestPayload,
  type ReconcileResponsePayload,
  type ReconcileStreamCursor,
  type StreamCursor,
} from '@starhive/contracts'
import { CommandRunner } from './command-runner.js'
import type { EnvelopeDraft } from '../core/protocol.js'
import type { DshDriver, DshEvent, DshSessionHandle } from './dsh-adapter.js'
import { ExecError, normalizeExecError } from './errors.js'
import {
  ExecStore,
  type LeaseRow,
  type ReceiptRow,
} from './lease-store.js'
import type {
  CancelRequest,
  ExecCore,
  ExecInput,
  ExecLogger,
  ExecMode,
  ExecResultSummary,
  NodeExecOptions,
} from './types.js'

const NOOP_LOGGER: ExecLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const DEFAULT_KILL_TIMEOUT_MS = 2_000
const DEFAULT_CONFIRM_TIMEOUT_MS = 2_000
const DEFAULT_EVENT_PAGE_SIZE = 200

/** Evidence a node-side executor may claim as a transition. */
type TerminalEvidence = Exclude<
  ReceiptEvidence,
  { kind: 'started' } | { kind: 'resolution' }
>

interface ActiveExecution {
  readonly mode: ExecMode
  readonly attemptId: string
  cancelRequested: boolean
  /** Resolves once session creation settles (undefined on create failure). */
  readonly sessionReady: Promise<DshSessionHandle | undefined>
  resolveSession?: (session: DshSessionHandle | undefined) => void
  session?: DshSessionHandle
  runner?: CommandRunner
}

function makeActive(mode: ExecMode, attemptId: string): ActiveExecution {
  let resolveSession: ((session: DshSessionHandle | undefined) => void) | undefined
  const sessionReady = new Promise<DshSessionHandle | undefined>((resolve) => {
    resolveSession = resolve
  })
  return { mode, attemptId, cancelRequested: false, sessionReady, resolveSession }
}

/** Opaque cursor encoding: `{streamId, seq}` as JSON. */
export function encodeEventCursor(streamId: string, seq: number): StreamCursor {
  return streamCursorSchema.parse(JSON.stringify({ streamId, seq }))
}

/** Inverse of {@link encodeEventCursor}; tolerant of foreign cursors. */
export function decodeEventCursor(cursor: string): { streamId: string; seq: number } | undefined {
  try {
    const parsed = JSON.parse(cursor) as { streamId?: unknown; seq?: unknown }
    if (typeof parsed.streamId !== 'string' || typeof parsed.seq !== 'number') return undefined
    if (!Number.isInteger(parsed.seq) || parsed.seq < 0) return undefined
    return { streamId: parsed.streamId, seq: parsed.seq }
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeIso(time: number): string {
  const date = new Date(time)
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString()
}

function projectEvent(streamId: string, epoch: number, event: DshEvent) {
  return projectedEventSchema.parse({
    streamId,
    epoch,
    seq: event.seq,
    type: event.type,
    occurredAt: safeIso(event.time),
    data: isRecord(event.data) ? { ...event.data } : {},
  })
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '_')
}

/**
 * Lift the required `payload.input` object (contracts dispatch input).
 *
 * The wire uses `mode: 'session' | 'command' | 'message'`; node-exec's internal
 * executor mode is `'dsh' | 'command'`. `session` and `message` both run through
 * the DSH adapter, so normalize them to `'dsh'`. The execution text still comes
 * from `payload.prompt`.
 */
export function extractExecInput(payload: unknown): ExecInput | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const input = (payload as { readonly input?: unknown }).input
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const mode = (input as { readonly mode?: unknown }).mode
  if (mode === 'session' || mode === 'message') {
    return { ...(input as ExecInput), mode: 'dsh' }
  }
  return input as ExecInput
}

/** The node-side executor; one instance owns one lease ledger. */
export class NodeExecService {
  readonly store: ExecStore

  private readonly core: ExecCore
  private readonly driver: DshDriver
  private readonly logger: ExecLogger
  private readonly workRoot: string
  private readonly killTimeoutMs: number
  private readonly confirmTimeoutMs: number
  private readonly eventPageSize: number
  private readonly active = new Map<string, ActiveExecution>()
  private readonly unsubscribers: Array<() => void> = []
  /** Receipt/event sink; the secure bridge replaces the v1 core.send path. */
  private envelopeSink: (draft: EnvelopeDraft) => unknown
  private started = false
  private closed = false

  constructor(options: NodeExecOptions) {
    this.core = options.core
    this.driver = options.driver
    this.logger = options.logger ?? NOOP_LOGGER
    this.envelopeSink = (draft) => this.core.send(draft)
    const derivedDir = deriveBaseDir(options)
    this.store = new ExecStore({
      path: options.databasePath ?? join(derivedDir, 'exec.db'),
      logger: this.logger,
    })
    this.workRoot = options.workRoot ?? join(derivedDir, 'work')
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS
    this.confirmTimeoutMs = options.confirmTimeoutMs ?? DEFAULT_CONFIRM_TIMEOUT_MS
    this.eventPageSize = options.eventPageSize ?? DEFAULT_EVENT_PAGE_SIZE
  }

  /**
   * Route receipts/event batches through a different transport (WP05 secure
   * bridge). Idempotent; `close()` does not restore the previous sink.
   */
  setEnvelopeSink(sink: (draft: EnvelopeDraft) => unknown): void {
    this.envelopeSink = sink
  }

  /**
   * Register dispatch/cancel handlers and run crash recovery.
   *
   * Recovery runs before any new handler can start work, so a stale lease can
   * never be mistaken for a live execution. Idempotent.
   */
  start(): void {
    if (this.started) return
    this.started = true
    // The secure bridge constructs the service with a minimal core that only
    // supplies identity/paths; durable handlers are registered on the secure
    // client instead, so v1 handler registration is conditional.
    if (typeof this.core.on === 'function') {
      this.unsubscribers.push(
        this.core.on('task.dispatch', (envelope) =>
          this.handleDispatch(envelope, extractExecInput(envelope.payload)),
        ),
        this.core.on('task.cancel', (envelope) => this.handleCancel(envelope.payload)),
      )
    }
    if (this.core.setReconcileSource !== undefined) {
      this.unsubscribers.push(
        this.core.setReconcileSource((request) => this.reconcile(request)),
      )
    }
    this.recover()
  }

  /**
   * Answer `sync.reconcile` from the durable projected-event ledger.
   *
   * Only contiguous events starting at `fromSeq` are returned. When the ledger
   * cannot supply the requested start (unknown stream, pruned history, or an
   * internal hole), the range is reported as a gap instead of being skipped.
   */
  reconcile(request: ReconcileRequestPayload): ReconcileResponsePayload {
    const events: ReconcileResponsePayload['events'] = []
    const nextCursors: ReconcileStreamCursor[] = []
    const gaps: EventGap[] = []
    let remaining = request.maxEvents

    for (const stream of request.streams) {
      const cursor = this.store.getStreamCursor(stream.streamId)
      const epoch = this.store.latestStreamEpoch(stream.streamId)
      const available = this.store.listStreamEvents(
        stream.streamId,
        stream.fromSeq,
        remaining,
        epoch,
      )
      const beforeGaps = gaps.length
      let lastSeq = Math.max(0, stream.fromSeq - 1)

      if (available.length === 0) {
        if (cursor !== undefined && cursor.seq >= stream.fromSeq) {
          gaps.push({
            streamId: stream.streamId,
            fromSeq: stream.fromSeq,
            toSeq: cursor.seq,
            reason: 'source_unavailable',
          })
        } else if (cursor === undefined) {
          gaps.push({
            streamId: stream.streamId,
            fromSeq: stream.fromSeq,
            toSeq: stream.fromSeq,
            reason: 'stream_unknown',
          })
        }
      } else {
        const first = available[0]
        if (first !== undefined && first.seq > stream.fromSeq) {
          gaps.push({
            streamId: stream.streamId,
            fromSeq: stream.fromSeq,
            toSeq: first.seq - 1,
            reason: 'source_unavailable',
          })
        }

        let expected = first?.seq ?? stream.fromSeq
        for (const event of available) {
          if (event.seq !== expected) {
            gaps.push({
              streamId: stream.streamId,
              fromSeq: expected,
              toSeq: event.seq - 1,
              reason: 'ledger_gap',
            })
            expected = event.seq
          }
          events.push(event)
          lastSeq = event.seq
          expected = event.seq + 1
          remaining -= 1
          if (remaining <= 0) break
        }
      }

      // A gap means the cursor must not claim continuity past the hole: resume
      // from the caller's previous position instead of advancing.
      nextCursors.push({
        streamId: stream.streamId,
        cursor: encodeEventCursor(
          stream.streamId,
          gaps.length > beforeGaps ? Math.max(0, stream.fromSeq - 1) : lastSeq,
        ),
      })
    }

    return {
      events,
      nextCursors,
      ...(gaps.length === 0 ? {} : { gaps }),
    }
  }

  /**
   * Startup sweep: leases that were executing when the process died become
   * `uncertainty`. No automatic retry, no takeover (docs/21 §4.2, §4.3).
   */
  recover(): number {
    let recovered = 0
    for (const lease of this.store.listRecoverable()) {
      if (this.active.has(lease.taskId)) continue
      // dsh mode defers `started` until the native session exists. A crash
      // before that point must still let control observe queued→running before
      // the terminal uncertainty; replay/insert the started fact first.
      const started =
        this.store.getReceipt(lease.taskId, 'started') ??
        this.store.recordReceipt({
          taskId: lease.taskId,
          attemptId: lease.attemptId,
          kind: 'started',
          evidence: { kind: 'started' },
        })
      this.deliver(started)
      const claim = this.store.claimTerminal({
        taskId: lease.taskId,
        attemptId: lease.attemptId,
        evidence: { kind: 'uncertainty' },
        summary: {
          mode: lease.mode,
          error: 'node restarted with an unfinished lease; execution not retried',
        },
      })
      if (!claim.ok) {
        this.logger.warn('[starhive-node-exec] lease could not be marked uncertain', {
          taskId: lease.taskId,
          reason: claim.reason,
        })
        continue
      }
      this.deliver(claim.receipt)
      recovered += 1
      this.logger.warn('[starhive-node-exec] unfinished lease reported as uncertainty', {
        taskId: lease.taskId,
        attemptId: lease.attemptId,
      })
    }
    return recovered
  }

  // -------------------------------------------------------------------------
  // dispatch
  // -------------------------------------------------------------------------

  async handleDispatch(
    envelope: EnvelopeOfType<'task.dispatch'>,
    input?: ExecInput,
  ): Promise<void> {
    const payload = envelope.payload
    // The registered handler already lifts an optional payload.input; direct
    // callers (tests, future contract increments) get the same convenience.
    const execInput = input ?? extractExecInput(payload)
    const existing = this.store.getLease(payload.taskId)

    if (existing !== undefined) {
      if (existing.status === 'started' || existing.status === 'running') {
        // Duplicate delivery while executing: never start a second attempt.
        this.logger.info('[starhive-node-exec] duplicate dispatch ignored (executing)', {
          taskId: payload.taskId,
          attemptId: existing.attemptId,
        })
        return
      }
      if (existing.status === 'uncertain') {
        // No automatic takeover; only control's resolution clears uncertainty.
        this.logger.warn('[starhive-node-exec] dispatch ignored for uncertain task', {
          taskId: payload.taskId,
        })
        return
      }
      // Terminal: replay the stored terminal evidence with its stable identity.
      const receipt = this.store.getTerminalReceipt(payload.taskId)
      if (receipt !== undefined) this.deliver(receipt)
      return
    }

    const mode = this.resolveMode(payload.runtime, execInput)
    const lease = this.store.createLease({
      taskId: payload.taskId,
      attemptId: payload.attemptId,
      runtime: payload.runtime,
      mode,
      dispatchMessageId: envelope.messageId,
    })
    if (lease.attemptId !== payload.attemptId || lease.status !== 'started') {
      // A concurrent dispatch won the lease; nothing to do.
      return
    }

    // dsh defers `started` until the driver session exists so the receipt can
    // carry its nativeSessionId; command/unsupported modes have no session and
    // report started before any side effect.
    if (mode !== 'dsh') this.sendStarted(lease)

    if (!this.store.markRunning(payload.taskId, payload.attemptId)) {
      // Lost the lease to a cancel/claim between start and run.
      return
    }

    const execution = makeActive(mode, payload.attemptId)
    this.active.set(payload.taskId, execution)
    try {
      await this.execute(lease, payload, execInput, execution)
    } catch (error) {
      const normalized = normalizeExecError(error, 'command_failed')
      this.logger.error('[starhive-node-exec] execution failed unexpectedly', {
        taskId: payload.taskId,
        code: normalized.code,
        error: normalized.message,
      })
      this.claimTerminal(
        payload.taskId,
        payload.attemptId,
        { kind: 'uncertainty' },
        { mode, error: normalized.message },
      )
    } finally {
      if (this.active.get(payload.taskId) === execution) this.active.delete(payload.taskId)
    }
  }

  private resolveMode(runtime: string, input: ExecInput | undefined): ExecMode {
    if (input?.mode !== undefined) return input.mode
    if (input?.command !== undefined) return 'command'
    if (runtime === 'dsh') return 'dsh'
    if (runtime === 'command') return 'command'
    return 'unsupported'
  }

  private async execute(
    lease: LeaseRow,
    payload: EnvelopeOfType<'task.dispatch'>['payload'],
    input: ExecInput | undefined,
    execution: ActiveExecution,
  ): Promise<void> {
    if (execution.mode === 'command') {
      await this.executeCommand(lease, input, execution)
      return
    }
    if (execution.mode === 'dsh') {
      await this.executeDsh(lease, payload, input, execution)
      return
    }
    this.claimTerminal(
      payload.taskId,
      payload.attemptId,
      { kind: 'result', outcome: 'failed', artifacts: [] },
      { mode: 'unsupported', outcome: 'failed', error: `unsupported runtime: ${payload.runtime}` },
    )
  }

  // -------------------------------------------------------------------------
  // dsh
  // -------------------------------------------------------------------------

  private async executeDsh(
    lease: LeaseRow,
    payload: EnvelopeOfType<'task.dispatch'>['payload'],
    input: ExecInput | undefined,
    execution: ActiveExecution,
  ): Promise<void> {
    const taskId = payload.taskId
    const attemptId = payload.attemptId
    let workDir: string
    try {
      workDir = this.workDirFor(taskId, attemptId)
    } catch (error) {
      this.sendStarted(lease)
      this.claimTerminal(taskId, attemptId, { kind: 'uncertainty' }, {
        mode: 'dsh',
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }
    let session: DshSessionHandle
    try {
      session =
        input?.sessionId === undefined
          ? await this.driver.createSession({
              sessionId: undefined,
              cwd: workDir,
              ...(input?.agentPreset === undefined ? {} : { agentPreset: input.agentPreset }),
              ...(input?.provider === undefined ? {} : { provider: input.provider }),
              ...(input?.model === undefined ? {} : { model: input.model }),
              ...(input?.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: input.reasoningEffort }),
            })
          : await this.driver.resumeSession({
              sessionId: input.sessionId,
              ...(input?.provider === undefined ? {} : { provider: input.provider }),
              ...(input?.model === undefined ? {} : { model: input.model }),
              ...(input?.reasoningEffort === undefined
                ? {}
                : { reasoningEffort: input.reasoningEffort }),
            })
    } catch (error) {
      execution.resolveSession?.(undefined)
      this.sendStarted(lease)
      const message = error instanceof Error ? error.message : String(error)
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'result', outcome: 'failed', artifacts: [] },
        { mode: 'dsh', outcome: 'failed', workDir, error: message },
      )
      return
    }
    execution.session = session
    execution.resolveSession?.(session)
    // The wire sees `started` only once a native session exists, so control can
    // back-link it to the Conversation (docs/21 §4.4).
    this.sendStarted(lease, session.sessionId)

    if (execution.cancelRequested) {
      // Cancelled during session setup: no prompt was injected, but the wire
      // already saw `started`. A stop claim is not observable, so be honest.
      await this.disposeQuietly(session)
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'uncertainty' },
        { mode: 'dsh', sessionId: session.sessionId, workDir, error: 'cancelled before prompt' },
      )
      return
    }

    try {
      const outcome = await this.driver.prompt(session, {
        text: payload.prompt,
        requestId: attemptId,
      })
      const epoch = input?.epoch ?? 0
      try {
        await this.flushEvents(session.sessionId, taskId, attemptId, epoch)
      } catch (error) {
        this.logger.warn('[starhive-node-exec] event projection failed', {
          taskId,
          streamId: session.sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }

      const reason = outcome.reason?.kind ?? null
      const summary: ExecResultSummary = {
        mode: 'dsh',
        sessionId: session.sessionId,
        turn: outcome.turn,
        reason,
        assistantText: outcome.assistantText,
        workDir,
      }
      if (reason === 'aborted') {
        this.claimTerminal(taskId, attemptId, { kind: 'stop', source: 'llm_turn_aborted' }, summary)
      } else if (reason === 'completed') {
        this.claimTerminal(
          taskId,
          attemptId,
          { kind: 'result', outcome: 'succeeded', artifacts: [] },
          { ...summary, outcome: 'succeeded' },
        )
      } else {
        this.claimTerminal(
          taskId,
          attemptId,
          { kind: 'result', outcome: 'failed', artifacts: [] },
          { ...summary, outcome: 'failed' },
        )
      }
    } catch (error) {
      // The turn may have partially run; side effects are unknown.
      const message = error instanceof Error ? error.message : String(error)
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'uncertainty' },
        { mode: 'dsh', sessionId: session.sessionId, workDir, error: message },
      )
    } finally {
      await this.disposeQuietly(session)
    }
  }

  private async disposeQuietly(session: DshSessionHandle): Promise<void> {
    try {
      await this.driver.disposeSession(session)
    } catch (error) {
      this.logger.warn('[starhive-node-exec] session dispose failed', {
        sessionId: session.sessionId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  // -------------------------------------------------------------------------
  // command
  // -------------------------------------------------------------------------

  private async executeCommand(
    lease: LeaseRow,
    input: ExecInput | undefined,
    execution: ActiveExecution,
  ): Promise<void> {
    const taskId = lease.taskId
    const attemptId = lease.attemptId
    const workDir = this.workDirFor(taskId, attemptId)
    if (input?.command === undefined || input.command.length === 0) {
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'result', outcome: 'failed', artifacts: [] },
        { mode: 'command', workDir, error: 'missing command input' },
      )
      return
    }
    if (input.args !== undefined && !input.args.every((arg) => typeof arg === 'string')) {
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'result', outcome: 'failed', artifacts: [] },
        { mode: 'command', workDir, error: 'command args must be strings' },
      )
      return
    }
    const cwd = this.resolveCommandCwd(workDir, input.cwd)
    const runner = new CommandRunner(
      { command: input.command, args: input.args ?? [], cwd },
      {
        killTimeoutMs: this.killTimeoutMs,
        confirmTimeoutMs: this.confirmTimeoutMs,
      },
    )
    execution.runner = runner

    const exit = await runner.start()
    if (execution.cancelRequested) {
      // The cancel handler observed the supervised exit and owns the stop
      // evidence; racing it with a result would make the outcome nondeterministic.
      return
    }
    const summary: ExecResultSummary = {
      mode: 'command',
      exitCode: exit.exitCode,
      signal: exit.signal,
      workDir: cwd,
      stdoutTail: exit.stdout,
      stderrTail: exit.stderr,
      ...(exit.error === undefined ? {} : { error: exit.error }),
    }
    if (exit.exitCode === 0) {
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'result', outcome: 'succeeded', artifacts: [] },
        { ...summary, outcome: 'succeeded' },
      )
    } else {
      this.claimTerminal(
        taskId,
        attemptId,
        { kind: 'result', outcome: 'failed', artifacts: [] },
        { ...summary, outcome: 'failed' },
      )
    }
  }

  private resolveCommandCwd(workDir: string, requested: string | undefined): string {
    if (requested === undefined || requested.length === 0) return workDir
    const cwd = isAbsolute(requested) ? requested : resolve(workDir, requested)
    mkdirSync(cwd, { recursive: true })
    return cwd
  }

  private workDirFor(taskId: string, attemptId: string): string {
    const dir = join(this.workRoot, sanitizeSegment(taskId), sanitizeSegment(attemptId))
    mkdirSync(dir, { recursive: true })
    return dir
  }

  // -------------------------------------------------------------------------
  // cancel
  // -------------------------------------------------------------------------

  async handleCancel(payload: CancelRequest): Promise<void> {
    const lease = this.store.getLease(payload.taskId)

    if (lease === undefined) {
      const revoked = this.store.revokeBeforeExecution({
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      })
      if (revoked.ok) {
        this.deliver(revoked.receipt)
        return
      }
      this.logger.warn('[starhive-node-exec] cancel for unknown task not persisted', {
        taskId: payload.taskId,
        reason: revoked.reason,
      })
      return
    }

    if (lease.status === 'started') {
      const revoked = this.store.revokeBeforeExecution({
        taskId: payload.taskId,
        attemptId: payload.attemptId,
        ...(payload.reason === undefined ? {} : { reason: payload.reason }),
      })
      if (revoked.ok) {
        this.deliver(revoked.receipt)
      } else {
        this.logger.warn('[starhive-node-exec] cancel-before-execution rejected', {
          taskId: payload.taskId,
          reason: revoked.reason,
          status: revoked.status,
        })
      }
      return
    }

    if (lease.status !== 'running') {
      // Terminal/uncertain: late cancel is a no-op (control audits it).
      this.logger.info('[starhive-node-exec] cancel ignored', {
        taskId: payload.taskId,
        status: lease.status,
      })
      return
    }

    if (lease.attemptId !== payload.attemptId) {
      this.logger.warn('[starhive-node-exec] stale cancel ignored', {
        taskId: payload.taskId,
        cancelAttemptId: payload.attemptId,
        leaseAttemptId: lease.attemptId,
      })
      return
    }

    const execution = this.active.get(payload.taskId)
    if (execution === undefined) {
      // Running with no live execution after recovery should have been marked
      // uncertain at startup; be conservative if it is observed anyway.
      this.claimTerminal(payload.taskId, payload.attemptId, { kind: 'uncertainty' }, {
        mode: lease.mode,
        error: 'cancel could not find a live execution',
      })
      return
    }

    execution.cancelRequested = true
    if (execution.mode === 'dsh') {
      await this.cancelDsh(payload, execution)
    } else if (execution.mode === 'command') {
      await this.cancelCommand(payload, execution)
    } else {
      this.claimTerminal(payload.taskId, payload.attemptId, { kind: 'uncertainty' }, {
        mode: 'unsupported',
        error: 'cancel has no stop evidence for this mode',
      })
    }
  }

  private async cancelDsh(payload: CancelRequest, execution: ActiveExecution): Promise<void> {
    const session = await execution.sessionReady
    if (session === undefined) {
      // Session creation failed; the failed-result path owns the outcome.
      return
    }
    try {
      const observation = await this.driver.cancel(session)
      if (observation.observed === 'aborted') {
        this.claimTerminal(
          payload.taskId,
          payload.attemptId,
          { kind: 'stop', source: 'llm_turn_aborted' },
          {
            mode: 'dsh',
            sessionId: session.sessionId,
            turn: observation.turn,
            reason: observation.reason?.kind ?? null,
            ...(payload.reason === undefined ? {} : { error: payload.reason }),
          },
        )
      } else {
        this.claimTerminal(
          payload.taskId,
          payload.attemptId,
          { kind: 'uncertainty' },
          {
            mode: 'dsh',
            sessionId: session.sessionId,
            turn: observation.turn,
            reason: observation.reason?.kind ?? null,
            error: `cancel observed ${observation.observed}, not an aborted turn`,
          },
        )
      }
    } catch (error) {
      this.claimTerminal(
        payload.taskId,
        payload.attemptId,
        { kind: 'uncertainty' },
        {
          mode: 'dsh',
          sessionId: session.sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
      )
    }
  }

  private async cancelCommand(payload: CancelRequest, execution: ActiveExecution): Promise<void> {
    const runner = execution.runner
    if (runner === undefined) {
      this.claimTerminal(payload.taskId, payload.attemptId, { kind: 'uncertainty' }, {
        mode: 'command',
        error: 'cancel could not find a live process',
      })
      return
    }
    const exit = await runner.cancel()
    if (exit !== undefined && exit.confirmed) {
      this.claimTerminal(
        payload.taskId,
        payload.attemptId,
        { kind: 'stop', source: 'process_exit' },
        {
          mode: 'command',
          exitCode: exit.exitCode,
          signal: exit.signal,
          ...(payload.reason === undefined ? {} : { error: payload.reason }),
        },
      )
    } else {
      this.claimTerminal(payload.taskId, payload.attemptId, { kind: 'uncertainty' }, {
        mode: 'command',
        exitCode: exit?.exitCode ?? null,
        signal: exit?.signal ?? null,
        error: 'process termination was not confirmed',
      })
    }
  }

  // -------------------------------------------------------------------------
  // receipts / events
  // -------------------------------------------------------------------------

  private sendStarted(lease: LeaseRow, nativeSessionId?: string): void {
    const receipt = this.store.recordReceipt({
      taskId: lease.taskId,
      attemptId: lease.attemptId,
      kind: 'started',
      evidence: {
        kind: 'started',
        ...(nativeSessionId === undefined ? {} : { nativeSessionId }),
      },
    })
    this.deliver(receipt)
  }

  private claimTerminal(
    taskId: string,
    attemptId: string,
    evidence: TerminalEvidence,
    summary?: ExecResultSummary,
  ): boolean {
    let claim: ReturnType<ExecStore['claimTerminal']>
    try {
      claim = this.store.claimTerminal({
        taskId,
        attemptId,
        evidence,
        ...(summary === undefined ? {} : { summary }),
      })
    } catch (error) {
      // A teardown race must not turn into an unhandled rejection.
      this.logger.warn('[starhive-node-exec] terminal claim failed', {
        taskId,
        attemptId,
        evidence: evidence.kind,
        error: error instanceof Error ? error.message : String(error),
      })
      return false
    }
    if (!claim.ok) {
      this.logger.info('[starhive-node-exec] terminal evidence not applied', {
        taskId,
        attemptId,
        evidence: evidence.kind,
        reason: claim.reason,
      })
      return false
    }
    this.deliver(claim.receipt)
    return true
  }

  private deliver(receipt: ReceiptRow): void {
    this.envelopeSink({
      type: 'task.receipt',
      messageId: receipt.messageId,
      correlationId: receipt.taskId,
      payload: {
        taskId: receipt.taskId as EnvelopeOfType<'task.receipt'>['payload']['taskId'],
        attemptId: receipt.attemptId as EnvelopeOfType<'task.receipt'>['payload']['attemptId'],
        evidence: receipt.evidence,
      },
    })
  }

  private async flushEvents(
    streamId: string,
    taskId: string,
    attemptId: string,
    epoch: number,
  ): Promise<void> {
    let offset = 0
    const stored = this.store.getStreamCursor(streamId)
    if (stored !== undefined) {
      if (stored.epoch === epoch) offset = stored.seq + 1
      // A different epoch starts a new projection; the stream id is the key.
    }

    for (;;) {
      const page = await this.driver.readTranscript(streamId, {
        offset,
        limit: this.eventPageSize,
      })
      if (page.events.length === 0) return

      let expected = offset
      for (const event of page.events) {
        if (event.seq !== expected) {
          throw new ExecError(
            'dsh_transcript_failed',
            `non-contiguous transcript for ${streamId}: expected seq ${expected}, got ${event.seq}`,
          )
        }
        expected += 1
      }
      const lastSeq = expected - 1
      const events = page.events.map((event) => projectEvent(streamId, epoch, event))
      // Durable source first: reconcile may need this range even if the live
      // event.batch below never reaches control.
      this.store.appendStreamEvents(events)
      this.envelopeSink({
        type: 'event.batch',
        messageId: `events:${taskId}:${attemptId}:${offset}-${lastSeq}`,
        correlationId: taskId,
        payload: { events, nextCursor: encodeEventCursor(streamId, lastSeq) },
      })
      this.store.setStreamCursor(streamId, lastSeq, epoch)
      if (!page.hasMore) return
      offset = lastSeq + 1
    }
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /** Unregister handlers, terminate live processes, dispose sessions, close DB. */
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    for (const unsubscribe of this.unsubscribers.splice(0)) unsubscribe()
    const disposals: Promise<void>[] = []
    for (const execution of this.active.values()) {
      execution.runner?.terminate()
      if (execution.session !== undefined) disposals.push(this.disposeQuietly(execution.session))
    }
    this.active.clear()
    await Promise.allSettled(disposals)
    this.store.close()
  }
}

/** Base directory for exec.db/work when the caller did not pin paths. */
function deriveBaseDir(options: NodeExecOptions): string {
  if (options.home !== undefined && options.home.length > 0) return options.home
  const databasePath = options.core.config.databasePath
  if (databasePath !== ':memory:') {
    const lastSlash = Math.max(databasePath.lastIndexOf('/'), databasePath.lastIndexOf('\\'))
    if (lastSlash > 0) return databasePath.slice(0, lastSlash)
  }
  return join(process.cwd(), '.starhive-node-exec')
}
