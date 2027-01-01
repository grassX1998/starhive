import type {
  HostAgentModelSelection,
  HostAgentToolCallInfo,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import {
  computeHostCacheHitRatePct,
  isZeroCacheDegraded,
  type HostCacheDiagnostics,
} from './cacheDiagnostics.js'
import type { CompressionSpan, HostAgentMetaRecord } from './storeHelpers.js'
import type { HostWireTurnRecord } from './wireJournal.js'

/** 主流模型 Prompt Cache 热窗 TTL（5 分钟）。 */
export const PROMPT_CACHE_WARM_TTL_MS = 5 * 60_000
/** 冷窗判定阈值（5.5 分钟）：超过此空闲时长缓存已自然失效，压缩惩罚为 0。 */
export const PROMPT_CACHE_COLD_TTL_MS = 330_000
/** 热窗内强制触发批次压缩的最小净增未压缩 Token 门槛，避免微碎片反复击穿前缀。 */
export const WARM_TTL_MIN_BATCH_TOKENS = 16_000
/** 热窗内默认拉高后的高水位比例（相对 hardBudgetTokens）。 */
export const WARM_TTL_HIGH_WATER_RATIO = 0.85
/** 弱缓存判定门槛：累计 >=4 轮且缓存命中率 <25% 时视为弱缓存退化态。 */
export const WEAK_CACHE_MIN_ELIGIBLE_TURNS = 4
export const WEAK_CACHE_HIT_RATE_PCT = 25
/** compress_history 最小允许折叠的 seq 跨度（至少 2 轮完整对话 / 4 seq），防微碎片抖动。 */
export const MIN_COMPRESS_HISTORY_SEQ_SPAN = 4
/** 认定会话存在有效热缓存的最低输入 Token 门槛（对齐 Anthropic/OpenAI 1024 token 最小缓存前缀）。 */
export const WARM_CACHE_MIN_INPUT_TOKENS = 1_024

export type PromptCacheThermalMode = 'warm' | 'transition' | 'cold' | 'degraded'

export interface PromptCacheThermalState {
  mode: PromptCacheThermalMode
  idleSinceLastLlmMs: number
  isZeroOrWeakCache: boolean
  hitRatePct: number
}

export interface TtlCompressionDecision {
  allowAutoCompress: boolean
  /** 当热窗阻止即时改写前缀但未压缩区已达软水位时，建议后台生成 Shadow Pre-Summary。 */
  shouldGenerateShadow: boolean
  thermal: PromptCacheThermalState
  warmHighWaterTokens: number
  reason:
    | 'cold_ttl_expired'
    | 'degraded_zero_or_weak_cache'
    | 'warm_high_water_batch'
    | 'warm_media_limit'
    | 'warm_preserve_append_only'
    | 'below_soft_budget'
}

export function computeWarmHighWaterTokens(
  softBudgetTokens: number,
  hardBudgetTokens: number,
): number {
  const safeHard = Math.max(2_000, Math.floor(hardBudgetTokens))
  const safeSoft = Math.max(1_200, Math.min(Math.floor(softBudgetTokens), safeHard - 256))
  const ratioTarget = Math.floor(safeHard * WARM_TTL_HIGH_WATER_RATIO)
  const cap = Math.max(safeSoft, safeHard - Math.min(4_000, Math.floor(safeHard * 0.1)))
  return Math.min(cap, Math.max(safeSoft, ratioTarget))
}

/**
 * 判定当前 Prompt Cache 热态：
 * - `degraded`：连续 0-Cache 或低命中率（<25% 且 >=4 轮）退化态；
 * - `cold`：距上次 LLM 调用 > 5.5min（或无历史调用），缓存自然失效惩罚为 0；
 * - `warm`：距上次 LLM 调用 <= 5min，热前缀 Append-Only 保护期；
 * - `transition`：5min ~ 5.5min 临界过渡态（倾向保前缀等待自然过期）。
 */
export function classifyPromptCacheThermalState(params: {
  nowMs: number
  lastLlmCallAtMs?: number
  diagnostics?: HostCacheDiagnostics | null
}): PromptCacheThermalState {
  const { nowMs, diagnostics } = params
  const lastCallMs = params.lastLlmCallAtMs ?? diagnostics?.lastLlmCallAtMs
  const idleSinceLastLlmMs =
    lastCallMs !== undefined && Number.isFinite(lastCallMs)
      ? Math.max(0, nowMs - lastCallMs)
      : Number.POSITIVE_INFINITY
  const hitRatePct = computeHostCacheHitRatePct(diagnostics)
  const weakCache =
    diagnostics !== null &&
    diagnostics !== undefined &&
    diagnostics.eligibleTurns >= WEAK_CACHE_MIN_ELIGIBLE_TURNS &&
    hitRatePct < WEAK_CACHE_HIT_RATE_PCT &&
    diagnostics.consecutiveZeroCacheTurns >= 1
  const isZeroOrWeakCache = isZeroCacheDegraded(diagnostics) || weakCache

  if (isZeroOrWeakCache) {
    return { mode: 'degraded', idleSinceLastLlmMs, isZeroOrWeakCache: true, hitRatePct }
  }
  if (!Number.isFinite(idleSinceLastLlmMs) || idleSinceLastLlmMs > PROMPT_CACHE_COLD_TTL_MS) {
    return { mode: 'cold', idleSinceLastLlmMs, isZeroOrWeakCache: false, hitRatePct }
  }
  if (idleSinceLastLlmMs <= PROMPT_CACHE_WARM_TTL_MS) {
    return { mode: 'warm', idleSinceLastLlmMs, isZeroOrWeakCache: false, hitRatePct }
  }
  return { mode: 'transition', idleSinceLastLlmMs, isZeroOrWeakCache: false, hitRatePct }
}

/**
 * TTL-Aware 压缩决策器：
 * - 冷窗（>5.5min）或退化态（0-Cache / 弱缓存）：达到软水位即放行无损耗批压缩；
 * - 热窗（<=5min）及过渡窗：严保 Append-Only 不击穿缓存，仅在真实净增达到大批次高水位或图片超限时才放行，
 *   其余超软水位场景仅触发后台 Shadow Pre-Summary 预摘要。
 */
export function evaluateTtlAwareCompression(params: {
  nowMs: number
  lastLlmCallAtMs?: number
  diagnostics?: HostCacheDiagnostics | null
  estimatedTokens: number
  softBudgetTokens: number
  hardBudgetTokens: number
  uncompressedTokens?: number
  wireImageLimitExceeded?: boolean
}): TtlCompressionDecision {
  const thermal = classifyPromptCacheThermalState({
    nowMs: params.nowMs,
    ...(params.lastLlmCallAtMs !== undefined ? { lastLlmCallAtMs: params.lastLlmCallAtMs } : {}),
    ...(params.diagnostics !== undefined ? { diagnostics: params.diagnostics } : {}),
  })
  const warmHighWaterTokens = computeWarmHighWaterTokens(
    params.softBudgetTokens,
    params.hardBudgetTokens,
  )
  const overSoft = params.estimatedTokens >= params.softBudgetTokens
  const mediaExceeded = params.wireImageLimitExceeded === true

  if (!overSoft && !mediaExceeded) {
    return {
      allowAutoCompress: false,
      shouldGenerateShadow: false,
      thermal,
      warmHighWaterTokens,
      reason: 'below_soft_budget',
    }
  }
  if (mediaExceeded) {
    return {
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      thermal,
      warmHighWaterTokens,
      reason: 'warm_media_limit',
    }
  }
  if (thermal.mode === 'cold') {
    return {
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      thermal,
      warmHighWaterTokens,
      reason: 'cold_ttl_expired',
    }
  }
  if (thermal.mode === 'degraded') {
    return {
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      thermal,
      warmHighWaterTokens,
      reason: 'degraded_zero_or_weak_cache',
    }
  }

  // 热窗/过渡窗：仅在达到高水位且未压缩净增达到大批次门槛（或逼近硬水位 92%）时触发切换
  const nearHardBudget = params.estimatedTokens >= Math.floor(params.hardBudgetTokens * 0.92)
  const effectiveBatchFloor = Math.min(
    WARM_TTL_MIN_BATCH_TOKENS,
    Math.max(2_000, Math.floor(params.softBudgetTokens * 0.35)),
  )
  const batchQualified =
    params.uncompressedTokens === undefined || params.uncompressedTokens >= effectiveBatchFloor
  if (params.estimatedTokens >= warmHighWaterTokens && (batchQualified || nearHardBudget)) {
    return {
      allowAutoCompress: true,
      shouldGenerateShadow: false,
      thermal,
      warmHighWaterTokens,
      reason: 'warm_high_water_batch',
    }
  }

  return {
    allowAutoCompress: false,
    shouldGenerateShadow: true,
    thermal,
    warmHighWaterTokens,
    reason: 'warm_preserve_append_only',
  }
}

export type LlmRouteResolver = (
  selection?: HostAgentModelSelection,
) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }

