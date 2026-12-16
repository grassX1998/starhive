import type {
  HostAgentCompressionStats,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import { extractKeyToolArgs } from './historyRecall.js'
import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  safeSliceChars,
  type CompressionSpan,
} from './store.js'
import type { LlmImageBlock, LlmMessage, LlmToolDefinition } from './types.js'

export { searchTranscriptHistory } from './historyRecall.js'
export { buildDeterministicSpanSummary, mergeCompressionSpan } from './spanSummarizer.js'

const SNAPSHOT_TOOL_NAMES = new Set([
  'get_state_snapshot',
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
  'read_history',
])

export const ACTIVE_WINDOW_TURNS = 8
export const MIN_AUTO_COMPRESS_ENTRIES = 6
export const MIN_AUTO_COMPRESS_TOKENS = 2_000
const MAX_SINGLE_MESSAGE_CHARS = 8_000
const MAX_COMPRESSED_INDEX_BATCH = 12
const MAX_HISTORY_EVENT_CHARS = 320
const HARD_DROP_NOTICE_TOKENS_RESERVE = 80
const MAX_DYNAMIC_HARD_BUDGET_TOKENS = 160_000
const MIN_DYNAMIC_HARD_BUDGET_TOKENS = 2_000
const MIN_DYNAMIC_SOFT_BUDGET_TOKENS = 1_200
const IMAGE_TOKENS_ESTIMATE = 256

export interface PruneContextInput {
  systemPrefix: string
  transcript: readonly HostAgentTranscriptEntry[]
  compressions: readonly CompressionSpan[]
  liveTailMessage: string
  liveTailImages?: readonly LlmImageBlock[]
  /** 可选：本轮暴露给模型的工具 Schema，用于计入预算估算。 */
  tools?: readonly LlmToolDefinition[]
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

/** 根据模型 contextWindow 动态计算软/硬水位预算；未声明时回退到默认值。 */
export function computeContextBudgets(contextWindow?: number): {
  softBudgetTokens: number
  hardBudgetTokens: number
} {
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return {
      softBudgetTokens: DEFAULT_SOFT_BUDGET_TOKENS,
      hardBudgetTokens: DEFAULT_HARD_BUDGET_TOKENS,
    }
  }
  const win = Math.floor(contextWindow)
  const reserveForOutput = Math.min(4_096, Math.max(1_024, Math.floor(win * 0.2)))
  const rawHard = Math.min(
    Math.floor(win * 0.65),
    Math.max(MIN_DYNAMIC_HARD_BUDGET_TOKENS, win - reserveForOutput),
    MAX_DYNAMIC_HARD_BUDGET_TOKENS,
  )
  const hardBudgetTokens = Math.max(MIN_DYNAMIC_HARD_BUDGET_TOKENS, rawHard)
  const rawSoft = Math.min(Math.floor(win * 0.4), Math.floor(hardBudgetTokens * 0.65))
  const softBudgetTokens = Math.min(
    Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, rawSoft),
    Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, hardBudgetTokens - 256),
  )
  return { softBudgetTokens, hardBudgetTokens }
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

export function estimateLlmMessageTokens(msg: LlmMessage): number {
  if (msg.role === 'user') {
    const imgTokens = (msg.images?.length ?? 0) * IMAGE_TOKENS_ESTIMATE
    return estimateTokens(msg.content) + imgTokens
  }
  if (msg.role === 'user_tool_results') {
    return msg.results.reduce((sum, item) => sum + estimateTokens(item.content) + 12, 0)
  }
  const toolTokens = msg.toolCalls.reduce(
    (sum, item) => sum + estimateTokens(item.rawInputJson) + 16,
    0,
  )
  return estimateTokens(msg.text) + toolTokens
}

