import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { Logger } from '../log.js'
import { evaluateTtlAwareCompression, type TtlCompressionDecision } from './compressionPolicy.js'
import type { HostLlmFetch } from './llmClient.js'
import { summarizeSpanWithLlm } from './spanSummarizer.js'
import {
  MAX_SHADOW_SUMMARY_ENTRIES,
  parseShadowSummaries,
  parseShadowSummaryEntry,
  type CompressionSpan,
  type HostCacheDiagnostics,
  type ShadowSummaryEntry,
} from './storeHelpers.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

export { MAX_SHADOW_SUMMARY_ENTRIES, parseShadowSummaries, parseShadowSummaryEntry }
export type { ShadowSummaryEntry }

/** 后台 Shadow Pre-Summary 有效期（24 小时；依赖 transcript 不可变、contextStartSeq 与 fingerprint 强校验）。 */
export const DEFAULT_SHADOW_SUMMARY_MAX_AGE_MS = 24 * 60 * 60_000
/** 前缀边界对齐复用最小覆盖率门禁（coveredEntries / targetEntries >= 50%，避免极小旧 Shadow 饿死大跨度压缩）。 */
export const SHADOW_ALIGN_MIN_COVERAGE_RATIO = 0.5
/** 已有有效 Shadow 覆盖时，尾漂移条数低于该门槛直接跳过重复生成以防抖省费用。 */
export const SHADOW_SCHEDULE_DRIFT_MIN_ENTRIES = 6

export interface MatchedShadowSummary {
  entry: ShadowSummaryEntry
  matchKind: 'exact' | 'aligned'
}

/** 计算区间内 transcript 条目的轻量确定性指纹（用于原子切换前校验原文未漂移）。 */
export function computeShadowRangeFingerprint(
  entries: readonly HostAgentTranscriptEntry[],
  startSeq: number,
  endSeq: number,
): string {
  let count = 0
  let firstSeq = 0
  let lastSeq = 0
  let totalChars = 0
  for (const entry of entries) {
    if (entry.seq < startSeq || entry.seq > endSeq) continue
    if (count === 0) firstSeq = entry.seq
    lastSeq = entry.seq
    count += 1
    if (entry.kind === 'user') totalChars += entry.text.length
    else if (entry.kind === 'assistant') {
      totalChars += entry.text.length + (entry.toolCalls?.length ?? 0) * 16
    } else if (entry.kind === 'system_event') totalChars += entry.summary.length
    else totalChars += entry.message.length
  }
  return `${count}:${firstSeq}:${lastSeq}:${totalChars}`
}

/**
 * 查找可复用的 Shadow Pre-Summary（0ms 原子切换）：
 * 1) 优先精确匹配 `(startSeq, endSeq)`；
 * 2) 当 `allowPrefixAlign=true` 时，在 `item.startSeq === startSeq && item.endSeq < endSeq` 且覆盖率 >= 50%
 *    的未过期指纹一致候选中选取 `endSeq` 最大的一条，供按真实边界 `[startSeq..item.endSeq]` 原子落盘。
 */
