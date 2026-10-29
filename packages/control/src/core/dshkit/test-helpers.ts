/**
 * dshkit 单测用的内存 DSH 驱动。
 *
 * 它按真实 DSH 的可观测语义实现驱动接缝（连续 seq、turn 边界、cancel 产生
 * `turn/end.reason=aborted`、归档不改日志），供驱动契约测试与服务测试使用。
 * 这不是"测 mock 自己"：契约测试断言的是 dshkit 对驱动的要求，RV-4 脚本再
 * 用同一组语义打真实 DSH。
 *
 * @module @starhive/control/core/dshkit/test-helpers
 */
import { DshKitError } from './errors.js'
import type {
  DshCancelObservation,
  DshCreateSessionOptions,
  DshDriver,
  DshEvent,
  DshPromptOptions,
  DshPromptOutcome,
  DshResumeSessionOptions,
  DshSessionHandle,
  DshSessionStat,
  DshToolDefinition,
  DshToolDisposer,
  DshToolRegistrationOptions,
  DshTranscriptPage,
  DshTurnEndReason,
} from './types.js'

interface MockSession {
  readonly id: string
  readonly events: DshEvent[]
  live: boolean
  archived: boolean
  turn: number
  pending?: {
    readonly turn: number
    settle(outcome: DshPromptOutcome): void
    fail(error: Error): void
  }
}

/** 可在多个 mock 驱动实例间共享，用来模拟"进程重启后 resume"。 */
export class MockStore {
  readonly sessions = new Map<string, MockSession>()
  readonly tools = new Map<string, DshToolDefinition>()

  session(id: string): MockSession {
    const session = this.sessions.get(id)
    if (session === undefined) {
      throw new DshKitError('session_not_found', `session ${id} does not exist`)
    }
    return session
  }

  append(
    session: MockSession,
    type: string,
    data: Record<string, unknown>,
  ): DshEvent {
    const event: DshEvent = {
      type,
      seq: session.events.length,
      time: 1_700_000_000_000 + session.events.length,
      data,
    }
    session.events.push(event)
    return event
  }

  appendTurnEnd(session: MockSession, turn: number, reason: DshTurnEndReason): DshEvent {
    return this.append(session, 'turn/end', { turn, reason })
  }
}

function requireLive(store: MockStore, session: DshSessionHandle): MockSession {
  const record = store.sessions.get(session.sessionId)
  if (record === undefined) {
    throw new DshKitError('session_not_found', `session ${session.sessionId} does not exist`)
  }
  if (!record.live) {
    throw new DshKitError(
      'session_not_found',
      `session ${session.sessionId} is not live; resume it first`,
    )
  }
  return record
}

/** 内存驱动；`store` 可跨实例共享以模拟重启。 */
export class MockDshDriver implements DshDriver {
  readonly store: MockStore

  constructor(store: MockStore = new MockStore()) {
    this.store = store
  }

  async createSession(options: DshCreateSessionOptions): Promise<DshSessionHandle> {
    const sessionId = options.sessionId ?? `mock-${this.store.sessions.size + 1}`
    if (this.store.sessions.has(sessionId)) {
      throw new DshKitError('session_create_failed', `session ${sessionId} already exists`)
    }
    const record: MockSession = {
      id: sessionId,
      events: [],
      live: true,
      archived: false,
      turn: 0,
    }
    this.store.sessions.set(sessionId, record)
    return { sessionId, agent: { sessionId } }
  }

  async resumeSession(options: DshResumeSessionOptions): Promise<DshSessionHandle> {
    const record = this.store.sessions.get(options.sessionId)
    if (record === undefined) {
      throw new DshKitError('session_not_found', `session ${options.sessionId} does not exist`)
    }
    if (record.live) {
      throw new DshKitError('resume_failed', `session ${options.sessionId} is already live`)
    }
    record.live = true
    return { sessionId: options.sessionId, agent: { sessionId: options.sessionId } }
  }

