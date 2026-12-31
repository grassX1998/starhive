import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

import type {
  ChatAttachment,
  ChatImageMimeType,
  HostAgentReplyContext,
  HostAgentStateBoard,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'

import type { SupportedHostLlmProtocol } from '../agentConfig/hostLlmRoute.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import { atomicWriteFileSync } from '../shared/atomicFs.js'
import { HOST_ANTHROPIC_PDF_MAX_BYTES } from './attachments.js'
import { DOCUMENT_TOKENS_ESTIMATE, IMAGE_TOKENS_ESTIMATE, estimateTokens } from './contextBudget.js'
import type { CompactLiveBoardSnapshot } from './stateDelta.js'
import { durableAppendJsonLine, safeSliceChars, type CompressionSpan } from './storeHelpers.js'
import type {
  LlmDocumentBlock,
  LlmImageBlock,
  LlmMessage,
  LlmToolCall,
  LlmToolResultBlock,
  WireAttachmentRef,
} from './types.js'

/** 活跃窗口内允许原样重放的最大多模态媒体块数（图片 + PDF）；超限时提示推进锯齿压缩，避免上下文膨胀。 */
export const MAX_ACTIVE_WIRE_IMAGES = 4

export interface WireImageRef {
  path: string
  mimeType: ChatImageMimeType
}

/** 落盘的 Wire 消息：与 LlmMessage 一一对应，优先以磁盘路径引用附件避免 jsonl 膨胀。 */
export type StoredWireMessage =
  | {
      role: 'user'
      content: string
      attachmentRefs?: WireAttachmentRef[]
      imageRefs?: WireImageRef[]
      inlineImages?: LlmImageBlock[]
      cacheBreakpoint?: boolean
    }
  | {
      role: 'user_tool_results'
      results: LlmToolResultBlock[]
    }
  | {
      role: 'assistant'
      text: string
      toolCalls: LlmToolCall[]
      cacheBreakpoint?: boolean
    }

export interface HostWireTurnRecord {
  /** 本轮触发消息的 seq（user 或 system_event）。 */
  turnSeq: number
  /** 本轮落盘的最大 seq（assistantEntry.seq，或异常无回复时为 errEntry.seq / turnSeq）。 */
  endSeq: number
  /** 本轮真正消费的精确 transcript seq 集合（turnSeq、Steer 分段/插话 seq、最终 assistant/error seq）。 */
  coveredSeqs?: number[]
  /** 本轮写入前确定性剪枝（Ingestion-time DCP）命中的工具结果/大入参裁剪次数。 */
  prunedToolResults?: number
  /** 单调 Wire Epoch（清空/压缩推进时可区分世代）。 */
  epoch: number
  at: string
  /** 本轮是否向模型输出了紧凑状态基线（用于判断活跃窗口是否仍保留基线锚点）。 */
  isBaseline: boolean
  /** 本轮发往上游 LLM 的精确消息序列（从首条 tail user 起，含全部 tool_use/tool_result/steer/assistant）。 */
  messages: StoredWireMessage[]
  /** 本轮发送时的紧凑动态状态快照，供同 Epoch 下一轮计算增量 Delta。 */
  boardSnapshot: CompactLiveBoardSnapshot
}

export interface MaterializedWireTurn {
  turnSeq: number
  endSeq: number
  coveredSeqs?: number[]
  prunedToolResults?: number
  epoch: number
  isBaseline: boolean
  messages: LlmMessage[]
  boardSnapshot: CompactLiveBoardSnapshot
}

/** 归一化精确覆盖序号列表（去重、升序、过滤非法值）。 */
export function normalizeCoveredSeqs(seqs: readonly number[] | undefined): number[] | undefined {
  if (seqs === undefined || seqs.length === 0) return undefined
  const unique = new Set<number>()
  for (const seq of seqs) {
    if (typeof seq === 'number' && Number.isInteger(seq) && seq > 0) unique.add(seq)
  }
  if (unique.size === 0) return undefined
  return [...unique].sort((a, b) => a - b)
}

/**
 * 为有序 transcript 序号建立「每个 seq 至多归属一个 wireTurn」的精确归属表：
 * - 优先按 `coveredSeqs` 精确匹配，确保并发穿插的独立 system_event 绝不被 [turnSeq..endSeq] 吞噬；
 * - 仅对无 `coveredSeqs` 的 3 天滚动过渡旧记录按 [turnSeq..endSeq] 向后兼容兜底；
 * - 同一 seq 绝不重复归属两个重叠 wireTurn，杜绝 entryCount 虚高。
 */
export function buildWireTurnSeqOwnership<
  T extends Pick<HostWireTurnRecord, 'turnSeq' | 'endSeq' | 'coveredSeqs'>,
>(
  seqs: readonly number[],
  sortedWireTurns: readonly T[],
): {
  ownerBySeq: Map<number, T>
  ownedCountByTurnSeq: Map<number, number>
} {
  const ownerBySeq = new Map<number, T>()
  const ownedCountByTurnSeq = new Map<number, number>()
  if (seqs.length === 0 || sortedWireTurns.length === 0) {
    return { ownerBySeq, ownedCountByTurnSeq }
  }

  const explicitBySeq = new Map<number, T>()
  const legacyTurns: T[] = []
  for (const wt of sortedWireTurns) {
    if (wt.coveredSeqs !== undefined && wt.coveredSeqs.length > 0) {
      for (const seq of wt.coveredSeqs) {
        if (!explicitBySeq.has(seq)) explicitBySeq.set(seq, wt)
      }
    } else {
      legacyTurns.push(wt)
    }
  }

  for (const seq of seqs) {
    let owner = explicitBySeq.get(seq)
    if (owner === undefined && legacyTurns.length > 0) {
      for (const wt of legacyTurns) {
        if (wt.turnSeq > seq) break
        if (seq >= wt.turnSeq && seq <= wt.endSeq) {
          owner = wt
          break
        }
      }
    }
    if (owner !== undefined) {
      ownerBySeq.set(seq, owner)
      ownedCountByTurnSeq.set(owner.turnSeq, (ownedCountByTurnSeq.get(owner.turnSeq) ?? 0) + 1)
    }
  }
  return { ownerBySeq, ownedCountByTurnSeq }
}

/** 同步估算单条落盘 Wire Turn 记录的真实上下文 Token 占用（与 estimateLlmMessageTokens 口径一致，零文件 I/O）。 */
export function estimateStoredWireTurnTokens(record: HostWireTurnRecord): number {
  let total = 0
  for (const msg of record.messages) {
    if (msg.role === 'user') {
      let mediaTokens = 0
      if (msg.attachmentRefs !== undefined && msg.attachmentRefs.length > 0) {
        for (const ref of msg.attachmentRefs) {
          if (ref.kind === 'image') mediaTokens += IMAGE_TOKENS_ESTIMATE
          else if (ref.mimeType === 'application/pdf') mediaTokens += DOCUMENT_TOKENS_ESTIMATE
        }
      } else {
        const imgCount = (msg.imageRefs?.length ?? 0) + (msg.inlineImages?.length ?? 0)
        mediaTokens = imgCount * IMAGE_TOKENS_ESTIMATE
      }
      total += estimateTokens(msg.content) + mediaTokens
    } else if (msg.role === 'user_tool_results') {
      for (const item of msg.results) {
        total += estimateTokens(item.content) + 12
      }
    } else {
      total += estimateTokens(msg.text)
      for (const call of msg.toolCalls) {
        total += estimateTokens(call.rawInputJson) + 16
      }
    }
  }
  return total
}

function isStoredWireMessage(value: unknown): value is StoredWireMessage {
  if (value === null || typeof value !== 'object') return false
  const role = (value as { role?: unknown }).role
  if (role === 'user') return typeof (value as { content?: unknown }).content === 'string'
  if (role === 'assistant') {
    return (
      typeof (value as { text?: unknown }).text === 'string' &&
      Array.isArray((value as { toolCalls?: unknown }).toolCalls)
    )
  }
  if (role === 'user_tool_results') {
    return Array.isArray((value as { results?: unknown }).results)
  }
  return false
}

function parseWireTurnRecord(value: unknown): HostWireTurnRecord | null {
  if (value === null || typeof value !== 'object') return null
  const r = value as Record<string, unknown>
  if (
    typeof r.turnSeq !== 'number' ||
    !Number.isInteger(r.turnSeq) ||
    r.turnSeq <= 0 ||
    typeof r.endSeq !== 'number' ||
    !Number.isInteger(r.endSeq) ||
    r.endSeq < r.turnSeq ||
    typeof r.epoch !== 'number' ||
    !Number.isInteger(r.epoch) ||
    r.epoch < 0 ||
    typeof r.at !== 'string' ||
    typeof r.isBaseline !== 'boolean' ||
    !Array.isArray(r.messages) ||
    r.messages.length === 0 ||
    r.boardSnapshot === null ||
    typeof r.boardSnapshot !== 'object'
  ) {
    return null
  }
  const validMessages: StoredWireMessage[] = []
  for (const m of r.messages) {
    if (!isStoredWireMessage(m)) return null
    validMessages.push(m)
  }
  const coveredSeqs = Array.isArray(r.coveredSeqs)
    ? normalizeCoveredSeqs(r.coveredSeqs.filter((s): s is number => typeof s === 'number'))
    : undefined
  const prunedToolResults =
    typeof r.prunedToolResults === 'number' &&
    Number.isInteger(r.prunedToolResults) &&
    r.prunedToolResults > 0
      ? r.prunedToolResults
      : undefined
  return {
    turnSeq: r.turnSeq,
    endSeq: r.endSeq,
    ...(coveredSeqs !== undefined ? { coveredSeqs } : {}),
    ...(prunedToolResults !== undefined ? { prunedToolResults } : {}),
    epoch: r.epoch,
    at: r.at,
    isBaseline: r.isBaseline,
    messages: validMessages,
    boardSnapshot: r.boardSnapshot as CompactLiveBoardSnapshot,
  }
}

export function readWireJournalFromFile(filePath: string): HostWireTurnRecord[] {
  if (!existsSync(filePath)) return []
  let raw: string
  try {
    raw = readFileSync(filePath, 'utf8')
  } catch {
    return []
  }
  const byTurnSeq = new Map<number, HostWireTurnRecord>()
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = parseWireTurnRecord(JSON.parse(trimmed))
      if (parsed !== null) byTurnSeq.set(parsed.turnSeq, parsed)
    } catch {
      // 忽略损坏单行
    }
  }
  return [...byTurnSeq.values()].sort((a, b) => a.turnSeq - b.turnSeq)
}