export function findReusableShadowSummary(
  shadows: readonly ShadowSummaryEntry[],
  params: {
    startSeq: number
    endSeq: number
    contextStartSeq: number
    entries: readonly HostAgentTranscriptEntry[]
    nowMs: number
    maxAgeMs?: number
    allowPrefixAlign?: boolean
    minCoverageRatio?: number
  },
): MatchedShadowSummary | undefined {
  const maxAgeMs = Math.max(1_000, params.maxAgeMs ?? DEFAULT_SHADOW_SUMMARY_MAX_AGE_MS)
  const expectedFingerprint = computeShadowRangeFingerprint(
    params.entries,
    params.startSeq,
    params.endSeq,
  )
  for (let i = shadows.length - 1; i >= 0; i -= 1) {
    const item = shadows[i]!
    if (
      item.startSeq !== params.startSeq ||
      item.endSeq !== params.endSeq ||
      item.contextStartSeq !== params.contextStartSeq ||
      item.fingerprint !== expectedFingerprint
    ) {
      continue
    }
    const createdMs = Date.parse(item.createdAt)
    if (!Number.isFinite(createdMs) || params.nowMs - createdMs > maxAgeMs) continue
    return { entry: item, matchKind: 'exact' }
  }

  if (params.allowPrefixAlign !== true) return undefined
  let targetEntries = 0
  for (const entry of params.entries) {
    if (entry.seq >= params.startSeq && entry.seq <= params.endSeq) targetEntries += 1
  }
  if (targetEntries === 0) return undefined

  const minCoverage = Math.max(0, Math.min(1, params.minCoverageRatio ?? SHADOW_ALIGN_MIN_COVERAGE_RATIO))
  let best: ShadowSummaryEntry | undefined
  for (let i = shadows.length - 1; i >= 0; i -= 1) {
    const item = shadows[i]!
    if (
      item.contextStartSeq !== params.contextStartSeq ||
      item.startSeq !== params.startSeq ||
      item.endSeq >= params.endSeq
    ) {
      continue
    }
    if (best !== undefined && item.endSeq <= best.endSeq) continue
    const createdMs = Date.parse(item.createdAt)
    if (!Number.isFinite(createdMs) || params.nowMs - createdMs > maxAgeMs) continue
    let coveredEntries = 0
    for (const entry of params.entries) {
      if (entry.seq >= item.startSeq && entry.seq <= item.endSeq) coveredEntries += 1
    }
    if (coveredEntries / targetEntries < minCoverage) continue
    const fp = computeShadowRangeFingerprint(params.entries, item.startSeq, item.endSeq)
    if (item.fingerprint !== fp) continue
    best = item
  }
  return best !== undefined ? { entry: best, matchKind: 'aligned' } : undefined
}

/** 查找与目标区间匹配且未过期的 Shadow Pre-Summary（兼容既有返回签名）。 */
export function findMatchingShadowSummary(
  shadows: readonly ShadowSummaryEntry[],
  params: {
    startSeq: number
    endSeq: number
    contextStartSeq: number
    entries: readonly HostAgentTranscriptEntry[]
    nowMs: number
    maxAgeMs?: number
    allowPrefixAlign?: boolean
    minCoverageRatio?: number
  },
): ShadowSummaryEntry | undefined {
  return findReusableShadowSummary(shadows, params)?.entry
}

/** 插入或覆盖同一区间的 Shadow Summary，并按上限裁剪。 */
export function upsertShadowSummary(
  shadows: readonly ShadowSummaryEntry[],
  incoming: ShadowSummaryEntry,
): ShadowSummaryEntry[] {
  const filtered = shadows.filter(
    item =>
      !(
        item.startSeq === incoming.startSeq &&
        item.endSeq === incoming.endSeq &&
        item.contextStartSeq === incoming.contextStartSeq
      ),
  )
  filtered.push(incoming)
  return filtered
    .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
    .slice(-MAX_SHADOW_SUMMARY_ENTRIES)
}

/** 自动作废过期、跨 epoch 或已被 `compressions.json` 覆盖的失效 Shadow 条目。 */
export function pruneStaleShadowSummaries(
  shadows: readonly ShadowSummaryEntry[],
  params: {
    contextStartSeq: number
    existingSpans: readonly CompressionSpan[]
    nowMs: number
    maxAgeMs?: number
  },
): ShadowSummaryEntry[] {
  const maxAgeMs = Math.max(1_000, params.maxAgeMs ?? DEFAULT_SHADOW_SUMMARY_MAX_AGE_MS)
  return shadows.filter(item => {
    if (item.contextStartSeq !== params.contextStartSeq) return false
    const createdMs = Date.parse(item.createdAt)
    if (!Number.isFinite(createdMs) || params.nowMs - createdMs > maxAgeMs) return false
    const overlapped = params.existingSpans.some(
      span => span.startSeq <= item.endSeq && span.endSeq >= item.startSeq,
    )
    return !overlapped
  })
}

/**
 * 单区间摘要生成（优先 0ms 原子消费已匹配的 Shadow Pre-Summary，未命中时走 LLM 语义摘要）。
 * 命中前缀对齐 Shadow 时严格以 `[shadow.startSeq..shadow.endSeq]` 落盘，未覆盖尾段原样留在活跃窗。
 */
