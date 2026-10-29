/**
 * Test doubles for node-exec (not product code).
 *
 * `FakeExecCore` mirrors node-core's two contracts that matter here: `send()`
 * validates the envelope against `@starhive/contracts` and dedupes by
 * messageId; `on()` dispatches an inbound envelope once. `MockDshDriver`
 * implements the DSH seam with contiguous session events, turn/end reasons, and
 * observable cancel outcomes.
 *
 * @module @starhive/node/exec/test-helpers
 */
import {
  ENVELOPE_VERSION,
  deviceIdSchema,
  envelopeSchema,
  newAgentId,
  newAttemptId,
  newTaskId,
  type DispatchPayload,
  type Envelope,
  type EnvelopeOfType,
  type EnvelopeType,
  type CancelPayload,
} from '@starhive/contracts'
import type { EnvelopeDraft } from '../core/protocol.js'
import type {
  DshCancelObservation,
  DshCreateSessionOptions,
  DshDriver,
  DshEvent,
  DshPromptOptions,
  DshPromptOutcome,
  DshResumeSessionOptions,
  DshSessionHandle,
  DshTranscriptPage,
} from './dsh-adapter.js'
import type { ExecCore, ExecInput } from './types.js'

export const TEST_DEVICE_ID = deviceIdSchema.parse('dev_testnode')

type AnyHandler = (envelope: Envelope) => void | Promise<void>

/** In-memory envelope transport with contracts validation and messageId dedupe. */
export class FakeExecCore implements ExecCore {
  readonly config = { deviceId: TEST_DEVICE_ID, databasePath: ':memory:' }
  readonly sent: Envelope[] = []
  readonly sendCalls: EnvelopeDraft[] = []
  private readonly handlers = new Map<EnvelopeType, Set<AnyHandler>>()
  private inbound = 0

  send(draft: EnvelopeDraft): Envelope {
    this.sendCalls.push(draft)
    const raw: Record<string, unknown> = {
      v: ENVELOPE_VERSION,
      type: draft.type,
      messageId: draft.messageId ?? `msg-${this.sendCalls.length}`,
      correlationId: draft.correlationId ?? `corr-${this.sendCalls.length}`,
      sentAt: draft.sentAt ?? new Date().toISOString(),
      payload: draft.payload,
    }
    if (draft.deadline !== undefined) raw.deadline = draft.deadline
    const envelope = envelopeSchema.parse(raw)
    // node-core's outbox is keyed by messageId: a resend is not a second row.
    if (!this.sent.some((item) => item.messageId === envelope.messageId)) {
      this.sent.push(envelope)
    }
    return envelope
  }

  on<T extends EnvelopeType>(
    type: T,
    handler: (envelope: EnvelopeOfType<T>) => void | Promise<void>,
  ): () => void {
    const set = this.handlers.get(type) ?? new Set<AnyHandler>()
    set.add(handler as AnyHandler)
    this.handlers.set(type, set)
    return () => {
      set.delete(handler as AnyHandler)
      if (set.size === 0) this.handlers.delete(type)
    }
  }

  /** Deliver one inbound envelope through the registered handlers. */
  async emit<T extends EnvelopeType>(
    type: T,
    payload: EnvelopeOfType<T>['payload'],
  ): Promise<EnvelopeOfType<T>> {
    const envelope = envelopeSchema.parse({
      v: ENVELOPE_VERSION,
      type,
      messageId: `in-${++this.inbound}`,
      correlationId: `corr-in-${this.inbound}`,
      sentAt: new Date().toISOString(),
      payload,
    }) as EnvelopeOfType<T>
    for (const handler of [...(this.handlers.get(type) ?? [])]) await handler(envelope)
    return envelope
  }

  receipts(taskId?: string): EnvelopeOfType<'task.receipt'>[] {
    return this.sent.filter(
      (item): item is EnvelopeOfType<'task.receipt'> =>
        item.type === 'task.receipt' &&
        (taskId === undefined || item.payload.taskId === taskId),
    )
  }

  batches(): EnvelopeOfType<'event.batch'>[] {
    return this.sent.filter(
      (item): item is EnvelopeOfType<'event.batch'> => item.type === 'event.batch',
    )
  }
}

export interface MockDriverOptions {
  /** `pending` keeps the turn open until cancel/release. */
  promptMode?: 'complete' | 'pending' | 'fail'
  /** What `cancel()` observes while a turn is pending. */
  cancelObservation?: 'aborted' | 'idle' | 'other'
  /** When false, cancel leaves the pending prompt unresolved (uncertainty test). */
  cancelSettlesPrompt?: boolean
  createError?: Error
  resumeError?: Error
}

