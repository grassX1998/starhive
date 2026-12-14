import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  estimateTokens,
} from './contextPruner.js'
import {
  areSpansAdjacent,
  findUncoveredSeqRanges,
  mergeCompressionSpan,
  selectDeterministicUpgradeSpans,
  selectIsolatedMicroSpanAbsorptions,
  summarizeSpanWithLlm,
  type MicroSpanMergeGroup,
  type SeqRange,
} from './spanSummarizer.js'

export { selectIsolatedMicroSpanAbsorptions, type MicroSpanMergeGroup }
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
export const DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ = 4
export const DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT = 3
export const DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ = 40
export const DEFAULT_IDLE_ABSORB_MAX_MERGED_SEQ = 160
export const DEFAULT_IDLE_UPGRADE_MAX_SPANS = 2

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
  /** 判定历史微碎片的最大 seq 跨度（默认 <= 4）。 */
  microSpanMaxSeq?: number
  /** 触发相邻微碎片合并整理的最小连续段数（默认 >= 3）。 */
  microSpanMinMergeCount?: number
  /** 单次微碎片合并后的最大 seq 跨度上限（默认 40）。 */
  microSpanMaxMergedSeq?: number
  /** 孤立微碎片吸收进相邻较短 span 后的最大 seq 跨度上限（默认 160）。 */
  microSpanMaxAbsorbMergedSeq?: number
  /** 单个空闲窗口最多重升级的历史确定性摘要段数（默认 2，设为 0 禁用）。 */
  maxUpgradeDeterministicSpans?: number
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

/**
 * 筛选可合并的历史相邻微碎片（单段跨度 <= maxMicroSpanSeq，默认 <= 4 seq）：
 * - 仅合并连续相邻且中间无未覆盖 transcript 条目的微碎片组；
 * - 受 minMergeCount（默认 3）最小合并阈值与 maxMergedSeqSpan（默认 40）上限保护；
 * - 纯只读计算，绝不改写原始 transcript.jsonl。
 */
export function selectAdjacentMicroSpanGroups(
  existingSpans: readonly CompressionSpan[],
  entries?: readonly HostAgentTranscriptEntry[],
  options?: Pick<
    HostIdleCompressionOptions,
    'microSpanMaxSeq' | 'microSpanMinMergeCount' | 'microSpanMaxMergedSeq'
  >,
): MicroSpanMergeGroup[] {
  const maxMicroSpanSeq = Math.max(1, options?.microSpanMaxSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ)
  const minMergeCount = Math.max(
    2,
    options?.microSpanMinMergeCount ?? DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT,
  )
  const maxMergedSeq = Math.max(
    maxMicroSpanSeq * minMergeCount,
    options?.microSpanMaxMergedSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ,
  )
  if (existingSpans.length < minMergeCount) return []

  const sorted = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const groups: MicroSpanMergeGroup[] = []
  let run: CompressionSpan[] = []

  const flushRun = (): void => {
    if (run.length >= minMergeCount) {
      groups.push({
        startSeq: run[0]!.startSeq,
        endSeq: run[run.length - 1]!.endSeq,
        spans: [...run],
      })
    }
    run = []
  }

  for (const span of sorted) {
    const seqLen = span.endSeq - span.startSeq + 1
    if (seqLen > maxMicroSpanSeq) {
      flushRun()
      continue
    }
    if (run.length === 0) {
      run.push(span)
      continue
    }
    const prev = run[run.length - 1]!
    const mergedLen = span.endSeq - run[0]!.startSeq + 1
    if (areSpansAdjacent(prev, span, entries) && mergedLen <= maxMergedSeq) {
      run.push(span)
    } else {
      flushRun()
      run.push(span)
    }
  }
  flushRun()
  return groups
}