/** 估算工具定义 Schema 占用的上下文 Token。 */
export function estimateToolsTokens(tools?: readonly LlmToolDefinition[]): number {
  if (tools === undefined || tools.length === 0) return 0
  let total = 0
  for (const tool of tools) {
    total +=
      estimateTokens(tool.name) +
      estimateTokens(tool.description) +
      estimateTokens(JSON.stringify(tool.inputSchema)) +
      16
  }
  return total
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

/**
 * 稳定化历史工具投影（跨轮次字节恒定以提升 Prompt Cache 命中率），
 * 同时保留关键业务入参（chatId / proposalId / title / deviceId 等）。
 */
function summarizeAssistantToolHistory(
  entry: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>,
): { text: string; prunedCount: number } {
  const calls = entry.toolCalls
  if (calls === undefined || calls.length === 0) {
    return {
      text: `[seq:${entry.seq}] ${clampSingleText(entry.text, MAX_SINGLE_MESSAGE_CHARS)}`,
      prunedCount: 0,
    }
  }
  let prunedCount = 0
  const notes: string[] = []
  for (const call of calls) {
    const keyArgs = extractKeyToolArgs(call.inputJson)
    const callLabel = keyArgs.length > 0 ? `${call.name}(${keyArgs})` : call.name
    if (SNAPSHOT_TOOL_NAMES.has(call.name)) {
      prunedCount += 1
      notes.push(`[工具 ${callLabel} 历史快照已过期裁剪，以实时状态板为准]`)
    } else if (call.isError) {
      prunedCount += 1
      notes.push(`[工具 ${callLabel} 历史报错已清理]`)
    } else if (DETAIL_TOOL_NAMES.has(call.name)) {
      prunedCount += 1
      const snippet = (call.outputText ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200)
      notes.push(`[工具 ${callLabel} 详情摘要: ${snippet}]`)
    } else {
      const compactOut = (call.outputText ?? '').replace(/[\r\n]+/g, ' ').slice(0, 280)
      notes.push(`[调用 ${callLabel} -> ${compactOut}]`)
    }
  }
  const combined =
    entry.text.trim().length > 0
      ? `[seq:${entry.seq}] ${notes.join('\n')}\n${entry.text.trim()}`
      : `[seq:${entry.seq}] ${notes.join('\n')}`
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
      if (msg.cacheBreakpoint) prev.cacheBreakpoint = true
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
      if (msg.cacheBreakpoint) prev.cacheBreakpoint = true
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
  userTurnBySeq: ReadonlyMap<number, number>,
  totalUserTurns: number,
  activeCutoffUserTurn: number,
): { folded: RenderedChunk[]; suggestedRange?: { startSeq: number; endSeq: number } } {
  const folded: RenderedChunk[] = []
  let run: RenderedChunk[] = []
  let suggestedRange: { startSeq: number; endSeq: number } | undefined

  const flushRun = (): void => {
    if (run.length === 0) return
    const runTokens = run.reduce((sum, c) => sum + c.tokens, 0)
    // 最小批量门禁：不足 6 条或不足 2,000 tokens 时不折叠，杜绝 1-4 seq 微碎片并保持缓存前缀稳定
    if (run.length < MIN_AUTO_COMPRESS_ENTRIES || runTokens < MIN_AUTO_COMPRESS_TOKENS) {
      folded.push(...run)
      run = []
      return
    }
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
            text: `已了解早期背景，如需原文可调用 read_history(${startSeq}, ${endSeq})。`,
            toolCalls: [],
          },
        ],
        true,
      ),
    )
    run = []
  }

  for (const chunk of chunks) {
    const chunkTurn = userTurnBySeq.get(chunk.endSeq) ?? totalUserTurns
    if (!chunk.isCompressed && chunkTurn <= activeCutoffUserTurn) {
      run.push(chunk)
    } else {
      flushRun()
      folded.push(chunk)
    }
  }
  flushRun()

  return { folded, ...(suggestedRange !== undefined ? { suggestedRange } : {}) }
}

function qualifiesForAutoCompress(target: readonly RenderedChunk[]): boolean {
  if (target.length < MIN_AUTO_COMPRESS_ENTRIES) return false
  const tokens = target.reduce((sum, c) => sum + c.tokens, 0)
  return tokens >= MIN_AUTO_COMPRESS_TOKENS
}

