/**
 * dshkit 的真实 DSH 驱动：把 `DshDriver` 的每个方法映射到 DSH 公开接缝。
 *
 * 这是**唯一**允许触碰 DSH 内部服务形态的文件。字段与调用形状均按源码
 * 取证（见 `types.ts` 顶部的 path:line 清单），升级 DSH 时先跑契约测试，
 * 再用 `docs/evidence/m1-rv4/run.sh` 打真实驱动。
 *
 * 刻意不 import `@deepseek-ai/dsh-*`：control 不把 DSH 当运行时依赖，宿主
 * 自己的 `ctx` 以结构化接口传入。真实对象只需满足这里的形状；若 DSH 改
 * 了方法名/参数，RV-4 与契约测试会立刻暴露。
 *
 * @module @starhive/control/core/dshkit/dsh-driver
 */
import { randomUUID } from 'node:crypto'
import { DshKitError, normalizeDshError } from './errors.js'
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
  DshSessionSummary,
  DshToolDefinition,
  DshToolDisposer,
  DshToolRegistrationOptions,
  DshTranscriptPage,
  DshTurnEndReason,
} from './types.js'

/**
 * 注入用户消息的形状。等价于 DSH `createUserMessage` 的产物：
 * 只补 `id`（随机 UUID）+ `role:'user'` 并深冻结
 * （`$DSH/node_modules/@deepseek-ai/dsh-llm/lib/index.js:59`）。
 */
interface DshUserMessageLike {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: 'user' }
}

/** DSH Agent 运行时面（`runtime-types.d.ts:184,191,219`）。 */
interface DshAgentLike {
  readonly id: string
  readonly session: { readonly id: string }
  followup(message: DshUserMessageLike): void
  whenIdle(): Promise<void>
  cancel(cause: { readonly kind: 'user' }): void
}

/** `ctx.agents.create/resume` 的返回值（`dsh-agent/lib/types/index.d.ts:145`）。 */
interface DshAgentHandleLike {
  readonly agent: DshAgentLike
  dispose(): Promise<void>
}

/** 只读会话句柄（`dsh-session-persistence/lib/types/handle.d.ts:52-105`）。 */
interface DshReadHandleLike {
  read(
    offset?: number,
    length?: number,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly events: readonly DshEvent[] }>
  close(): Promise<void>
}

/** `stat` 快照（`dsh-session-persistence/lib/types/index.d.ts:23-40`）。 */
interface DshStatLike {
  readonly eventCount?: number
  readonly sizeBytes?: number
  readonly location?: { readonly kind: string; readonly path: string }
}

/** Host 列表行（`dsh-api-session-controller/lib/types/types.d.ts:135-146`）。 */
interface DshSessionSummaryLike {
  readonly sessionId: string
  readonly updatedAt: number
  readonly running: boolean
  readonly blank: boolean
  readonly origin?: string
  readonly cwd?: string
  readonly projections?: {
    readonly values?: {
      readonly sessionListMetadata?: {
        readonly lastPromptAt?: number | null
      }
    }
  }
}

/** `ctx.sessionController.list` 的结构面（同包 index.d.ts）。 */
interface DshSessionControllerLike {
  list(
    request: { readonly cursor?: string },
    signal: AbortSignal,
  ): Promise<{ readonly items: readonly DshSessionSummaryLike[] }>
}