/** 用合并后的单个 span 替换被其完全覆盖的历史微碎片，并保持按 startSeq 严格有序。 */
export function replaceMergedSpanGroup(
  existingSpans: readonly CompressionSpan[],
  mergedSpan: CompressionSpan,
): CompressionSpan[] {
  const remaining = existingSpans.filter(
    span => span.startSeq < mergedSpan.startSeq || span.endSeq > mergedSpan.endSeq,
  )
  return mergeCompressionSpan(remaining, mergedSpan)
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
  private readonly microSpanMaxSeq: number
  private readonly microSpanMinMergeCount: number
  private readonly microSpanMaxMergedSeq: number
  private readonly microSpanMaxAbsorbMergedSeq: number
  private readonly maxUpgradeDeterministicSpans: number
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
    this.microSpanMaxSeq = Math.max(1, options?.microSpanMaxSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ)
    this.microSpanMinMergeCount = Math.max(
      2,
      options?.microSpanMinMergeCount ?? DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT,
    )
    this.microSpanMaxMergedSeq = Math.max(
      this.microSpanMaxSeq * this.microSpanMinMergeCount,
      options?.microSpanMaxMergedSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ,
    )
    this.microSpanMaxAbsorbMergedSeq = Math.max(
      this.microSpanMaxSeq + 2,
      options?.microSpanMaxAbsorbMergedSeq ?? DEFAULT_IDLE_ABSORB_MAX_MERGED_SEQ,
    )
    this.maxUpgradeDeterministicSpans = Math.max(
      0,
      Math.floor(options?.maxUpgradeDeterministicSpans ?? DEFAULT_IDLE_UPGRADE_MAX_SPANS),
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
    const microGroups = selectAdjacentMicroSpanGroups(existingSpans, entries, {
      microSpanMaxSeq: this.microSpanMaxSeq,
      microSpanMinMergeCount: this.microSpanMinMergeCount,
      microSpanMaxMergedSeq: this.microSpanMaxMergedSeq,
    })
    const absorbGroups = selectIsolatedMicroSpanAbsorptions(existingSpans, entries, microGroups, {
      microSpanMaxSeq: this.microSpanMaxSeq,
      microSpanMaxAbsorbMergedSeq: this.microSpanMaxAbsorbMergedSeq,
    })
    const allMergeGroups = [...microGroups, ...absorbGroups]
    const upgradeSpans = selectDeterministicUpgradeSpans(existingSpans, entries, {
      excludedRanges: allMergeGroups,
      maxCount: this.maxUpgradeDeterministicSpans,
    })
    if (!selection.eligible && allMergeGroups.length === 0 && upgradeSpans.length === 0) {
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
        const res = await summarizeSpanWithLlm({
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
          summary: res.summary,
          createdAt: nowIso,
          source: res.source,
          ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
        })
      }

      const mergedMicroSpans: CompressionSpan[] = []
      for (const group of allMergeGroups) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const hasEntriesInGroup = entries.some(
          entry => entry.seq >= group.startSeq && entry.seq <= group.endSeq,
        )
        let summary: string
        let source: 'llm' | 'deterministic' | undefined
        let fallbackReason: string | undefined
        if (hasEntriesInGroup) {
          const res = await summarizeSpanWithLlm({
            entries,
            startSeq: group.startSeq,
            endSeq: group.endSeq,
            route: routeRes.route,
            signal: abortCtrl.signal,
            ...(proxyEnv !== undefined ? { proxyEnv } : {}),
            ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
            ...(this.deps.streamImpl !== undefined ? { streamImpl: this.deps.streamImpl } : {}),
          })
          if (this.isInterrupted(abortCtrl.signal)) return false
          summary = res.summary
          source = res.source
          fallbackReason = res.fallbackReason
        } else {
          summary = group.spans.map(s => s.summary.trim()).filter(Boolean).join('\n')
          source = 'deterministic'
          fallbackReason = 'micro_span_concat'
        }
        mergedMicroSpans.push({
          startSeq: group.startSeq,
          endSeq: group.endSeq,
          summary,
          createdAt: nowIso,
          ...(source !== undefined ? { source } : {}),
          ...(fallbackReason !== undefined ? { fallbackReason } : {}),
        })
      }

      const upgradedSpans: CompressionSpan[] = []
      for (const span of upgradeSpans) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const res = await summarizeSpanWithLlm({
          entries,
          startSeq: span.startSeq,
          endSeq: span.endSeq,
          route: routeRes.route,
          signal: abortCtrl.signal,
          ...(proxyEnv !== undefined ? { proxyEnv } : {}),
          ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(this.deps.streamImpl !== undefined ? { streamImpl: this.deps.streamImpl } : {}),
        })
        if (this.isInterrupted(abortCtrl.signal)) return false
        if (res.source !== 'llm') break
        upgradedSpans.push({
          startSeq: span.startSeq,
          endSeq: span.endSeq,
          summary: res.summary,
          createdAt: nowIso,
          source: 'llm',
        })
      }

      if (
        (generated.length === 0 && mergedMicroSpans.length === 0 && upgradedSpans.length === 0) ||
        this.isInterrupted(abortCtrl.signal)
      ) {
        this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)
        return false
      }

      let merged = this.deps.store.readCompressions(DEVICE_HOST_ID)
      for (const span of [...mergedMicroSpans, ...upgradedSpans]) {
        merged = replaceMergedSpanGroup(merged, span)
      }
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
        { cacheDiagnostics: this.deps.store.readCacheDiagnostics(DEVICE_HOST_ID) },
      )
      const pruned = buildPrunedLlmMessages({
        systemPrefix: buildLayer0SystemPrefix({
          scope: DEVICE_HOST_SCOPE,
          memory,
          projectMemories,
          ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}),
        }),
        transcript: latestEntries,
        compressions: this.deps.store.readCompressions(DEVICE_HOST_ID),
        liveTailMessage: renderLayer2LiveStateBoard({
          board,
          pendingProposals: this.deps.proposals.list(DEVICE_HOST_ID, 'pending'),
          crons: this.deps.listCrons(),
          ...(digests.length > 0 ? { archiveDigests: digests } : {}),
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