function findFallbackSoftRange(
  chunks: readonly RenderedChunk[],
  userTurnBySeq: ReadonlyMap<number, number>,
  totalUserTurns: number,
): { startSeq: number; endSeq: number } | undefined {
  if (totalUserTurns > 2) {
    const oldCutoff = totalUserTurns - 2
    const oldUncompressed = chunks.filter(
      c => !c.isCompressed && (userTurnBySeq.get(c.endSeq) ?? totalUserTurns) <= oldCutoff,
    )
    if (qualifiesForAutoCompress(oldUncompressed)) {
      return {
        startSeq: oldUncompressed[0]!.startSeq,
        endSeq: oldUncompressed[oldUncompressed.length - 1]!.endSeq,
      }
    }
  }
  const uncompressed = chunks.filter(c => !c.isCompressed)
  if (uncompressed.length > 4) {
    const target = uncompressed.slice(0, uncompressed.length - 4)
    if (qualifiesForAutoCompress(target)) {
      return {
        startSeq: target[0]!.startSeq,
        endSeq: target[target.length - 1]!.endSeq,
      }
    }
  }
  return undefined
}

/** 将连续的早期压缩段合并为单消息索引块，消除重复模板回复并降低消息条数与 Token 开销。 */
function coalesceAdjacentCompressedChunks(chunks: readonly RenderedChunk[]): RenderedChunk[] {
  const out: RenderedChunk[] = []
  let run: RenderedChunk[] = []
  const flush = (): void => {
    if (run.length <= 1) {
      if (run.length === 1) out.push(run[0]!)
      run = []
      return
    }
    for (let idx = 0; idx < run.length; ) {
      const batch: RenderedChunk[] = []
      const lines: string[] = []
      let chars = 0
      while (idx < run.length && batch.length < MAX_COMPRESSED_INDEX_BATCH) {
        const c = run[idx]!
        const body = c.messages[0]?.role === 'user' ? c.messages[0].content : ''
        const line = `- ${body.replace(/^\[历史阶段折叠 (seq:\d+-\d+)\]\s*/, '[$1] ')}`
        if (batch.length > 0 && chars + line.length + 1 > MAX_SINGLE_MESSAGE_CHARS) break
        batch.push(c); lines.push(line); chars += line.length + 1; idx += 1
      }
      if (batch.length === 1) { out.push(batch[0]!); continue }
      const s = batch[0]!.startSeq
      const e = batch[batch.length - 1]!.endSeq
      out.push(makeChunk(s, e, [
        { role: 'user', content: `[历史阶段索引 seq:${s}-${e}，共 ${batch.length} 段，按需调用 read_history(startSeq, endSeq) 或 search_history 回溯]\n${lines.join('\n')}` },
        { role: 'assistant', text: `已记录上述历史阶段索引（seq:${s}-${e}），按需可调用 read_history(startSeq, endSeq) 读取原文或 search_history 检索明细。`, toolCalls: [] },
      ], true))
    }
    run = []
  }
  for (const chunk of chunks) {
    if (chunk.isCompressed) run.push(chunk)
    else { flush(); out.push(chunk) }
  }
  flush()
  return out
}

