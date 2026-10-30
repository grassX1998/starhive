/**
 * `DshKitService`：docs/21 §4.7 的 DSH API 漂移防线。
 *
 * 对外只暴露会话面（create/resume/prompt/cancel/transcript/archive）与工具面
 * （registerTool）；所有 DSH 触点在 {@link DshDriver} 之后。这里叠加的是
 * starhive 自己的语义：
 *
 * - 会话内 prompt 串行（M1：忙时排队，不并发注入）；
 * - transcript 分页/续读与"归档前缀水位"（`archivedEventSeq + sha256`）；
 * - 结构化错误（上层不解析 DSH 错误文本）；
 * - cancel 与 prompt 分离：cancel 不排队，必须能打断在途回合。
 *
 * `requestId` 是 starhive 侧的幂等键。DSH 的进程内 `agent.followup()` 不返回
 * 原生 requestId（`dsh-agent/lib/types/runtime-types.d.ts:219`），因此 M1 由
 * 本层铸造并随结果回传，关联证据是"该会话本次观察到的 turn/end"；需要原生
 * 幂等语义时走 `session/prompt` RPC（docs/05 §2.6），不在本适配层伪造。
 *
 * @module @starhive/control/core/dshkit/service
 */
import { createHash, randomUUID } from 'node:crypto'
import { DshKitError, normalizeDshError, normalizeError } from './errors.js'
import type {
  DshDriver,
  DshEvent,
  DshSessionHandle,
  DshSessionStat,
  DshSessionSummary,
  DshToolDefinition,
  DshToolDisposer,
  DshToolRegistrationOptions,
  DshTranscriptPage,
} from './types.js'

/** 已建立的 starhive 会话引用。 */
export interface DshKitSession {
  /** 原生 DSH sessionId。 */
  readonly sessionId: string
  /** 会话创建/恢复时选定的 provider。 */
  readonly provider?: string
  /** 会话创建/恢复时选定的 model。 */
  readonly model?: string
  /** starhive 记录建立时间（ISO）。 */
  readonly createdAt: string
}

/** prompt 请求。 */
export interface PromptInput {
  /** 目标会话。 */
  readonly sessionId: string
  /** 用户回合文本。 */
  readonly text: string
  /** 幂等键；省略时由本层生成。 */
  readonly requestId?: string
  /** 等待回合结束的超时（毫秒）。 */
  readonly timeoutMs?: number
  /** 只取消等待，不取消 DSH 回合；取消回合请调 {@link DshKitService.cancel}。 */
  readonly signal?: AbortSignal
}

/** prompt 结果。 */
export interface PromptResult {
  /** 本次使用的幂等键。 */
  readonly sessionId: string
  /** 本次使用的幂等键。 */
  readonly requestId: string
  /** 回合号。 */
  readonly turn: number | null
  /** 规范化后的结束原因：`completed` / `aborted` / `error` / `blocked` / ... */
  readonly end: string
  /** 原始 `turn/end.reason`。 */
  readonly reason: Readonly<Record<string, unknown>> | null
  /** 回合内最后一条 assistant 文本。 */
  readonly assistantText: string | null
  /** 回合结束后的会话事件总数（快照不可得时为 null）。 */
  readonly eventCount: number | null
}

/** 一页 transcript 读结果。 */
export interface TranscriptPage {
  /** 会话 id。 */
  readonly sessionId: string
  /** 本次请求的包含式起始 seq。 */
  readonly fromSeq: number
  /** 下一页应传的起始 seq（包含式）。 */
  readonly nextSeq: number
  /** 本页事件（连续、无洞）。 */
  readonly events: readonly DshEvent[]
  /** 本页之后是否还有事件。 */
  readonly hasMore: boolean
}

/** 增量补读结果。 */
export interface TranscriptCatchUp {
  /** 会话 id。 */
  readonly sessionId: string
  /** 起始 seq（包含式）。 */
  readonly fromSeq: number
  /** 读完后下一个起始 seq。 */
  readonly toSeq: number
  /** 读到的全部新事件。 */
  readonly events: readonly DshEvent[]
  /** 实际读取的页数。 */
  readonly pages: number
}

