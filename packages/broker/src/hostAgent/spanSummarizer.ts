import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { sanitizeMemoryText } from '../memory/sanitize.js'
import { extractUrlSecrets, redactSecrets, redactUrlCredentials } from '../shared/redact.js'
import { extractKeyToolArgs } from './historyRecall.js'
import { HostLlmError, streamHostLlm, type HostLlmFetch } from './llmClient.js'
import { safeSliceChars, type CompressionSpan } from './store.js'
import type { LlmStreamRequest, LlmStreamResponse } from './types.js'

export const MIN_COMPRESSION_SUMMARY_CHARS = 20
export const DEFAULT_SUMMARIZE_TIMEOUT_MS = 90_000
export const DEFAULT_SUMMARIZE_MAX_TOKENS = 4_096
const MAX_COMPRESSION_SUMMARY_CHARS = 4_000
const MAX_DETERMINISTIC_SUMMARY_CHARS = 1_800
const MAX_LLM_SUMMARY_INPUT_CHARS = 18_000
const MAX_LLM_SUMMARY_OUTPUT_CHARS = 2_400
const MAX_FALLBACK_REASON_CHARS = 200

const SUMMARIZE_SYSTEM_PROMPT = `你是 Starhive Host Agent 的历史上下文压缩器。
请将给定的对话历史区间提炼为高密度中文技术摘要，严格遵守：
1. 必须保留：已完成的任务/PR/CI 结论、用户的明确拍板与决策、关键标识（chatId、PR 编号、分支名）、以及尚未解决的阻塞或待办事项。
2. 忽略寒暄、重复状态快照与已过期的中间报错细节。
3. 直接输出结构化要点（纯文本/简洁列表），不要寒暄或添加多余前缀，控制在 600 字以内。
4. 安全红线：严禁在摘要中保留任何密码、口令、Token、私钥、Cookie、API Key、代理认证信息或其他凭据明文；如必须提及相关配置变更，仅保留脱敏占位（如 [REDACTED]）或描述结果。`

export function collectProxyEnvSecrets(
  proxyEnv?: Readonly<Record<string, string | undefined>>,
): string[] {
  if (proxyEnv === undefined) return []
  const secrets: string[] = []
  for (const [key, value] of Object.entries(proxyEnv)) {
    if (value === undefined || !value.includes('://') || !value.includes('@')) continue
    if (/^no_proxy$/i.test(key)) continue
    secrets.push(...extractUrlSecrets(value))
  }
  return secrets
}

/** 对压缩摘要及降级原因执行纵深脱敏：先替换已知凭据字面量，再清洗 URL 内嵌凭据与正则凭据模式。 */
export function sanitizeCompressionSummary(
  text: string,
  extraSecrets?: readonly (string | undefined)[],
): string {
  if (text.length === 0) return text
  let out =
    extraSecrets !== undefined && extraSecrets.length > 0 ? redactSecrets(text, extraSecrets) : text
  out = redactUrlCredentials(out)
  out = sanitizeMemoryText(out)
  return out
}

export interface SeqRange {
  startSeq: number
  endSeq: number
}

/**
 * 找出 entries 中 seq <= maxEndSeq 且尚未被任何现有 CompressionSpan 覆盖的连续 seq 区间。
 * 保证 compressNow 与自动压缩只处理未覆盖区间，绝不重头覆盖已有高质量分段。
 */
export function findUncoveredSeqRanges(
  entries: readonly HostAgentTranscriptEntry[],
  existingSpans: readonly CompressionSpan[],
  maxEndSeq: number,
  minStartSeq = 1,
): SeqRange[] {
  const sortedSpans = [...existingSpans].sort((a, b) => a.startSeq - b.startSeq)
  const ranges: SeqRange[] = []
  let current: SeqRange | null = null
  let spanIdx = 0

  for (const entry of entries) {
    if (entry.seq < minStartSeq || entry.seq > maxEndSeq) continue
    while (spanIdx < sortedSpans.length && sortedSpans[spanIdx]!.endSeq < entry.seq) {
      spanIdx += 1
    }
    const span = sortedSpans[spanIdx]
    const covered = span !== undefined && entry.seq >= span.startSeq && entry.seq <= span.endSeq
    if (covered) {
      if (current !== null) {
        ranges.push(current)
        current = null
      }
    } else if (current === null) {
      current = { startSeq: entry.seq, endSeq: entry.seq }
    } else {
      current.endSeq = entry.seq
    }
  }
  if (current !== null) ranges.push(current)
  return ranges
}

