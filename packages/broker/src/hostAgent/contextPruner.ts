import type {
  HostAgentCompressionStats,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  DOCUMENT_TOKENS_ESTIMATE,
  IMAGE_TOKENS_ESTIMATE,
  applyTokenCalibration,
  clampSingleText,
  clampTextToTokenBudget,
  estimateLlmMessageTokens,
  estimateTokens,
  estimateToolsTokens,
  formatColdArchiveAnchor,
} from './contextBudget.js'
import {
  RECENT_FULL_COMPRESSED_SPANS,
  coalesceAdjacentCompressedChunks,
  compactColdSpanSummaryLine,
  summarizeAssistantToolHistory,
  type RenderedPrunerChunk,
} from './contextPrunerHelpers.js'
import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  type CompressionSpan,
} from './store.js'
import type { LlmDocumentBlock, LlmImageBlock, LlmMessage, LlmToolDefinition, WireAttachmentRef } from './types.js'
import { buildWireTurnSeqOwnership, ensureAlternatingMessagesImmutable, type MaterializedWireTurn } from './wireJournal.js'

export {
  DOCUMENT_TOKENS_ESTIMATE, IMAGE_TOKENS_ESTIMATE, MAX_ACTIVE_COMPRESSED_SPANS, MAX_ACTIVE_COMPRESSED_TOKENS,
  TARGET_ACTIVE_COMPRESSED_SPANS, TARGET_ACTIVE_COMPRESSED_TOKENS, computeContextBudgets,
  computeNextActiveSpanStartSeq, estimateCompressedSpanTokens, estimateLlmMessageTokens,
  estimateTokens, estimateToolsTokens, formatColdArchiveAnchor, type ActiveSpanWindowDecision,
} from './contextBudget.js'
export {
  RECENT_FULL_COMPRESSED_SPANS,
  summarizeDetailToolOutput,
} from './contextPrunerHelpers.js'
export { searchTranscriptHistory } from './historyRecall.js'
export { buildDeterministicSpanSummary, mergeCompressionSpan } from './spanSummarizer.js'

export const ACTIVE_WINDOW_TURNS = 8
export const MIN_AUTO_COMPRESS_ENTRIES = 6
export const MIN_AUTO_COMPRESS_TOKENS = 2_000
export const MIN_AUTO_COMPRESS_LARGE_TOKENS = 6_000
export const MIN_AUTO_COMPRESS_SINGLE_CHUNK_TOKENS = 12_000
export const SOFT_BUDGET_LOW_WATER_RATIO = 0.6
export const MIN_KEEP_TAIL_USER_TURNS = 2
export const MIN_KEEP_TAIL_ENTRIES = 4
export const MAX_UNCOMPRESSED_CHUNKS_IN_ACTIVE_WINDOW = 32
export const KEEP_TAIL_UNCOMPRESSED_CHUNKS_ON_OVERFLOW = 8
const MAX_SINGLE_MESSAGE_CHARS = 8_000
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
  liveTailDocuments?: readonly LlmDocumentBlock[]
  liveTailAttachmentRefs?: readonly WireAttachmentRef[]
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
  /** 可选：跳过仅用于发往 LLM 的内存临时折叠与硬水位裁剪，按真实持久态重算 estimatedTokens（用于 meta.json 统计）。 */
  skipEphemeralPrune?: boolean
  /** 可选：与 skipEphemeralPrune=true 联用，在保留真实持久态 estimatedTokens 的同时仍计算 suggestedCompressRange。 */
  keepSuggestedRangeWhenSkipEphemeral?: boolean
  /** 可选：基于上游 usage.lastInputTokens 的实测 EMA 估算校准系数（默认 1.0）。 */
  tokenCalibrationFactor?: number
  /** 可选：热窗 Append-Only 保护时抑制当轮自动压缩（仍计算 suggestedCompressRange 供 Shadow Pre-Summary 使用）。 */
  suppressAutoCompress?: boolean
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
  /** 建议压缩区间内未压缩分块的校准后 Token 净增量（供 TTL-Aware 高水位大批次门禁判定）。 */
  suggestedCompressTokens?: number
}

type RenderedChunk = RenderedPrunerChunk

function makeChunk(
  startSeq: number,
  endSeq: number,
  messages: LlmMessage[],
  isCompressed: boolean,
  isColdAnchor = false,
  entryCount = 1,
  isColdIndex = false,
): RenderedChunk {
  return {
    startSeq,
    endSeq,
    messages,
    isCompressed,
    ...(isColdAnchor ? { isColdAnchor: true } : {}),
    ...(isColdIndex ? { isColdIndex: true } : {}),
    entryCount: Math.max(1, entryCount),
    tokens: messages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0),
  }
}