/** 归档记录（starhive 的稳定前缀定义，不是 DSH 快照）。 */
export interface ArchiveRecord {
  /** 会话 id。 */
  readonly sessionId: string
  /** 归档动作完成时间（ISO）。 */
  readonly archivedAt: string
  /** 归档前缀的最后一个 seq；空会话为 -1。 */
  readonly archivedEventSeq: number
  /** 归档前缀事件数。 */
  readonly eventCount: number
  /** `sha256(JSON.stringify(事件数组))`，starhive 侧的内容水位。 */
  readonly prefixHash: string
  /** 归档前会话是否已在归档集合中。 */
  readonly alreadyArchived: boolean
  /** 归档后经 `sessionPersistence.open(id,'read')` 复读的可见性证据。 */
  readonly readAfterArchive: {
    /** 读取路径固定为持久化公开接缝。 */
    readonly readPath: 'sessionPersistence.open(read).read'
    /** 冷读是否仍可见。 */
    readonly visible: boolean
    /** 冷读事件数。 */
    readonly eventCount: number
    /** 冷读最后 seq；空会话为 -1。 */
    readonly lastEventSeq: number
    /** 冷读前缀哈希是否与归档前一致。 */
    readonly prefixHashMatches: boolean
  }
}

/** 服务选项。 */
export interface DshKitOptions {
  /** DSH 驱动（真实或 mock）。 */
  readonly driver: DshDriver
  /** prompt 默认超时（毫秒）。 */
  readonly promptTimeoutMs?: number
  /** transcript 默认页大小。 */
  readonly pageSize?: number
  /** 时钟注入（测试用）。 */
  readonly now?: () => Date
}

interface SessionEntry {
  readonly handle: DshSessionHandle
  readonly info: DshKitSession
  /** 会话内串行队列；前一个失败不阻塞后一个。 */
  queue: Promise<unknown>
}

const DEFAULT_PROMPT_TIMEOUT_MS = 120_000
const DEFAULT_PAGE_SIZE = 200

function lastSeqOf(events: readonly DshEvent[]): number {
  return events.length === 0 ? -1 : (events[events.length - 1]?.seq ?? -1)
}

function hashEvents(events: readonly DshEvent[]): string {
  return createHash('sha256').update(JSON.stringify(events)).digest('hex')
}

/** DSH API 漂移防线的服务面（Cordis 服务键 `starhive.dshkit`）。 */
export class DshKitService {
  private readonly driver: DshDriver
  private readonly promptTimeoutMs: number
  private readonly pageSize: number
  private readonly now: () => Date
  private readonly sessions = new Map<string, SessionEntry>()
  private closed = false

  constructor(options: DshKitOptions) {
    this.driver = options.driver
    this.promptTimeoutMs = options.promptTimeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS
    this.pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE
    this.now = options.now ?? (() => new Date())
  }

  /** 开启新会话并登记为活会话。 */
  async createSession(options: {
    readonly sessionId?: string
    readonly cwd?: string
    readonly agentPreset?: string
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }): Promise<DshKitSession> {
    this.ensureOpen()
    const requestedId = options.sessionId
    if (requestedId !== undefined && this.sessions.has(requestedId)) {
      throw new DshKitError('session_create_failed', `session ${requestedId} is already live`)
    }
    const handle = await this.driver.createSession(options)
    const info: DshKitSession = {
      sessionId: handle.sessionId,
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      ...(options.model === undefined ? {} : { model: options.model }),
      createdAt: this.now().toISOString(),
    }
    this.sessions.set(handle.sessionId, { handle, info, queue: Promise.resolve() })
    return info
  }

  /** 按原生 sessionId 恢复为活会话。 */
  async resumeSession(options: {
    readonly sessionId: string
    readonly provider?: string
    readonly model?: string
    readonly reasoningEffort?: string
  }): Promise<DshKitSession> {
    this.ensureOpen()
    if (this.sessions.has(options.sessionId)) {
      throw new DshKitError('resume_failed', `session ${options.sessionId} is already live`)
    }
    const handle = await this.driver.resumeSession(options)
    const info: DshKitSession = {
      sessionId: handle.sessionId,
      ...(options.provider === undefined ? {} : { provider: options.provider }),
      ...(options.model === undefined ? {} : { model: options.model }),
      createdAt: this.now().toISOString(),
    }
    this.sessions.set(handle.sessionId, { handle, info, queue: Promise.resolve() })
    return info
  }