/**
 * 压缩摘要模型路由：优先复用低成本 `resolveDreamLlmRoute`，不可用或未配置时自动无缝回退主模型 `resolveLlmRoute`。
 */
export function resolveCompressionLlmRoute(
  deps: {
    resolveDreamLlmRoute?: LlmRouteResolver
    resolveLlmRoute: LlmRouteResolver
  },
  selection?: HostAgentModelSelection,
):
  | { ok: true; route: ResolvedHostLlmRoute; usedDreamRoute: boolean }
  | { ok: false; reason: string } {
  if (deps.resolveDreamLlmRoute !== undefined) {
    const dreamRes = deps.resolveDreamLlmRoute(selection)
    if (dreamRes.ok) {
      return { ok: true, route: dreamRes.route, usedDreamRoute: true }
    }
  }
  const mainRes = deps.resolveLlmRoute(selection)
  if (mainRes.ok) {
    return { ok: true, route: mainRes.route, usedDreamRoute: false }
  }
  return mainRes
}

export interface CompressHistoryGuardResult {
  allowed: boolean
  reason?: string
}

/**
 * `compress_history` 工具护栏：
 * 1. 最小跨度保护：单次折叠须至少覆盖 `MIN_COMPRESS_HISTORY_SEQ_SPAN`（默认 4）个 seq，防止制造微碎片；
 * 2. 热缓存保护：在 5 分钟 Prompt Cache 热窗内（且会话已建立有效缓存、未达高水位）拒绝主动改写前缀，
 *    避免击穿热缓存，由空闲压缩或大批次高水位统一整理。
 */
