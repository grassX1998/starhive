import type {
  HostAgentCompressionStats,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  safeSliceChars,
  type CompressionSpan,
} from './store.js'
import type { LlmImageBlock, LlmMessage } from './types.js'

const SNAPSHOT_TOOL_NAMES = new Set([
  'list_devices',
  'list_projects',
  'list_tasks',
  'list_pending_decisions',
  'list_proposals',
  'list_crons',
])

const DETAIL_TOOL_NAMES = new Set([
  'get_task_detail',
  'get_proposal',
  'get_memory',
  'search_history',
])

const SNAPSHOT_TTL_TURNS = 1
const DETAIL_TTL_TURNS = 3
const ACTIVE_WINDOW_TURNS = 8
const MAX_SINGLE_MESSAGE_CHARS = 8_000
const MAX_COMPRESSION_SUMMARY_CHARS = 4_000
const HARD_DROP_NOTICE_TOKENS_RESERVE = 80

export interface PruneContextInput {
  systemPrefix: string
  transcript: readonly HostAgentTranscriptEntry[]
  compressions: readonly CompressionSpan[]
  liveTailMessage: string
  liveTailImages?: readonly LlmImageBlock[]
  /** 可选：仅包含 seq <= maxHistorySeq 的历史记录，防止并发排队消息提前混入当前轮上下文。 */
  maxHistorySeq?: number
  /** 可选：排除已写入 transcript 的当前轮消息 seq，避免与 liveTailMessage 重复发送。 */
  excludeSeq?: number
  /** 可选：排除当前轮及尚未执行的并发排队消息 seq 集合（保留已完成回复）。 */
  excludeSeqs?: ReadonlySet<number>
  softBudgetTokens?: number
  hardBudgetTokens?: number
  archiveDigestCount: number
  memoryBytes: number
  lastCompressedAt?: string
}

export interface PruneContextOutput {
  messages: LlmMessage[]
  stats: HostAgentCompressionStats
  shouldAutoCompress: boolean
  suggestedCompressRange?: { startSeq: number; endSeq: number }
}