  /** 释放活会话；未持有时为 no-op。 */
  async closeSession(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId)
    if (entry === undefined) return
    this.sessions.delete(sessionId)
    // 等待在途 prompt 收敛后再释放，避免把驱动句柄从正在运行的 turn 下抽走。
    await entry.queue.catch(() => undefined)
    await this.driver.disposeSession(entry.handle)
  }

  /** 会话内串行注入一个用户回合，并等待 `turn/end`（M1 同步形态）。 */
  async prompt(input: PromptInput): Promise<PromptResult> {
    this.ensureOpen()
    const entry = this.requireLive(input.sessionId)
    return this.enqueue(entry, async () => {
      const requestId = input.requestId ?? randomUUID()
      const timeoutMs = input.timeoutMs ?? this.promptTimeoutMs
      try {
        if (input.signal?.aborted === true) {
          throw new DshKitError(
            'prompt_failed',
            `prompt ${requestId} on session ${input.sessionId} was aborted before injection`,
          )
        }
        const outcome = await this.withGuard(
          this.driver.prompt(entry.handle, {
            text: input.text,
            requestId,
            timeoutMs,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
          }),
          {
            timeoutMs,
            ...(input.signal === undefined ? {} : { signal: input.signal }),
            onTimeout: () =>
              new DshKitError(
                'prompt_timeout',
                `prompt ${requestId} on session ${input.sessionId} exceeded ${timeoutMs}ms`,
              ),
            onAbort: () =>
              new DshKitError(
                'prompt_failed',
                `prompt ${requestId} on session ${input.sessionId} was aborted by the caller`,
              ),
          },
        )
        const stat = await this.driver
          .statSession(input.sessionId)
          .catch(() => undefined as DshSessionStat | undefined)
        return {
          sessionId: input.sessionId,
          requestId,
          turn: outcome.turn,
          end: outcome.reason?.kind ?? 'unknown',
          reason: outcome.reason,
          assistantText: outcome.assistantText,
          eventCount: stat?.eventCount ?? null,
        }
      } catch (error) {
        throw normalizeError(error, 'prompt_failed')
      }
    })
  }

  /**
   * 请求取消并返回观测点。
   *
   * 不进入会话队列：取消必须能打断正在执行的 prompt。判定 `aborted` 的依据
   * 是驱动观察到 `turn/end.reason.kind === 'aborted'`
   * （dsh-session types.d.ts:175,279）。
   */
  async cancel(
    sessionId: string,
    options: { readonly timeoutMs?: number; readonly signal?: AbortSignal } = {},
  ): Promise<{
    readonly requested: boolean
    readonly observed: 'aborted' | 'idle' | 'other'
    readonly turn: number | null
    readonly reason: Readonly<Record<string, unknown>> | null
    readonly elapsedMs: number
  }> {
    this.ensureOpen()
    const entry = this.requireLive(sessionId)
    try {
      return await this.driver.cancel(entry.handle, options)
    } catch (error) {
      throw normalizeError(error, 'cancel_failed')
    }
  }

  /** 按包含式 `fromSeq` 读一页 transcript（对冷会话也可用）。 */
  async readTranscript(options: {
    readonly sessionId: string
    readonly fromSeq?: number
    readonly limit?: number
    readonly signal?: AbortSignal
  }): Promise<TranscriptPage> {
    this.ensureOpen()
    const fromSeq = options.fromSeq ?? 0
    if (!Number.isInteger(fromSeq) || fromSeq < 0) {
      throw new DshKitError(
        'transcript_read_failed',
        `fromSeq must be a non-negative integer, got ${String(fromSeq)}`,
      )
    }
    const limit = options.limit ?? this.pageSize
    try {
      const page: DshTranscriptPage = await this.driver.readTranscript(options.sessionId, {
        offset: fromSeq,
        limit,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      return {
        sessionId: options.sessionId,
        fromSeq,
        nextSeq: page.nextSeq,
        events: page.events,
        hasMore: page.hasMore,
      }
    } catch (error) {
      throw normalizeError(error, 'transcript_read_failed')
    }
  }

  /**
   * 从 `cursor`（最后已读 seq）之后增量补读；`cursor=-1` 表示从 0 开始。
   * 对应 DSH 的 `handle.read(cursor+1)` 语义（docs/05 §0.1）。
   */
  async catchUp(
    sessionId: string,
    cursor: number,
    options: { readonly pageSize?: number; readonly signal?: AbortSignal } = {},
  ): Promise<TranscriptCatchUp> {
    this.ensureOpen()
    if (!Number.isInteger(cursor) || cursor < -1) {
      throw new DshKitError('transcript_read_failed', `cursor must be an integer >= -1, got ${String(cursor)}`)
    }
    const pageSize = options.pageSize ?? this.pageSize
    const fromSeq = cursor + 1
    const events: DshEvent[] = []
    let offset = fromSeq
    let pages = 0

    for (;;) {
      const page = await this.readTranscript({
        sessionId,
        fromSeq: offset,
        limit: pageSize,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
      pages += 1
      events.push(...page.events)
      if (!page.hasMore) {
        return { sessionId, fromSeq, toSeq: page.nextSeq, events, pages }
      }
      if (page.nextSeq <= offset) {
        throw new DshKitError(
          'transcript_read_failed',
          `driver returned a non-advancing transcript page at seq ${offset} for session ${sessionId}`,
        )
      }
      offset = page.nextSeq
    }
  }

  /** 读完整 transcript（分页循环），用于水位/哈希与证据。 */
  async readAllEvents(
    sessionId: string,
    options: { readonly pageSize?: number; readonly signal?: AbortSignal } = {},
  ): Promise<readonly DshEvent[]> {
    const result = await this.catchUp(sessionId, -1, options)
    return result.events
  }

  /** 持久化快照；会话不存在时返回 undefined。 */
  async statSession(sessionId: string): Promise<DshSessionStat | undefined> {
    this.ensureOpen()
    try {
      return await this.driver.statSession(sessionId)
    } catch (error) {
      throw normalizeError(error, 'transcript_read_failed')
    }
  }

  /** Host 侧会话列表（不激活 Agent）。 */
  async listSessions(
    options: { readonly signal?: AbortSignal } = {},
  ): Promise<readonly DshSessionSummary[]> {
    this.ensureOpen()
    try {
      return await this.driver.listSessions(options)
    } catch (error) {
      throw normalizeError(error, 'session_list_failed')
    }
  }

  /** 当前 pin 集合（最近 pin 在前）。 */
  pinnedSessionIds(): readonly string[] {
    this.ensureOpen()
    return this.driver.pinnedSessionIds()
  }

  /** 从归档集合恢复（幂等）。 */
  async unarchiveSession(sessionId: string): Promise<void> {
    this.ensureOpen()
    try {
      await this.driver.unarchiveSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'unarchive_failed')
    }
  }

  /** 星标一个未归档会话（幂等）。 */
  async pinSession(sessionId: string): Promise<void> {
    this.ensureOpen()
    try {
      await this.driver.pinSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'pin_failed')
    }
  }

  /** 取消星标（幂等）。 */
  async unpinSession(sessionId: string): Promise<void> {
    this.ensureOpen()
    try {
      await this.driver.unpinSession(sessionId)
    } catch (error) {
      throw normalizeDshError(error, 'pin_failed')
    }
  }

  /** 会话自 `seq` 之后是否还有事件（归档准入/MV-7 用）。 */
  async hasEventsAfter(sessionId: string, seq: number): Promise<boolean> {
    this.ensureOpen()
    if (!Number.isInteger(seq) || seq < -1) {
      throw new DshKitError('transcript_read_failed', `seq must be an integer >= -1, got ${String(seq)}`)
    }
    const page = await this.readTranscript({ sessionId, fromSeq: seq + 1, limit: 1 })
    return page.events.length > 0
  }

  /**
   * 归档并产出 starhive 稳定前缀。
   *
   * DSH 的 `archiveSession` 只写 workspace 归档集合，不冻结日志、不复制快照
   * （docs/05 §0.1 与本目录 README）。因此"稳定快照"由本层定义为
   * `sessionId + archivedEventSeq + sha256(前缀事件)`；归档后经冷读句柄复读
   * 并校验哈希，确认读取路径仍可见且内容未变。
   */
  async archiveSession(
    sessionId: string,
    options: { readonly stopActivity?: boolean } = {},
  ): Promise<ArchiveRecord> {
    this.ensureOpen()
    const before = await this.readAllEvents(sessionId)
    const archivedEventSeq = lastSeqOf(before)
    const prefixHash = hashEvents(before)
    const alreadyArchived = this.driver.isSessionArchived(sessionId)

    try {
      await this.driver.archiveSession(
        sessionId,
        options.stopActivity === undefined ? undefined : { stopActivity: options.stopActivity },
      )
    } catch (error) {
      throw normalizeDshError(error, 'archive_failed')
    }

    const after = await this.readAllEvents(sessionId)
    const afterHash = hashEvents(after)
    const visible = after.length === before.length && afterHash === prefixHash
    const record: ArchiveRecord = {
      sessionId,
      archivedAt: this.now().toISOString(),
      archivedEventSeq,
      eventCount: before.length,
      prefixHash,
      alreadyArchived,
      readAfterArchive: {
        readPath: 'sessionPersistence.open(read).read',
        visible,
        eventCount: after.length,
        lastEventSeq: lastSeqOf(after),
        prefixHashMatches: afterHash === prefixHash,
      },
    }
    if (!visible) {
      throw new DshKitError(
        'archive_failed',
        `archived session ${sessionId} changed on cold read (${before.length} -> ${after.length} events)`,
      )
    }
    return record
  }

  /** 会话是否在 DSH 归档集合中。 */
  isArchived(sessionId: string): boolean {
    return this.driver.isSessionArchived(sessionId)
  }

  /** 注册工具（真实注册在 mainagent 域接线时验证；此处只透传驱动）。 */
  registerTool(
    definition: DshToolDefinition,
    options?: DshToolRegistrationOptions,
  ): DshToolDisposer {
    this.ensureOpen()
    try {
      return this.driver.registerTool(definition, options)
    } catch (error) {
      throw normalizeError(error, 'tool_registration_failed')
    }
  }

  /** 当前活会话 id 列表。 */
  liveSessionIds(): readonly string[] {
    return [...this.sessions.keys()]
  }

  /** 释放全部活会话（插件卸载时调用）。 */
  async shutdown(): Promise<void> {
    this.closed = true
    const entries = [...this.sessions.values()]
    this.sessions.clear()
    const failures: unknown[] = []
    for (const entry of entries) {
      try {
        await entry.queue.catch(() => undefined)
        await this.driver.disposeSession(entry.handle)
      } catch (error) {
        failures.push(error)
      }
    }
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) {
      throw new AggregateError(failures, 'dshkit shutdown failed')
    }
  }

  private ensureOpen(): void {
    if (this.closed) {
      throw new DshKitError('driver_failed', 'dshkit service is shut down')
    }
  }

  private requireLive(sessionId: string): SessionEntry {
    const entry = this.sessions.get(sessionId)
    if (entry === undefined) {
      throw new DshKitError(
        'session_not_found',
        `session ${sessionId} is not live; create or resume it first`,
      )
    }
    return entry
  }

  private async enqueue<T>(entry: SessionEntry, work: () => Promise<T>): Promise<T> {
    const run = entry.queue.then(work, work)
    // 队列只负责排序；单个请求的失败由调用方接收，不污染后续请求。
    entry.queue = run.catch(() => undefined)
    return run
  }

  private async withGuard<T>(
    promise: Promise<T>,
    options: {
      readonly timeoutMs: number
      readonly signal?: AbortSignal
      readonly onTimeout: () => Error
      readonly onAbort: () => Error
    },
  ): Promise<T> {
    const guards: Promise<never>[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    let abortListener: (() => void) | undefined
    try {
      guards.push(
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(options.onTimeout()), options.timeoutMs)
        }),
      )
      if (options.signal !== undefined) {
        const signal = options.signal
        if (signal.aborted) {
          // 早退时仍要消费底层 promise，避免调用方在护栏生效前抛出的拒绝变成 unhandled。
          void promise.catch(() => undefined)
          throw options.onAbort()
        }
        guards.push(
          new Promise<never>((_resolve, reject) => {
            abortListener = () => reject(options.onAbort())
            signal.addEventListener('abort', abortListener, { once: true })
          }),
        )
      }
      return await Promise.race([promise, ...guards])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (abortListener !== undefined && options.signal !== undefined) {
        options.signal.removeEventListener('abort', abortListener)
      }
    }
  }
}