  async disposeSession(session: DshSessionHandle): Promise<void> {
    const record = this.store.sessions.get(session.sessionId)
    if (record === undefined) return
    if (record.pending !== undefined) {
      record.pending.fail(
        new DshKitError('prompt_failed', `session ${session.sessionId} disposed while prompting`),
      )
      record.pending = undefined
    }
    record.live = false
  }

  async prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome> {
    const record = requireLive(this.store, session)
    if (record.pending !== undefined) {
      throw new DshKitError('prompt_failed', `session ${session.sessionId} already has a pending turn`)
    }
    record.turn += 1
    const turn = record.turn
    this.store.append(record, 'turn/start', { turn })
    this.store.append(record, 'user/message', {
      id: `user-${turn}`,
      role: 'user',
      content: [{ type: 'text', text: options.text }],
      source: { kind: 'user' },
    })

    if (options.text.includes('slow') || options.text.includes('hang')) {
      return new Promise<DshPromptOutcome>((resolve, reject) => {
        record.pending = {
          turn,
          settle: resolve,
          fail: reject,
        }
      })
    }

    const assistantText = `mock ok ${turn}`
    this.store.append(record, 'assistant/message', {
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
    const reason: DshTurnEndReason = { kind: 'completed' }
    this.store.appendTurnEnd(record, turn, reason)
    return { requestId: options.requestId, turn, reason, assistantText }
  }

  async cancel(
    session: DshSessionHandle,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<DshCancelObservation> {
    const startedAt = Date.now()
    const record = requireLive(this.store, session)
    if (options.signal?.aborted === true) {
      throw new DshKitError('cancel_failed', 'cancel was aborted by the caller')
    }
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
    const reason: DshTurnEndReason = { kind: 'aborted', reason: { kind: 'user' } }
    this.store.appendTurnEnd(record, pending.turn, reason)
    record.pending = undefined
    pending.settle({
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

  async readTranscript(
    sessionId: string,
    options: { readonly offset?: number; readonly limit?: number; readonly signal?: AbortSignal } = {},
  ): Promise<DshTranscriptPage> {
    const record = this.store.session(sessionId)
    const offset = options.offset ?? 0
    const limit = options.limit ?? 200
    const events = record.events.slice(offset, offset + limit + 1)
    const pageEvents = events.length > limit ? events.slice(0, limit) : events
    const lastSeq = pageEvents.length > 0 ? pageEvents[pageEvents.length - 1]?.seq : undefined
    return {
      events: pageEvents,
      nextSeq: lastSeq === undefined ? offset : lastSeq + 1,
      hasMore: events.length > limit,
    }
  }

  async statSession(sessionId: string): Promise<DshSessionStat | undefined> {
    const record = this.store.sessions.get(sessionId)
    if (record === undefined) return undefined
    return {
      eventCount: record.events.length,
      sizeBytes: record.events.length * 10,
      location: { kind: 'mock', path: `mock://sessions/${sessionId}` },
    }
  }

  async archiveSession(
    sessionId: string,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<void> {
    void options
    const record = this.store.session(sessionId)
    record.archived = true
  }

  isSessionArchived(sessionId: string): boolean {
    return this.store.sessions.get(sessionId)?.archived === true
  }

  registerTool(
    definition: DshToolDefinition,
    options?: DshToolRegistrationOptions,
  ): DshToolDisposer {
    void options
    if (this.store.tools.has(definition.name)) {
      throw new DshKitError(
        'tool_registration_failed',
        `tool ${definition.name} is already registered`,
      )
    }
    this.store.tools.set(definition.name, definition)
    return () => {
      if (this.store.tools.get(definition.name) === definition) {
        this.store.tools.delete(definition.name)
      }
    }
  }
}

/** 构造一个内存驱动；传入同一 `store` 可模拟进程重启。 */
export function createMockDriver(store: MockStore = new MockStore()): MockDshDriver {
  return new MockDshDriver(store)
}