export function evaluateCompressHistoryGuard(params: {
  startSeq: number
  endSeq: number
  nowMs: number
  diagnostics?: HostCacheDiagnostics | null
  meta?: HostAgentMetaRecord | null
  minSeqSpan?: number
}): CompressHistoryGuardResult {
  const minSpan = Math.max(1, params.minSeqSpan ?? MIN_COMPRESS_HISTORY_SEQ_SPAN)
  const spanLen = params.endSeq - params.startSeq + 1
  if (spanLen < minSpan) {
    return {
      allowed: false,
      reason: `区间跨度过小（仅 ${spanLen} 条，至少需 ${minSpan} 条连续消息 seq）：请等待积累足够历史阶段后再批量折叠，避免产生微碎片破坏上下文质量`,
    }
  }

  const diag = params.diagnostics
  if (diag !== null && diag !== undefined && diag.lastLlmCallAtMs !== undefined) {
    const thermal = classifyPromptCacheThermalState({ nowMs: params.nowMs, diagnostics: diag })
    const hasWarmCacheBasis =
      diag.totalCacheReadTokens > 0 || diag.totalInputTokens >= WARM_CACHE_MIN_INPUT_TOKENS
    if (thermal.mode === 'warm' && hasWarmCacheBasis) {
      const comp = params.meta?.compression
      const warmHighWater =
        comp !== undefined
          ? computeWarmHighWaterTokens(comp.softBudgetTokens, comp.hardBudgetTokens)
          : Number.POSITIVE_INFINITY
      const currentEst = comp?.estimatedTokens ?? 0
      if (currentEst < warmHighWater) {
        const remainingSec = Math.max(
          1,
          Math.ceil((PROMPT_CACHE_WARM_TTL_MS - thermal.idleSinceLastLlmMs) / 1000),
        )
        return {
          allowed: false,
          reason: `热缓存保护已拦截：当前处于 5 分钟 Prompt Cache 热窗内（约剩余 ${remainingSec}s）且上下文（${currentEst} tok）未达大批次高水位（${warmHighWater} tok），此时主动压缩会击穿热缓存前缀；请继续对话，系统将在空闲或高水位时自动批整理`,
        }
      }
    }
  }

  return { allowed: true }
}

