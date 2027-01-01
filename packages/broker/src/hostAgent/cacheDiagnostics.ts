import { createHash } from 'node:crypto'

import {
  modelProtocolSchema,
  type HostAgentCacheDiagnosticsSummary,
  type ModelProtocol,
} from '@starhive/protocol'

export const HOST_ZERO_CACHE_ALERT_MIN_TURNS = 3
export const HOST_ZERO_CACHE_ALERT_MIN_INPUT_TOKENS = 20_000
export const HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS = 2
export const HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS = 20_000
export const HOST_ZERO_CACHE_TIGHT_SOFT_MIN_TOKENS = 24_000
export const HOST_ZERO_CACHE_TIGHT_SOFT_MAX_TOKENS = 32_000

export const TOKEN_CALIBRATION_MIN_FACTOR = 0.5
export const TOKEN_CALIBRATION_MAX_FACTOR = 2.5
export const TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS = 500
export const SHORT_INTERVAL_STEP1_WINDOW_MS = 5 * 60_000

/** 脱敏后的 Prompt Cache 与 Token 估算实测校准诊断记录（不含密钥、URL、路径或主机名）。 */
export interface HostCacheDiagnostics {
  eligibleTurns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  /** 按当轮协议折算的累计总输入 Token 分母（anthropic 计 input+cacheRead+cacheWrite，openai 计 input）。 */
  totalPromptTokens?: number
  consecutiveZeroCacheTurns: number
  consecutiveZeroCacheInputTokens: number
  zeroCacheAlertCount: number
  lastZeroCacheAlertAt?: string
  routeProtocol?: ModelProtocol
  /** 最近一次上游 LLM 请求完成时间戳（Unix ms），供 TTL-Aware 压缩决策与热窗统计使用。 */
  lastLlmCallAtMs?: number
  /** 基于真实 usage.lastInputTokens 的 EMA 平滑估算校准系数（clamp 在 [0.5, 2.5]）。 */
  tokenCalibrationFactor?: number
  /** 参与当前模型 EMA 校准的有效样本数。 */
  tokenCalibrationSamples?: number
  /** 脱敏后的模型路由指纹（用于检测切换模型并自动重置校准系数）。 */
  tokenCalibrationModelKey?: string
  /** 短间隔（<=5min）热窗内 Step-1 轮次数。 */
  shortIntervalStep1Turns?: number
  /** 短间隔（<=5min）热窗内 Step-1 命中 Prompt Cache 的轮次数。 */
  shortIntervalStep1CacheHits?: number
  /** 后台 Shadow Pre-Summary 原子切换累计命中次数。 */
  shadowSummaryHits?: number
  /** 其中通过前缀边界对齐命中的 Shadow Pre-Summary 次数。 */
  shadowSummaryAlignedHits?: number
  /** 跨轮单调累计写入前确定性剪枝工具输出次数（不因压缩清理归零）。 */
  totalPrunedToolResults?: number
  updatedAt: string
}