/** 快速中英混合 Token 估算器（保守偏高估计，宁早压缩不爆窗）。 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjkCount = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 0x2e80 && code <= 0x9fff) cjkCount += 1
  }
  const asciiCount = text.length - cjkCount
  return Math.ceil(cjkCount * 0.75 + asciiCount * 0.3) + 4
}

function estimateLlmMessageTokens(msg: LlmMessage): number {
  if (msg.role === 'user') return estimateTokens(msg.content)
  if (msg.role === 'user_tool_results') {
    return msg.results.reduce((sum, item) => sum + estimateTokens(item.content) + 12, 0)
  }
  const toolTokens = msg.toolCalls.reduce(
    (sum, item) => sum + estimateTokens(item.rawInputJson) + 16,
    0,
  )
  return estimateTokens(msg.text) + toolTokens
}

function safeSliceTailChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const start = text.length - maxChars
  const first = text.charCodeAt(start)
  if (first >= 0xdc00 && first <= 0xdfff) {
    return text.slice(start + 1)
  }
  return text.slice(start)
}

function clampSingleText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const headLen = Math.floor(maxChars * 0.65)
  const tailLen = Math.max(0, maxChars - headLen - 40)
  const headPart = safeSliceChars(text, headLen)
  const tailPart = safeSliceTailChars(text, tailLen)
  const omitted = Math.max(0, text.length - headPart.length - tailPart.length)
  return `${headPart}\n…[中间省略 ${omitted} 字符]…\n${tailPart}`
}

/** 按 Token 预算循环校准截断，确保全中文等高密度文本也严格满足 estimateTokens <= maxTokens。 */
function clampTextToTokenBudget(text: string, maxTokens: number): string {
  if (estimateTokens(text) <= maxTokens) return text
  let charBudget = Math.max(64, Math.floor((maxTokens - 8) / 0.75))
  let candidate = clampSingleText(text, charBudget)
  for (let i = 0; i < 8 && estimateTokens(candidate) > maxTokens && charBudget > 32; i += 1) {
    const currentTokens = estimateTokens(candidate)
    const ratio = maxTokens / Math.max(1, currentTokens)
    charBudget = Math.max(32, Math.floor(charBudget * ratio * 0.9))
    candidate = clampSingleText(text, charBudget)
  }
  while (estimateTokens(candidate) > maxTokens && candidate.length > 32) {
    candidate = safeSliceChars(candidate, Math.floor(candidate.length * 0.85))
  }
  return candidate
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
  const normalized: CompressionSpan = {
    startSeq,
    endSeq,
    summary: incoming.summary.trim().slice(0, MAX_COMPRESSION_SUMMARY_CHARS),
    createdAt: incoming.createdAt,
  }

  const allSorted = [
    ...existing.map(span => ({
      startSeq: Math.min(span.startSeq, span.endSeq),
      endSeq: Math.max(span.startSeq, span.endSeq),
      summary: span.summary.trim(),
      createdAt: span.createdAt,
      isIncoming: false,
    })),
    { ...normalized, isIncoming: true },
  ].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)

  const merged: Array<{
    startSeq: number
    endSeq: number
    createdAt: string
    parts: Array<{ seq: number; text: string; isIncoming: boolean }>
  }> = []

  for (const item of allSorted) {
    const prev = merged[merged.length - 1]
    // 仅合并真正重叠（prev.endSeq >= item.startSeq），相邻段保持独立
    if (prev !== undefined && prev.endSeq >= item.startSeq) {
      prev.endSeq = Math.max(prev.endSeq, item.endSeq)
      if (item.isIncoming || item.createdAt > prev.createdAt) {
        prev.createdAt = item.createdAt
      }
      prev.parts.push({ seq: item.endSeq, text: item.summary, isIncoming: item.isIncoming })
    } else {
      merged.push({
        startSeq: item.startSeq,
        endSeq: item.endSeq,
        createdAt: item.createdAt,
        parts: [{ seq: item.endSeq, text: item.summary, isIncoming: item.isIncoming }],
      })
    }
  }

  return merged.map(group => {
    // 优先保留最新/新提交摘要：若合并超长，从最旧片段开始裁剪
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
        keptReversed.push(part.slice(0, remaining))
        remaining = 0
      } else {
        const allow = remaining - sep
        if (allow > 40) {
          keptReversed.push(`…${part.slice(part.length - (allow - 1))}`)
        }
        remaining = 0
      }
    }
    return {
      startSeq: group.startSeq,
      endSeq: group.endSeq,
      summary: keptReversed.reverse().join('\n'),
      createdAt: group.createdAt,
    }
  })
}

interface RenderedChunk {
  startSeq: number
  endSeq: number
  messages: LlmMessage[]
  isCompressed: boolean
  tokens: number
}

function makeChunk(
  startSeq: number,
  endSeq: number,
  messages: LlmMessage[],
  isCompressed: boolean,
): RenderedChunk {
  return {
    startSeq,
    endSeq,
    messages,
    isCompressed,
    tokens: messages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0),
  }
}

function summarizeAssistantToolHistory(
  entry: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>,
  turnsAgo: number,
): { text: string; prunedCount: number } {
  const calls = entry.toolCalls
  if (calls === undefined || calls.length === 0) {
    return { text: clampSingleText(entry.text, MAX_SINGLE_MESSAGE_CHARS), prunedCount: 0 }
  }
  let prunedCount = 0
  const notes: string[] = []
  for (const call of calls) {
    const isSnapshot = SNAPSHOT_TOOL_NAMES.has(call.name)
    const isDetail = DETAIL_TOOL_NAMES.has(call.name)
    if (isSnapshot && turnsAgo >= SNAPSHOT_TTL_TURNS) {
      prunedCount += 1
      notes.push(`[工具 ${call.name} 历史快照已过期裁剪，以实时状态板为准]`)
    } else if (isDetail && turnsAgo >= DETAIL_TTL_TURNS) {
      prunedCount += 1
      const snippet = (call.outputText ?? '').replace(/[\r\n]+/g, ' ').slice(0, 100)
      notes.push(`[工具 ${call.name} 详情已折叠: ${snippet}…]`)
    } else if (call.isError && turnsAgo >= 1) {
      prunedCount += 1
      notes.push(`[工具 ${call.name} 历史报错已清理]`)
    } else {
      const compactOut = (call.outputText ?? '').replace(/[\r\n]+/g, ' ').slice(0, 320)
      notes.push(`[调用 ${call.name} -> ${compactOut}]`)
    }
  }
  const combined =
    entry.text.trim().length > 0
      ? `${notes.join('\n')}\n${entry.text.trim()}`
      : notes.join('\n')
  return { text: clampSingleText(combined, MAX_SINGLE_MESSAGE_CHARS), prunedCount }
}

