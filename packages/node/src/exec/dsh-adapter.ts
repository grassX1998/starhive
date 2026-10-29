/**
 * node 侧最小 DSH 适配层（docs/21 §1.2, §4.7, §5）。
 *
 * node 与 control 各自持有一份 DSH 适配层是设计允许的：两者不共享代码，
 * 漂移防线在各自仓库内独立生效（§4.7）。本文件是 node-exec **唯一**触碰
 * DSH 服务形态的地方，只覆盖执行器所需的最小面：
 *
 * - `agents.create` / `agents.resume` → 活会话句柄；
 * - `agent.followup` + `session/event` 的 `turn/end` → 一次 prompt 结果；
 * - `agent.cancel` → 观测 `turn/end.reason.kind === 'aborted'`；
 * - `sessionPersistence.open(id, 'read').read(offset, length)` → 事件分页。
 *
 * 字段与调用形状按 control `src/core/dshkit/types.ts` 顶部 path:line 取证核对
 * （DSH 0.2.2-alpha.2）：
 * `dsh-agent/lib/types/index.d.ts` 的 Create/ResumeAgentOptions、
 * `dsh-agent/lib/types/runtime-types.d.ts` 的 followup/whenIdle/cancel、
 * `dsh-session/lib/types/types.d.ts` 的 turn/end 与 `aborted`、
 * `dsh-session-persistence/lib/types/handle.d.ts` 的包含式 offset。
 *
 * 刻意不 import `@deepseek-ai/dsh-*`：宿主以结构化接口 `DshHostLike` 传入。
 *
 * @module @starhive/node/exec/dsh-adapter
 */
import { randomUUID } from 'node:crypto'
import { ExecError, normalizeExecError } from './errors.js'

/** One DSH session event; `seq` is contiguous from 0. */
export interface DshEvent {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Readonly<Record<string, unknown>>
}

/** Live session handle; `agent` is opaque to the executor. */
export interface DshSessionHandle {
  readonly sessionId: string
  readonly agent: unknown
}

export interface DshCreateSessionOptions {
  readonly sessionId?: string
  readonly cwd?: string
  readonly agentPreset?: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface DshResumeSessionOptions {
  readonly sessionId: string
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}

export interface DshPromptOptions {
  readonly text: string
  /** Caller-minted idempotency key (starhive attemptId in M1). */
  readonly requestId: string
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
}

export interface DshTurnEndReason {
  readonly kind: string
  readonly [key: string]: unknown
}

export interface DshPromptOutcome {
  readonly requestId: string
  readonly turn: number | null
  readonly reason: DshTurnEndReason | null
  readonly assistantText: string | null
}

export interface DshCancelObservation {
  readonly requested: boolean
  readonly observed: 'aborted' | 'idle' | 'other'
  readonly turn: number | null
  readonly reason: DshTurnEndReason | null
  readonly elapsedMs: number
}

export interface DshTranscriptPage {
  readonly events: readonly DshEvent[]
  /** Inclusive offset for the next read (= last seq + 1; unchanged for an empty page). */
  readonly nextSeq: number
  readonly hasMore: boolean
}

/** The minimal DSH seam the executor depends on. */
export interface DshDriver {
  createSession(options: DshCreateSessionOptions): Promise<DshSessionHandle>
  resumeSession(options: DshResumeSessionOptions): Promise<DshSessionHandle>
  disposeSession(session: DshSessionHandle): Promise<void>
  prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome>
  cancel(
    session: DshSessionHandle,
    options?: { readonly timeoutMs?: number; readonly signal?: AbortSignal },
  ): Promise<DshCancelObservation>
  readTranscript(
    sessionId: string,
    options?: {
      readonly offset?: number
      readonly limit?: number
      readonly signal?: AbortSignal
    },
  ): Promise<DshTranscriptPage>
}

interface DshUserMessageLike {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: 'user' }
}

interface DshAgentLike {
  readonly id: string
  readonly session: { readonly id: string }
  followup(message: DshUserMessageLike): void
  whenIdle(): Promise<void>
  cancel(cause: { readonly kind: 'user' }): void
}