export interface TokenCalibrationSample {
  rawEstimatedTokens: number
  actualInputTokens: number
  modelKey: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function clampTokenCalibrationFactor(factor: number): number {
  if (!Number.isFinite(factor) || factor <= 0) return 1
  return Math.min(TOKEN_CALIBRATION_MAX_FACTOR, Math.max(TOKEN_CALIBRATION_MIN_FACTOR, factor))
}

/** 生成脱敏模型指纹（仅单向短哈希，零路径/URL/密钥泄露），用于模型切换时重置校准偏置。 */
export function deriveCalibrationModelKey(
  providerId: string,
  model: string,
  protocol: ModelProtocol,
): string {
  return createHash('sha256')
    .update(`starhive:token-cal:v1:${providerId}\0${model}\0${protocol}`, 'utf8')
    .digest('hex')
    .slice(0, 16)
}

export function parseHostCacheDiagnostics(value: unknown): HostCacheDiagnostics | null {
  if (!isPlainRecord(value)) return null
  const nonNegInt = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
  const eligibleTurns = nonNegInt(value.eligibleTurns)
  const totalInputTokens = nonNegInt(value.totalInputTokens)
  const totalCacheReadTokens = nonNegInt(value.totalCacheReadTokens)
  const consecutiveZeroCacheTurns = nonNegInt(value.consecutiveZeroCacheTurns)
  const consecutiveZeroCacheInputTokens = nonNegInt(value.consecutiveZeroCacheInputTokens)
  const zeroCacheAlertCount = nonNegInt(value.zeroCacheAlertCount)
  if (
    eligibleTurns === null ||
    totalInputTokens === null ||
    totalCacheReadTokens === null ||
    consecutiveZeroCacheTurns === null ||
    consecutiveZeroCacheInputTokens === null ||
    zeroCacheAlertCount === null ||
    typeof value.updatedAt !== 'string' ||
    value.updatedAt.length === 0
  ) {
    return null
  }
  const parsedProtocol = modelProtocolSchema.safeParse(value.routeProtocol)
  const routeProtocol = parsedProtocol.success ? parsedProtocol.data : undefined
  const totalPromptTokens = nonNegInt(value.totalPromptTokens) ?? undefined
  const lastZeroCacheAlertAt =
    typeof value.lastZeroCacheAlertAt === 'string' && value.lastZeroCacheAlertAt.length > 0
      ? value.lastZeroCacheAlertAt
      : undefined
  const lastLlmCallAtMs =
    typeof value.lastLlmCallAtMs === 'number' && Number.isFinite(value.lastLlmCallAtMs) && value.lastLlmCallAtMs > 0
      ? Math.floor(value.lastLlmCallAtMs)
      : undefined
  const tokenCalibrationFactor =
    typeof value.tokenCalibrationFactor === 'number' &&
    Number.isFinite(value.tokenCalibrationFactor) &&
    value.tokenCalibrationFactor >= TOKEN_CALIBRATION_MIN_FACTOR &&
    value.tokenCalibrationFactor <= TOKEN_CALIBRATION_MAX_FACTOR
      ? Number(value.tokenCalibrationFactor.toFixed(4))
      : undefined
  const tokenCalibrationSamples = nonNegInt(value.tokenCalibrationSamples) ?? undefined
  const tokenCalibrationModelKey =
    typeof value.tokenCalibrationModelKey === 'string' && /^[a-f0-9]{8,64}$/.test(value.tokenCalibrationModelKey)
      ? value.tokenCalibrationModelKey
      : undefined
  const shortIntervalStep1Turns = nonNegInt(value.shortIntervalStep1Turns) ?? undefined
  const shortIntervalStep1CacheHits = nonNegInt(value.shortIntervalStep1CacheHits) ?? undefined
  const shadowSummaryHits = nonNegInt(value.shadowSummaryHits) ?? undefined
  const shadowSummaryAlignedHits = nonNegInt(value.shadowSummaryAlignedHits) ?? undefined
  const totalPrunedToolResults = nonNegInt(value.totalPrunedToolResults) ?? undefined
  return {
    eligibleTurns,
    totalInputTokens,
    totalCacheReadTokens,
    ...(totalPromptTokens !== undefined ? { totalPromptTokens } : {}),
    consecutiveZeroCacheTurns,
    consecutiveZeroCacheInputTokens,
    zeroCacheAlertCount,
    ...(lastZeroCacheAlertAt !== undefined ? { lastZeroCacheAlertAt } : {}),
    ...(routeProtocol !== undefined ? { routeProtocol } : {}),
    ...(lastLlmCallAtMs !== undefined ? { lastLlmCallAtMs } : {}),
    ...(tokenCalibrationFactor !== undefined ? { tokenCalibrationFactor } : {}),
    ...(tokenCalibrationSamples !== undefined ? { tokenCalibrationSamples } : {}),
    ...(tokenCalibrationModelKey !== undefined ? { tokenCalibrationModelKey } : {}),
    ...(shortIntervalStep1Turns !== undefined ? { shortIntervalStep1Turns } : {}),
    ...(shortIntervalStep1CacheHits !== undefined ? { shortIntervalStep1CacheHits } : {}),
    ...(shadowSummaryHits !== undefined ? { shadowSummaryHits } : {}),
    ...(shadowSummaryAlignedHits !== undefined ? { shadowSummaryAlignedHits } : {}),
    ...(totalPrunedToolResults !== undefined ? { totalPrunedToolResults } : {}),
    updatedAt: value.updatedAt,
  }
}

function resolveHostCachePromptTokensDenominator(diagnostics: HostCacheDiagnostics): number {
  if (diagnostics.totalPromptTokens !== undefined) return diagnostics.totalPromptTokens
  return diagnostics.routeProtocol === 'anthropic-messages'
    ? diagnostics.totalInputTokens + diagnostics.totalCacheReadTokens
    : diagnostics.totalInputTokens
}

function computeNextCalibration(
  prev: HostCacheDiagnostics,
  sample?: TokenCalibrationSample,
): {
  tokenCalibrationFactor?: number
  tokenCalibrationSamples?: number
  tokenCalibrationModelKey?: string
} {
  if (sample === undefined) {
    return {
      ...(prev.tokenCalibrationFactor !== undefined ? { tokenCalibrationFactor: prev.tokenCalibrationFactor } : {}),
      ...(prev.tokenCalibrationSamples !== undefined ? { tokenCalibrationSamples: prev.tokenCalibrationSamples } : {}),
      ...(prev.tokenCalibrationModelKey !== undefined ? { tokenCalibrationModelKey: prev.tokenCalibrationModelKey } : {}),
    }
  }
  const modelChanged =
    prev.tokenCalibrationModelKey !== undefined &&
    prev.tokenCalibrationModelKey !== sample.modelKey
  if (
    !Number.isFinite(sample.actualInputTokens) ||
    !Number.isFinite(sample.rawEstimatedTokens) ||
    sample.actualInputTokens < TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS ||
    sample.rawEstimatedTokens < TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS
  ) {
    if (modelChanged) {
      return { tokenCalibrationModelKey: sample.modelKey }
    }
    return {
      ...(prev.tokenCalibrationFactor !== undefined ? { tokenCalibrationFactor: prev.tokenCalibrationFactor } : {}),
      ...(prev.tokenCalibrationSamples !== undefined ? { tokenCalibrationSamples: prev.tokenCalibrationSamples } : {}),
      ...(prev.tokenCalibrationModelKey !== undefined
        ? { tokenCalibrationModelKey: prev.tokenCalibrationModelKey }
        : { tokenCalibrationModelKey: sample.modelKey }),
    }
  }

  const rawRatio = clampTokenCalibrationFactor(sample.actualInputTokens / sample.rawEstimatedTokens)
  const prevSamples = modelChanged ? 0 : (prev.tokenCalibrationSamples ?? 0)
  const prevFactor = modelChanged ? rawRatio : (prev.tokenCalibrationFactor ?? rawRatio)
  const nextSamples = prevSamples + 1
  const alpha = nextSamples === 1 ? 1 : nextSamples <= 3 ? 0.5 : 0.3
  const nextFactor = Number(
    clampTokenCalibrationFactor(prevFactor * (1 - alpha) + rawRatio * alpha).toFixed(4),
  )
  return {
    tokenCalibrationFactor: nextFactor,
    tokenCalibrationSamples: nextSamples,
    tokenCalibrationModelKey: sample.modelKey,
  }
}

/**
 * 更新脱敏 Prompt Cache 诊断与实测 Token 估算校准计数：
 * - 追踪 `lastLlmCallAtMs` 以驱动 TTL-Aware 压缩决策与短间隔 Step-1 命中率统计；
 * - 使用 EMA 平滑收敛 `tokenCalibrationFactor`（切换模型自动重置）；
 * - 连续零命中达到阈值时递增告警计数。
 */
export function updateHostCacheDiagnostics(
  prev: HostCacheDiagnostics | null,
  sample: {
    inputTokens?: number
    cacheReadTokens?: number
    cacheWriteTokens?: number
    routeProtocol?: ModelProtocol
    at: string
    calibrationSample?: TokenCalibrationSample
    step1CacheReadTokens?: number
    prunedToolResults?: number
  },
  thresholds?: { minTurns?: number; minInputTokens?: number },
): HostCacheDiagnostics {
  const inputTokens = Math.max(0, Math.floor(sample.inputTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(sample.cacheReadTokens ?? 0))
  const cacheWriteTokens = Math.max(0, Math.floor(sample.cacheWriteTokens ?? 0))
  const parsedAtMs = Date.parse(sample.at)
  const callAtMs = Number.isFinite(parsedAtMs) && parsedAtMs > 0 ? Math.floor(parsedAtMs) : undefined
  const base: HostCacheDiagnostics = prev ?? {
    eligibleTurns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalPromptTokens: 0,
    consecutiveZeroCacheTurns: 0,
    consecutiveZeroCacheInputTokens: 0,
    zeroCacheAlertCount: 0,
    updatedAt: sample.at,
  }

  const nextCalibration = computeNextCalibration(base, sample.calibrationSample)
  const effectiveProtocol = sample.routeProtocol ?? base.routeProtocol
  const promptTokens =
    effectiveProtocol === 'anthropic-messages'
      ? inputTokens + cacheReadTokens + cacheWriteTokens
      : inputTokens

  // 统计热窗（<=5min）内 Step-1 缓存命中率
  let shortIntervalStep1Turns = base.shortIntervalStep1Turns ?? 0
  let shortIntervalStep1CacheHits = base.shortIntervalStep1CacheHits ?? 0
  if (
    callAtMs !== undefined &&
    base.lastLlmCallAtMs !== undefined &&
    callAtMs >= base.lastLlmCallAtMs &&
    callAtMs - base.lastLlmCallAtMs <= SHORT_INTERVAL_STEP1_WINDOW_MS &&
    promptTokens > 0
  ) {
    const step1Read = sample.step1CacheReadTokens ?? cacheReadTokens
    shortIntervalStep1Turns += 1
    if (step1Read > 0) shortIntervalStep1CacheHits += 1
  }

  const nextLastLlmCallAtMs = callAtMs ?? base.lastLlmCallAtMs
  const prunedDelta = Math.max(0, Math.floor(sample.prunedToolResults ?? 0))
  const nextTotalPrunedToolResults = (base.totalPrunedToolResults ?? 0) + prunedDelta
  if (promptTokens <= 0) {
    return {
      ...base,
      ...(sample.routeProtocol !== undefined ? { routeProtocol: sample.routeProtocol } : {}),
      ...(nextLastLlmCallAtMs !== undefined ? { lastLlmCallAtMs: nextLastLlmCallAtMs } : {}),
      ...nextCalibration,
      ...(nextTotalPrunedToolResults > 0
        ? { totalPrunedToolResults: nextTotalPrunedToolResults }
        : {}),
      updatedAt: sample.at,
    }
  }

  const minTurns = Math.max(1, thresholds?.minTurns ?? HOST_ZERO_CACHE_ALERT_MIN_TURNS)
  const minInputTokens = Math.max(
    1,
    thresholds?.minInputTokens ?? HOST_ZERO_CACHE_ALERT_MIN_INPUT_TOKENS,
  )
  const consecutiveZeroCacheTurns =
    cacheReadTokens > 0 ? 0 : base.consecutiveZeroCacheTurns + 1
  const consecutiveZeroCacheInputTokens =
    cacheReadTokens > 0 ? 0 : base.consecutiveZeroCacheInputTokens + promptTokens
  const triggered =
    cacheReadTokens === 0 &&
    consecutiveZeroCacheTurns >= minTurns &&
    consecutiveZeroCacheInputTokens >= minInputTokens
  const prevTotalPromptTokens = resolveHostCachePromptTokensDenominator(base)
  return {
    eligibleTurns: base.eligibleTurns + 1,
    totalInputTokens: base.totalInputTokens + inputTokens,
    totalCacheReadTokens: base.totalCacheReadTokens + cacheReadTokens,
    totalPromptTokens: prevTotalPromptTokens + promptTokens,
    consecutiveZeroCacheTurns,
    consecutiveZeroCacheInputTokens,
    zeroCacheAlertCount: triggered ? base.zeroCacheAlertCount + 1 : base.zeroCacheAlertCount,
    ...(triggered
      ? { lastZeroCacheAlertAt: sample.at }
      : base.lastZeroCacheAlertAt !== undefined
        ? { lastZeroCacheAlertAt: base.lastZeroCacheAlertAt }
        : {}),
    ...(sample.routeProtocol !== undefined
      ? { routeProtocol: sample.routeProtocol }
      : base.routeProtocol !== undefined
        ? { routeProtocol: base.routeProtocol }
        : {}),
    ...(nextLastLlmCallAtMs !== undefined ? { lastLlmCallAtMs: nextLastLlmCallAtMs } : {}),
    ...nextCalibration,
    ...(shortIntervalStep1Turns > 0 ? { shortIntervalStep1Turns } : {}),
    ...(shortIntervalStep1CacheHits > 0 ? { shortIntervalStep1CacheHits } : {}),
    ...(base.shadowSummaryHits !== undefined && base.shadowSummaryHits > 0
      ? { shadowSummaryHits: base.shadowSummaryHits }
      : {}),
    ...(base.shadowSummaryAlignedHits !== undefined && base.shadowSummaryAlignedHits > 0
      ? { shadowSummaryAlignedHits: base.shadowSummaryAlignedHits }
      : {}),
    ...(nextTotalPrunedToolResults > 0
      ? { totalPrunedToolResults: nextTotalPrunedToolResults }
      : {}),
    updatedAt: sample.at,
  }
}

/**
 * 连续 >=2 轮高输入 0-Cache 时临时收紧 softBudgetTokens 至 [24k, 32k] 区间，
 * 避免上游未命中 Prompt Cache 时每轮重复发送 70k-100k 全价输入；
 * 一旦恢复缓存命中（consecutiveZeroCacheTurns 归零）立即恢复原始软水位。
 */
export function resolveAdaptiveSoftBudgetTokens(
  baseSoftBudgetTokens: number,
  hardBudgetTokens: number,
  diagnostics: HostCacheDiagnostics | null | undefined,
  options?: {
    minTurns?: number
    minInputTokens?: number
    tightMinTokens?: number
    tightMaxTokens?: number
  },
): number {
  if (diagnostics === null || diagnostics === undefined) return baseSoftBudgetTokens
  const minTurns = Math.max(1, options?.minTurns ?? HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS)
  const minInputTokens = Math.max(
    1,
    options?.minInputTokens ?? HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS,
  )
  if (
    diagnostics.consecutiveZeroCacheTurns < minTurns ||
    diagnostics.consecutiveZeroCacheInputTokens < minInputTokens
  ) {
    return baseSoftBudgetTokens
  }
  const tightMin = Math.max(
    1_200,
    options?.tightMinTokens ?? HOST_ZERO_CACHE_TIGHT_SOFT_MIN_TOKENS,
  )
  const tightMax = Math.max(
    tightMin,
    options?.tightMaxTokens ?? HOST_ZERO_CACHE_TIGHT_SOFT_MAX_TOKENS,
  )
  const extraTurns = Math.max(0, diagnostics.consecutiveZeroCacheTurns - minTurns)
  const target = Math.max(tightMin, tightMax - extraTurns * 4_000)
  return Math.min(baseSoftBudgetTokens, target, Math.max(1_200, hardBudgetTokens - 256))
}

/** 清空会话上下文时重置连续 0 命中计数、Token 实测校准偏置与热窗时钟，保留累计诊断统计。 */
export function resetHostCacheDiagnosticsConsecutiveZero(
  prev: HostCacheDiagnostics | null,
  at: string,
): HostCacheDiagnostics | null {
  if (prev === null) return null
  const {
    tokenCalibrationFactor: _f,
    tokenCalibrationSamples: _s,
    tokenCalibrationModelKey: _k,
    lastLlmCallAtMs: _t,
    ...rest
  } = prev
  return {
    ...rest,
    consecutiveZeroCacheTurns: 0,
    consecutiveZeroCacheInputTokens: 0,
    updatedAt: at,
  }
}

/** 切换模型时重置 Token 实测校准偏置与热窗时钟（新模型缓存冷启、Tokenizer 不同）。 */
export function resetHostCacheDiagnosticsCalibration(
  prev: HostCacheDiagnostics | null,
  at: string,
): HostCacheDiagnostics | null {
  if (prev === null) return null
  const {
    tokenCalibrationFactor: _f,
    tokenCalibrationSamples: _s,
    tokenCalibrationModelKey: _k,
    lastLlmCallAtMs: _t,
    ...rest
  } = prev
  return {
    ...rest,
    updatedAt: at,
  }
}

/** 递增 Shadow Pre-Summary 原子切换命中计数（同步累计前缀对齐命中次数）。 */
export function recordHostShadowSummaryHit(
  prev: HostCacheDiagnostics | null,
  at: string,
  hits = 1,
  alignedHits = 0,
): HostCacheDiagnostics {
  const delta = Math.max(1, Math.floor(hits))
  const alignedDelta = Math.max(0, Math.floor(alignedHits))
  const base: HostCacheDiagnostics = prev ?? {
    eligibleTurns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    totalPromptTokens: 0,
    consecutiveZeroCacheTurns: 0,
    consecutiveZeroCacheInputTokens: 0,
    zeroCacheAlertCount: 0,
    updatedAt: at,
  }
  const nextAligned = (base.shadowSummaryAlignedHits ?? 0) + alignedDelta
  return {
    ...base,
    shadowSummaryHits: (base.shadowSummaryHits ?? 0) + delta,
    ...(nextAligned > 0 ? { shadowSummaryAlignedHits: nextAligned } : {}),
    updatedAt: at,
  }
}

/** 获取对当前模型有效的实测校准系数（若已绑定不同模型则自动回退 1.0）。 */
export function resolveEffectiveTokenCalibrationFactor(
  diagnostics: HostCacheDiagnostics | null | undefined,
  expectedModelKey?: string,
): number {
  if (diagnostics === null || diagnostics === undefined) return 1
  if (
    expectedModelKey !== undefined &&
    diagnostics.tokenCalibrationModelKey !== undefined &&
    diagnostics.tokenCalibrationModelKey !== expectedModelKey
  ) {
    return 1
  }
  if (diagnostics.tokenCalibrationFactor === undefined) return 1
  return clampTokenCalibrationFactor(diagnostics.tokenCalibrationFactor)
}

/** 判断当前是否处于连续 0-Cache 命中降级保护态（与自适应软水位收紧阈值保持一致）。 */
export function isZeroCacheDegraded(
  diagnostics: HostCacheDiagnostics | null | undefined,
): boolean {
  if (diagnostics === null || diagnostics === undefined) return false
  return (
    diagnostics.consecutiveZeroCacheTurns >= HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS &&
    diagnostics.consecutiveZeroCacheInputTokens >= HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS
  )
}

/** 计算累计缓存命中率（0-100 整数百分比）。 */
export function computeHostCacheHitRatePct(
  diagnostics: HostCacheDiagnostics | null | undefined,
): number {
  if (diagnostics === null || diagnostics === undefined || diagnostics.eligibleTurns <= 0) return 0
  const denominator = resolveHostCachePromptTokensDenominator(diagnostics)
  if (denominator <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((diagnostics.totalCacheReadTokens / denominator) * 100)))
}

/** 生成暴露给 HostAgentSummary 的低噪、脱敏缓存与校准诊断摘要。 */
export function summarizeHostCacheDiagnostics(
  diagnostics: HostCacheDiagnostics | null | undefined,
): HostAgentCacheDiagnosticsSummary | undefined {
  if (diagnostics === null || diagnostics === undefined || diagnostics.eligibleTurns <= 0) {
    return undefined
  }
  const hitRatePct = computeHostCacheHitRatePct(diagnostics)
  const shortTurns = diagnostics.shortIntervalStep1Turns ?? 0
  const shortHits = diagnostics.shortIntervalStep1CacheHits ?? 0
  const shortIntervalStep1HitRatePct =
    shortTurns > 0
      ? Math.min(100, Math.max(0, Math.round((shortHits / shortTurns) * 100)))
      : undefined
  const tokenCalibrationRatio =
    diagnostics.tokenCalibrationFactor !== undefined && (diagnostics.tokenCalibrationSamples ?? 0) > 0
      ? Number(clampTokenCalibrationFactor(diagnostics.tokenCalibrationFactor).toFixed(2))
      : undefined
  const shadowSummaryHits =
    diagnostics.shadowSummaryHits !== undefined && diagnostics.shadowSummaryHits > 0
      ? diagnostics.shadowSummaryHits
      : undefined
  const shadowSummaryAlignedHits =
    diagnostics.shadowSummaryAlignedHits !== undefined && diagnostics.shadowSummaryAlignedHits > 0
      ? diagnostics.shadowSummaryAlignedHits
      : undefined
  const totalPrunedToolResults =
    diagnostics.totalPrunedToolResults !== undefined && diagnostics.totalPrunedToolResults > 0
      ? diagnostics.totalPrunedToolResults
      : undefined
  return {
    hitRatePct,
    consecutiveZeroCacheTurns: diagnostics.consecutiveZeroCacheTurns,
    zeroCacheDegraded: isZeroCacheDegraded(diagnostics),
    zeroCacheAlertCount: diagnostics.zeroCacheAlertCount,
    ...(tokenCalibrationRatio !== undefined ? { tokenCalibrationRatio } : {}),
    ...(shortIntervalStep1HitRatePct !== undefined ? { shortIntervalStep1HitRatePct } : {}),
    ...(shadowSummaryHits !== undefined ? { shadowSummaryHits } : {}),
    ...(shadowSummaryAlignedHits !== undefined ? { shadowSummaryAlignedHits } : {}),
    ...(totalPrunedToolResults !== undefined ? { totalPrunedToolResults } : {}),
  }
}
