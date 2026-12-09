import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  estimateTokens,
} from './contextPruner.js'
import {
  findUncoveredSeqRanges,
  mergeCompressionSpan,
  summarizeSpanWithLlm,
  type SeqRange,
} from './spanSummarizer.js'
import { buildLayer0SystemPrefix, renderLayer2LiveStateBoard } from './stateProjection.js'
import type { CompressionSpan } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { CompressDeviceHostDeps } from './turnCompression.js'

/** 主流模型 Prompt Cache TTL 多为 5 分钟；空闲 6 分钟后压缩留出 1 分钟安全余量，避免破坏热缓存。 */
export const DEFAULT_IDLE_COMPRESS_AFTER_MS = 6 * 60_000
export const DEFAULT_IDLE_COMPRESS_MIN_ENTRIES = 6
export const DEFAULT_IDLE_COMPRESS_MIN_TOKENS = 4_000
export const DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES = 4
export const DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS = 2

export interface HostIdleCompressionOptions {
  /** 是否启用空闲自动压缩（默认 true）。 */
  enabled?: boolean
  /** 进入 idle 后等待触发压缩的空闲时长（默认 6 分钟，高于主流 5 分钟 Prompt Cache TTL）。 */
  idleAfterMs?: number
  /** 未压缩区间最小条目数门槛（默认 6），防止短对话无效触发。 */
  minEntries?: number
  /** 未压缩区间最小估算 Token 门槛（默认 4000），控制成本与收益比。 */
  minTokens?: number
  /** 尾部至少保留的未压缩记录条数（默认 4）。 */
  keepTailEntries?: number
  /** 尾部至少保留的未压缩用户轮次数（默认 2）。 */
  keepTailUserTurns?: number
}

export interface IdleCompressionSelection {
  eligible: boolean
  ranges: SeqRange[]
  uncoveredEntries: number
  estimatedTokens: number
}

function estimateEntryHistoryTokens(entry: HostAgentTranscriptEntry): number {
  if (entry.kind === 'user') return estimateTokens(entry.text)
  if (entry.kind === 'system_event') return estimateTokens(entry.summary.slice(0, 320))
  if (entry.kind === 'error') return estimateTokens(entry.message.slice(0, 200))
  let tokens = estimateTokens(entry.text)
  for (const call of entry.toolCalls ?? []) {
    tokens += estimateTokens(call.name) + estimateTokens((call.outputText ?? '').slice(0, 280)) + 12
  }
  return tokens
}

/**
 * 筛选空闲压缩候选区间：
 * - 尾部始终保留最近 `keepTailEntries` 条记录与最近 `keepTailUserTurns` 轮用户对话；
 * - 仅挑选尚未被 `compressions.json` 覆盖的子区间；
 * - 仅当未压缩条数与估算 Token 同时达到门槛时才判定为值得压缩。
 */
export function selectIdleCompressionRanges(
  entries: readonly HostAgentTranscriptEntry[],
  existingSpans: readonly CompressionSpan[],
  options?: Pick<
    HostIdleCompressionOptions,
    'minEntries' | 'minTokens' | 'keepTailEntries' | 'keepTailUserTurns'
  >,
): IdleCompressionSelection {
  const minEntries = Math.max(1, options?.minEntries ?? DEFAULT_IDLE_COMPRESS_MIN_ENTRIES)
  const minTokens = Math.max(0, options?.minTokens ?? DEFAULT_IDLE_COMPRESS_MIN_TOKENS)
  const keepTailEntries = Math.max(1, options?.keepTailEntries ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES)
  const keepTailUserTurns = Math.max(
    0,
    options?.keepTailUserTurns ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS,
  )

  if (entries.length <= keepTailEntries) {
    return { eligible: false, ranges: [], uncoveredEntries: 0, estimatedTokens: 0 }
  }

  const endIdxByCount = entries.length - keepTailEntries - 1
  let targetEndIdx = endIdxByCount

  if (keepTailUserTurns > 0) {
    const userIndices: number[] = []
    for (let i = 0; i < entries.length; i += 1) {
      if (entries[i]!.kind === 'user') userIndices.push(i)
    }
    if (userIndices.length > keepTailUserTurns) {
      const keepFromUserIdx = userIndices[userIndices.length - keepTailUserTurns]!
      targetEndIdx = Math.min(targetEndIdx, keepFromUserIdx - 1)
    }
  }

  if (targetEndIdx < 0) {
    return { eligible: false, ranges: [], uncoveredEntries: 0, estimatedTokens: 0 }
  }

  const targetEndSeq = entries[targetEndIdx]!.seq
  const ranges = findUncoveredSeqRanges(entries, existingSpans, targetEndSeq)
  if (ranges.length === 0) {
    return { eligible: false, ranges: [], uncoveredEntries: 0, estimatedTokens: 0 }
  }

  let uncoveredEntries = 0
  let estimatedTokens = 0
  let rangeIdx = 0
  for (const entry of entries) {
    while (rangeIdx < ranges.length && ranges[rangeIdx]!.endSeq < entry.seq) {
      rangeIdx += 1
    }
    const range = ranges[rangeIdx]
    if (range === undefined) break
    if (entry.seq >= range.startSeq && entry.seq <= range.endSeq) {
      uncoveredEntries += 1
      estimatedTokens += estimateEntryHistoryTokens(entry)
    }
  }

  const eligible = uncoveredEntries >= minEntries && estimatedTokens >= minTokens
  return { eligible, ranges: eligible ? ranges : [], uncoveredEntries, estimatedTokens }
}