export async function summarizeRangePreferShadow(params: {
  entries: readonly HostAgentTranscriptEntry[]
  startSeq: number
  endSeq: number
  contextStartSeq: number
  existingShadows: readonly ShadowSummaryEntry[]
  nowIso: string
  nowMs: number
  allowPrefixAlign?: boolean
  route?: ResolvedHostLlmRoute
  signal?: AbortSignal
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}): Promise<{
  span: CompressionSpan
  fromShadow: boolean
  shadowMatchKind?: 'exact' | 'aligned'
  aborted?: boolean
}> {
  const matched = findReusableShadowSummary(params.existingShadows, {
    startSeq: params.startSeq,
    endSeq: params.endSeq,
    contextStartSeq: params.contextStartSeq,
    entries: params.entries,
    nowMs: params.nowMs,
    ...(params.allowPrefixAlign === true ? { allowPrefixAlign: true } : {}),
  })
  if (matched !== undefined) {
    return {
      fromShadow: true,
      shadowMatchKind: matched.matchKind,
      span: {
        startSeq: matched.entry.startSeq,
        endSeq: matched.entry.endSeq,
        summary: matched.entry.summary,
        createdAt: params.nowIso,
        source: matched.entry.source,
      },
    }
  }
  const res = await summarizeSpanWithLlm({
    entries: params.entries,
    startSeq: params.startSeq,
    endSeq: params.endSeq,
    ...(params.route !== undefined ? { route: params.route } : {}),
    ...(params.signal !== undefined ? { signal: params.signal } : {}),
    ...(params.proxyEnv !== undefined ? { proxyEnv: params.proxyEnv } : {}),
    ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.streamImpl !== undefined ? { streamImpl: params.streamImpl } : {}),
  })
  return {
    fromShadow: false,
    ...(res.fallbackReason === 'aborted' ? { aborted: true } : {}),
    span: {
      startSeq: params.startSeq,
      endSeq: params.endSeq,
      summary: res.summary,
      createdAt: params.nowIso,
      source: res.source,
      ...(res.fallbackReason !== undefined ? { fallbackReason: res.fallbackReason } : {}),
    },
  }
}

export interface ShadowPreSummaryStore {
  readMeta: (hostId: string) => { contextStartSeq?: number } | null
  readTranscriptRange: (hostId: string, startSeq: number, endSeq: number) => HostAgentTranscriptEntry[]
  readCompressions: (hostId: string) => CompressionSpan[]
  readShadowSummaries: (hostId: string) => ShadowSummaryEntry[]
  writeShadowSummaries: (hostId: string, entries: readonly ShadowSummaryEntry[]) => void
}

export interface ShadowPreSummaryTask {
  hostId: string
  startSeq: number
  endSeq: number
  expectedContextStartSeq: number
  route: ResolvedHostLlmRoute
  store: ShadowPreSummaryStore
  now: () => Date
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  logger?: Logger
}

/**
 * 后台锁外 Shadow Pre-Summary 控制器：
 * - 在长突发热窗期异步调用低成本模型预生成未压缩旧区间摘要并写入 `shadow-summaries.json`；
 * - 绝不触碰 `compressions.json` / `wire-journal.jsonl` / 热前缀；
 * - 停机/清空/排空时立即可取消，同一区间防重入。
 */
export class HostShadowSummaryController {
  private activeAbort: AbortController | null = null
  private activePromise: Promise<boolean> | null = null
  private activeKey: string | null = null
  private activeMeta: {
    hostId: string
    contextStartSeq: number
    startSeq: number
    endSeq: number
  } | null = null

  constructor(private readonly hooks: { isCancelled: () => boolean }) {}

  isRunning(): boolean {
    return this.activePromise !== null
  }

  waitForIdle(): Promise<void> {
    return (this.activePromise ?? Promise.resolve(false)).then(() => undefined)
  }

  cancel(): void {
    if (this.activeAbort !== null) {
      this.activeAbort.abort()
      this.activeAbort = null
    }
    this.activeKey = null
    this.activeMeta = null
  }