function qualifiesForAutoCompress(
  target: readonly RenderedChunk[],
  enforceTokenFloor = true,
): boolean {
  if (target.length === 0) return false
  const entries = target.reduce((sum, c) => sum + c.entryCount, 0)
  const tokens = target.reduce((sum, c) => sum + c.tokens, 0)
  if (target.length >= 2 && tokens >= MIN_AUTO_COMPRESS_LARGE_TOKENS) return true
  if (target.length === 1 && tokens >= MIN_AUTO_COMPRESS_SINGLE_CHUNK_TOKENS) return true
  if (entries < MIN_AUTO_COMPRESS_ENTRIES) return false
  return !enforceTokenFloor || tokens >= MIN_AUTO_COMPRESS_TOKENS
}

/**
 * 基于锯齿式低水位滞回策略计算单次自动压缩区间（只计算建议区间，绝不在内存中临时改写当轮发送前缀）：
 * - 严格保护最近 2 轮用户对话（或 ≤2 用户轮时至少保留尾部 4 条 / 至少 1 段）；
 * - 越过软水位时一次性推进至低水位滞回目标（softBudget * 0.6），并覆盖活跃窗口外/事件溢出区间；
 * - 对齐用户轮次边界并校验最小批量门禁，杜绝 1–2 轮微碎片抖动与双重缓存击穿。
 */