export interface HostIdleCompressorDeps extends CompressDeviceHostDeps {
  isStopped: () => boolean
  isDraining: () => boolean
  isBusy: () => boolean
  /** 空闲窗口内静默触发的可选回调（用于 SessionReviewer 自进化复盘）。 */
  onIdleReview?: () => void | Promise<void>
  logger?: Logger
}

/**
 * Post-TTL 空闲上下文静默压缩调度器：
 * - 在 Turn 结束进入 idle 且空闲达到 `idleAfterMs`（默认 6 分钟）后静默折叠旧历史；
 * - 绝不持有 `turnLocks`、绝不修改 `turnState`；新消息/事件/手动压缩/停机到来时立即取消；
 * - 记录 `lastEvaluatedMaxSeq`，无新消息写入时绝不空转重复触发。
 */
export class HostIdleCompressor {
  private readonly enabled: boolean
  private readonly idleAfterMs: number
  private readonly minEntries: number
  private readonly minTokens: number
  private readonly keepTailEntries: number
  private readonly keepTailUserTurns: number
  private readonly logger: Logger
  private timer: NodeJS.Timeout | null = null
  private activeAbort: AbortController | null = null
  private activeRun: Promise<boolean> | null = null
  private lastEvaluatedMaxSeq = 0
  private stopped = false

  constructor(
    private readonly deps: HostIdleCompressorDeps,
    options?: HostIdleCompressionOptions,
  ) {
    this.enabled = options?.enabled ?? true
    this.idleAfterMs = Math.max(0, options?.idleAfterMs ?? DEFAULT_IDLE_COMPRESS_AFTER_MS)
    this.minEntries = Math.max(1, options?.minEntries ?? DEFAULT_IDLE_COMPRESS_MIN_ENTRIES)
    this.minTokens = Math.max(0, options?.minTokens ?? DEFAULT_IDLE_COMPRESS_MIN_TOKENS)
    this.keepTailEntries = Math.max(
      1,
      options?.keepTailEntries ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES,
    )
    this.keepTailUserTurns = Math.max(
      0,
      options?.keepTailUserTurns ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS,
    )
    this.logger = deps.logger ?? silentLogger
  }

  private isInterrupted(signal?: AbortSignal): boolean {
    return (
      this.stopped ||
      this.deps.isStopped() ||
      this.deps.isDraining() ||
      this.deps.isBusy() ||
      signal?.aborted === true
    )
  }

  /** 当前是否挂载了待触发的空闲压缩定时器（便于测试断言防空转）。 */
  hasPendingTimer(): boolean {
    return this.timer !== null
  }

  /** 记录当前最大 seq 已评估（如手动 compressNow 后），无新消息前不再重复调度。 */
  markEvaluated(maxSeq?: number): void {
    const current = maxSeq ?? this.deps.store.readMeta(DEVICE_HOST_ID)?.lastSeq ?? 0
    if (current > this.lastEvaluatedMaxSeq) {
      this.lastEvaluatedMaxSeq = current
    }
  }