interface DshAgentHandleLike {
  readonly agent: DshAgentLike
  dispose(): Promise<void>
}

interface DshReadHandleLike {
  read(
    offset?: number,
    length?: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly events: readonly DshEvent[] }>
  close(): Promise<void>
}

/** DSH host services exposed to a plugin (public type declarations only). */
export interface DshHostLike {
  readonly agents: {
    create(options: {
      readonly sessionId: string
      readonly meta?: { readonly cwd?: string; readonly agentPreset?: string }
      readonly agentOptions?: {
        readonly provider?: string
        readonly model?: string
        readonly reasoningEffort?: string
      }
    }): Promise<DshAgentHandleLike>
    resume(options: {
      readonly resumeSessionId: string
      readonly agentOptions?: {
        readonly provider?: string
        readonly model?: string
        readonly reasoningEffort?: string
      }
    }): Promise<DshAgentHandleLike>
  }
  readonly sessionPersistence: {
    open(
      id: string,
      access: 'read' | 'write',
      options?: { readonly signal?: AbortSignal },
    ): Promise<DshReadHandleLike>
  }
  on(
    event: 'session/event',
    listener: (session: { readonly id: string }, event: DshEvent) => void,
  ): () => void
}

export interface DshAdapterOptions {
  readonly promptTimeoutMs?: number
  readonly cancelTimeoutMs?: number
}

const DEFAULT_PROMPT_TIMEOUT_MS = 120_000
const DEFAULT_CANCEL_TIMEOUT_MS = 30_000

function buildAgentOptions(options: {
  readonly provider?: string
  readonly model?: string
  readonly reasoningEffort?: string
}):
  | {
      readonly provider?: string
      readonly model?: string
      readonly reasoningEffort?: string
    }
  | undefined {
  if (options.provider === undefined && options.model === undefined && options.reasoningEffort === undefined) {
    return undefined
  }
  return {
    ...(options.provider === undefined ? {} : { provider: options.provider }),
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
  }
}

function requireHandle(session: DshSessionHandle): DshAgentHandleLike {
  const handle = session.agent as DshAgentHandleLike
  if (handle === null || typeof handle !== 'object' || typeof handle.dispose !== 'function') {
    throw new ExecError(
      'dsh_prompt_failed',
      `session ${session.sessionId} has no live DSH agent handle`,
    )
  }
  return handle
}

function turnEndDetails(event: DshEvent | undefined | null): {
  readonly turn: number | null
  readonly reason: DshTurnEndReason | null
} {
  if (event === undefined || event === null) return { turn: null, reason: null }
  const data = event.data
  const turn = typeof data.turn === 'number' ? data.turn : null
  const reason =
    typeof data.reason === 'object' && data.reason !== null
      ? (data.reason as DshTurnEndReason)
      : null
  return { turn, reason }
}

function lastAssistantText(events: readonly DshEvent[]): string | null {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'assistant/message') continue
    const message = event.data.message
    if (typeof message !== 'object' || message === null) continue
    const content = (message as { readonly content?: unknown }).content
    if (!Array.isArray(content)) continue
    const text = content
      .filter(
        (block): block is { readonly type: 'text'; readonly text: string } =>
          typeof block === 'object' &&
          block !== null &&
          (block as { readonly type?: unknown }).type === 'text' &&
          typeof (block as { readonly text?: unknown }).text === 'string',
      )
      .map((block) => block.text)
      .join('')
    if (text.length > 0) return text
  }
  return null
}

/** Add a timeout/caller-abort guard without changing the underlying operation. */
async function withGuard<T>(
  promise: Promise<T>,
  options: {
    readonly timeoutMs: number | undefined
    readonly signal: AbortSignal | undefined
    readonly onTimeout: () => Error
    readonly onAbort: () => Error
  },
): Promise<T> {
  const guards: Promise<never>[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let abortListener: (() => void) | undefined

  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    guards.push(
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(options.onTimeout()), options.timeoutMs)
      }),
    )
  }
  if (options.signal !== undefined) {
    const signal = options.signal
    if (signal.aborted) throw options.onAbort()
    guards.push(
      new Promise<never>((_resolve, reject) => {
        abortListener = () => reject(options.onAbort())
        signal.addEventListener('abort', abortListener, { once: true })
      }),
    )
  }

  try {
    return await Promise.race([promise, ...guards])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (abortListener !== undefined && options.signal !== undefined) {
      options.signal.removeEventListener('abort', abortListener)
    }
  }
}