/**
 * DCP 上下文裁剪管线：
 * - 磁盘 transcript.jsonl 永不修改，只在发往 LLM 前动态投影；
 * - 活跃窗口按用户对话轮次计数，不被高频后台事件顶出；
 * - 以 Token 软水位为主触发自动压缩，低 token 时保持前缀 append-only 稳定以吃满 Prompt Cache；
 * - 将 tools Schema 纳入预算，双水位（软/硬）保证永不爆窗。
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

  // 严格按用户对话轮次（kind === 'user'）计数，避免高频后台 system_event 将用户对话顶出活跃窗口
  const userTurnBySeq = new Map<number, number>()
  let totalUserTurns = 0
  for (const entry of filteredTranscript) {
    if (entry.kind === 'user') {
      totalUserTurns += 1
    }
    userTurnBySeq.set(entry.seq, totalUserTurns)
  }

  let prunedToolResults = 0
  const chunks: RenderedChunk[] = []
  const emittedSpanIdx = new Set<number>()
  let spanCursor = 0
  const pushSpanChunk = (idx: number, span: CompressionSpan): void => {
    if (emittedSpanIdx.has(idx)) return
    emittedSpanIdx.add(idx)
    chunks.push(makeChunk(span.startSeq, span.endSeq, [
      { role: 'user', content: `[历史阶段折叠 seq:${span.startSeq}-${span.endSeq}] ${span.summary}` },
      { role: 'assistant', text: `已记录该阶段摘要，按需可调用 read_history(${span.startSeq}, ${span.endSeq}) 读取原文或 search_history 检索明细。`, toolCalls: [] },
    ], true))
  }

  // 支持调用方通过 readTranscriptSinceSeq 跳过已被连续压缩段覆盖的早期原始行
  const firstTranscriptSeq = filteredTranscript[0]?.seq
  while (
    spanCursor < sortedSpans.length &&
    (firstTranscriptSeq === undefined || sortedSpans[spanCursor]!.endSeq < firstTranscriptSeq)
  ) {
    const span = sortedSpans[spanCursor]!
    if (input.maxHistorySeq === undefined || span.endSeq <= input.maxHistorySeq) {
      pushSpanChunk(spanCursor, span)
    }
    spanCursor += 1
  }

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
      pushSpanChunk(spanCursor, candidateSpan)
      continue
    }

    if (entry.kind === 'user') {
      const imgCount = entry.attachments?.filter(a => a.kind === 'image').length ?? 0
      const imgPrefix = imgCount > 0 ? `[用户附带 ${imgCount} 张图片]\n` : ''
      const replyPrefix =
        entry.replyTo !== undefined
          ? `[回复 #${entry.replyTo.replyToSeq}${entry.replyTo.taskRef ? ` · Task:${entry.replyTo.taskRef.chatId}(${entry.replyTo.taskRef.title})` : ''}] `
          : ''
      const content = `[seq:${entry.seq}] ${imgPrefix}${replyPrefix}${clampSingleText(entry.text, MAX_SINGLE_MESSAGE_CHARS)}`.trim()
      chunks.push(makeChunk(entry.seq, entry.seq, [{ role: 'user', content }], false))
    } else if (entry.kind === 'system_event') {
      const compactSummary = clampSingleText(
        entry.summary.replace(/[\r\n]+/g, ' ').trim(),
        MAX_HISTORY_EVENT_CHARS,
      )
      if (entry.summary.length > MAX_HISTORY_EVENT_CHARS) prunedToolResults += 1
      chunks.push(
        makeChunk(
          entry.seq,
          entry.seq,
          [{ role: 'user', content: `[seq:${entry.seq}][系统事件:${entry.source}] ${compactSummary}` }],
          false,
        ),
      )
    } else if (entry.kind === 'assistant') {
      const { text, prunedCount } = summarizeAssistantToolHistory(entry)
      prunedToolResults += prunedCount
      chunks.push(makeChunk(entry.seq, entry.seq, [{ role: 'assistant', text, toolCalls: [] }], false))
    } else if (entry.kind === 'error') {
      const compactErr = entry.message.replace(/[\r\n]+/g, ' ').slice(0, 200)
      chunks.push(
        makeChunk(
          entry.seq,
          entry.seq,
          [{ role: 'user', content: `[seq:${entry.seq}][历史异常] ${compactErr}` }],
          false,
        ),
      )
    }
  }

  const systemTokens = estimateTokens(input.systemPrefix)
  const toolsTokens = estimateToolsTokens(input.tools)
  const tailImageTokens = (input.liveTailImages?.length ?? 0) * IMAGE_TOKENS_ESTIMATE
  const maxTailTokens = Math.max(
    512,
    hardBudget - systemTokens - toolsTokens - tailImageTokens - HARD_DROP_NOTICE_TOKENS_RESERVE,
  )
  const boundedTailText = clampTextToTokenBudget(input.liveTailMessage, maxTailTokens)
  const tailMessage: LlmMessage = {
    role: 'user',
    content: boundedTailText,
    ...(input.liveTailImages !== undefined && input.liveTailImages.length > 0
      ? { images: input.liveTailImages }
      : {}),
  }
  const tailTokens = estimateLlmMessageTokens(tailMessage)

  const normalizedChunks = coalesceAdjacentCompressedChunks(chunks)
  const rawHistoryTokens = normalizedChunks.reduce((sum, c) => sum + c.tokens, 0)
  const rawEstimatedTokens = systemTokens + toolsTokens + rawHistoryTokens + tailTokens

  // 以 Token 软水位为主触发自动压缩与窗口折叠；低 Token 时不强行永久压缩也不改写前缀
  let activeChunks: RenderedChunk[] = normalizedChunks
  let effectiveSuggestedRange: { startSeq: number; endSeq: number } | undefined
  if (rawEstimatedTokens >= softBudget) {
    const activeCutoffUserTurn = Math.max(0, totalUserTurns - ACTIVE_WINDOW_TURNS)
    const { folded, suggestedRange } = foldOverflowRunsInPlace(
      normalizedChunks,
      userTurnBySeq,
      totalUserTurns,
      activeCutoffUserTurn,
    )
    activeChunks = folded
    effectiveSuggestedRange =
      suggestedRange ?? findFallbackSoftRange(activeChunks, userTurnBySeq, totalUserTurns)
  }

  let historyTokens = activeChunks.reduce((sum, c) => sum + c.tokens, 0)
  const budgetForHistory = Math.max(
    0,
    hardBudget - systemTokens - toolsTokens - tailTokens - HARD_DROP_NOTICE_TOKENS_RESERVE,
  )

  let droppedHardCount = 0
  while (activeChunks.length > 0 && historyTokens > budgetForHistory) {
    const removed = activeChunks.shift()!
    historyTokens -= removed.tokens
    droppedHardCount += 1
    while (activeChunks.length > 0 && activeChunks[0]!.messages[0]?.role !== 'user') {
      const orphan = activeChunks.shift()!
      historyTokens -= orphan.tokens
      droppedHardCount += 1
    }
  }

  if (
    droppedHardCount > 0 &&
    systemTokens + toolsTokens + tailTokens + HARD_DROP_NOTICE_TOKENS_RESERVE <= hardBudget
  ) {
    activeChunks.unshift(makeChunk(0, 0, [
      { role: 'user', content: `[硬水位自动裁剪：已将 ${droppedHardCount} 段更早记录移出活跃窗口，需回溯请调用 search_history 或 read_history]` },
      { role: 'assistant', text: '明白，当前聚焦最新任务状态板。', toolCalls: [] },
    ], true))
  }

  // 在最后一个压缩段末尾标注缓存断点，供 Anthropic 协议放置 cache_control
  let lastCompressedChunkIdx = -1
  for (let i = activeChunks.length - 1; i >= 0; i -= 1) {
    if (activeChunks[i]!.isCompressed) {
      lastCompressedChunkIdx = i
      break
    }
  }
  const projectedHistory = activeChunks.flatMap((chunk, chunkIdx) => {
    if (chunkIdx !== lastCompressedChunkIdx || chunk.messages.length === 0) return chunk.messages
    const lastIdx = chunk.messages.length - 1
    const tail = chunk.messages[lastIdx]!
    const marked: LlmMessage =
      tail.role === 'user_tool_results' ? tail : { ...tail, cacheBreakpoint: true }
    return [...chunk.messages.slice(0, lastIdx), marked]
  })
  const finalMessages = coalesceAlternatingMessages([...projectedHistory, tailMessage])
  while (finalMessages.length > 1 && finalMessages[0]?.role !== 'user') {
    finalMessages.shift()
  }

  const estimatedTokens =
    systemTokens +
    toolsTokens +
    finalMessages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0)
  const shouldAutoCompress =
    rawEstimatedTokens >= softBudget && effectiveSuggestedRange !== undefined

  return {
    messages: finalMessages,
    stats: {
      estimatedTokens: Math.max(estimatedTokens, systemTokens + toolsTokens + tailTokens),
      softBudgetTokens: softBudget,
      hardBudgetTokens: hardBudget,
      compressedSpans: sortedSpans.length,
      prunedToolResults,
      archiveDigestCount: input.archiveDigestCount,
      memoryBytes: input.memoryBytes,
      ...(input.lastCompressedAt !== undefined ? { lastCompressedAt: input.lastCompressedAt } : {}),
    },
    shouldAutoCompress,
    ...(effectiveSuggestedRange !== undefined
      ? { suggestedCompressRange: effectiveSuggestedRange }
      : {}),
  }
}