/** 合并相邻同角色消息，严格满足 Anthropic/OpenAI 角色交替约束。 */
function coalesceAlternatingMessages(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = []
  for (const msg of messages) {
    const prev = out[out.length - 1]
    if (prev !== undefined && prev.role === 'user' && msg.role === 'user') {
      prev.content = `${prev.content}\n\n${msg.content}`
      const mergedImages = [...(prev.images ?? []), ...(msg.images ?? [])]
      if (mergedImages.length > 0) prev.images = mergedImages
      continue
    }
    if (
      prev !== undefined &&
      prev.role === 'assistant' &&
      msg.role === 'assistant' &&
      prev.toolCalls.length === 0 &&
      msg.toolCalls.length === 0
    ) {
      prev.text = `${prev.text}\n\n${msg.text}`.trim()
      continue
    }
    out.push(
      msg.role === 'user'
        ? { ...msg }
        : msg.role === 'assistant'
          ? { ...msg, toolCalls: [...msg.toolCalls] }
          : { role: 'user_tool_results', results: [...msg.results] },
    )
  }
  return out
}

/**
 * 原地折叠连续的超出活跃窗口未压缩块，严格保持时间顺序单调递增（绝不倒挂）。
 */
function foldOverflowRunsInPlace(
  chunks: readonly RenderedChunk[],
  turnIndexBySeq: ReadonlyMap<number, number>,
  totalTurns: number,
  activeCutoffTurn: number,
): { folded: RenderedChunk[]; suggestedRange?: { startSeq: number; endSeq: number } } {
  const folded: RenderedChunk[] = []
  let run: RenderedChunk[] = []
  let suggestedRange: { startSeq: number; endSeq: number } | undefined

  const flushRun = (): void => {
    if (run.length === 0) return
    const startSeq = run[0]!.startSeq
    const endSeq = run[run.length - 1]!.endSeq
    if (suggestedRange === undefined) {
      suggestedRange = { startSeq, endSeq }
    }
    const digestLines = run
      .slice(-6)
      .map(chunk => {
        const first = chunk.messages[0]
        const raw =
          first?.role === 'user' ? first.content : first?.role === 'assistant' ? first.text : ''
        return raw.replace(/[\r\n]+/g, ' ').slice(0, 90)
      })
      .filter(s => s.length > 0)
    folded.push(
      makeChunk(
        startSeq,
        endSeq,
        [
          {
            role: 'user',
            content: `[早期对话确定性摘要 seq:${startSeq}-${endSeq}，共 ${run.length} 条] ${digestLines.join(' | ')}`,
          },
          {
            role: 'assistant',
            text: '已了解早期背景。',
            toolCalls: [],
          },
        ],
        true,
      ),
    )
    run = []
  }

  for (const chunk of chunks) {
    const chunkTurn = turnIndexBySeq.get(chunk.endSeq) ?? totalTurns
    if (!chunk.isCompressed && chunkTurn <= activeCutoffTurn) {
      run.push(chunk)
    } else {
      flushRun()
      folded.push(chunk)
    }
  }
  flushRun()

  return { folded, ...(suggestedRange !== undefined ? { suggestedRange } : {}) }
}

/**
 * DCP 激进上下文裁剪管线：
 * - 磁盘 transcript.jsonl 永不修改，只在发往 LLM 前动态投影与重写；
 * - Layer 1 应用 Range Compression + 工具结果急速 TTL 衰减 + 原地保序窗口折叠；
 * - 双水位（软/硬）保证活跃上下文永不爆窗，且绝不残留孤立角色。
 */