/** Real driver mapping {@link DshDriver} onto the DSH host seam. */
export class DshDriverImpl implements DshDriver {
  private readonly host: DshHostLike
  private readonly promptTimeoutMs: number
  private readonly cancelTimeoutMs: number

  constructor(host: DshHostLike, options: DshAdapterOptions = {}) {
    this.host = host
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    this.cancelTimeoutMs = options.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS
  }

  async createSession(options: DshCreateSessionOptions): Promise<DshSessionHandle> {
    const sessionId = options.sessionId ?? randomUUID()
    try {
      const handle = await this.host.agents.create({
        sessionId,
        ...(options.cwd === undefined && options.agentPreset === undefined
          ? {}
          : {
              meta: {
                ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
                ...(options.agentPreset === undefined ? {} : { agentPreset: options.agentPreset }),
              },
            }),
        ...(buildAgentOptions(options) === undefined
          ? {}
          : { agentOptions: buildAgentOptions(options) }),
      })
      return { sessionId, agent: handle }
    } catch (error) {
      throw normalizeExecError(error, 'dsh_session_create_failed')
    }
  }

  async resumeSession(options: DshResumeSessionOptions): Promise<DshSessionHandle> {
    try {
      const handle = await this.host.agents.resume({
        resumeSessionId: options.sessionId,
        ...(buildAgentOptions(options) === undefined
          ? {}
          : { agentOptions: buildAgentOptions(options) }),
      })
      return { sessionId: options.sessionId, agent: handle }
    } catch (error) {
      throw normalizeExecError(error, 'dsh_session_resume_failed')
    }
  }

  async disposeSession(session: DshSessionHandle): Promise<void> {
    try {
      await requireHandle(session).dispose()
    } catch (error) {
      throw normalizeExecError(error, 'dsh_prompt_failed')
    }
  }