  /** 在 Host Agent 回到空闲态时调用，按需启动一次性延迟定时器。 */
  schedule(): void {
    if (!this.enabled || this.isInterrupted()) return
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    if (meta === null || meta.lastSeq <= this.lastEvaluatedMaxSeq) return
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.runIfIdle()
    }, this.idleAfterMs)
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** 新消息、事件唤醒、手动压缩、中止或排空时调用：立即取消待触发定时器与在途摘要请求。 */
  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    if (this.activeAbort !== null) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
  }

  stop(): void {
    this.stopped = true
    this.cancel()
  }

  private async runIfIdle(): Promise<boolean> {
    if (!this.enabled || this.activeRun !== null || this.isInterrupted()) return false
    const runPromise = this.executeOnce()
    this.activeRun = runPromise
    try {
      return await runPromise
    } catch (error) {
      this.logger.warn(`hostAgent idle compression failed: ${String(error)}`)
      return false
    } finally {
      if (this.activeRun === runPromise) this.activeRun = null
    }
  }

  private async executeOnce(): Promise<boolean> {
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    if (meta === null || meta.lastSeq <= this.lastEvaluatedMaxSeq) return false
    const snapshotMaxSeq = meta.lastSeq

    const entries = this.deps.store.readAllTranscript(DEVICE_HOST_ID)
    const existingSpans = this.deps.store.readCompressions(DEVICE_HOST_ID)
    const selection = selectIdleCompressionRanges(entries, existingSpans, {
      minEntries: this.minEntries,
      minTokens: this.minTokens,
      keepTailEntries: this.keepTailEntries,
      keepTailUserTurns: this.keepTailUserTurns,
    })
    if (!selection.eligible) {
      this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)
      await this.deps.onIdleReview?.()
      return false
    }

    const routeRes = this.deps.resolveLlmRoute(meta.modelSelection)
    if (!routeRes.ok) {
      this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)
      return false
    }

    const abortCtrl = new AbortController()
    this.activeAbort = abortCtrl
    try {
      const shellProxy =
        this.deps.getProxyEnv !== undefined
          ? await this.deps.getProxyEnv().catch(() => ({} as Record<string, string>))
          : undefined
      if (this.isInterrupted(abortCtrl.signal)) return false
      const proxyEnv =
        shellProxy !== undefined && Object.keys(shellProxy).length > 0
          ? { ...shellProxy, ...process.env }
          : undefined

      const generated: CompressionSpan[] = []
      const nowIso = this.deps.now().toISOString()
      for (const range of selection.ranges) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const { summary } = await summarizeSpanWithLlm({
          entries,
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          route: routeRes.route,
          signal: abortCtrl.signal,
          ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(this.deps.streamImpl !== undefined ? { streamImpl: this.deps.streamImpl } : {}),
        })
        if (this.isInterrupted(abortCtrl.signal)) return false
        generated.push({
          startSeq: range.startSeq,
          endSeq: range.endSeq,
          summary,
          createdAt: nowIso,
        })
      }

      if (generated.length === 0 || this.isInterrupted(abortCtrl.signal)) return false

      let merged = this.deps.store.readCompressions(DEVICE_HOST_ID)
      for (const span of generated) {
        merged = mergeCompressionSpan(merged, span)
      }
      this.deps.store.writeCompressions(DEVICE_HOST_ID, merged)
      this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)

      const board = await (this.deps.buildStateBoard
        ? this.deps.buildStateBoard(DEVICE_HOST_SCOPE)
        : this.deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE))
      if (this.isInterrupted(abortCtrl.signal)) return true

      const latestEntries = this.deps.store.readAllTranscript(DEVICE_HOST_ID)
      const memory = this.deps.store.readMemory(DEVICE_HOST_ID)
      const projectMemories = this.deps.store.listProjectMemories(this.deps.listManagedProjects())
      const digests = this.deps.store.readArchiveDigests(DEVICE_HOST_ID)
      const toolSchemas = this.deps.listToolSchemas?.()
      const { softBudgetTokens, hardBudgetTokens } = computeContextBudgets(
        routeRes.route.contextWindow,
      )
      const pruned = buildPrunedLlmMessages({
        systemPrefix: buildLayer0SystemPrefix({
          scope: DEVICE_HOST_SCOPE,
          memory,
          projectMemories,
          archiveDigests: digests,
        }),
        transcript: latestEntries,
        compressions: this.deps.store.readCompressions(DEVICE_HOST_ID),
        liveTailMessage: renderLayer2LiveStateBoard({
          board,
          pendingProposals: this.deps.proposals.list(DEVICE_HOST_ID, 'pending'),
          crons: this.deps.listCrons(),
        }),
        ...(toolSchemas !== undefined ? { tools: toolSchemas } : {}),
        softBudgetTokens,
        hardBudgetTokens,
        archiveDigestCount: digests.length,
        memoryBytes: Buffer.byteLength(memory, 'utf8'),
        lastCompressedAt: nowIso,
      })
      const updated = this.deps.store.updateMeta(
        DEVICE_HOST_SCOPE,
        this.deps.now().toISOString(),
        cur => ({
          ...cur,
          compression: pruned.stats,
        }),
      )
      this.deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
        type: 'summary_updated',
        summary: await this.deps.buildSummary(updated, board),
      })
      await this.deps.onIdleReview?.()
      return true
    } finally {
      if (this.activeAbort === abortCtrl) this.activeAbort = null
    }
  }
}