/** 判断目标区间是否已被现有某个压缩段完全覆盖。 */
export function findCoveringSpan(
  existingSpans: readonly CompressionSpan[],
  startSeq: number,
  endSeq: number,
): CompressionSpan | undefined {
  return existingSpans.find(span => span.startSeq <= startSeq && span.endSeq >= endSeq)
}

/** 返回与目标区间存在交集的全部现有压缩段。 */
export function findOverlappingSpans(
  existingSpans: readonly CompressionSpan[],
  startSeq: number,
  endSeq: number,
): CompressionSpan[] {
  return existingSpans.filter(span => span.startSeq <= endSeq && span.endSeq >= startSeq)
}

/** 保留开头完整前缀，优先在换行或句末标点边界收口并附加尾部省略号，避免从头部截断产出残句。 */
function truncateSummaryTailCleanly(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  if (maxChars <= 1) return safeSliceChars(text, maxChars)
  const cut = safeSliceChars(text, maxChars - 1)
  const minBoundary = Math.floor(cut.length * 0.5)
  let boundary = -1
  for (let i = cut.length - 1; i >= minBoundary; i -= 1) {
    const ch = cut[i]!
    if (ch === '\n' || ch === '。' || ch === '；' || ch === '.' || ch === ';') {
      boundary = i + 1
      break
    }
  }
  const prefix = (boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()
  return `${prefix}…`
}

/**
 * 合并真正重叠（而非相邻）的 DCP Range Compression 区间：
 * - 先排序保证传递重叠完全闭合；
 * - 相邻区间保持独立分段，既避免摘要滚雪球超限，又支持硬水位按阶段逐段淘汰；
 * - 重叠合并超长时优先保留最新摘要，绝不静默丢弃新摘要。
 */
export function mergeCompressionSpan(
  existing: readonly CompressionSpan[],
  incoming: CompressionSpan,
): CompressionSpan[] {
  const startSeq = Math.min(incoming.startSeq, incoming.endSeq)
  const endSeq = Math.max(incoming.startSeq, incoming.endSeq)
  const sanitizedFallbackReason =
    incoming.fallbackReason !== undefined
      ? sanitizeCompressionSummary(incoming.fallbackReason).trim().slice(0, MAX_FALLBACK_REASON_CHARS)
      : undefined
  const normalized: CompressionSpan = {
    startSeq,
    endSeq,
    summary: sanitizeCompressionSummary(incoming.summary).trim().slice(0, MAX_COMPRESSION_SUMMARY_CHARS),
    createdAt: incoming.createdAt,
    ...(incoming.source !== undefined ? { source: incoming.source } : {}),
    ...(sanitizedFallbackReason !== undefined ? { fallbackReason: sanitizedFallbackReason } : {}),
  }

  const allSorted = [
    ...existing.map(span => {
      const spanFallbackReason =
        span.fallbackReason !== undefined
          ? sanitizeCompressionSummary(span.fallbackReason).trim().slice(0, MAX_FALLBACK_REASON_CHARS)
          : undefined
      return {
        startSeq: Math.min(span.startSeq, span.endSeq),
        endSeq: Math.max(span.startSeq, span.endSeq),
        summary: sanitizeCompressionSummary(span.summary).trim(),
        createdAt: span.createdAt,
        ...(span.source !== undefined ? { source: span.source } : {}),
        ...(spanFallbackReason !== undefined ? { fallbackReason: spanFallbackReason } : {}),
        isIncoming: false,
      }
    }),
    { ...normalized, isIncoming: true },
  ].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)

  const merged: Array<{
    startSeq: number
    endSeq: number
    createdAt: string
    source?: 'llm' | 'deterministic'
    fallbackReason?: string
    parts: Array<{ seq: number; text: string; isIncoming: boolean }>
  }> = []

  for (const item of allSorted) {
    const prev = merged[merged.length - 1]
    if (prev !== undefined && prev.endSeq >= item.startSeq) {
      prev.endSeq = Math.max(prev.endSeq, item.endSeq)
      if (item.isIncoming || item.createdAt > prev.createdAt) {
        prev.createdAt = item.createdAt
        if (item.source !== undefined) prev.source = item.source
        prev.fallbackReason = item.fallbackReason
      }
      prev.parts.push({ seq: item.endSeq, text: item.summary, isIncoming: item.isIncoming })
    } else {
      merged.push({
        startSeq: item.startSeq,
        endSeq: item.endSeq,
        createdAt: item.createdAt,
        ...(item.source !== undefined ? { source: item.source } : {}),
        ...(item.fallbackReason !== undefined ? { fallbackReason: item.fallbackReason } : {}),
        parts: [{ seq: item.endSeq, text: item.summary, isIncoming: item.isIncoming }],
      })
    }
  }

  return merged.map(group => {
    const ordered = [...group.parts].sort((a, b) => a.seq - b.seq)
    const keptReversed: string[] = []
    let remaining = MAX_COMPRESSION_SUMMARY_CHARS
    for (let i = ordered.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const part = ordered[i]!.text
      if (part.length === 0) continue
      const sep = keptReversed.length > 0 ? 1 : 0
      if (part.length + sep <= remaining) {
        keptReversed.push(part)
        remaining -= part.length + sep
      } else if (keptReversed.length === 0) {
        keptReversed.push(truncateSummaryTailCleanly(part, remaining))
        remaining = 0
      } else {
        const allow = remaining - sep
        if (allow > 40) {
          keptReversed.push(truncateSummaryTailCleanly(part, allow))
        }
        remaining = 0
      }
    }
    return {
      startSeq: group.startSeq,
      endSeq: group.endSeq,
      summary: keptReversed.reverse().join('\n'),
      createdAt: group.createdAt,
      ...(group.source !== undefined ? { source: group.source } : {}),
      ...(group.fallbackReason !== undefined ? { fallbackReason: group.fallbackReason } : {}),
    }
  })
}