  async prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome> {
    const handle = requireHandle(session)
    const agent = handle.agent
    const observed: DshEvent[] = []
    let settleTurnEnd: ((event: DshEvent) => void) | undefined
    const turnEnded = new Promise<DshEvent>((resolve) => {
      settleTurnEnd = resolve
    })

    const off = this.host.on('session/event', (source, event) => {
      if (source.id !== session.sessionId) return
      observed.push(event)
      if (event.type === 'turn/end') settleTurnEnd?.(event)
    })

    try {
      const message: DshUserMessageLike = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: options.text }],
        source: { kind: 'user' },
      }
      agent.followup(message)

      const endEvent = await withGuard(turnEnded, {
        timeoutMs: options.timeoutMs ?? this.promptTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new ExecError(
            'dsh_prompt_failed',
            `prompt ${options.requestId} on session ${session.sessionId} did not reach turn/end`,
          ),
        onAbort: () =>
          new ExecError(
            'dsh_prompt_failed',
            `prompt ${options.requestId} on session ${session.sessionId} was aborted by the caller`,
          ),
      })

      await withGuard(agent.whenIdle(), {
        timeoutMs: options.timeoutMs ?? this.promptTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new ExecError(
            'dsh_prompt_failed',
            `agent on session ${session.sessionId} did not become idle after turn/end`,
          ),
        onAbort: () =>
          new ExecError(
            'dsh_prompt_failed',
            `agent on session ${session.sessionId} was aborted while settling`,
          ),
      })

      const details = turnEndDetails(endEvent)
      return {
        requestId: options.requestId,
        turn: details.turn,
        reason: details.reason,
        assistantText: lastAssistantText(observed),
      }
    } catch (error) {
      throw normalizeExecError(error, 'dsh_prompt_failed')
    } finally {
      off()
    }
  }

  async cancel(
    session: DshSessionHandle,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<DshCancelObservation> {
    const agent = requireHandle(session).agent
    const startedAt = Date.now()
    const observed: DshEvent[] = []
    let settleTurnEnd: ((event: DshEvent) => void) | undefined
    const turnEnded = new Promise<DshEvent>((resolve) => {
      settleTurnEnd = resolve
    })

    const off = this.host.on('session/event', (source, event) => {
      if (source.id !== session.sessionId) return
      observed.push(event)
      if (event.type === 'turn/end') settleTurnEnd?.(event)
    })

    try {
      const idle = agent.whenIdle()
      // With no active turn, whenIdle settles immediately and no turn/end exists.
      const idleWithoutTurn = idle.then(() => null as DshEvent | null)
      agent.cancel({ kind: 'user' })

      const event = await withGuard(Promise.race([turnEnded, idleWithoutTurn]), {
        timeoutMs: options.timeoutMs ?? this.cancelTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new ExecError(
            'dsh_cancel_failed',
            `cancel on session ${session.sessionId} did not observe turn/end`,
          ),
        onAbort: () =>
          new ExecError(
            'dsh_cancel_failed',
            `cancel wait on session ${session.sessionId} was aborted`,
          ),
      })

      await withGuard(idle, {
        timeoutMs: options.timeoutMs ?? this.cancelTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new ExecError(
            'dsh_cancel_failed',
            `agent on session ${session.sessionId} did not become idle after cancel`,
          ),
        onAbort: () =>
          new ExecError(
            'dsh_cancel_failed',
            `agent on session ${session.sessionId} was aborted while settling`,
          ),
      })

      const endEvent = event ?? observed.filter((item) => item.type === 'turn/end').at(-1) ?? null
      const details = turnEndDetails(endEvent)
      if (endEvent === null) {
        return {
          requested: true,
          observed: 'idle',
          turn: null,
          reason: null,
          elapsedMs: Date.now() - startedAt,
        }
      }
      return {
        requested: true,
        observed: details.reason?.kind === 'aborted' ? 'aborted' : 'other',
        turn: details.turn,
        reason: details.reason,
        elapsedMs: Date.now() - startedAt,
      }
    } catch (error) {
      throw normalizeExecError(error, 'dsh_cancel_failed')
    } finally {
      off()
    }
  }

  async readTranscript(
    sessionId: string,
    options: {
      readonly offset?: number
      readonly limit?: number
      readonly signal?: AbortSignal
    } = {},
  ): Promise<DshTranscriptPage> {
    const offset = options.offset ?? 0
    const limit = options.limit ?? 200
    if (!Number.isInteger(offset) || offset < 0) {
      throw new ExecError(
        'dsh_transcript_failed',
        `offset must be a non-negative integer, got ${String(offset)}`,
      )
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new ExecError(
        'dsh_transcript_failed',
        `limit must be a positive integer, got ${String(limit)}`,
      )
    }

    let handle: DshReadHandleLike | undefined
    try {
      // Public seam: the backend performs structured frame parsing/validation.
      // Never scan physical frames or use a magic splitter (docs/21 §4.7).
      handle = await this.host.sessionPersistence.open(sessionId, 'read', {
        signal: options.signal,
      })
      const slice = await handle.read(offset, limit + 1, { signal: options.signal })
      const events = slice.events
      const pageEvents = events.length > limit ? events.slice(0, limit) : events
      const lastSeq = pageEvents.length > 0 ? pageEvents[pageEvents.length - 1]?.seq : undefined
      return {
        events: pageEvents,
        nextSeq: lastSeq === undefined ? offset : lastSeq + 1,
        hasMore: events.length > limit,
      }
    } catch (error) {
      throw normalizeExecError(error, 'dsh_transcript_failed')
    } finally {
      if (handle !== undefined) await handle.close().catch(() => undefined)
    }
  }
}

export function createDshDriver(
  host: DshHostLike,
  options: DshAdapterOptions = {},
): DshDriver {
  return new DshDriverImpl(host, options)
}