export function appendWireTurnToFile(filePath: string, record: HostWireTurnRecord): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  durableAppendJsonLine(filePath, JSON.stringify(record))
}

export function writeWireJournalToFile(
  filePath: string,
  records: readonly HostWireTurnRecord[],
): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const content = records.length > 0 ? `${records.map(r => JSON.stringify(r)).join('\n')}\n` : ''
  atomicWriteFileSync(filePath, content)
}

function isSeqRangeFullyCoveredBySpans(
  startSeq: number,
  endSeq: number,
  sortedSpans: readonly CompressionSpan[],
): boolean {
  let cursor = startSeq
  for (const s of sortedSpans) {
    if (s.endSeq < cursor) continue
    if (s.startSeq > cursor) return false
    cursor = Math.max(cursor, s.endSeq + 1)
    if (cursor > endSeq) return true
  }
  return cursor > endSeq
}

/** 按压缩段与冷归档锚点精准裁剪已完全覆盖轮次的 Wire 记录，保留活跃窗口及并发重叠未压缩轮次。 */
export function pruneWireJournalForCompressionsInFile(
  filePath: string,
  spans: readonly CompressionSpan[],
  activeSpanStartSeq = 0,
): { removed: number; remaining: number } {
  const existing = readWireJournalFromFile(filePath)
  if (existing.length === 0) return { removed: 0, remaining: 0 }
  const sortedSpans = [...spans].sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const coldEndSeq =
    activeSpanStartSeq > 0
      ? sortedSpans
          .filter(s => s.startSeq < activeSpanStartSeq)
          .reduce((m, s) => Math.max(m, s.endSeq), 0)
      : 0
  const kept = existing.filter(rec => {
    if (coldEndSeq > 0 && rec.endSeq <= coldEndSeq) return false
    if (rec.coveredSeqs !== undefined && rec.coveredSeqs.length > 0) {
      return !rec.coveredSeqs.every(seq => isSeqRangeFullyCoveredBySpans(seq, seq, sortedSpans))
    }
    return !isSeqRangeFullyCoveredBySpans(rec.turnSeq, rec.endSeq, sortedSpans)
  })
  const removed = existing.length - kept.length
  if (removed > 0) writeWireJournalToFile(filePath, kept)
  return { removed, remaining: kept.length }
}