function lastPromptAtOf(item: DshSessionSummaryLike): number | null | undefined {
  const value = item.projections?.values?.sessionListMetadata?.lastPromptAt
  if (value === null) return null
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * DSH 宿主暴露给插件的服务面。所有方法都来自公开类型声明，不含私有字段。
 */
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
    stat(
      id: string,
      options?: { readonly signal?: AbortSignal },
    ): Promise<DshStatLike | undefined>
  }
  readonly sessionController: DshSessionControllerLike
  readonly workspaceRegistry: {
    readonly archivedSessionIds: readonly string[]
    readonly pinnedSessionIds: readonly string[]
    archiveSession(
      sessionId: string,
      options?: { readonly stopActivity?: boolean },
    ): Promise<void>
    unarchiveSession(sessionId: string): Promise<void>
    pinSession(sessionId: string): Promise<void>
    unpinSession(sessionId: string): Promise<void>
  }
  readonly tools: {
    register(
      definition: DshToolDefinition,
      options?: DshToolRegistrationOptions,
    ): DshToolDisposer
  }
  on(
    event: 'session/event',
    listener: (session: { readonly id: string }, event: DshEvent) => void,
  ): () => void
}

/** 真实驱动选项。 */
export interface DshDriverOptions {
  /** 单次 prompt 等待回合结束的默认超时（毫秒）。 */
  readonly promptTimeoutMs?: number
  /** 单次 cancel 等待回合结束的默认超时（毫秒）。 */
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
    throw new DshKitError('driver_failed', `session ${session.sessionId} has no live DSH agent handle`)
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

/**
 * 给一个等待加超时与调用方取消护栏；不改变底层操作的继续执行
 * （M1 的取消只中止等待，取消 DSH 回合必须显式调 `cancel`）。
 */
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

/** 真实 DSH 驱动；每个实例对应一个宿主 `ctx`。 */
export class DshDriverImpl implements DshDriver {
  private readonly host: DshHostLike
  private readonly promptTimeoutMs: number
  private readonly cancelTimeoutMs: number

  constructor(host: DshHostLike, options: DshDriverOptions = {}) {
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
      throw normalizeDshError(error, 'session_create_failed')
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
      throw normalizeDshError(error, 'resume_failed')
    }
  }

  async disposeSession(session: DshSessionHandle): Promise<void> {
    try {
      await requireHandle(session).dispose()
    } catch (error) {
      throw normalizeDshError(error, 'driver_failed')
    }
  }

