import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { HostLlmError, streamHostLlm, type HostLlmFetch } from './llmClient.js'
import { collectProxyEnvSecrets, sanitizeCompressionSummary } from './spanSummarizer.js'
import { safeSliceChars, type CompressionSpan } from './store.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

export const DEFAULT_META_COMPRESS_KEEP_RECENT_SPANS = 8
export const DEFAULT_META_COMPRESS_MIN_OLD_SPANS = 6
export const DEFAULT_META_COMPRESS_BATCH_SIZE = 6
export const DEFAULT_META_COMPRESS_MAX_MERGED_SEQ = 400
export const DEFAULT_IDLE_MICRO_SPAN_MAX_SEQ = 4
export const DEFAULT_IDLE_MICRO_SPAN_MIN_MERGE_COUNT = 3
export const DEFAULT_IDLE_MICRO_SPAN_MAX_MERGED_SEQ = 40

export interface MicroSpanMergeGroup {
  startSeq: number
  endSeq: number
  spans: CompressionSpan[]
}

const MIN_META_SUMMARY_CHARS = 20
const DEFAULT_META_TIMEOUT_MS = 90_000
const DEFAULT_META_MAX_TOKENS = 4_096
const MAX_META_DETERMINISTIC_CHARS = 1_800
const MAX_META_LLM_INPUT_CHARS = 18_000
const MAX_META_LLM_OUTPUT_CHARS = 2_400
const MAX_META_FALLBACK_REASON_CHARS = 200

const META_SUMMARIZE_SYSTEM_PROMPT = `你是 Starhive Host Agent 的二级冷摘要归档压缩器。
请将多段早期历史摘要合并提炼为一段极紧凑的中文阶段里程碑摘要，严格遵守：
1. 仅保留长期仍有价值的里程碑结论、架构/产品关键拍板、关键 PR/任务编号与未闭环风险；
2. 删除过程性排查细节、已完成的临时进度汇报与重复背景说明；
3. 直接输出简洁要点，控制在 400 字以内；
4. 安全红线：严禁在摘要中保留任何密码、口令、Token、私钥、Cookie、API Key、代理认证信息或其他凭据明文；如必须提及相关配置变更，仅保留脱敏占位（如 [REDACTED]）或描述结果。`

export interface ColdMetaCompressionGroup {
  startSeq: number
  endSeq: number
  spans: CompressionSpan[]
}

export interface MetaSpanSummaryResult {
  summary: string
  source: 'llm' | 'deterministic'
  fallbackReason?: string
}