interface MockSession {
  id: string
  events: DshEvent[]
  live: boolean
  turn: number
  pending?: {
    turn: number
    resolve: (outcome: DshPromptOutcome) => void
    reject: (error: Error) => void
  }
}

/** In-memory DSH driver with deterministic, contiguous events. */
export class MockDshDriver implements DshDriver {
  readonly options: Required<Pick<MockDriverOptions, 'promptMode' | 'cancelObservation' | 'cancelSettlesPrompt'>>
  readonly createError?: Error
  readonly resumeError?: Error
  readonly sessions = new Map<string, MockSession>()
  readonly counters = {
    create: 0,
    resume: 0,
    prompt: 0,
    cancel: 0,
    dispose: 0,
    read: 0,
  }
  private sequence = 0

  constructor(options: MockDriverOptions = {}) {
    this.options = {
      promptMode: options.promptMode ?? 'complete',
      cancelObservation: options.cancelObservation ?? 'aborted',
      cancelSettlesPrompt: options.cancelSettlesPrompt ?? true,
    }
    this.createError = options.createError
    this.resumeError = options.resumeError
  }

  async createSession(options: DshCreateSessionOptions): Promise<DshSessionHandle> {
    this.counters.create += 1
    if (this.createError !== undefined) throw this.createError
    const sessionId = options.sessionId ?? `mock-session-${this.sessions.size + 1}`
    if (this.sessions.has(sessionId)) throw new Error(`session ${sessionId} already exists`)
    this.sessions.set(sessionId, {
      id: sessionId,
      events: [],
      live: true,
      turn: 0,
    })
    return { sessionId, agent: { sessionId } }
  }

  async resumeSession(options: DshResumeSessionOptions): Promise<DshSessionHandle> {
    this.counters.resume += 1
    if (this.resumeError !== undefined) throw this.resumeError
    const session = this.sessions.get(options.sessionId)
    if (session === undefined) throw new Error(`session ${options.sessionId} does not exist`)
    session.live = true
    return { sessionId: session.id, agent: { sessionId: session.id } }
  }

  async disposeSession(session: DshSessionHandle): Promise<void> {
    this.counters.dispose += 1
    const record = this.sessions.get(session.sessionId)
    if (record === undefined) return
    record.live = false
    if (record.pending !== undefined) {
      const pending = record.pending
      record.pending = undefined
      pending.reject(new Error(`session ${record.id} disposed while prompting`))
    }
  }

  async prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome> {
    this.counters.prompt += 1
    const record = this.requireLive(session.sessionId)
    record.turn += 1
    const turn = record.turn
    this.append(record, 'turn/start', { turn })
    this.append(record, 'user/message', {
      id: `user-${turn}`,
      role: 'user',
      content: [{ type: 'text', text: options.text }],
      source: { kind: 'user' },
    })

    if (this.options.promptMode === 'fail') {
      throw new Error('mock prompt failed')
    }
    if (this.options.promptMode === 'pending') {
      return new Promise<DshPromptOutcome>((resolve, reject) => {
        record.pending = { turn, resolve, reject }
      })
    }
    return this.completeTurn(record, turn)
  }

