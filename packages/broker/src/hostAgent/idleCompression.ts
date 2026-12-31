import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  buildPrunedLlmMessages,
  computeContextBudgets,
  computeNextActiveSpanStartSeq,
  estimateTokens,
} from './contextPruner.js'
import {
  DEFAULT_META_COMPRESS_BATCH_SIZE, DEFAULT_META_COMPRESS_KEEP_RECENT_SPANS,
  DEFAULT_META_COMPRESS_MAX_MERGED_SEQ, DEFAULT_META_COMPRESS_MIN_OLD_SPANS,
  selectColdMetaCompressionGroup, summarizeMetaSpansWithLlm, type ColdMetaCompressionGroup,
} from './metaSpanSummarizer.js'
import {
  DEFAULT_IDLE_UPGRADE_DETERMINISTIC_LIMIT, findUncoveredSeqRanges, mergeCompressionSpan,
  replaceMergedSpanGroup, selectDeterministicUpgradeSpans, summarizeSpanWithLlm, type SeqRange,
} from './spanSummarizer.js'
export {
  DEFAULT_META_COMPRESS_BATCH_SIZE, DEFAULT_META_COMPRESS_KEEP_RECENT_SPANS,
  DEFAULT_META_COMPRESS_MAX_MERGED_SEQ, DEFAULT_META_COMPRESS_MIN_OLD_SPANS,
  selectColdMetaCompressionGroup, type ColdMetaCompressionGroup,
} from './metaSpanSummarizer.js'
export { DEFAULT_IDLE_UPGRADE_DETERMINISTIC_LIMIT, replaceMergedSpanGroup, selectDeterministicUpgradeSpans }
import { HostIdleDreamRunner, type HostIdleDreamOptions, type SilentDreamActivityKind } from './idleDreamRunner.js'
import { buildActorLayer0MemoryProjection, buildMemoryActor } from './memoryBridge.js'
import { extractCompactLiveBoardSnapshot, extractStaticTopologyFromBoard, renderCompactLiveBoardBaseline } from './stateDelta.js'
import { buildLayer0SystemPrefix } from './stateProjection.js'
import type { CompressionSpan } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, computeContiguousCompressedEndSeq, resolveAdaptiveSoftBudgetTokens } from './storeHelpers.js'
import type { CompressDeviceHostDeps } from './turnCompression.js'
import { buildWireTurnSeqOwnership, estimateStoredWireTurnTokens, materializeWireTurns, type HostWireTurnRecord } from './wireJournal.js'

/** 主流模型 Prompt Cache TTL 多为 5 分钟；空闲 6 分钟后压缩留出 1 分钟安全余量，避免破坏热缓存。 */
export const DEFAULT_IDLE_COMPRESS_AFTER_MS = 6 * 60_000
export const DEFAULT_IDLE_COMPRESS_MIN_ENTRIES = 6
export const DEFAULT_IDLE_COMPRESS_MIN_TOKENS = 6_000
export const DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES = 4
export const DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS = 2
export const DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ = 4
export const DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT = 3
export const DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ = 40

export interface HostIdleCompressionOptions {
  /** 是否启用空闲自动压缩（默认 true）。 */
  enabled?: boolean
  /** 进入 idle 后等待触发压缩的空闲时长（默认 6 分钟，高于主流 5 分钟 Prompt Cache TTL）。 */
  idleAfterMs?: number
  /** 未压缩区间最小条目数门槛（默认 6），防止短对话无效触发。 */
  minEntries?: number
  /** 未压缩区间最小估算 Token 门槛（默认 6000），控制活跃窗口稳态并避免微碎片触发。 */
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
  /** 单次空闲窗口限量对历史 deterministic 摘要执行 LLM 重摘要升级的段数上限（默认 2，0 关闭）。 */
  maxDeterministicUpgradesPerIdle?: number
  /** 二级冷摘要（Meta-Compression）保留不合并的近期段数（默认 8）。 */
  metaCompressKeepRecentSpans?: number
  /** 触发二级冷摘要的最小冷区旧段数（默认 6，0 关闭）。 */
  metaCompressMinOldSpans?: number
  /** 单次空闲窗口二级冷摘要最多合并的早期段数（默认 6）。 */
  metaCompressBatchSize?: number
  /** 单次二级冷摘要合并后的最大 seq 跨度上限（默认 400）。 */
  metaCompressMaxMergedSeq?: number
  /** 后台无感 Dreaming 记忆巩固调度选项（默认启用，与 DCP 互斥错峰协同）。 */
  dream?: HostIdleDreamOptions
}