function compactOneLine(text: string, maxChars: number): string {
  const flat = text.replace(/[\r\n]+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  return `${flat.slice(0, maxChars - 1)}…`
}

function summarizeToolCallsBrief(
  entry: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>,
): string {
  const calls = entry.toolCalls
  if (calls === undefined || calls.length === 0) return ''
  const items = calls.slice(0, 6).map(call => {
    const args = extractKeyToolArgs(call.inputJson)
    const status = call.isError ? '(失败)' : ''
    return args.length > 0 ? `${call.name}(${args})${status}` : `${call.name}${status}`
  })
  return `[工具: ${items.join(', ')}]`
}

/**
 * 改进版确定性离线摘要生成器（作为 LLM 摘要降级方案或无路由时的离线压缩方案）：
 * 保留首尾代表性用户诉求/决策、助手关键结论与工具动作、以及关键系统事件。
 */
export function buildDeterministicSpanSummary(
  entries: readonly HostAgentTranscriptEntry[],
  startSeq: number,
  endSeq: number,
  extraSecrets?: readonly (string | undefined)[],
): string {
  const slice = entries.filter(item => item.seq >= startSeq && item.seq <= endSeq)
  if (slice.length === 0) return `seq ${startSeq}-${endSeq} 已归档`

  const userLines: string[] = []
  const assistantLines: string[] = []
  const eventLines: string[] = []

  for (const item of slice) {
    if (item.kind === 'user') {
      const line = compactOneLine(item.text, 120)
      if (line.length > 0) userLines.push(`[#${item.seq}] ${line}`)
    } else if (item.kind === 'assistant') {
      const toolBrief = summarizeToolCallsBrief(item)
      const body = compactOneLine(item.text, 150)
      const merged = [toolBrief, body].filter(s => s.length > 0).join(' ')
      if (merged.length > 0) assistantLines.push(`[#${item.seq}] ${merged}`)
    } else if (item.kind === 'system_event') {
      const line = compactOneLine(item.summary, 110)
      if (line.length > 0) eventLines.push(`[#${item.seq} ${item.source}] ${line}`)
    }
  }

  const pickHeadTail = (lines: string[], maxCount: number): string[] => {
    if (lines.length <= maxCount) return lines
    const headCount = Math.max(1, Math.floor(maxCount / 2))
    const tailCount = maxCount - headCount
    return [...lines.slice(0, headCount), '…', ...lines.slice(-tailCount)]
  }

  const sections: string[] = []
  if (userLines.length > 0) {
    sections.push(`用户诉求/决策：${pickHeadTail(userLines, 6).join('；')}`)
  }
  if (assistantLines.length > 0) {
    sections.push(`执行与结论：${pickHeadTail(assistantLines, 6).join('；')}`)
  }
  if (eventLines.length > 0) {
    sections.push(`关键事件：${pickHeadTail(eventLines, 4).join('；')}`)
  }

  const joined = sanitizeCompressionSummary(sections.join('\n'), extraSecrets)
  return joined.length > 0
    ? joined.slice(0, MAX_DETERMINISTIC_SUMMARY_CHARS)
    : `seq ${startSeq}-${endSeq} 已归档`
}

function formatEntriesForLlmSummary(
  entries: readonly HostAgentTranscriptEntry[],
  startSeq: number,
  endSeq: number,
  extraSecrets?: readonly (string | undefined)[],
): string {
  const slice = entries.filter(item => item.seq >= startSeq && item.seq <= endSeq)
  const lines: string[] = []
  for (const item of slice) {
    if (item.kind === 'user') {
      lines.push(`[seq:${item.seq}] 用户: ${compactOneLine(item.text, 600)}`)
    } else if (item.kind === 'system_event') {
      lines.push(`[seq:${item.seq}] 系统事件(${item.source}): ${compactOneLine(item.summary, 400)}`)
    } else if (item.kind === 'assistant') {
      const toolBrief = summarizeToolCallsBrief(item)
      const body = compactOneLine(item.text, 800)
      lines.push(`[seq:${item.seq}] 助手: ${[toolBrief, body].filter(Boolean).join(' ')}`)
    } else if (item.kind === 'error') {
      lines.push(`[seq:${item.seq}] 异常: ${compactOneLine(item.message, 200)}`)
    }
  }
  const full = sanitizeCompressionSummary(lines.join('\n'), extraSecrets)
  if (full.length <= MAX_LLM_SUMMARY_INPUT_CHARS) return full
  const head = full.slice(0, Math.floor(MAX_LLM_SUMMARY_INPUT_CHARS * 0.45))
  const tail = full.slice(full.length - Math.floor(MAX_LLM_SUMMARY_INPUT_CHARS * 0.5))
  return `${head}\n…[中间记录已省略]…\n${tail}`
}

export interface SummarizeSpanOptions {
  entries: readonly HostAgentTranscriptEntry[]
  startSeq: number
  endSeq: number
  route?: ResolvedHostLlmRoute
  signal?: AbortSignal
  timeoutMs?: number
  maxTokens?: number
  proxyEnv?: Readonly<Record<string, string | undefined>>
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
}

export interface SummarizeSpanResult {
  summary: string
  source: 'llm' | 'deterministic'
  fallbackReason?: string
}

function classifySummarizeError(
  error: unknown,
  timeoutAborted: boolean,
  extraSecrets?: readonly (string | undefined)[],
): { diagCode: string; reason: string } {
  const rawMsg = sanitizeCompressionSummary(
    error instanceof Error ? error.message : String(error),
    extraSecrets,
  )
  const flatMsg = compactOneLine(rawMsg, MAX_FALLBACK_REASON_CHARS)
  if (timeoutAborted || (error instanceof Error && error.name === 'TimeoutError')) {
    return { diagCode: 'timeout', reason: flatMsg.length > 0 ? `timeout: ${flatMsg}`.slice(0, MAX_FALLBACK_REASON_CHARS) : 'timeout' }
  }
  if (error instanceof HostLlmError && error.status !== undefined) {
    return { diagCode: `http_${error.status}`, reason: flatMsg || `HTTP ${error.status}` }
  }
  const httpMatch = /\bHTTP\s+(\d{3})\b/i.exec(flatMsg)
  if (httpMatch?.[1]) {
    return { diagCode: `http_${httpMatch[1]}`, reason: flatMsg }
  }
  if (/\btimeout\b|timed out/i.test(flatMsg)) {
    return { diagCode: 'timeout', reason: flatMsg }
  }
  return { diagCode: 'stream_error', reason: flatMsg || 'stream_error' }
}

/**
 * 优先使用 LLM 生成高密度语义摘要；若无可用路由、调用失败、超时或返回无效摘要，
 * 自动降级到改进版确定性摘要，并记录退化原因与脱敏诊断事件。
 */
export async function summarizeSpanWithLlm(
  options: SummarizeSpanOptions,
): Promise<SummarizeSpanResult> {
  const proxySecrets = collectProxyEnvSecrets(options.proxyEnv)
  const fallback = (fallbackReason: string, _diagCode?: string): SummarizeSpanResult => ({
    summary: buildDeterministicSpanSummary(
      options.entries,
      options.startSeq,
      options.endSeq,
      proxySecrets,
    ),
    source: 'deterministic',
    fallbackReason: sanitizeCompressionSummary(fallbackReason, proxySecrets),
  })

  if (options.signal?.aborted) {
    return fallback('aborted')
  }
  if (options.route === undefined) {
    return fallback('no_route')
  }

  const transcriptText = formatEntriesForLlmSummary(
    options.entries,
    options.startSeq,
    options.endSeq,
    proxySecrets,
  )
  if (transcriptText.trim().length === 0) {
    return fallback('empty_input')
  }

  const timeoutMs = Math.max(1_000, options.timeoutMs ?? DEFAULT_SUMMARIZE_TIMEOUT_MS)
  const maxTokens = Math.max(DEFAULT_SUMMARIZE_MAX_TOKENS, options.maxTokens ?? DEFAULT_SUMMARIZE_MAX_TOKENS)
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
    // 兼容 Anthropic thinking 与 OpenAI reasoning 路由：不强传 temperature，并放宽输出与超时预算。
    const res = await callStream(options.route, {
      systemPrefix: SUMMARIZE_SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `请压缩以下对话区间 [seq:${options.startSeq}-${options.endSeq}]：\n\n${transcriptText}`,
        },
      ],
      tools: [],
      maxTokens,
      signal: combinedSignal,
      timeoutMs,
    })
    const cleaned = sanitizeCompressionSummary(res.text, proxySecrets)
      .trim()
      .slice(0, MAX_LLM_SUMMARY_OUTPUT_CHARS)
    if (cleaned.length >= MIN_COMPRESSION_SUMMARY_CHARS) {
      return { summary: cleaned, source: 'llm' }
    }
    return fallback(
      cleaned.length === 0 ? 'empty_output' : `short_output(${cleaned.length})`,
      'short_output',
    )
  } catch (error) {
    if (options.signal?.aborted) {
      return fallback('aborted')
    }
    const { diagCode, reason } = classifySummarizeError(
      error,
      timeoutSignal.aborted,
      proxySecrets,
    )
    return fallback(reason, diagCode)
  }
}