  async cancel(
    session: DshSessionHandle,
    _options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<DshCancelObservation> {
    this.counters.cancel += 1
    const startedAt = Date.now()
    const record = this.requireLive(session.sessionId)
    const pending = record.pending
    if (pending === undefined) {
      return {
        requested: true,
        observed: 'idle',
        turn: null,
        reason: null,
        elapsedMs: Date.now() - startedAt,
      }
    }
    if (!this.options.cancelSettlesPrompt) {
      return {
        requested: true,
        observed: this.options.cancelObservation,
        turn: pending.turn,
        reason: null,
        elapsedMs: Date.now() - startedAt,
      }
    }
    if (this.options.cancelObservation === 'aborted') {
      const reason = { kind: 'aborted', reason: { kind: 'user' } }
      this.append(record, 'turn/end', { turn: pending.turn, reason })
      record.pending = undefined
      pending.resolve({
        requestId: 'canceled',
        turn: pending.turn,
        reason,
        assistantText: null,
      })
      return {
        requested: true,
        observed: 'aborted',
        turn: pending.turn,
        reason,
        elapsedMs: Date.now() - startedAt,
      }
    }
    const reason = { kind: 'completed' }
    this.append(record, 'turn/end', { turn: pending.turn, reason })
    record.pending = undefined
    pending.resolve({
      requestId: 'canceled',
      turn: pending.turn,
      reason,
      assistantText: 'completed before cancel',
    })
    return {
      requested: true,
      observed: this.options.cancelObservation,
      turn: pending.turn,
      reason,
      elapsedMs: Date.now() - startedAt,
    }
  }

  async readTranscript(
    sessionId: string,
    options: { readonly offset?: number; readonly limit?: number; readonly signal?: AbortSignal } = {},
  ): Promise<DshTranscriptPage> {
    this.counters.read += 1
    const record = this.sessions.get(sessionId)
    if (record === undefined) throw new Error(`session ${sessionId} does not exist`)
    const offset = options.offset ?? 0
    const limit = options.limit ?? 200
    const events = record.events.slice(offset, offset + limit)
    const nextSeq = events.length === 0 ? offset : (events[events.length - 1]?.seq ?? offset) + 1
    return {
      events,
      nextSeq,
      hasMore: offset + events.length < record.events.length,
    }
  }

  /** Complete an open pending turn (test convenience). */
  release(sessionId: string, reasonKind: 'completed' | 'aborted' = 'completed'): void {
    const record = this.requireLive(sessionId)
    const pending = record.pending
    if (pending === undefined) return
    const reason = { kind: reasonKind, ...(reasonKind === 'aborted' ? { reason: { kind: 'user' } } : {}) }
    this.append(record, 'turn/end', { turn: pending.turn, reason })
    record.pending = undefined
    pending.resolve({
      requestId: 'released',
      turn: pending.turn,
      reason,
      assistantText: reasonKind === 'completed' ? 'released' : null,
    })
  }

  private completeTurn(record: MockSession, turn: number): DshPromptOutcome {
    const assistantText = `mock ok ${turn}`
    this.append(record, 'assistant/message', {
      turn,
      step: 1,
      message: {
        id: `assistant-${turn}`,
        role: 'assistant',
        content: [{ type: 'text', text: assistantText }],
        source: { kind: 'model', provider: 'mock', model: 'group/main' },
      },
      stream: [],
    })
    const reason = { kind: 'completed' }
    this.append(record, 'turn/end', { turn, reason })
    return { requestId: 'complete', turn, reason, assistantText }
  }

  private requireLive(sessionId: string): MockSession {
    const record = this.sessions.get(sessionId)
    if (record === undefined) throw new Error(`session ${sessionId} does not exist`)
    return record
  }

  private append(record: MockSession, type: string, data: Record<string, unknown>): DshEvent {
    const event: DshEvent = {
      type,
      seq: record.events.length,
      time: 1_700_000_000_000 + record.events.length,
      data,
    }
    record.events.push(event)
    this.sequence += 1
    return event
  }
}

export function dispatchPayload(overrides: Partial<DispatchPayload> = {}): DispatchPayload {
  const prompt = overrides.prompt ?? 'hello from control'
  return {
    taskId: overrides.taskId ?? newTaskId(),
    attemptId: overrides.attemptId ?? newAttemptId(),
    kind: overrides.kind ?? 'job',
    runtime: overrides.runtime ?? 'dsh',
    dispatchTarget:
      overrides.dispatchTarget ??
      {
        agentDefId: newAgentId(),
        version: 'v1',
        deviceId: TEST_DEVICE_ID,
      },
    prompt,
    input: overrides.input ?? { mode: 'session', prompt },
  }
}

export function cancelPayload(
  taskId: DispatchPayload['taskId'],
  attemptId: DispatchPayload['attemptId'],
  reason?: string,
): CancelPayload {
  return {
    taskId,
    attemptId,
    ...(reason === undefined ? {} : { reason }),
  }
}

export function dispatchEnvelope(
  overrides: Partial<DispatchPayload> = {},
): EnvelopeOfType<'task.dispatch'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.dispatch',
    messageId: `dispatch-${Math.random().toString(16).slice(2)}`,
    correlationId: `corr-${Math.random().toString(16).slice(2)}`,
    sentAt: new Date().toISOString(),
    payload: dispatchPayload(overrides),
  }) as EnvelopeOfType<'task.dispatch'>
}

/** Poll until `predicate` holds (test helpers run under a 10s vitest timeout). */
export async function waitFor(
  predicate: () => boolean,
  timeoutMs = 3_000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

/** `Input` alias re-exported so tests can annotate command inputs. */
export type { ExecInput }