export interface MicroSpanMergeGroup {
  startSeq: number
  endSeq: number
  spans: CompressionSpan[]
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
  > & { wireTurns?: readonly HostWireTurnRecord[] },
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

  const sortedWireTurns =
    options?.wireTurns !== undefined && options.wireTurns.length > 0
      ? [...options.wireTurns].sort((a, b) => a.turnSeq - b.turnSeq)
      : []
  const rangedEntries: HostAgentTranscriptEntry[] = []
  let rangeIdx = 0
  for (const entry of entries) {
    while (rangeIdx < ranges.length && ranges[rangeIdx]!.endSeq < entry.seq) rangeIdx += 1
    const range = ranges[rangeIdx]
    if (range === undefined) break
    if (entry.seq >= range.startSeq && entry.seq <= range.endSeq) {
      rangedEntries.push(entry)
    }
  }
  const { ownerBySeq } = buildWireTurnSeqOwnership(
    rangedEntries.map(e => e.seq),
    sortedWireTurns,
  )
  const countedWireTurns = new Set<number>()
  const uncoveredEntries = rangedEntries.length
  let estimatedTokens = 0
  for (const entry of rangedEntries) {
    const wt = ownerBySeq.get(entry.seq)
    if (wt !== undefined) {
      if (!countedWireTurns.has(wt.turnSeq)) {
        countedWireTurns.add(wt.turnSeq)
        estimatedTokens += estimateStoredWireTurnTokens(wt)
      }
    } else {
      estimatedTokens += estimateEntryHistoryTokens(entry)
    }
  }

  const eligible = uncoveredEntries >= minEntries && estimatedTokens >= minTokens
  return { eligible, ranges: eligible ? ranges : [], uncoveredEntries, estimatedTokens }
}

function areSpansAdjacent(
  prev: CompressionSpan,
  curr: CompressionSpan,
  entries?: readonly HostAgentTranscriptEntry[],
): boolean {
  if (curr.startSeq <= prev.endSeq + 1) return true
  if (entries === undefined || entries.length === 0) return false
  for (const entry of entries) {
    if (entry.seq > prev.endSeq && entry.seq < curr.startSeq) return false
  }
  return true
}