  schedule(task: ShadowPreSummaryTask): boolean {
    if (this.hooks.isCancelled()) return false
    const key = `${task.hostId}:${task.expectedContextStartSeq}:${task.startSeq}-${task.endSeq}`
    if (this.activePromise !== null && this.activeKey === key) return false

    const entries = task.store.readTranscriptRange(task.hostId, task.startSeq, task.endSeq)
    if (entries.length === 0) return false

    // 在途防抖：已有同起点在途生成且已覆盖 >=50% 且尾漂移 <6 条，不取消重跑
    if (
      this.activePromise !== null &&
      this.activeMeta !== null &&
      this.activeMeta.hostId === task.hostId &&
      this.activeMeta.contextStartSeq === task.expectedContextStartSeq &&
      this.activeMeta.startSeq === task.startSeq &&
      this.activeMeta.endSeq <= task.endSeq
    ) {
      let covered = 0
      for (const e of entries) {
        if (e.seq <= this.activeMeta.endSeq) covered += 1
      }
      if (
        covered / entries.length >= SHADOW_ALIGN_MIN_COVERAGE_RATIO &&
        entries.length - covered < SHADOW_SCHEDULE_DRIFT_MIN_ENTRIES
      ) {
        return false
      }
    }

    const existingShadows = task.store.readShadowSummaries(task.hostId)
    const already = findReusableShadowSummary(existingShadows, {
      startSeq: task.startSeq,
      endSeq: task.endSeq,
      contextStartSeq: task.expectedContextStartSeq,
      entries,
      nowMs: task.now().getTime(),
      allowPrefixAlign: true,
    })
    if (already !== undefined) {
      if (already.matchKind === 'exact') return false
      let tailDrift = 0
      for (const e of entries) {
        if (e.seq > already.entry.endSeq) tailDrift += 1
      }
      if (tailDrift < SHADOW_SCHEDULE_DRIFT_MIN_ENTRIES) return false
    }

    this.cancel()
    const ctrl = new AbortController()
    this.activeAbort = ctrl
    this.activeKey = key
    this.activeMeta = {
      hostId: task.hostId,
      contextStartSeq: task.expectedContextStartSeq,
      startSeq: task.startSeq,
      endSeq: task.endSeq,
    }
    const run = this.execute(task, entries, ctrl.signal).finally(() => {
      if (this.activeAbort === ctrl) this.activeAbort = null
      if (this.activePromise === run) {
        this.activePromise = null
        this.activeKey = null
        this.activeMeta = null
      }
    })
    this.activePromise = run
    return true
  }