/** 从本轮工具调用中提取成功执行的 `compress_history` 区间列表。 */
export function extractManualCompressedRanges(
  loopToolCalls: readonly HostAgentToolCallInfo[],
): Array<{ startSeq: number; endSeq: number }> {
  const ranges: Array<{ startSeq: number; endSeq: number }> = []
  for (const call of loopToolCalls) {
    if (call.name !== 'compress_history' || call.isError) continue
    try {
      const parsed = JSON.parse(call.inputJson) as Record<string, unknown>
      const s = typeof parsed.startSeq === 'number' ? Math.floor(parsed.startSeq) : NaN
      const e = typeof parsed.endSeq === 'number' ? Math.floor(parsed.endSeq) : NaN
      if (Number.isInteger(s) && Number.isInteger(e) && s > 0 && e >= s) {
        ranges.push({ startSeq: s, endSeq: e })
      }
    } catch {
      // 忽略畸形 JSON
    }
  }
  return ranges
}

/**
 * 判定本轮成功的 `compress_history` 是否已完整覆盖建议自动压缩区间：
 * 若仅覆盖了小跨度子区间（仍有未覆盖 seq 区间），返回 false，绝不短路剩余溢出区的自动压缩。
 */
export function hasManualCompressionCoveredRange(
  suggestedRange: { startSeq: number; endSeq: number },
  coveredRanges: ReadonlyArray<{ startSeq: number; endSeq: number }>,
): boolean {
  if (coveredRanges.length === 0) return false
  const sorted = [...coveredRanges]
    .filter(r => r.endSeq >= suggestedRange.startSeq && r.startSeq <= suggestedRange.endSeq)
    .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  if (sorted.length === 0) return false
  let cursor = suggestedRange.startSeq
  for (const r of sorted) {
    if (r.startSeq > cursor) return false
    cursor = Math.max(cursor, r.endSeq + 1)
    if (cursor > suggestedRange.endSeq) return true
  }
  return cursor > suggestedRange.endSeq
}

/** 结合磁盘持久化记录推导真实最后活跃时间（供 HostIdleCompressor 启动对账使用，消除重启饿死）。 */
export function resolvePersistedLastActivityMs(params: {
  entries: readonly HostAgentTranscriptEntry[]
  meta: HostAgentMetaRecord | null
  diagnostics?: HostCacheDiagnostics | null
}): number | null {
  let latestMs: number | null = null
  const consider = (ts: number): void => {
    if (!Number.isFinite(ts) || ts <= 0) return
    if (latestMs === null || ts > latestMs) latestMs = ts
  }
  if (params.diagnostics?.lastLlmCallAtMs !== undefined) {
    consider(params.diagnostics.lastLlmCallAtMs)
  }
  for (let i = params.entries.length - 1; i >= 0; i -= 1) {
    const entry = params.entries[i]!
    if (entry.kind === 'user' || entry.kind === 'assistant') {
      consider(Date.parse(entry.at))
      break
    }
  }
  if (latestMs === null && params.meta !== null) {
    consider(Date.parse(params.meta.updatedAt))
  }
  return latestMs
}