function compactOneLine(text: string, maxChars: number): string {
  const flat = text.replace(/[\r\n]+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${safeSliceChars(flat, maxChars - 1)}…`
}

function truncateCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return safeSliceChars(text, maxChars)
  return `${safeSliceChars(text, maxChars - 1).trimEnd()}…`
}

/** 判断两个已排序压缩段之间是否存在未覆盖的原始 transcript 记录。 */
export function areSpansAdjacent(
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
 * 筛选可合并为二级冷摘要（Meta-Compression）的早期历史压缩段分组：
 * - 严格保留最近 `keepRecentSpans`（默认 8）段原样不动；
 * - 当冷区旧段数达到 `minOldSpans`（默认 6）时，从最早段起选取连续相邻且总跨度 <= `maxMergedSeq` 的至多 `batchSize` 段；
 * - 跳过与 `excludeRanges` 重叠的段，避免与微碎片合并冲突。
 */
export function selectColdMetaCompressionGroup(
  existingSpans: readonly CompressionSpan[],
  entries?: readonly HostAgentTranscriptEntry[],
  options?: {
    keepRecentSpans?: number
    minOldSpans?: number
    batchSize?: number
    maxMergedSeq?: number
    excludeRanges?: ReadonlyArray<{ startSeq: number; endSeq: number }>
  },
): ColdMetaCompressionGroup | null {
  const keepRecent = Math.max(1, options?.keepRecentSpans ?? DEFAULT_META_COMPRESS_KEEP_RECENT_SPANS)
  const minOld = Math.max(2, options?.minOldSpans ?? DEFAULT_META_COMPRESS_MIN_OLD_SPANS)
  const batchSize = Math.max(2, options?.batchSize ?? DEFAULT_META_COMPRESS_BATCH_SIZE)
  const maxMergedSeq = Math.max(20, options?.maxMergedSeq ?? DEFAULT_META_COMPRESS_MAX_MERGED_SEQ)
  if (existingSpans.length < keepRecent + minOld) return null

  const sorted = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const coldZone = sorted.slice(0, sorted.length - keepRecent)
  const exclude = options?.excludeRanges ?? []
  const isExcluded = (span: CompressionSpan): boolean =>
    exclude.some(r => r.startSeq <= span.endSeq && r.endSeq >= span.startSeq)

  let run: CompressionSpan[] = []
  for (const span of coldZone) {
    if (isExcluded(span)) {
      if (run.length >= 2) break
      run = []
      continue
    }
    if (run.length === 0) {
      run.push(span)
      continue
    }
    const prev = run[run.length - 1]!
    const mergedLen = span.endSeq - run[0]!.startSeq + 1
    if (run.length < batchSize && areSpansAdjacent(prev, span, entries) && mergedLen <= maxMergedSeq) {
      run.push(span)
    } else if (run.length >= 2) {
      break
    } else {
      run = [span]
    }
  }
  if (run.length < 2) return null
  return {
    startSeq: run[0]!.startSeq,
    endSeq: run[run.length - 1]!.endSeq,
    spans: run,
  }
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
  options?: {
    microSpanMaxSeq?: number
    microSpanMinMergeCount?: number
    microSpanMaxMergedSeq?: number
  },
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
      groups.push({ startSeq: spans[0]!.startSeq, endSeq: spans[spans.length - 1]!.endSeq, spans })
      for (const idx of runIndices) claimed.add(idx)
    } else if (runIndices.length > 0) {
      orphanRuns.push({ startIdx: runIndices[0]!, endIdx: runIndices[runIndices.length - 1]! })
    }
    runIndices = []
  }

  for (let idx = 0; idx < sorted.length; idx += 1) {
    const span = sorted[idx]!
    if (span.endSeq - span.startSeq + 1 > maxMicroSpanSeq) {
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
    } else if (leftCandidate >= 0) targetIdx = leftCandidate
    else if (rightCandidate >= 0) targetIdx = rightCandidate
    if (targetIdx < 0) continue
    const groupStartIdx = Math.min(targetIdx, orphan.startIdx)
    const groupEndIdx = Math.max(targetIdx, orphan.endIdx)
    const spans = sorted.slice(groupStartIdx, groupEndIdx + 1)
    groups.push({ startSeq: spans[0]!.startSeq, endSeq: spans[spans.length - 1]!.endSeq, spans })
    for (let i = groupStartIdx; i <= groupEndIdx; i += 1) claimed.add(i)
  }

  return groups.sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
}

/** 确定性二级冷摘要降级生成器：逐段提取紧凑单行里程碑并限长输出。 */
export function buildDeterministicMetaSpanSummary(
  spans: readonly CompressionSpan[],
  extraSecrets?: readonly (string | undefined)[],
): string {
  const lines = spans.map(span => {
    const dateTag = span.createdAt.length >= 10 ? `[${span.createdAt.slice(0, 10)}]` : ''
    return `- [seq:${span.startSeq}-${span.endSeq}]${dateTag} ${compactOneLine(sanitizeCompressionSummary(span.summary, extraSecrets), 150)}`
  })
  return truncateCleanly(
    sanitizeCompressionSummary(
      `[阶段冷摘要汇总 seq:${spans[0]?.startSeq ?? 0}-${spans[spans.length - 1]?.endSeq ?? 0}]\n${lines.join('\n')}`,
      extraSecrets,
    ),
    MAX_META_DETERMINISTIC_CHARS,
  )
}

function classifyMetaError(
  error: unknown,
  timeoutAborted: boolean,
  extraSecrets?: readonly (string | undefined)[],
): string {
  const rawMsg = sanitizeCompressionSummary(
    error instanceof Error ? error.message : String(error),
    extraSecrets,
  )
  const flatMsg = compactOneLine(rawMsg, MAX_META_FALLBACK_REASON_CHARS)
  if (timeoutAborted || (error instanceof Error && error.name === 'TimeoutError')) {
    return flatMsg.length > 0 ? `timeout: ${flatMsg}`.slice(0, MAX_META_FALLBACK_REASON_CHARS) : 'timeout'
  }
  if (error instanceof HostLlmError && error.status !== undefined) {
    return flatMsg || `HTTP ${error.status}`
  }
  return flatMsg || 'stream_error'
}

/** 基于多段一级摘要执行二级冷摘要提炼（不重读原始大体积 transcript，失败时自动确定性降级）。 */
export async function summarizeMetaSpansWithLlm(options: {
  spans: readonly CompressionSpan[]
  route?: ResolvedHostLlmRoute
  signal?: AbortSignal
  timeoutMs?: number
  maxTokens?: number
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}): Promise<MetaSpanSummaryResult> {
  const proxySecrets = collectProxyEnvSecrets(options.proxyEnv)
  const fallback = (fallbackReason: string): MetaSpanSummaryResult => ({
    summary: buildDeterministicMetaSpanSummary(options.spans, proxySecrets),
    source: 'deterministic',
    fallbackReason: sanitizeCompressionSummary(fallbackReason, proxySecrets),
  })
  if (options.spans.length === 0) return fallback('empty_input')
  if (options.signal?.aborted) return fallback('aborted')
  if (options.route === undefined) return fallback('no_route')

  const startSeq = options.spans[0]!.startSeq
  const endSeq = options.spans[options.spans.length - 1]!.endSeq
  const rawBody = options.spans
    .map(s => `[seq:${s.startSeq}-${s.endSeq} | ${s.createdAt.slice(0, 10)}]\n${s.summary.trim()}`)
    .join('\n\n')
  const body = sanitizeCompressionSummary(rawBody, proxySecrets).slice(0, MAX_META_LLM_INPUT_CHARS)

  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_META_TIMEOUT_MS)
  const maxTokens = Math.max(DEFAULT_META_MAX_TOKENS, options.maxTokens ?? DEFAULT_META_MAX_TOKENS)
  const callStream =
    options.streamImpl ??
    ((route: ResolvedHostLlmRoute, req: LlmStreamRequest) =>
      streamHostLlm(
        route,
        options.proxyEnv !== undefined ? { ...req, proxyEnv: options.proxyEnv } : req,
        options.fetchImpl,
      ))

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal =
    options.signal !== undefined ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal

  try {
    const res = await callStream(options.route, {
      systemPrefix: META_SUMMARIZE_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `请将以下 ${options.spans.length} 段早期历史摘要 [seq:${startSeq}-${endSeq}] 归档合并为一段紧凑里程碑摘要：\n\n${body}`,
        },
      ],
      tools: [],
      maxTokens,
      signal: combinedSignal,
      timeoutMs,
    })
    const cleaned = sanitizeCompressionSummary(res.text, proxySecrets)
      .trim()
      .slice(0, MAX_META_LLM_OUTPUT_CHARS)
    if (cleaned.length >= MIN_META_SUMMARY_CHARS) {
      return { summary: cleaned, source: 'llm' }
    }
    return fallback(cleaned.length === 0 ? 'empty_output' : `short_output(${cleaned.length})`)
  } catch (error) {
    if (options.signal?.aborted) return fallback('aborted')
    return fallback(classifyMetaError(error, timeoutSignal.aborted, proxySecrets))
  }
}