  private async execute(
    task: ShadowPreSummaryTask,
    entries: readonly HostAgentTranscriptEntry[],
    signal: AbortSignal,
  ): Promise<boolean> {
    const isStale = (): boolean =>
      signal.aborted ||
      this.hooks.isCancelled() ||
      (task.store.readMeta(task.hostId)?.contextStartSeq ?? 0) !== task.expectedContextStartSeq
    if (isStale()) return false
    try {
      const res = await summarizeSpanWithLlm({
        entries,
        startSeq: task.startSeq,
        endSeq: task.endSeq,
        route: task.route,
        signal,
        ...(task.proxyEnv !== undefined ? { proxyEnv: task.proxyEnv } : {}),
        ...(task.fetchImpl !== undefined ? { fetchImpl: task.fetchImpl } : {}),
        ...(task.streamImpl !== undefined ? { streamImpl: task.streamImpl } : {}),
      })
      if (isStale() || res.fallbackReason === 'aborted' || res.source !== 'llm') return false
      const nowIso = task.now().toISOString()
      const nowMs = task.now().getTime()
      const spans = task.store
        .readCompressions(task.hostId)
        .filter(s => s.startSeq > task.expectedContextStartSeq)
      if (spans.some(s => s.startSeq <= task.endSeq && s.endSeq >= task.startSeq)) {
        return false
      }
      const cleaned = pruneStaleShadowSummaries(task.store.readShadowSummaries(task.hostId), {
        contextStartSeq: task.expectedContextStartSeq,
        existingSpans: spans,
        nowMs,
      })
      const entry: ShadowSummaryEntry = {
        startSeq: task.startSeq,
        endSeq: task.endSeq,
        contextStartSeq: task.expectedContextStartSeq,
        summary: res.summary,
        createdAt: nowIso,
        source: res.source,
        fingerprint: computeShadowRangeFingerprint(entries, task.startSeq, task.endSeq),
      }
      task.store.writeShadowSummaries(task.hostId, upsertShadowSummary(cleaned, entry))
      task.logger?.info?.('hostAgent.shadow_summary_generated', {
        startSeq: task.startSeq,
        endSeq: task.endSeq,
        summaryChars: entry.summary.length,
        model: task.route.model,
      })
      return true
    } catch (error) {
      if (!isStale()) {
        task.logger?.warn?.(
          `hostAgent shadow pre-summary failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      return false
    }
  }
}

export interface PruneLikeForTtl {
  shouldAutoCompress: boolean
  suggestedCompressRange?: { startSeq: number; endSeq: number }
  suggestedCompressTokens?: number
  stats: { estimatedTokens: number }
}

/** 对 `buildPrunedLlmMessages` 产出应用 TTL-Aware 闸门，返回当轮有效裁剪结果与热态决策。 */
export function applyTtlGateToPruned<T extends PruneLikeForTtl>(params: {
  rawPruned: T
  nowMs: number
  diagnostics: HostCacheDiagnostics | null
  softBudgetTokens: number
  hardBudgetTokens: number
  wireImageLimitExceeded: boolean
  logger?: Logger
}): { pruned: T; ttlDecision: TtlCompressionDecision } {
  const ttlDecision = evaluateTtlAwareCompression({
    nowMs: params.nowMs,
    diagnostics: params.diagnostics,
    estimatedTokens: params.rawPruned.stats.estimatedTokens,
    softBudgetTokens: params.softBudgetTokens,
    hardBudgetTokens: params.hardBudgetTokens,
    ...(params.rawPruned.suggestedCompressTokens !== undefined
      ? { uncompressedTokens: params.rawPruned.suggestedCompressTokens }
      : {}),
    wireImageLimitExceeded: params.wireImageLimitExceeded,
  })
  const suppressed = params.rawPruned.shouldAutoCompress && !ttlDecision.allowAutoCompress
  if (suppressed) {
    params.logger?.info?.('hostAgent.ttl_compression_deferred', {
      reason: ttlDecision.reason,
      thermalMode: ttlDecision.thermal.mode,
      estimatedTokens: params.rawPruned.stats.estimatedTokens,
      warmHighWaterTokens: ttlDecision.warmHighWaterTokens,
    })
  }
  return {
    pruned: suppressed ? { ...params.rawPruned, shouldAutoCompress: false } : params.rawPruned,
    ttlDecision,
  }
}

/** 当热窗阻止即时改写前缀时，构建后台锁外 Shadow Pre-Summary 任务（绝不触碰热前缀）。 */
export function buildShadowPreSummaryTask(params: {
  aborted: boolean
  pruned: PruneLikeForTtl
  rawPruned: PruneLikeForTtl
  ttlDecision: TtlCompressionDecision
  hostId: string
  contextStartSeq: number
  route: ResolvedHostLlmRoute
  store: ShadowPreSummaryStore
  now: () => Date
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  logger?: Logger
}): ShadowPreSummaryTask | undefined {
  if (
    params.aborted ||
    params.pruned.shouldAutoCompress ||
    !params.ttlDecision.shouldGenerateShadow ||
    params.rawPruned.suggestedCompressRange === undefined
  ) {
    return undefined
  }
  const startSeq = Math.max(
    params.rawPruned.suggestedCompressRange.startSeq,
    params.contextStartSeq + 1,
  )
  const endSeq = params.rawPruned.suggestedCompressRange.endSeq
  if (endSeq < startSeq) return undefined
  return {
    hostId: params.hostId,
    startSeq,
    endSeq,
    expectedContextStartSeq: params.contextStartSeq,
    route: params.route,
    store: params.store,
    now: params.now,
    ...(params.proxyEnv !== undefined ? { proxyEnv: params.proxyEnv } : {}),
    ...(params.fetchImpl !== undefined ? { fetchImpl: params.fetchImpl } : {}),
    ...(params.streamImpl !== undefined ? { streamImpl: params.streamImpl } : {}),
    ...(params.logger !== undefined ? { logger: params.logger } : {}),
  }
}
