import type {
  HostAgentCompressionStats,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  IMAGE_TOKENS_ESTIMATE,
  clampSingleText,
  clampTextToTokenBudget,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
  formatColdArchiveAnchor,
} from './contextBudget.js'
import { extractKeyToolArgs } from './historyRecall.js'
import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  type CompressionSpan,
} from './store.js'
import type { LlmImageBlock, LlmMessage, LlmToolDefinition } from './types.js'
import { ensureAlternatingMessagesImmutable, type MaterializedWireTurn } from './wireJournal.js'

export {
  IMAGE_TOKENS_ESTIMATE, MAX_ACTIVE_COMPRESSED_SPANS, MAX_ACTIVE_COMPRESSED_TOKENS,
  TARGET_ACTIVE_COMPRESSED_SPANS, TARGET_ACTIVE_COMPRESSED_TOKENS, computeContextBudgets,
  computeNextActiveSpanStartSeq, estimateCompressedSpanTokens, estimateLlmMessageTokens,
  estimateTokens, estimateToolsTokens, formatColdArchiveAnchor, type ActiveSpanWindowDecision,
} from './contextBudget.js'
export { searchTranscriptHistory } from './historyRecall.js'
export { buildDeterministicSpanSummary, mergeCompressionSpan } from './spanSummarizer.js'

const SNAPSHOT_TOOL_NAMES = new Set([
  'get_state_snapshot', 'list_devices', 'list_projects', 'list_tasks',
  'list_pending_decisions', 'list_crons', 'list_missions', 'list_flows', 'list_bots',
])

const DETAIL_TOOL_NAMES = new Set([
  'get_task_detail', 'get_flow', 'list_flow_runs', 'memory_list',
  'memory_read', 'get_mission', 'search_history', 'read_history',
])

export const ACTIVE_WINDOW_TURNS = 8
export const MIN_AUTO_COMPRESS_ENTRIES = 6
export const MIN_AUTO_COMPRESS_TOKENS = 2_000
export const MIN_AUTO_COMPRESS_LARGE_TOKENS = 6_000
export const MAX_UNCOMPRESSED_CHUNKS_IN_ACTIVE_WINDOW = 32
export const KEEP_TAIL_UNCOMPRESSED_CHUNKS_ON_OVERFLOW = 8
const MAX_SINGLE_MESSAGE_CHARS = 8_000
const MAX_COMPRESSED_INDEX_BATCH = 12
const MAX_HISTORY_EVENT_CHARS = 320
const HARD_DROP_NOTICE_TOKENS_RESERVE = 80

export interface PruneContextInput {
  systemPrefix: string
  transcript: readonly HostAgentTranscriptEntry[]
  compressions: readonly CompressionSpan[]
  /** 可选：活跃压缩摘要窗口起始 seq，仅加载 startSeq >= activeSpanStartSeq 的摘要，更早区间折叠为头部固定冷归档锚点。 */
  activeSpanStartSeq?: number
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
  /** 可选：活跃窗口内按字节级原样重放的 Wire Journal 记录（绕过次轮折叠与 [seq:N] 改写）。 */
  wireTurns?: readonly MaterializedWireTurn[]
  /** 可选：活跃窗口图片数超出上限（>4）时触发受控软压缩以推进 epoch。 */
  wireImageLimitExceeded?: boolean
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

interface RenderedChunk {
  startSeq: number
  endSeq: number
  messages: LlmMessage[]
  isCompressed: boolean
  isColdAnchor?: boolean
  entryCount: number
  tokens: number
}

function makeChunk(
  startSeq: number,
  endSeq: number,
  messages: LlmMessage[],
  isCompressed: boolean,
  isColdAnchor = false,
  entryCount = 1,
): RenderedChunk {
  return {
    startSeq,
    endSeq,
    messages,
    isCompressed,
    ...(isColdAnchor ? { isColdAnchor: true } : {}),
    entryCount: Math.max(1, entryCount),
    tokens: messages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0),
  }
}