export function buildPrunedLlmMessages(input: PruneContextInput): PruneContextOutput {
  const softBudget = input.softBudgetTokens ?? DEFAULT_SOFT_BUDGET_TOKENS
  const hardBudget = input.hardBudgetTokens ?? DEFAULT_HARD_BUDGET_TOKENS
  const sortedSpans = [...input.compressions].sort((a, b) => a.startSeq - b.startSeq)

  const filteredTranscript = input.transcript.filter(item => {
    if (input.maxHistorySeq !== undefined && item.seq > input.maxHistorySeq) return false
    if (input.excludeSeq !== undefined && item.seq === input.excludeSeq) return false
    if (input.excludeSeqs !== undefined && input.excludeSeqs.has(item.seq)) return false
    return true
  })

  const turnIndexBySeq = new Map<number, number>()
  let totalTurns = 0
  for (const entry of filteredTranscript) {
    if (entry.kind === 'user' || entry.kind === 'system_event') {
      totalTurns += 1
    }
    turnIndexBySeq.set(entry.seq, totalTurns)
  }

  let prunedToolResults = 0
  const chunks: RenderedChunk[] = []
  const emittedSpanIdx = new Set<number>()
  let spanCursor = 0

  for (const entry of filteredTranscript) {
    while (spanCursor < sortedSpans.length && sortedSpans[spanCursor]!.endSeq < entry.seq) {
      spanCursor += 1
    }
    const candidateSpan = sortedSpans[spanCursor]
    if (
      candidateSpan !== undefined &&
      entry.seq >= candidateSpan.startSeq &&
      entry.seq <= candidateSpan.endSeq
    ) {
      if (!emittedSpanIdx.has(spanCursor)) {
        emittedSpanIdx.add(spanCursor)
        chunks.push(
          makeChunk(
            candidateSpan.startSeq,
            candidateSpan.endSeq,
            [
              {
                role: 'user',
                content: `[历史阶段折叠 seq:${candidateSpan.startSeq}-${candidateSpan.endSeq}] ${candidateSpan.summary}`,
              },
              {
                role: 'assistant',
                text: '已记录该阶段摘要，按需可通过 search_history 检索原始明细。',
                toolCalls: [],
              },
            ],
            true,
          ),
        )
      }
      continue
    }

    // 上一已完成轮次 turnsAgo = 1（当前即将发送的新一轮算第 totalTurns + 1 轮）
    const turnsAgo = Math.max(1, totalTurns + 1 - (turnIndexBySeq.get(entry.seq) ?? totalTurns))

    if (entry.kind === 'user') {
      const imgCount = entry.attachments?.filter(a => a.kind === 'image').length ?? 0
      const imgPrefix = imgCount > 0 ? `[用户附带 ${imgCount} 张图片]\n` : ''
      const replyPrefix =
        entry.replyTo !== undefined
          ? `[回复 #${entry.replyTo.replyToSeq}${entry.replyTo.taskRef ? ` · Task:${entry.replyTo.taskRef.chatId}(${entry.replyTo.taskRef.title})` : ''}] `
          : ''
      const content = `${imgPrefix}${replyPrefix}${clampSingleText(entry.text, MAX_SINGLE_MESSAGE_CHARS)}`.trim()
      chunks.push(makeChunk(entry.seq, entry.seq, [{ role: 'user', content }], false))
    } else if (entry.kind === 'system_event') {
      const content =
        turnsAgo >= SNAPSHOT_TTL_TURNS + 1
          ? `[过期系统事件已精简:${entry.source}] ${entry.summary.slice(0, 120)}`
          : `[系统事件:${entry.source}] ${clampSingleText(entry.summary, MAX_SINGLE_MESSAGE_CHARS)}`
      if (turnsAgo >= SNAPSHOT_TTL_TURNS + 1) prunedToolResults += 1
      chunks.push(makeChunk(entry.seq, entry.seq, [{ role: 'user', content }], false))
    } else if (entry.kind === 'assistant') {
      const { text, prunedCount } = summarizeAssistantToolHistory(entry, turnsAgo)
      prunedToolResults += prunedCount
      chunks.push(makeChunk(entry.seq, entry.seq, [{ role: 'assistant', text, toolCalls: [] }], false))
    } else if (entry.kind === 'error' && turnsAgo <= 2) {
      chunks.push(
        makeChunk(
          entry.seq,
          entry.seq,
          [{ role: 'user', content: `[上轮异常] ${entry.message.slice(0, 300)}` }],
          false,
        ),
      )
    }
  }

  const activeCutoffTurn = Math.max(0, totalTurns - ACTIVE_WINDOW_TURNS)
  const { folded: activeChunks, suggestedRange: suggestedCompressRange } = foldOverflowRunsInPlace(
    chunks,
    turnIndexBySeq,
    totalTurns,
    activeCutoffTurn,
  )

  let fallbackSoftRange: { startSeq: number; endSeq: number } | undefined
  if (suggestedCompressRange === undefined && totalTurns > 2) {
    const oldCutoff = totalTurns - 2
    const oldUncompressed = activeChunks.filter(
      c => !c.isCompressed && (turnIndexBySeq.get(c.endSeq) ?? totalTurns) <= oldCutoff,
    )
    if (oldUncompressed.length > 0) {
      fallbackSoftRange = {
        startSeq: oldUncompressed[0]!.startSeq,
        endSeq: oldUncompressed[oldUncompressed.length - 1]!.endSeq,
      }
    }
  }

  const systemTokens = estimateTokens(input.systemPrefix)
  const maxTailTokens = Math.max(512, hardBudget - systemTokens - HARD_DROP_NOTICE_TOKENS_RESERVE)
  const boundedTailText = clampTextToTokenBudget(input.liveTailMessage, maxTailTokens)
  const tailMessage: LlmMessage = {
    role: 'user',
    content: boundedTailText,
    ...(input.liveTailImages !== undefined && input.liveTailImages.length > 0
      ? { images: input.liveTailImages }
      : {}),
  }
  const tailTokens = estimateLlmMessageTokens(tailMessage)

  let historyTokens = activeChunks.reduce((sum, c) => sum + c.tokens, 0)
  const budgetForHistory = Math.max(0, hardBudget - systemTokens - tailTokens - HARD_DROP_NOTICE_TOKENS_RESERVE)

  let droppedHardCount = 0
  while (activeChunks.length > 0 && historyTokens > budgetForHistory) {
    const removed = activeChunks.shift()!
    historyTokens -= removed.tokens
    droppedHardCount += 1
    // 清理队首残留的孤立 assistant，避免与后续提示粘连
    while (activeChunks.length > 0 && activeChunks[0]!.messages[0]?.role !== 'user') {
      const orphan = activeChunks.shift()!
      historyTokens -= orphan.tokens
      droppedHardCount += 1
    }
  }

  if (droppedHardCount > 0 && systemTokens + tailTokens + HARD_DROP_NOTICE_TOKENS_RESERVE <= hardBudget) {
    activeChunks.unshift(
      makeChunk(
        0,
        0,
        [
          {
            role: 'user',
            content: `[硬水位自动裁剪：已将 ${droppedHardCount} 段更早记录移出活跃窗口，需回溯请调用 search_history]`,
          },
          {
            role: 'assistant',
            text: '明白，当前聚焦最新任务状态板。',
            toolCalls: [],
          },
        ],
        true,
      ),
    )
  }

  const finalMessages = coalesceAlternatingMessages([
    ...activeChunks.flatMap(c => c.messages),
    tailMessage,
  ])
  while (finalMessages.length > 1 && finalMessages[0]?.role !== 'user') {
    finalMessages.shift()
  }

  const estimatedTokens =
    systemTokens + finalMessages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0)
  const effectiveSuggestedRange =
    suggestedCompressRange ?? (estimatedTokens >= softBudget ? fallbackSoftRange : undefined)
  const shouldAutoCompress =
    estimatedTokens >= softBudget || effectiveSuggestedRange !== undefined

  return {
    messages: finalMessages,
    stats: {
      estimatedTokens: Math.max(estimatedTokens, systemTokens + tailTokens),
      softBudgetTokens: softBudget,
      hardBudgetTokens: hardBudget,
      compressedSpans: sortedSpans.length,
      prunedToolResults,
      archiveDigestCount: input.archiveDigestCount,
      memoryBytes: input.memoryBytes,
      ...(input.lastCompressedAt !== undefined ? { lastCompressedAt: input.lastCompressedAt } : {}),
    },
    shouldAutoCompress,
    ...(effectiveSuggestedRange !== undefined ? { suggestedCompressRange: effectiveSuggestedRange } : {}),
  }
}