export const DEFAULT_IDLE_UPGRADE_DETERMINISTIC_LIMIT = 2

/** 用合并/升级后的单个 span 替换被其完全覆盖的历史 span，并保持按 startSeq 严格有序。 */
export function replaceMergedSpanGroup(
  existingSpans: readonly CompressionSpan[],
  mergedSpan: CompressionSpan,
): CompressionSpan[] {
  const remaining = existingSpans.filter(
    span => span.startSeq < mergedSpan.startSeq || span.endSeq > mergedSpan.endSeq,
  )
  return mergeCompressionSpan(remaining, mergedSpan)
}

/** 筛选空闲窗口可限量执行 LLM 重摘要升级的历史 deterministic（含无 source 字段存量）摘要段（优先最近的段）。 */
export function selectDeterministicUpgradeSpans(
  existingSpans: readonly CompressionSpan[],
  entries: readonly HostAgentTranscriptEntry[],
  options?: {
    maxCount?: number
    excludeRanges?: readonly SeqRange[]
  },
): CompressionSpan[] {
  const maxCount = Math.max(0, options?.maxCount ?? DEFAULT_IDLE_UPGRADE_DETERMINISTIC_LIMIT)
  if (maxCount === 0 || existingSpans.length === 0 || entries.length === 0) return []
  const exclude = options?.excludeRanges ?? []
  const candidates = existingSpans
    .filter(span => {
      if (span.source !== 'deterministic' && span.source !== undefined) return false
      if (exclude.some(r => r.startSeq <= span.endSeq && r.endSeq >= span.startSeq)) return false
      return entries.some(entry => entry.seq >= span.startSeq && entry.seq <= span.endSeq)
    })
    .sort((a, b) => b.startSeq - a.startSeq)
    .slice(0, maxCount)
  return candidates.sort((a, b) => a.startSeq - b.startSeq)
}