/**
 * 稳定化历史工具投影（跨轮次字节恒定以提升 Prompt Cache 命中率），
 * 同时保留关键业务入参（chatId / title / deviceId 等）。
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

function buildFoldedRunChunk(run: readonly RenderedChunk[]): RenderedChunk {
  const startSeq = run[0]!.startSeq
  const endSeq = run[run.length - 1]!.endSeq
  const digestLines = run
    .slice(-6)
    .map(chunk => {
      const first = chunk.messages[0]
      const raw =
        first?.role === 'user' ? first.content : first?.role === 'assistant' ? first.text : ''
      return raw.replace(/[\r\n]+/g, ' ').slice(0, 90)
    })
    .filter(s => s.length > 0)
  return makeChunk(
    startSeq,
    endSeq,
    [
      {
        role: 'user',
        content: `[早期对话确定性摘要 seq:${startSeq}-${endSeq}，共 ${run.length} 条] ${digestLines.join(' | ')}`,
      },
      {
        role: 'assistant',
        text: '已记录。',
        toolCalls: [],
      },
    ],
    true,
  )
}

/**
 * 原地折叠连续的超出活跃窗口未压缩块，严格保持时间顺序单调递增（绝不倒挂）。
 * 同时兜底高频后台 event Turn：当未压缩区超过条目阈值（32 条）时，即使全属同一 userTurn，
 * 也保留尾部 8 条，将更早批次原地折叠并生成 suggestedCompressRange。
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

  const flushRun = (enforceTokenFloor: boolean): void => {
    if (run.length === 0) return
    // 最小批量门禁：按覆盖原始条数或高 Token 体积准入，兼顾 wireTurn 单 chunk 与防微碎片
    if (!qualifiesForAutoCompress(run, enforceTokenFloor)) {
      folded.push(...run)
      run = []
      return
    }
    const startSeq = run[0]!.startSeq
    const endSeq = run[run.length - 1]!.endSeq
    if (suggestedRange === undefined) {
      suggestedRange = { startSeq, endSeq }
    }
    folded.push(buildFoldedRunChunk(run))
    run = []
  }

  for (const chunk of chunks) {
    const chunkTurn = userTurnBySeq.get(chunk.endSeq) ?? totalUserTurns
    if (!chunk.isCompressed && chunkTurn <= activeCutoffUserTurn) {
      run.push(chunk)
    } else {
      flushRun(true)
      folded.push(chunk)
    }
  }
  flushRun(true)

  // 高频后台 event Turn 折叠护栏：未压缩区超过 32 条时，保留尾部 8 条，折叠更早批次
  const uncompressedIndices: number[] = []
  for (let i = 0; i < folded.length; i += 1) {
    if (!folded[i]!.isCompressed) uncompressedIndices.push(i)
  }
  if (uncompressedIndices.length <= MAX_UNCOMPRESSED_CHUNKS_IN_ACTIVE_WINDOW) {
    return { folded, ...(suggestedRange !== undefined ? { suggestedRange } : {}) }
  }

  const keepFromIdx =
    uncompressedIndices[uncompressedIndices.length - KEEP_TAIL_UNCOMPRESSED_CHUNKS_ON_OVERFLOW]!
  const guarded: RenderedChunk[] = []
  let overflowRun: RenderedChunk[] = []
  const flushOverflowRun = (): void => {
    if (overflowRun.length === 0) return
    if (!qualifiesForAutoCompress(overflowRun, false)) {
      guarded.push(...overflowRun)
      overflowRun = []
      return
    }
    const startSeq = overflowRun[0]!.startSeq
    const endSeq = overflowRun[overflowRun.length - 1]!.endSeq
    if (suggestedRange === undefined) {
      suggestedRange = { startSeq, endSeq }
    }
    guarded.push(buildFoldedRunChunk(overflowRun))
    overflowRun = []
  }
  for (let i = 0; i < folded.length; i += 1) {
    const chunk = folded[i]!
    if (!chunk.isCompressed && i < keepFromIdx) {
      overflowRun.push(chunk)
    } else {
      flushOverflowRun()
      guarded.push(chunk)
    }
  }
  flushOverflowRun()

  return { folded: guarded, ...(suggestedRange !== undefined ? { suggestedRange } : {}) }
}

function qualifiesForAutoCompress(
  target: readonly RenderedChunk[],
  enforceTokenFloor = true,
): boolean {
  if (target.length === 0) return false
  const entries = target.reduce((sum, c) => sum + c.entryCount, 0)
  const tokens = target.reduce((sum, c) => sum + c.tokens, 0)
  if (tokens >= MIN_AUTO_COMPRESS_LARGE_TOKENS) return true
  if (entries < MIN_AUTO_COMPRESS_ENTRIES) return false
  return !enforceTokenFloor || tokens >= MIN_AUTO_COMPRESS_TOKENS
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
  let tailEntries = 0
  let cutIdx = uncompressed.length
  while (cutIdx > 0 && tailEntries < 4) {
    cutIdx -= 1
    tailEntries += uncompressed[cutIdx]!.entryCount
  }
  if (cutIdx > 0) {
    const target = uncompressed.slice(0, cutIdx)
    if (qualifiesForAutoCompress(target)) {
      return { startSeq: target[0]!.startSeq, endSeq: target[target.length - 1]!.endSeq }
    }
  } else if (uncompressed.length >= 2) {
    const head = uncompressed.slice(0, -1)
    if (head.reduce((sum, c) => sum + c.tokens, 0) >= MIN_AUTO_COMPRESS_LARGE_TOKENS) {
      return { startSeq: head[0]!.startSeq, endSeq: head[head.length - 1]!.endSeq }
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
        { role: 'user', content: `[历史阶段索引 seq:${s}-${e}，共 ${batch.length} 段]\n${lines.join('\n')}` },
        { role: 'assistant', text: '已记录。', toolCalls: [] },
      ], true))
    }
    run = []
  }
  for (const chunk of chunks) {
    if (chunk.isColdAnchor) {
      flush()
      out.push(chunk)
    } else if (chunk.isCompressed) {
      run.push(chunk)
    } else {
      flush()
      out.push(chunk)
    }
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
  const activeSpanStartSeq = Math.max(0, Math.floor(input.activeSpanStartSeq ?? 0))
  const coldSpans =
    activeSpanStartSeq > 0 ? sortedSpans.filter(s => s.startSeq < activeSpanStartSeq) : []
  const activeSpans =
    activeSpanStartSeq > 0 ? sortedSpans.filter(s => s.startSeq >= activeSpanStartSeq) : sortedSpans
  const coldEndSeq = coldSpans.length > 0 ? coldSpans[coldSpans.length - 1]!.endSeq : 0

  const filteredTranscript = input.transcript.filter(item => {
    if (coldEndSeq > 0 && item.seq <= coldEndSeq) return false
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
  if (coldSpans.length > 0) {
    const coldStartSeq = coldSpans[0]!.startSeq
    chunks.push(
      makeChunk(
        coldStartSeq,
        coldEndSeq,
        [
          { role: 'user', content: formatColdArchiveAnchor(coldStartSeq, coldEndSeq) },
          { role: 'assistant', text: '已记录。', toolCalls: [] },
        ],
        true,
        true,
      ),
    )
  }
  const emittedSpanIdx = new Set<number>()
  let spanCursor = 0
  const pushSpanChunk = (idx: number, span: CompressionSpan): void => {
    if (emittedSpanIdx.has(idx)) return
    emittedSpanIdx.add(idx)
    chunks.push(makeChunk(span.startSeq, span.endSeq, [
      { role: 'user', content: `[历史阶段折叠 seq:${span.startSeq}-${span.endSeq}] ${span.summary}` },
      { role: 'assistant', text: '已记录。', toolCalls: [] },
    ], true))
  }

  // 支持调用方通过 readTranscriptSinceSeq 跳过已被连续压缩段覆盖的早期原始行
  const firstTranscriptSeq = filteredTranscript[0]?.seq
  while (spanCursor < activeSpans.length && (firstTranscriptSeq === undefined || activeSpans[spanCursor]!.endSeq < firstTranscriptSeq)) {
    const span = activeSpans[spanCursor]!
    if (input.maxHistorySeq === undefined || span.endSeq <= input.maxHistorySeq) pushSpanChunk(spanCursor, span)
    spanCursor += 1
  }

  const activeWireTurns = [...(input.wireTurns ?? [])]
    .filter(wt => {
      if (coldEndSeq > 0 && wt.turnSeq <= coldEndSeq) return false
      if (input.maxHistorySeq !== undefined && wt.turnSeq > input.maxHistorySeq) return false
      if (input.excludeSeq !== undefined && wt.turnSeq === input.excludeSeq) return false
      if (input.excludeSeqs !== undefined && input.excludeSeqs.has(wt.turnSeq)) return false
      return wt.messages.length > 0
    })
    .sort((a, b) => a.turnSeq - b.turnSeq)
  const emittedWireTurns = new Set<number>()
  let wireCursor = 0

  for (const entry of filteredTranscript) {
    while (spanCursor < activeSpans.length && activeSpans[spanCursor]!.endSeq < entry.seq) spanCursor += 1
    const candidateSpan = activeSpans[spanCursor]
    if (candidateSpan !== undefined && entry.seq >= candidateSpan.startSeq && entry.seq <= candidateSpan.endSeq) {
      pushSpanChunk(spanCursor, candidateSpan)
      continue
    }

    while (wireCursor < activeWireTurns.length && activeWireTurns[wireCursor]!.endSeq < entry.seq) {
      wireCursor += 1
    }
    const candidateWire = activeWireTurns[wireCursor]
    if (
      candidateWire !== undefined &&
      entry.seq >= candidateWire.turnSeq &&
      entry.seq <= candidateWire.endSeq
    ) {
      if (!emittedWireTurns.has(candidateWire.turnSeq)) {
        emittedWireTurns.add(candidateWire.turnSeq)
        const covered = filteredTranscript.reduce(
          (n, it) => n + (it.seq >= candidateWire.turnSeq && it.seq <= candidateWire.endSeq ? 1 : 0),
          0,
        )
        const spanCount = Math.max(1, covered, candidateWire.endSeq - candidateWire.turnSeq + 1)
        chunks.push(makeChunk(candidateWire.turnSeq, candidateWire.endSeq, candidateWire.messages, false, false, spanCount))
      }
      continue
    }

    if (entry.kind === 'user') {
      const imgCount = entry.attachments?.filter(a => a.kind === 'image').length ?? 0
      const imgPrefix = imgCount > 0 ? `[用户附带 ${imgCount} 张图片]\n` : ''
      const replyPrefix =
        entry.replyTo !== undefined
          ? `[${entry.replyTo.replyToSeq !== undefined ? `回复 #${entry.replyTo.replyToSeq}` : '引用任务'}${entry.replyTo.taskRef ? ` · Task:${entry.replyTo.taskRef.chatId}(${entry.replyTo.taskRef.title})` : ''}] `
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

  // 以 Token 软水位（或活跃窗口图片超限）为主触发自动压缩与窗口折叠；低水位保持前缀 append-only 稳定
  let activeChunks: RenderedChunk[] = normalizedChunks
  let effectiveSuggestedRange: { startSeq: number; endSeq: number } | undefined
  if (rawEstimatedTokens >= softBudget || input.wireImageLimitExceeded === true) {
    const activeCutoffUserTurn = Math.max(0, totalUserTurns - ACTIVE_WINDOW_TURNS)
    const { folded, suggestedRange } = foldOverflowRunsInPlace(
      normalizedChunks,
      userTurnBySeq,
      totalUserTurns,
      activeCutoffUserTurn,
    )
    activeChunks = rawEstimatedTokens >= softBudget ? folded : normalizedChunks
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
      { role: 'user', content: `[硬水位自动裁剪：已移出 ${droppedHardCount} 段更早记录]` },
      { role: 'assistant', text: '已记录。', toolCalls: [] },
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
  const finalMessages = ensureAlternatingMessagesImmutable([...projectedHistory, tailMessage])
  while (finalMessages.length > 1 && finalMessages[0]?.role !== 'user') {
    finalMessages.shift()
  }

  const estimatedTokens =
    systemTokens +
    toolsTokens +
    finalMessages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0)
  const shouldAutoCompress =
    (rawEstimatedTokens >= softBudget || input.wireImageLimitExceeded === true) &&
    effectiveSuggestedRange !== undefined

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