/** 从附件列表提取与已加载图片块对应的磁盘引用（供 Wire Journal 轻量化持久化）。 */
export function extractReadableImageRefs(
  attachments: readonly ChatAttachment[] | undefined,
  loadedBlocksCount: number,
): WireImageRef[] {
  if (attachments === undefined || attachments.length === 0 || loadedBlocksCount <= 0) return []
  const refs: WireImageRef[] = []
  for (const item of attachments) {
    if (item.kind !== 'image') continue
    if (!existsSync(item.path)) continue
    refs.push({ path: item.path, mimeType: item.mimeType ?? 'image/png' })
  }
  return refs.length === loadedBlocksCount ? refs : []
}

/** 将本轮实际发往 LLM 的 LlmMessage[] 转为可落盘的 StoredWireMessage[]（首条与 steer 附件均轻量化落盘）。 */
export function toStoredWireMessages(
  messages: readonly LlmMessage[],
  tailRefs?: readonly (WireAttachmentRef | WireImageRef)[],
): StoredWireMessage[] {
  return messages.map((msg, idx) => {
    if (msg.role === 'user') {
      if (msg.wireAttachmentRefs !== undefined && msg.wireAttachmentRefs.length > 0) {
        return {
          role: 'user',
          content: msg.content,
          attachmentRefs: msg.wireAttachmentRefs.map(ref => ({ ...ref })),
          ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
        }
      }
      const hasImages = msg.images !== undefined && msg.images.length > 0
      const hasDocs = msg.documents !== undefined && msg.documents.length > 0
      const useTailRefs =
        idx === 0 &&
        tailRefs !== undefined &&
        tailRefs.length > 0 &&
        ((hasImages && !hasDocs && tailRefs.length === msg.images!.length) ||
          tailRefs.length === (msg.images?.length ?? 0) + (msg.documents?.length ?? 0))
      if (useTailRefs) {
        const normalizedRefs: WireAttachmentRef[] = tailRefs.map(ref =>
          'kind' in ref
            ? { ...ref }
            : { kind: 'image' as const, path: ref.path, mimeType: ref.mimeType },
        )
        return {
          role: 'user',
          content: msg.content,
          attachmentRefs: normalizedRefs,
          ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
        }
      }
      return {
        role: 'user',
        content: msg.content,
        ...(hasImages ? { inlineImages: [...msg.images!] } : {}),
        ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
      }
    }
    if (msg.role === 'user_tool_results') {
      return { role: 'user_tool_results', results: [...msg.results] }
    }
    return {
      role: 'assistant',
      text: msg.text,
      toolCalls: [...msg.toolCalls],
      ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
    }
  })
}