/** 确定性离线折叠生成器（不额外消耗 LLM，或作为 LLM 摘要降级方案）。 */
export function buildDeterministicSpanSummary(
  entries: readonly HostAgentTranscriptEntry[],
  startSeq: number,
  endSeq: number,
): string {
  const slice = entries.filter(item => item.seq >= startSeq && item.seq <= endSeq)
  const points: string[] = []
  for (const item of slice) {
    if (item.kind === 'user') {
      points.push(`用户:${item.text.replace(/[\r\n]+/g, ' ').slice(0, 80)}`)
    } else if (item.kind === 'system_event') {
      points.push(`事件(${item.source}):${item.summary.replace(/[\r\n]+/g, ' ').slice(0, 80)}`)
    } else if (item.kind === 'assistant') {
      points.push(`Host Agent:${item.text.replace(/[\r\n]+/g, ' ').slice(0, 100)}`)
    }
  }
  const joined = points.slice(-12).join('；')
  return joined.length > 0 ? joined.slice(0, 1200) : `seq ${startSeq}-${endSeq} 已归档`
}

/** 按关键词（及可选 projectPath）从磁盘完整 transcript 中按需召回被压缩/淘汰的历史细节。 */
export function searchTranscriptHistory(
  entries: readonly HostAgentTranscriptEntry[],
  query: string,
  limit = 10,
  projectPath?: string,
): HostAgentTranscriptEntry[] {
  const safeLimit = Number.isFinite(limit) ? Math.floor(limit) : 10
  if (safeLimit <= 0) return []
  const cappedLimit = Math.min(safeLimit, 100)
  const projLower = projectPath?.trim().toLowerCase()
  const filtered =
    projLower === undefined || projLower.length === 0
      ? entries
      : entries.filter(e =>
          (e.kind === 'system_event' && e.projectPath?.toLowerCase() === projLower) ||
          (e.kind === 'user' && e.replyTo?.taskRef?.projectPath.toLowerCase() === projLower) ||
          (e.kind === 'assistant' &&
            (e.relatedTasks?.some(t => t.projectPath.toLowerCase() === projLower) ?? false)) ||
          JSON.stringify(e).toLowerCase().includes(projLower),
        )
  const tokens = [
    ...new Set(
      query.toLowerCase().split(/\s+/).map(t => t.trim()).filter(t => t.length > 0),
    ),
  ].slice(0, 12)
  if (tokens.length === 0) return filtered.slice(-cappedLimit)

  const matches: HostAgentTranscriptEntry[] = []
  for (let i = filtered.length - 1; i >= 0 && matches.length < cappedLimit; i -= 1) {
    const entry = filtered[i]!
    const haystack =
      entry.kind === 'user'
        ? `${entry.text} ${entry.replyTo?.quotedExcerpt ?? ''} ${entry.replyTo?.taskRef?.title ?? ''}`
        : entry.kind === 'system_event'
          ? `${entry.source} ${entry.projectPath ?? ''} ${entry.summary}`
          : entry.kind === 'assistant'
            ? `${entry.text} ${(entry.toolCalls ?? [])
                .map(c => `${c.name} ${c.inputJson.slice(0, 500)} ${(c.outputText ?? '').slice(0, 800)}`)
                .join(' ')}`
            : entry.message
    const lower = haystack.toLowerCase()
    if (tokens.every(tok => lower.includes(tok))) matches.push(entry)
  }
  return matches.reverse()
}