/** 判定一组 span 是否覆盖了目标区间中的全部条目。 */
export function isRangeCoveredBySpans(
  spans: readonly CompressionSpan[],
  startSeq: number,
  endSeq: number,
): boolean {
  return hasManualCompressionCoveredRange({ startSeq, endSeq }, spans)
}

/**
 * 按完整轮次（wireTurn 或 user/system_event -> assistant 边界）选取手动压缩截止 seq：
 * - 先合并重叠 wireTurn，绝不在并发重叠或单轮对话中间拦腰截断；
 * - 未覆盖轮次 >= 3 时保留最近 2 轮，恰好 2 轮时保留最近 1 轮，<= 1 轮时返回 undefined。
 */
export function selectManualCompressTargetEndSeq(
  entries: readonly HostAgentTranscriptEntry[],
  existingSpans: readonly CompressionSpan[],
  wireTurns?: readonly HostWireTurnRecord[],
): number | undefined {
  if (entries.length === 0) return undefined
  const sortedSpans = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const isCovered = (seq: number): boolean =>
    sortedSpans.some(s => seq >= s.startSeq && seq <= s.endSeq)

  const mergedWire: Array<{ startSeq: number; endSeq: number }> = []
  for (const wt of [...(wireTurns ?? [])].sort((a, b) => a.turnSeq - b.turnSeq || a.endSeq - b.endSeq)) {
    const prev = mergedWire[mergedWire.length - 1]
    if (prev !== undefined && wt.turnSeq <= prev.endSeq) {
      prev.endSeq = Math.max(prev.endSeq, wt.endSeq)
    } else {
      mergedWire.push({ startSeq: wt.turnSeq, endSeq: wt.endSeq })
    }
  }

  const turns: Array<{ startSeq: number; endSeq: number; hasUncovered: boolean }> = []
  let wireIdx = 0
  let i = 0
  while (i < entries.length) {
    const entry = entries[i]!
    while (wireIdx < mergedWire.length && mergedWire[wireIdx]!.endSeq < entry.seq) wireIdx += 1
    const wt = mergedWire[wireIdx]
    if (wt !== undefined && entry.seq >= wt.startSeq && entry.seq <= wt.endSeq) {
      let hasUncovered = false
      let maxSeq = entry.seq
      while (i < entries.length && entries[i]!.seq <= wt.endSeq) {
        if (!isCovered(entries[i]!.seq)) hasUncovered = true
        maxSeq = entries[i]!.seq
        i += 1
      }
      turns.push({ startSeq: entry.seq, endSeq: maxSeq, hasUncovered })
      continue
    }
    const startSeq = entry.seq
    let endSeq = entry.seq
    let hasUncovered = !isCovered(entry.seq)
    i += 1
    if (entry.kind === 'user' || entry.kind === 'system_event') {
      while (i < entries.length) {
        const next = entries[i]!
        if (next.kind === 'user' || next.kind === 'system_event') break
        const nextWt = mergedWire[wireIdx]
        if (nextWt !== undefined && next.seq >= nextWt.startSeq && next.seq <= nextWt.endSeq) break
        if (!isCovered(next.seq)) hasUncovered = true
        endSeq = next.seq
        i += 1
      }
    }
    turns.push({ startSeq, endSeq, hasUncovered })
  }

  const uncoveredTurns = turns.filter(t => t.hasUncovered)
  if (uncoveredTurns.length < 2) return undefined
  const keepTailTurns = uncoveredTurns.length >= 3 ? 2 : 1
  return uncoveredTurns[uncoveredTurns.length - keepTailTurns - 1]?.endSeq
}