/** 从磁盘按引用还原活跃窗口 Wire 记录为字节级一致的 LlmMessage[]（兼容旧 imageRefs）。 */
export async function materializeWireTurns(
  records: readonly HostWireTurnRecord[],
  routeProtocol: SupportedHostLlmProtocol = 'openai-chat',
): Promise<{
  turns: MaterializedWireTurn[]
  totalImages: number
  totalDocuments: number
  imageLimitExceeded: boolean
}> {
  let totalImages = 0
  let totalDocuments = 0
  const turns: MaterializedWireTurn[] = []
  for (const rec of records) {
    const messages: LlmMessage[] = []
    for (const msg of rec.messages) {
      if (msg.role === 'user') {
        let images: LlmImageBlock[] | undefined
        let documents: LlmDocumentBlock[] | undefined
        const restoredRefs: WireAttachmentRef[] = []
        const rawRefs: readonly WireAttachmentRef[] | undefined =
          msg.attachmentRefs !== undefined && msg.attachmentRefs.length > 0
            ? msg.attachmentRefs
            : msg.imageRefs !== undefined && msg.imageRefs.length > 0
              ? msg.imageRefs.map(ref => ({
                  kind: 'image' as const,
                  path: ref.path,
                  mimeType: ref.mimeType,
                }))
              : undefined

        if (rawRefs !== undefined) {
          const loadedImages: LlmImageBlock[] = []
          const loadedDocs: LlmDocumentBlock[] = []
          for (const ref of rawRefs) {
            if (ref.kind === 'image') {
              try {
                const base64Data = (await readFile(ref.path)).toString('base64')
                loadedImages.push({ mimeType: ref.mimeType as ChatImageMimeType, base64Data })
                restoredRefs.push(ref)
              } catch {
                // 文件被外部删除时降级跳过，不阻断对话
              }
            } else if (
              ref.kind === 'attachment' &&
              ref.mimeType === 'application/pdf' &&
              routeProtocol === 'anthropic-messages'
            ) {
              try {
                const st = await stat(ref.path)
                if (st.isFile() && st.size > 0 && st.size <= HOST_ANTHROPIC_PDF_MAX_BYTES) {
                  const base64Data = (await readFile(ref.path)).toString('base64')
                  loadedDocs.push({
                    mimeType: 'application/pdf',
                    base64Data,
                    ...(ref.name !== undefined ? { name: ref.name } : {}),
                  })
                  restoredRefs.push(ref)
                }
              } catch {
                // 文件被外部删除时降级跳过
              }
            }
          }
          if (loadedImages.length > 0) {
            images = loadedImages
            totalImages += loadedImages.length
          }
          if (loadedDocs.length > 0) {
            documents = loadedDocs
            totalDocuments += loadedDocs.length
          }
        } else if (msg.inlineImages !== undefined && msg.inlineImages.length > 0) {
          images = [...msg.inlineImages]
          totalImages += images.length
        }
        messages.push({
          role: 'user',
          content: msg.content,
          ...(images !== undefined ? { images } : {}),
          ...(documents !== undefined ? { documents } : {}),
          ...(restoredRefs.length > 0 ? { wireAttachmentRefs: restoredRefs } : {}),
          ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
        })
      } else if (msg.role === 'user_tool_results') {
        messages.push({ role: 'user_tool_results', results: [...msg.results] })
      } else {
        messages.push({
          role: 'assistant',
          text: msg.text,
          toolCalls: [...msg.toolCalls],
          ...(msg.cacheBreakpoint ? { cacheBreakpoint: true } : {}),
        })
      }
    }
    turns.push({
      turnSeq: rec.turnSeq,
      endSeq: rec.endSeq,
      ...(rec.coveredSeqs !== undefined && rec.coveredSeqs.length > 0
        ? { coveredSeqs: [...rec.coveredSeqs] }
        : {}),
      ...(rec.prunedToolResults !== undefined && rec.prunedToolResults > 0
        ? { prunedToolResults: rec.prunedToolResults }
        : {}),
      epoch: rec.epoch,
      isBaseline: rec.isBaseline,
      messages,
      boardSnapshot: rec.boardSnapshot,
    })
  }
  return {
    turns,
    totalImages,
    totalDocuments,
    imageLimitExceeded: totalImages + totalDocuments > MAX_ACTIVE_WIRE_IMAGES,
  }
}