/**
 * 筛选可合并的历史相邻微碎片（单段跨度 <= maxMicroSpanSeq，默认 <= 4 seq）：
 * - 连续 >= minMergeCount（默认 3）个微碎片直接成组合并；
 * - 孤立微碎片（不足 minMergeCount，如 1~2 段）允许向相邻且未超 maxMergedSeq 的较短 span 吸收合并；
 * - 仅合并相邻且中间无未覆盖 transcript 条目的区间，绝不改写原始 transcript.jsonl。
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
  if (existingSpans.length < 2) return []

  const sorted = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const groups: MicroSpanMergeGroup[] = []
  const claimed = new Set<number>()
  const orphanRuns: Array<{ startIdx: number; endIdx: number }> = []
  let runIndices: number[] = []

  const flushRun = (): void => {
    if (runIndices.length >= minMergeCount) {
      const spans = runIndices.map(idx => sorted[idx]!)
      groups.push({
        startSeq: spans[0]!.startSeq,
        endSeq: spans[spans.length - 1]!.endSeq,
        spans,
      })
      for (const idx of runIndices) claimed.add(idx)
    } else if (runIndices.length > 0) {
      orphanRuns.push({ startIdx: runIndices[0]!, endIdx: runIndices[runIndices.length - 1]! })
    }
    runIndices = []
  }

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const span = sorted[idx]!
    const seqLen = span.endSeq - span.startSeq + 1
    if (seqLen > maxMicroSpanSeq) {
      flushRun()
      continue
    }
    if (runIndices.length === 0) {
      runIndices.push(idx)
      continue
    }
    const prev = sorted[runIndices[runIndices.length - 1]!]!
    const mergedLen = span.endSeq - sorted[runIndices[0]!]!.startSeq + 1
    if (areSpansAdjacent(prev, span, entries) && mergedLen <= maxMergedSeq) {
      runIndices.push(idx)
    } else {
      flushRun()
      runIndices.push(idx)
    }
  }
  flushRun()

  // 孤立微碎片向相邻较短的非微碎片 span 吸收合并，避免 <=4 seq 碎片永久残留
  for (const orphan of orphanRuns) {
    const first = sorted[orphan.startIdx]!
    const last = sorted[orphan.endIdx]!
    const leftIdx = orphan.startIdx - 1
    const rightIdx = orphan.endIdx + 1

    const leftCandidate =
      leftIdx >= 0 &&
      !claimed.has(leftIdx) &&
      sorted[leftIdx]!.endSeq - sorted[leftIdx]!.startSeq + 1 > maxMicroSpanSeq &&
      areSpansAdjacent(sorted[leftIdx]!, first, entries) &&
      last.endSeq - sorted[leftIdx]!.startSeq + 1 <= maxMergedSeq
        ? leftIdx
        : -1

    const rightCandidate =
      rightIdx < sorted.length &&
      !claimed.has(rightIdx) &&
      sorted[rightIdx]!.endSeq - sorted[rightIdx]!.startSeq + 1 > maxMicroSpanSeq &&
      areSpansAdjacent(last, sorted[rightIdx]!, entries) &&
      sorted[rightIdx]!.endSeq - first.startSeq + 1 <= maxMergedSeq
        ? rightIdx
        : -1

    let targetIdx = -1
    if (leftCandidate >= 0 && rightCandidate >= 0) {
      const leftLen = sorted[leftCandidate]!.endSeq - sorted[leftCandidate]!.startSeq + 1
      const rightLen = sorted[rightCandidate]!.endSeq - sorted[rightCandidate]!.startSeq + 1
      targetIdx = rightLen < leftLen ? rightCandidate : leftCandidate
    } else if (leftCandidate >= 0) {
      targetIdx = leftCandidate
    } else if (rightCandidate >= 0) {
      targetIdx = rightCandidate
    }

    if (targetIdx < 0) continue
    const groupStartIdx = Math.min(targetIdx, orphan.startIdx)
    const groupEndIdx = Math.max(targetIdx, orphan.endIdx)
    const spans = sorted.slice(groupStartIdx, groupEndIdx + 1)
    groups.push({
      startSeq: spans[0]!.startSeq,
      endSeq: spans[spans.length - 1]!.endSeq,
      spans,
    })
    for (let i = groupStartIdx; i <= groupEndIdx; i += 1) claimed.add(i)
  }

  return groups.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
}

export interface HostIdleCompressorDeps extends CompressDeviceHostDeps {
  brokerRoot?: string; isStopped: () => boolean; isDraining: () => boolean; isBusy: () => boolean
  resolveDreamLlmRoute?: CompressDeviceHostDeps['resolveLlmRoute']
  onBotMemoryMutated?: (botId: string) => void | Promise<void>; getTelemetryRoutingContext?: () => import('../telemetry/phase2Runner.js').TelemetryPhase2RoutingContext | null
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
  private readonly maxDeterministicUpgradesPerIdle: number
  private readonly metaCompressKeepRecentSpans: number
  private readonly metaCompressMinOldSpans: number
  private readonly metaCompressBatchSize: number
  private readonly metaCompressMaxMergedSeq: number
  private readonly logger: Logger
  private readonly dreamRunner: HostIdleDreamRunner
  private timer: NodeJS.Timeout | null = null
  private activeAbort: AbortController | null = null
  private activeRun: Promise<boolean> | null = null
  private lastEvaluatedMaxSeq = 0
  private hasPendingDeterministicUpgrade = false
  private stopped = false

  constructor(
    private readonly deps: HostIdleCompressorDeps,
    options?: HostIdleCompressionOptions,
  ) {
    this.enabled = options?.enabled ?? true
    this.idleAfterMs = Math.max(0, options?.idleAfterMs ?? DEFAULT_IDLE_COMPRESS_AFTER_MS)
    this.minEntries = Math.max(1, options?.minEntries ?? DEFAULT_IDLE_COMPRESS_MIN_ENTRIES)
    this.minTokens = Math.max(0, options?.minTokens ?? DEFAULT_IDLE_COMPRESS_MIN_TOKENS)
    this.keepTailEntries = Math.max(1, options?.keepTailEntries ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_ENTRIES)
    this.keepTailUserTurns = Math.max(0, options?.keepTailUserTurns ?? DEFAULT_IDLE_COMPRESS_KEEP_TAIL_USER_TURNS)
    this.microSpanMaxSeq = Math.max(1, options?.microSpanMaxSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ)
    this.microSpanMinMergeCount = Math.max(2, options?.microSpanMinMergeCount ?? DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT)
    this.microSpanMaxMergedSeq = Math.max(
      this.microSpanMaxSeq * this.microSpanMinMergeCount,
      options?.microSpanMaxMergedSeq ?? DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ,
    )
    this.maxDeterministicUpgradesPerIdle = Math.max(0, options?.maxDeterministicUpgradesPerIdle ?? DEFAULT_IDLE_UPGRADE_DETERMINISTIC_LIMIT)
    this.metaCompressKeepRecentSpans = Math.max(1, options?.metaCompressKeepRecentSpans ?? DEFAULT_META_COMPRESS_KEEP_RECENT_SPANS)
    this.metaCompressMinOldSpans = Math.max(0, options?.metaCompressMinOldSpans ?? DEFAULT_META_COMPRESS_MIN_OLD_SPANS)
    this.metaCompressBatchSize = Math.max(2, options?.metaCompressBatchSize ?? DEFAULT_META_COMPRESS_BATCH_SIZE)
    this.metaCompressMaxMergedSeq = Math.max(20, options?.metaCompressMaxMergedSeq ?? DEFAULT_META_COMPRESS_MAX_MERGED_SEQ)
    this.logger = deps.logger ?? silentLogger
    this.dreamRunner = new HostIdleDreamRunner({ ...deps, isCompressionRunning: () => this.activeRun !== null }, options?.dream)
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
  hasPendingTimer(): boolean { return this.timer !== null }
  hasPendingDreamTimer(): boolean { return this.dreamRunner.hasPendingTimer() }
  scheduleStartupReconcile(): void { this.dreamRunner.scheduleStartupReconcile() }
  notifySilentDreamActivity(kind: SilentDreamActivityKind): void { this.dreamRunner.notifySilentActivity(kind) }

  /** 记录当前最大 seq 已评估（如手动 compressNow 后），无新消息前不再重复调度。 */
  markEvaluated(maxSeq?: number): void {
    const current = maxSeq ?? this.deps.store.readMeta(DEVICE_HOST_ID)?.lastSeq ?? 0
    if (current > this.lastEvaluatedMaxSeq) {
      this.lastEvaluatedMaxSeq = current
    }
  }

  /** 在 Host Agent 回到空闲态时调用，按需启动一次性延迟定时器（并协同调度后台 Dreaming）。 */
  schedule(): void {
    if (!this.enabled || this.isInterrupted()) return
    this.dreamRunner.schedule()
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    if (meta === null || (meta.lastSeq <= this.lastEvaluatedMaxSeq && !this.hasPendingDeterministicUpgrade)) return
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

  /** 新消息、事件唤醒、手动压缩、中止或排空时调用：立即取消待触发定时器与在途摘要/Dreaming 请求。 */
  cancel(): void {
    this.dreamRunner.cancel()
    this.hasPendingDeterministicUpgrade = false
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
    this.dreamRunner.stop()
    this.cancel()
  }

  private async runIfIdle(): Promise<boolean> {
    if (!this.enabled || this.activeRun !== null || this.dreamRunner.isRunning() || this.isInterrupted()) return false
    const runPromise = this.executeOnce()
    this.activeRun = runPromise
    try {
      return await runPromise
    } catch (error) {
      this.logger.warn(`hostAgent idle compression failed: ${String(error)}`)
      return false
    } finally {
      if (this.activeRun === runPromise) this.activeRun = null
      if (this.hasPendingDeterministicUpgrade && !this.isInterrupted()) {
        this.schedule()
      }
      this.dreamRunner.onCompressionFinished()
    }
  }

  private async executeOnce(): Promise<boolean> {
    const allowUpgradeContinuation = this.hasPendingDeterministicUpgrade
    this.hasPendingDeterministicUpgrade = false
    const meta = this.deps.store.readMeta(DEVICE_HOST_ID)
    if (meta === null || (meta.lastSeq <= this.lastEvaluatedMaxSeq && !allowUpgradeContinuation)) {
      return false
    }
    const snapshotMaxSeq = meta.lastSeq
    const contextStartSeq = meta.contextStartSeq ?? 0
    const currentActiveSpanStartSeq = meta.activeSpanStartSeq ?? 0
    const entries = this.deps.store.readTranscriptSinceSeq(DEVICE_HOST_ID, contextStartSeq)
    const existingSpans = this.deps.store.readCompressions(DEVICE_HOST_ID).filter(s => s.startSeq > contextStartSeq)
    const activeSpansForMaintenance = currentActiveSpanStartSeq > 0 ? existingSpans.filter(s => s.startSeq >= currentActiveSpanStartSeq) : existingSpans
    const wireRecords = this.deps.store.readWireJournal(DEVICE_HOST_ID).filter(t => t.turnSeq > contextStartSeq)
    const selection = selectIdleCompressionRanges(entries, existingSpans, { minEntries: this.minEntries, minTokens: this.minTokens, keepTailEntries: this.keepTailEntries, keepTailUserTurns: this.keepTailUserTurns, wireTurns: wireRecords })
    const microGroups = selectAdjacentMicroSpanGroups(activeSpansForMaintenance, entries, { microSpanMaxSeq: this.microSpanMaxSeq, microSpanMinMergeCount: this.microSpanMinMergeCount, microSpanMaxMergedSeq: this.microSpanMaxMergedSeq })
    const metaGroup = this.metaCompressMinOldSpans > 0 ? selectColdMetaCompressionGroup(activeSpansForMaintenance, entries, { keepRecentSpans: this.metaCompressKeepRecentSpans, minOldSpans: this.metaCompressMinOldSpans, batchSize: this.metaCompressBatchSize, maxMergedSeq: this.metaCompressMaxMergedSeq, excludeRanges: microGroups }) : null
    const upgradeSpans = selectDeterministicUpgradeSpans(activeSpansForMaintenance, entries, { maxCount: this.maxDeterministicUpgradesPerIdle, excludeRanges: [...microGroups, ...(metaGroup !== null ? [metaGroup] : [])] })
    const preWindow = computeNextActiveSpanStartSeq(existingSpans, currentActiveSpanStartSeq)
    if (!selection.eligible && microGroups.length === 0 && metaGroup === null && upgradeSpans.length === 0 && !preWindow.advanced) {
      this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)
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

      const llmCommon = {
        route: routeRes.route, signal: abortCtrl.signal,
        ...(proxyEnv !== undefined ? { proxyEnv } : {}),
        ...(this.deps.fetchImpl !== undefined ? { fetchImpl: this.deps.fetchImpl } : {}),
        ...(this.deps.streamImpl !== undefined ? { streamImpl: this.deps.streamImpl } : {}),
      }
      const generated: CompressionSpan[] = []
      const nowIso = this.deps.now().toISOString()
      for (const range of selection.ranges) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const res = await summarizeSpanWithLlm({ entries, startSeq: range.startSeq, endSeq: range.endSeq, ...llmCommon })
        if (this.isInterrupted(abortCtrl.signal)) return false
        generated.push({ startSeq: range.startSeq, endSeq: range.endSeq, summary: res.summary, createdAt: nowIso, source: res.source, ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}) })
      }

      const mergedMicroSpans: CompressionSpan[] = []
      for (const group of microGroups) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const hasEntriesInGroup = entries.some(entry => entry.seq >= group.startSeq && entry.seq <= group.endSeq)
        const res = hasEntriesInGroup
          ? await summarizeSpanWithLlm({ entries, startSeq: group.startSeq, endSeq: group.endSeq, ...llmCommon })
          : { summary: group.spans.map(s => s.summary.trim()).filter(Boolean).join('\n'), source: 'deterministic' as const, fallbackReason: 'micro_span_concat' }
        if (this.isInterrupted(abortCtrl.signal)) return false
        mergedMicroSpans.push({ startSeq: group.startSeq, endSeq: group.endSeq, summary: res.summary, createdAt: nowIso, source: res.source, ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}) })
      }

      let metaMergedSpan: CompressionSpan | null = null
      if (metaGroup !== null && !this.isInterrupted(abortCtrl.signal)) {
        const res = await summarizeMetaSpansWithLlm({ spans: metaGroup.spans, ...llmCommon })
        if (this.isInterrupted(abortCtrl.signal)) return false
        metaMergedSpan = { startSeq: metaGroup.startSeq, endSeq: metaGroup.endSeq, summary: res.summary, createdAt: nowIso, source: res.source, ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}) }
      }

      const upgradedSpans: CompressionSpan[] = []
      for (const span of upgradeSpans) {
        if (this.isInterrupted(abortCtrl.signal)) return false
        const res = await summarizeSpanWithLlm({ entries, startSeq: span.startSeq, endSeq: span.endSeq, ...llmCommon })
        if (this.isInterrupted(abortCtrl.signal)) return false
        if (res.source === 'llm') {
          upgradedSpans.push({ startSeq: span.startSeq, endSeq: span.endSeq, summary: res.summary, createdAt: nowIso, source: 'llm' })
        }
      }

      if (
        (generated.length === 0 && mergedMicroSpans.length === 0 && metaMergedSpan === null && upgradedSpans.length === 0 && !preWindow.advanced) ||
        this.isInterrupted(abortCtrl.signal)
      ) {
        this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)
        return false
      }

      if ((this.deps.store.readMeta(DEVICE_HOST_ID)?.contextStartSeq ?? 0) !== contextStartSeq) return false
      if (generated.length > 0 || mergedMicroSpans.length > 0 || metaMergedSpan !== null || upgradedSpans.length > 0) {
        let merged = this.deps.store.readCompressions(DEVICE_HOST_ID).filter(s => s.startSeq > contextStartSeq)
        for (const span of mergedMicroSpans) merged = replaceMergedSpanGroup(merged, span)
        if (metaMergedSpan !== null) merged = replaceMergedSpanGroup(merged, metaMergedSpan)
        for (const span of upgradedSpans) merged = replaceMergedSpanGroup(merged, span)
        for (const span of generated) merged = mergeCompressionSpan(merged, span)
        this.deps.store.writeCompressions(DEVICE_HOST_ID, merged)
      }
      this.lastEvaluatedMaxSeq = Math.max(this.lastEvaluatedMaxSeq, snapshotMaxSeq)

      const board = await (this.deps.buildStateBoard
        ? this.deps.buildStateBoard(DEVICE_HOST_SCOPE)
        : this.deps.taskBridge.buildStateBoard(DEVICE_HOST_SCOPE))
      if (this.isInterrupted(abortCtrl.signal)) return true

      const latestEntries = this.deps.store.readTranscriptSinceSeq(DEVICE_HOST_ID, contextStartSeq)
      const latestSpans = this.deps.store.readCompressions(DEVICE_HOST_ID).filter(s => s.startSeq > contextStartSeq)
      const windowDecision = computeNextActiveSpanStartSeq(latestSpans, currentActiveSpanStartSeq)
      const effectiveActiveSpanStartSeq = windowDecision.nextActiveSpanStartSeq
      this.deps.store.pruneWireJournalForCompressions(DEVICE_HOST_ID, latestSpans, effectiveActiveSpanStartSeq)
      const latestSkipSeq = computeContiguousCompressedEndSeq(latestSpans, contextStartSeq)
      const latestWireTurns = (
        await materializeWireTurns(
          this.deps.store
            .readWireJournal(DEVICE_HOST_ID)
            .filter(t => t.endSeq > latestSkipSeq && t.endSeq > contextStartSeq),
          routeRes.route.protocol,
        )
      ).turns
      const actor = buildMemoryActor({ ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}), listManagedProjects: this.deps.listManagedProjects })
      const memoryProjection = buildActorLayer0MemoryProjection(this.deps.memoryStore, actor)
      const digests = this.deps.store.readArchiveDigests(DEVICE_HOST_ID)
      const toolSchemas = this.deps.listToolSchemas?.()
      const baseBudgets = computeContextBudgets(routeRes.route.contextWindow)
      const hardBudgetTokens = baseBudgets.hardBudgetTokens
      const softBudgetTokens = resolveAdaptiveSoftBudgetTokens(baseBudgets.softBudgetTokens, hardBudgetTokens, this.deps.store.readCacheDiagnostics(DEVICE_HOST_ID))
      const nextLastCompressedAt =
        generated.length > 0 ? nowIso : meta.compression.lastCompressedAt
      const pruned = buildPrunedLlmMessages({
        systemPrefix: buildLayer0SystemPrefix({ scope: DEVICE_HOST_SCOPE, memoryProjection, staticTopology: extractStaticTopologyFromBoard(board), ...(this.deps.botContext !== undefined ? { botContext: this.deps.botContext } : {}) }),
        transcript: latestEntries, compressions: latestSpans,
        ...(latestWireTurns.length > 0 ? { wireTurns: latestWireTurns } : {}),
        ...(effectiveActiveSpanStartSeq > 0 ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
        liveTailMessage: latestWireTurns.length === 0 ? renderCompactLiveBoardBaseline(extractCompactLiveBoardSnapshot(board)) : '',
        ...(toolSchemas !== undefined ? { tools: toolSchemas } : {}),
        skipEphemeralPrune: true,
        softBudgetTokens, hardBudgetTokens,
        archiveDigestCount: digests.length, memoryBytes: Buffer.byteLength(memoryProjection, 'utf8'),
        ...(nextLastCompressedAt !== undefined ? { lastCompressedAt: nextLastCompressedAt } : {}),
      })
      const updated = this.deps.store.updateMeta(
        DEVICE_HOST_SCOPE,
        this.deps.now().toISOString(),
        cur => ({
          ...cur,
          ...(windowDecision.advanced ? { activeSpanStartSeq: effectiveActiveSpanStartSeq } : {}),
          compression: pruned.stats,
        }),
      )
      this.deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, {
        type: 'summary_updated',
        summary: await this.deps.buildSummary(updated, board),
      })
      const latestActiveSpans =
        effectiveActiveSpanStartSeq > 0
          ? latestSpans.filter(s => s.startSeq >= effectiveActiveSpanStartSeq)
          : latestSpans
      if (
        !this.isInterrupted(abortCtrl.signal) &&
        upgradedSpans.length > 0 &&
        selectDeterministicUpgradeSpans(latestActiveSpans, latestEntries, { maxCount: 1 }).length > 0
      ) {
        this.hasPendingDeterministicUpgrade = true
      }
      return true
    } finally {
      if (this.activeAbort === abortCtrl) this.activeAbort = null
    }
  }
}