  async prompt(session: DshSessionHandle, options: DshPromptOptions): Promise<DshPromptOutcome> {
    const agent = requireHandle(session).agent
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
      // 形状同 createUserMessage 产物；DSH 只要求 id/role/content/source。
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
          new DshKitError(
            'prompt_timeout',
            `prompt ${options.requestId} on session ${session.sessionId} did not reach turn/end`,
          ),
        onAbort: () =>
          new DshKitError(
            'prompt_failed',
            `prompt ${options.requestId} on session ${session.sessionId} was aborted by the caller`,
          ),
      })

      // turn/end 已提交；再等驱动完全静默，确保后续读取看到完整批次。
      await withGuard(agent.whenIdle(), {
        timeoutMs: options.timeoutMs ?? this.promptTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new DshKitError(
            'prompt_timeout',
            `agent on session ${session.sessionId} did not become idle after turn/end`,
          ),
        onAbort: () =>
          new DshKitError(
            'prompt_failed',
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
      throw normalizeDshError(error, 'prompt_failed')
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
      // 无活动回合时 whenIdle 立刻结算；此时没有 turn/end 可观测。
      const idleWithoutTurn = idle.then(() => null as DshEvent | null)
      agent.cancel({ kind: 'user' })

      const event = await withGuard(Promise.race([turnEnded, idleWithoutTurn]), {
        timeoutMs: options.timeoutMs ?? this.cancelTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new DshKitError(
            'cancel_failed',
            `cancel on session ${session.sessionId} did not observe turn/end`,
          ),
        onAbort: () =>
          new DshKitError('cancel_failed', `cancel wait on session ${session.sessionId} was aborted`),
      })

      await withGuard(idle, {
        timeoutMs: options.timeoutMs ?? this.cancelTimeoutMs,
        signal: options.signal,
        onTimeout: () =>
          new DshKitError(
            'cancel_failed',
            `agent on session ${session.sessionId} did not become idle after cancel`,
          ),
        onAbort: () =>
          new DshKitError('cancel_failed', `agent on session ${session.sessionId} was aborted while settling`),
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
      throw normalizeDshError(error, 'cancel_failed')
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
      throw new DshKitError('transcript_read_failed', `offset must be a non-negative integer, got ${String(offset)}`)
    }
    if (!Number.isInteger(limit) || limit < 1) {
      throw new DshKitError('transcript_read_failed', `limit must be a positive integer, got ${String(limit)}`)
    }

    let handle: DshReadHandleLike | undefined
    try {
      // 公开接缝：JSONL 后端在 handle.read 内部做结构化帧解析/校验。
      // 这里绝不直接读 .zstd 文件或用 magic 切帧（docs/21 §4.7）。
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
      throw normalizeDshError(error, 'transcript_read_failed')
    } finally {
      if (handle !== undefined) await handle.close().catch(() => undefined)
    }
  }

  async statSession(
    sessionId: string,
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<DshSessionStat | undefined> {
    try {
      const snapshot = await this.host.sessionPersistence.stat(sessionId, {
        signal: options.signal,
      })
      if (snapshot === undefined) return undefined
      return {
        ...(snapshot.eventCount === undefined ? {} : { eventCount: snapshot.eventCount }),
        ...(snapshot.sizeBytes === undefined ? {} : { sizeBytes: snapshot.sizeBytes }),
        ...(snapshot.location === undefined
          ? {}
          : { location: { kind: snapshot.location.kind, path: snapshot.location.path } }),
      }
    } catch (error) {
      throw normalizeDshError(error, 'driver_failed')
    }
  }

  async listSessions(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly DshSessionSummary[]> {
    try {
      const signal = options.signal ?? new AbortController().signal
      const value = await this.host.sessionController.list({}, signal)
      return value.items.map((item) => {
        const lastPromptAt = lastPromptAtOf(item)
        return {
          sessionId: String(item.sessionId),
          updatedAt: Number(item.updatedAt),
          running: item.running === true,
          blank: item.blank === true,
          ...(lastPromptAt === undefined ? {} : { lastPromptAt }),
          ...(item.origin === undefined ? {} : { origin: item.origin }),
          ...(item.cwd === undefined ? {} : { cwd: item.cwd }),
        }
      })
    } catch (error) {
      throw normalizeDshError(error, 'session_list_failed')
    }
  }

  async archiveSession(
    sessionId: string,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<void> {
    try {
      await this.host.workspaceRegistry.archiveSession(
        sessionId,
        options.stopActivity === undefined ? undefined : { stopActivity: options.stopActivity },
      )
    } catch (error) {
      throw normalizeDshError(error, 'archive_failed')
    }
  }

  async unarchiveSession(sessionId: string): Promise<void> {
    try {
      await this.host.workspaceRegistry.unarchiveSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'unarchive_failed')
    }
  }

  isSessionArchived(sessionId: string): boolean {
    return this.host.workspaceRegistry.archivedSessionIds.includes(sessionId)
  }

  pinnedSessionIds(): readonly string[] {
    return [...this.host.workspaceRegistry.pinnedSessionIds]
  }

  async pinSession(sessionId: string): Promise<void> {
    try {
      await this.host.workspaceRegistry.pinSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'pin_failed')
    }
  }

  async unpinSession(sessionId: string): Promise<void> {
    try {
      await this.host.workspaceRegistry.unpinSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'pin_failed')
    }
  }

  registerTool(
    definition: DshToolDefinition,
    options?: DshToolRegistrationOptions,
  ): DshToolDisposer {
    try {
      return this.host.tools.register(definition, options)
    } catch (error) {
      throw normalizeDshError(error, 'tool_registration_failed')
    }
  }
}

/** 从宿主 `ctx` 构造真实驱动。 */
export function createDshDriver(host: DshHostLike, options?: DshDriverOptions): DshDriverImpl {
  return new DshDriverImpl(host, options)
}