/**
 * 解析同 Epoch 增量对比用的基线快照：
 * - 若活跃窗口为空，或所有包含紧凑基线的早期轮次已被压缩移出窗口，返回 undefined（触发本轮追加一次紧凑基线）；
 * - 否则返回活跃窗口最新一条记录的 boardSnapshot，用于计算增量 Delta。
 */
export function resolveLatestBaselineSnapshot(
  activeTurns: readonly HostWireTurnRecord[],
): CompactLiveBoardSnapshot | undefined {
  if (activeTurns.length === 0) return undefined
  if (!activeTurns.some(t => t.isBaseline)) return undefined
  return activeTurns[activeTurns.length - 1]!.boardSnapshot
}

/** 计算下一条 Wire 记录的 epoch 编号。 */
export function resolveNextWireEpoch(
  activeTurns: readonly HostWireTurnRecord[],
  isBaseline: boolean,
): number {
  const latest = activeTurns[activeTurns.length - 1]
  if (latest === undefined) return 1
  return isBaseline && !activeTurns.some(t => t.isBaseline) ? latest.epoch + 1 : latest.epoch
}

/**
 * 确保消息序列严格满足 Anthropic/OpenAI 角色交替约束，且**绝不回溯改写任何已发消息**：
 * - 遇相邻 `user` 消息时，在中间插入固定合成占位 `assistant` 而非拼接改写前一条 `user`；
 * - 允许 `user_tool_results` 后合法紧跟 `user`（插话 Steer / 强制收尾提示，Anthropic 自动合并为同条 user 块、OpenAI 原生支持 tool -> user），
 *   不再插入虚假「（上一轮中断）」，确保轮内发送与 wire-journal.jsonl 100% 字节一致；
 * - 遇相邻纯文本 `assistant` 时，插入合成占位 `user` 而非改写前一条 `assistant`。
 */