function selectAutoCompressRange(params: {
  chunks: readonly RenderedChunk[]
  userTurnBySeq: ReadonlyMap<number, number>
  totalUserTurns: number
  rawEstimatedTokens: number
  softBudget: number
  hardBudget?: number
  wireImageLimitExceeded: boolean
}): { startSeq: number; endSeq: number } | undefined {
  const {
    chunks,
    userTurnBySeq,
    totalUserTurns,
    rawEstimatedTokens,
    softBudget,
    hardBudget,
    wireImageLimitExceeded,
  } = params
  const uncompressed = chunks.filter(c => !c.isCompressed)
  if (uncompressed.length === 0) return undefined

  const overflowCandidateCount =
    uncompressed.length > MAX_UNCOMPRESSED_CHUNKS_IN_ACTIVE_WINDOW
      ? Math.max(0, uncompressed.length - KEEP_TAIL_UNCOMPRESSED_CHUNKS_ON_OVERFLOW)
      : 0

  const computeCandidateCount = (keepTailTurns: number): number => {
    if (totalUserTurns > keepTailTurns) {
      const maxTurn = totalUserTurns - keepTailTurns
      let count = 0
      while (
        count < uncompressed.length &&
        (userTurnBySeq.get(uncompressed[count]!.endSeq) ?? totalUserTurns) <= maxTurn
      ) {
        count += 1
      }
      return Math.max(count, overflowCandidateCount)
    }
    let tailEntries = 0
    let cutIdx = uncompressed.length
    while (cutIdx > 0 && tailEntries < MIN_KEEP_TAIL_ENTRIES) {
      cutIdx -= 1
      tailEntries += uncompressed[cutIdx]!.entryCount
    }
    if (cutIdx > 0) return Math.max(cutIdx, overflowCandidateCount)
    if (uncompressed.length >= 2) return Math.max(uncompressed.length - 1, overflowCandidateCount)
    return overflowCandidateCount
  }

  let effectiveKeepTailTurns = MIN_KEEP_TAIL_USER_TURNS
  let maxCandidateCount = computeCandidateCount(effectiveKeepTailTurns)
  // 极端单轮超胖跨过硬水位且保留 2 轮无法回落至硬水位以下时，临时放宽尾部保留至 1 轮，避免次轮连续硬裁剪
  if (hardBudget !== undefined && rawEstimatedTokens >= hardBudget && totalUserTurns >= 2) {
    const sheddableWithTwo = uncompressed
      .slice(0, maxCandidateCount)
      .reduce((sum, c) => sum + c.tokens, 0)
    if (rawEstimatedTokens - sheddableWithTwo >= hardBudget) {
      effectiveKeepTailTurns = 1
      maxCandidateCount = Math.max(maxCandidateCount, computeCandidateCount(1))
    }
  }

  const candidates = uncompressed.slice(0, maxCandidateCount)
  if (candidates.length === 0) return undefined

  const enforceTokenFloor = overflowCandidateCount === 0
  const activeCutoffUserTurn = Math.max(0, totalUserTurns - ACTIVE_WINDOW_TURNS)
  const lowWaterTargetTokens = Math.floor(softBudget * SOFT_BUDGET_LOW_WATER_RATIO)
  const targetShedTokens =
    rawEstimatedTokens >= softBudget ? Math.max(0, rawEstimatedTokens - lowWaterTargetTokens) : 0

  let pickCount = 0
  let shedTokens = 0
  while (pickCount < candidates.length) {
    const c = candidates[pickCount]!
    const pastActiveWindow =
      activeCutoffUserTurn > 0 &&
      (userTurnBySeq.get(c.endSeq) ?? totalUserTurns) <= activeCutoffUserTurn
    const pastOverflow = pickCount < overflowCandidateCount
    const needMoreForLowWater = targetShedTokens > 0 && shedTokens < targetShedTokens
    const needMoreForMedia = wireImageLimitExceeded && pickCount === 0
    if (
      !pastActiveWindow &&
      !pastOverflow &&
      !needMoreForLowWater &&
      !needMoreForMedia &&
      qualifiesForAutoCompress(candidates.slice(0, pickCount), enforceTokenFloor)
    ) {
      break
    }
    shedTokens += c.tokens
    pickCount += 1
  }

  if (totalUserTurns > effectiveKeepTailTurns && pickCount > 0 && pickCount < candidates.length) {
    const lastPickedTurn = userTurnBySeq.get(candidates[pickCount - 1]!.endSeq) ?? 0
    if (lastPickedTurn > 0) {
      while (
        pickCount < candidates.length &&
        (userTurnBySeq.get(candidates[pickCount]!.endSeq) ?? 0) === lastPickedTurn
      ) {
        pickCount += 1
      }
    }
  }

  const selected = candidates.slice(0, pickCount)
  if (!qualifiesForAutoCompress(selected, enforceTokenFloor)) return undefined
  const startSeq = Math.min(...selected.map(c => c.startSeq))
  const endSeq = Math.max(...selected.map(c => c.endSeq))
  return { startSeq, endSeq }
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
  // 未启用锯齿式 activeSpanStartSeq 时，仅完整展开最近 RECENT_FULL_COMPRESSED_SPANS 段，更早历史段折叠为紧凑冷索引
  const coldIndexCutoffIdx =
    activeSpanStartSeq === 0 ? Math.max(0, activeSpans.length - RECENT_FULL_COMPRESSED_SPANS) : 0
  const pushSpanChunk = (idx: number, span: CompressionSpan): void => {
    if (emittedSpanIdx.has(idx)) return
    emittedSpanIdx.add(idx)
    if (idx < coldIndexCutoffIdx) {
      chunks.push(
        makeChunk(
          span.startSeq,
          span.endSeq,
          [
            { role: 'user', content: compactColdSpanSummaryLine(span) },
            { role: 'assistant', text: '已记录。', toolCalls: [] },
          ],
          true,
          false,
          1,
          true,
        ),
      )
      return
    }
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
      if (coldEndSeq > 0 && wt.endSeq <= coldEndSeq) return false
      if (input.maxHistorySeq !== undefined && wt.turnSeq > input.maxHistorySeq) return false
      if (input.excludeSeq !== undefined && wt.turnSeq === input.excludeSeq) return false
      if (input.excludeSeqs !== undefined && input.excludeSeqs.has(wt.turnSeq)) return false
      return wt.messages.length > 0
    })
    .sort((a, b) => a.turnSeq - b.turnSeq)
  const uncoveredSeqs: number[] = []
  let spanPreCursor = 0
  for (const entry of filteredTranscript) {
    while (spanPreCursor < activeSpans.length && activeSpans[spanPreCursor]!.endSeq < entry.seq) {
      spanPreCursor += 1
    }
    const sp = activeSpans[spanPreCursor]
    if (sp !== undefined && entry.seq >= sp.startSeq && entry.seq <= sp.endSeq) continue
    uncoveredSeqs.push(entry.seq)
  }
  const { ownerBySeq, ownedCountByTurnSeq } = buildWireTurnSeqOwnership(
    uncoveredSeqs,
    activeWireTurns,
  )
  const emittedWireTurns = new Set<number>()

  for (const entry of filteredTranscript) {
    while (spanCursor < activeSpans.length && activeSpans[spanCursor]!.endSeq < entry.seq) spanCursor += 1
    const candidateSpan = activeSpans[spanCursor]
    if (candidateSpan !== undefined && entry.seq >= candidateSpan.startSeq && entry.seq <= candidateSpan.endSeq) {
      pushSpanChunk(spanCursor, candidateSpan)
      continue
    }

    const candidateWire = ownerBySeq.get(entry.seq)
    if (candidateWire !== undefined) {
      if (!emittedWireTurns.has(candidateWire.turnSeq)) {
        emittedWireTurns.add(candidateWire.turnSeq)
        prunedToolResults += candidateWire.prunedToolResults ?? 0
        const spanCount = Math.max(1, ownedCountByTurnSeq.get(candidateWire.turnSeq) ?? 1)
        chunks.push(makeChunk(candidateWire.turnSeq, candidateWire.endSeq, candidateWire.messages, false, false, spanCount))
      }
      continue
    }

    if (entry.kind === 'user') {
      const imgCount = entry.attachments?.filter(a => a.kind === 'image').length ?? 0
      const fileCount = entry.attachments?.filter(a => a.kind === 'attachment').length ?? 0
      const mediaNotes: string[] = []
      if (imgCount > 0) mediaNotes.push(`${imgCount} 张图片`)
      if (fileCount > 0) mediaNotes.push(`${fileCount} 个文件附件`)
      const imgPrefix = mediaNotes.length > 0 ? `[用户附带 ${mediaNotes.join('、')}]\n` : ''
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
      const { text, prunedCount } = summarizeAssistantToolHistory(
        entry,
        clampSingleText,
        MAX_SINGLE_MESSAGE_CHARS,
      )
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

  const calFactor = input.tokenCalibrationFactor
  const scaleTokens = (raw: number): number => applyTokenCalibration(raw, calFactor)
  const systemTokens = scaleTokens(estimateTokens(input.systemPrefix))
  const toolsTokens = scaleTokens(estimateToolsTokens(input.tools))
  const tailImageTokens =
    (input.liveTailImages?.length ?? 0) * IMAGE_TOKENS_ESTIMATE +
    (input.liveTailDocuments?.length ?? 0) * DOCUMENT_TOKENS_ESTIMATE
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
    ...(input.liveTailDocuments !== undefined && input.liveTailDocuments.length > 0
      ? { documents: input.liveTailDocuments }
      : {}),
    ...(input.liveTailAttachmentRefs !== undefined && input.liveTailAttachmentRefs.length > 0
      ? { wireAttachmentRefs: input.liveTailAttachmentRefs }
      : {}),
  }
  const tailTokens = scaleTokens(estimateLlmMessageTokens(tailMessage))

  const normalizedChunks = coalesceAdjacentCompressedChunks(
    chunks,
    makeChunk,
    MAX_SINGLE_MESSAGE_CHARS,
  ).map(chunk =>
    calFactor !== undefined ? { ...chunk, tokens: scaleTokens(chunk.tokens) } : chunk,
  )
  const rawHistoryTokens = normalizedChunks.reduce((sum, c) => sum + c.tokens, 0)
  const rawEstimatedTokens = systemTokens + toolsTokens + rawHistoryTokens + tailTokens

  // 越过软水位（或活跃窗口图片超限）时仅计算滞回批量压缩区间，当轮保持原始 normalizedChunks 以保住热缓存（绝不做内存临时折叠）
  const activeChunks: RenderedChunk[] = [...normalizedChunks]
  let effectiveSuggestedRange: { startSeq: number; endSeq: number } | undefined
  let suggestedCompressTokens: number | undefined
  const computeSuggestedRange =
    input.skipEphemeralPrune !== true || input.keepSuggestedRangeWhenSkipEphemeral === true
  if (
    computeSuggestedRange &&
    (rawEstimatedTokens >= softBudget || input.wireImageLimitExceeded === true)
  ) {
    effectiveSuggestedRange = selectAutoCompressRange({
      chunks: normalizedChunks,
      userTurnBySeq,
      totalUserTurns,
      rawEstimatedTokens,
      softBudget,
      hardBudget,
      wireImageLimitExceeded: input.wireImageLimitExceeded === true,
    })
    if (effectiveSuggestedRange !== undefined) {
      const range = effectiveSuggestedRange
      suggestedCompressTokens = normalizedChunks
        .filter(c => !c.isCompressed && c.startSeq >= range.startSeq && c.endSeq <= range.endSeq)
        .reduce((sum, c) => sum + c.tokens, 0)
    }
  }

  if (input.skipEphemeralPrune !== true) {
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
    scaleTokens(finalMessages.reduce((sum, m) => sum + estimateLlmMessageTokens(m), 0))
  const shouldAutoCompress =
    input.suppressAutoCompress !== true &&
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
    ...(suggestedCompressTokens !== undefined ? { suggestedCompressTokens } : {}),
  }
}