export function ensureAlternatingMessagesImmutable(messages: readonly LlmMessage[]): LlmMessage[] {
  const out: LlmMessage[] = []
  for (const msg of messages) {
    const prev = out[out.length - 1]
    if (prev !== undefined) {
      if (prev.role === 'user' && msg.role === 'user') {
        out.push({ role: 'assistant', text: '（上一轮未生成回复）', toolCalls: [] })
      } else if (
        prev.role === 'assistant' &&
        msg.role === 'assistant' &&
        prev.toolCalls.length === 0 &&
        msg.toolCalls.length === 0
      ) {
        out.push({ role: 'user', content: '（继续）' })
      }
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

/** 补齐轮末未闭合的尾消息（如中断或报错无回复），确保写入 Wire Journal 的单轮轨迹合法闭合。 */
export function closeWireTurnMessages(
  messages: readonly LlmMessage[],
  fallbackAssistantText: string,
): LlmMessage[] {
  const normalized = ensureAlternatingMessagesImmutable(messages)
  const last = normalized[normalized.length - 1]
  if (last === undefined) return normalized
  if (last.role === 'user' || last.role === 'user_tool_results') {
    normalized.push({ role: 'assistant', text: fallbackAssistantText, toolCalls: [] })
  }
  return normalized
}

function extractTranscriptText(entry: HostAgentTranscriptEntry): string {
  if (entry.kind === 'user' || entry.kind === 'assistant') return entry.text
  if (entry.kind === 'system_event') return entry.summary
  return entry.message
}

/** 构造【用户引用回复上下文】注入块（纳入 Wire Journal 原样重放，不再次轮缩写）。 */
export function buildReplyInjectionPrefix(input: {
  readTranscriptEntryBySeq: (seq: number) => HostAgentTranscriptEntry | null
  memoryStore: HierarchicalMemoryStore
  replyTo: HostAgentReplyContext
  board: HostAgentStateBoard
}): string {
  const { readTranscriptEntryBySeq, memoryStore, replyTo, board } = input
  const lines: string[] = ['【用户引用回复上下文】']
  if (replyTo.replyToSeq !== undefined) {
    const original = readTranscriptEntryBySeq(replyTo.replyToSeq)
    const quotedText =
      original !== null ? safeSliceChars(extractTranscriptText(original), 1500) : replyTo.quotedExcerpt
    const timePart = original !== null ? ` · ${original.at}` : ''
    lines.push(`- 引用历史消息 #${replyTo.replyToSeq}（${replyTo.quotedRole}${timePart}）：`)
    lines.push(`  > ${quotedText.replace(/\n/g, '\n  > ')}`)
  } else if (replyTo.quotedExcerpt.trim().length > 0) {
    lines.push(`- 引用任务摘要：${replyTo.quotedExcerpt}`)
  }

  if (replyTo.taskRef !== undefined) {
    const ref = replyTo.taskRef
    const branchPart = ref.branch !== undefined ? ` | 分支 ${ref.branch}` : ''
    const devPart =
      ref.deviceId !== undefined
        ? ` | 远端设备 [${ref.deviceHostname ?? ref.deviceId}|${ref.deviceId}]`
        : ''
    lines.push(
      `- 明确关联目标 Task：chatId=${ref.chatId}${devPart} | 标题「${ref.title}」| 项目 ${ref.projectPath}${branchPart}`,
    )
    const liveTask = board.activeTasks.find(t => t.chatId === ref.chatId)
    if (liveTask !== undefined) {
      const prPart =
        liveTask.prNumber !== undefined ? `PR#${liveTask.prNumber}(${liveTask.prState ?? '?'})` : '无PR'
      const ciPart = liveTask.ciState !== undefined ? `CI:${liveTask.ciState}` : ''
      const blockPart =
        liveTask.blockedKind !== undefined
          ? `阻塞[${liveTask.blockedKind}]: ${liveTask.blockedSummary ?? ''}`
          : '无阻塞'
      lines.push(`- 目标 Task 实时态：${liveTask.turnState} | ${prPart} ${ciPart} | ${blockPart}`.trim())
    }
    const projMem = memoryStore.readIndex({ kind: 'project', projectPath: ref.projectPath })
    if (projMem.length > 0) {
      lines.push(`- 目标项目记忆索引（按需 memory_read 探索）：\n${safeSliceChars(projMem, 1000)}`)
    }
  }
  lines.push('- 约束：请严格围绕上述引用消息与目标 Task 理解意图并执行操作，切勿混淆其他并行任务。')
  return lines.join('\n')
}
