import { createHash } from 'node:crypto'

import { safeSliceHead, safeSliceTail } from '../shared/textSlice.js'
import {
  DETAIL_TOOL_NAMES,
  SNAPSHOT_TOOL_NAMES,
  summarizeDetailToolOutput,
} from './contextPrunerHelpers.js'
import { extractKeyToolArgs } from './historyRecall.js'
import { MAX_TOOL_OUTPUT_CHARS, toolCallFingerprint } from './loopGuards.js'
import type { HostToolDefinition, LlmMessage, LlmToolCall } from './types.js'

export const SNAPSHOT_INGESTION_MAX_CHARS = 3_200
export const DETAIL_INGESTION_MAX_CHARS = 4_000
export const ERROR_INGESTION_MAX_CHARS = 1_200
export const ERROR_CALL_INPUT_MAX_CHARS = 600
export const READ_ONLY_DEDUP_MIN_CHARS = 120
const MEANINGFUL_SLIM_MIN_SAVED_CHARS = 20
const DEDUP_STUB_PREFIX = '[同参只读结果未变化'

/** 顶层为空数组时可直接剥离的低信噪比辅助键（保留 jobs/activeTasks/hits/entries 等主列表语义）。 */
const NOISY_EMPTY_TOP_LEVEL_KEYS = new Set([
  'pendingQuestions',
  'pendingApprovals',
  'pendingTaskConfirmations',
  'recentAutoArchived',
  'recentRuns',
  'archiveDigests',
  'legacyArchiveHits',
  'errors',
  'warnings',
  'attachments',
  'tags',
  'pendingTriggers',
])

type IngestionToolCategory = 'snapshot' | 'detail' | 'other'

interface PriorReadOnlyEntry {
  callId: string
  normalizedHash: string
  chars: number
  brief: string
}

export interface IngestToolResultInput {
  call: LlmToolCall
  toolDef?: HostToolDefinition
  rawText: string
  isError: boolean
  activeIndex?: ActiveWindowToolIndex
}

export interface IngestToolResultOutput {
  content: string
  pruned: boolean
  deduped: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function classifyTool(toolName: string, def?: HostToolDefinition): IngestionToolCategory {
  if (def?.resultKind === 'snapshot' || SNAPSHOT_TOOL_NAMES.has(toolName)) return 'snapshot'
  if (def?.resultKind === 'detail' || DETAIL_TOOL_NAMES.has(toolName)) return 'detail'
  return 'other'
}

function hasExplicitFullOrSliceInput(input: Record<string, unknown>): boolean {
  return (
    input.includeFullOutput === true ||
    typeof input.textOffset === 'number' ||
    typeof input.textMaxChars === 'number'
  )
}

/**
 * 无损剥离 JSON 中的冗余空字段与挥发元信息：
 * - 嵌套对象（depth >= 1）：移除 null / undefined / "" / [] / {}，并在 snapshot 中移除冗余 generatedAt/hostId；
 * - 顶层对象（depth === 0）：移除 null / undefined / ""、snapshot 挥发 generatedAt 与低信噪比空数组，保留主列表字段（如 jobs、activeTasks）。
 */
function stripRedundantJson(value: unknown, depth: number, isSnapshot: boolean): unknown {
  if (Array.isArray(value)) {
    return value.map(item => stripRedundantJson(item, depth + 1, isSnapshot))
  }
  if (!isPlainObject(value)) return value

  const out: Record<string, unknown> = {}
  const entries = Object.entries(value)
  const hasEntityKey =
    typeof value.chatId === 'string' ||
    typeof value.projectPath === 'string' ||
    typeof value.deviceId === 'string'

  for (const [key, rawVal] of entries) {
    if (rawVal === undefined || rawVal === null) continue
    if (isSnapshot && key === 'generatedAt') continue
    if (isSnapshot && depth >= 1 && key === 'hostId' && hasEntityKey) continue

    const cleaned = stripRedundantJson(rawVal, depth + 1, isSnapshot)
    if (cleaned === undefined || cleaned === null) continue
    if (typeof cleaned === 'string' && cleaned.length === 0) continue

    if (Array.isArray(cleaned) && cleaned.length === 0) {
      if (depth >= 1 || NOISY_EMPTY_TOP_LEVEL_KEYS.has(key)) continue
    }
    if (isPlainObject(cleaned) && Object.keys(cleaned).length === 0) {
      if (depth >= 1 || entries.length > 1) continue
    }
    out[key] = cleaned
  }
  return out
}

/** 对工具输出做无损结构化瘦身（压缩 JSON 缩进并剥离冗余空字段）。 */
export function compactStructuredJsonForIngestion(
  rawText: string,
  category: IngestionToolCategory,
): { text: string; parsed?: unknown; slimmed: boolean } {
  const trimmed = rawText.trim()
  if (trimmed.length === 0 || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) {
    return { text: rawText, slimmed: false }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return { text: rawText, slimmed: false }
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { text: rawText, parsed, slimmed: false }
  }
  const cleaned = stripRedundantJson(parsed, 0, category === 'snapshot')
  const compact = JSON.stringify(cleaned)
  const saved = rawText.length - compact.length
  const slimmed =
    saved >= MEANINGFUL_SLIM_MIN_SAVED_CHARS || (rawText.length > 0 && saved / rawText.length >= 0.1)
  return {
    text: compact.length < rawText.length ? compact : rawText,
    parsed: cleaned,
    slimmed,
  }
}

/** 归一化内容哈希（忽略挥发 generatedAt 时间戳，用于活跃窗口同参只读结果去重）。 */
export function computeNormalizedToolOutputHash(text: string): string {
  const normalized = text
    .trim()
    .replace(/"generatedAt"\s*:\s*"[^"]*"\s*,?/g, '')
    .replace(/\s+/g, ' ')
  return createHash('sha256').update(normalized).digest('hex').slice(0, 20)
}

function buildBriefForToolOutput(toolName: string, text: string, parsed?: unknown): string {
  let obj = parsed
  if (obj === undefined) {
    const trimmed = text.trim()
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { obj = JSON.parse(trimmed) } catch { /* ignore */ }
    }
  }
  if (Array.isArray(obj)) {
    return `共 ${obj.length} 项`
  }
  if (isPlainObject(obj)) {
    const detail = summarizeDetailToolOutput(toolName, text)
    if (detail.length > 0 && !detail.startsWith('{')) {
      return detail.length <= 80 ? detail : `${safeSliceHead(detail, 79)}…`
    }
    const keys = Object.keys(obj).slice(0, 5)
    return keys.length > 0 ? `字段:${keys.join(',')}` : ''
  }
  const flat = text.replace(/[\r\n\s]+/g, ' ').trim()
  return flat.length <= 80 ? flat : `${safeSliceHead(flat, 79)}…`
}

function buildRecallHint(
  toolName: string,
  category: IngestionToolCategory,
  input: Record<string, unknown>,
): string {
  if (toolName === 'get_task_detail') {
    const chatId = typeof input.chatId === 'string' && input.chatId.length > 0 ? `chatId=${input.chatId}，` : ''
    return `可按 ${chatId}传 textOffset 或 includeFullOutput=true 续读全量`
  }
  if (toolName === 'read_history' || toolName === 'search_history') {
    const range =
      typeof input.startSeq === 'number' && typeof input.endSeq === 'number'
        ? `（当前 ${input.startSeq}..${input.endSeq}）`
        : ''
    return `可缩小 [startSeq..endSeq]${range} 或调 read_history 分段回溯`
  }
  if (category === 'snapshot') {
    return '可按 projectPath/deviceId 过滤缩小范围，或对目标项调 get_task_detail 精查'
  }
  if (category === 'detail') {
    return '可缩小查询范围或传 textOffset / read_history 续读'
  }
  return '必要时可缩小查询范围重试'
}

/** 将超限 JSON 数组收敛为前 N 条完整项 + 明确回溯指引，避免截断半截 JSON 污染 Wire Journal。 */
function convergeJsonArray(
  items: readonly unknown[],
  rawLength: number,
  maxChars: number,
  toolName: string,
  category: IngestionToolCategory,
  input: Record<string, unknown>,
): string {
  const recallHint = buildRecallHint(toolName, category, input)
  const makeFooter = (keptCount: number): string =>
    `\n…[已结构化收敛：共 ${items.length} 项，保留前 ${keptCount} 项，总长度 ${rawLength} 字符；${recallHint}]`

  const reserve = makeFooter(items.length).length + 4
  const bodyBudget = Math.max(256, maxChars - reserve)
  const kept: string[] = []
  let bodyChars = 2 // '[' + ']'

  for (const item of items) {
    const serialized = JSON.stringify(item)
    const addLen = serialized.length + (kept.length > 0 ? 1 : 0)
    if (bodyChars + addLen > bodyBudget) {
      if (kept.length === 0) {
        kept.push(JSON.stringify(safeSliceHead(serialized, Math.max(120, bodyBudget - 32))))
      }
      break
    }
    kept.push(serialized)
    bodyChars += addLen
  }
  return `[${kept.join(',')}]${makeFooter(kept.length)}`
}

/** 将超限文本或 JSON 对象收敛为高密度摘要 + 头尾切片 + 续读指引，确保不突破预算。 */
function convergeBoundedText(params: {
  toolName: string
  category: IngestionToolCategory
  input: Record<string, unknown>
  text: string
  rawLength: number
  maxChars: number
  isError: boolean
  isJsonObject: boolean
}): string {
  const { toolName, category, input, text, rawLength, maxChars, isError, isJsonObject } = params
  if (isError) {
    const collapsed = text
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    if (collapsed.length <= maxChars) return collapsed
    const footer = `\n…[报错输出已收敛，总长度 ${rawLength} 字符]`
    const budget = Math.max(160, maxChars - footer.length - 8)
    const headLen = Math.floor(budget * 0.7)
    const tailLen = Math.max(40, budget - headLen)
    return `${safeSliceHead(collapsed, headLen)}\n…\n${safeSliceTail(collapsed, tailLen)}${footer}`
  }

  const recallHint = buildRecallHint(toolName, category, input)
  const footer = `\n…[已截断，总长度 ${rawLength} 字符]（${recallHint}）`
  const headerLine = isJsonObject
    ? (() => {
        const brief = summarizeDetailToolOutput(toolName, text)
        return brief.length > 0 ? `[关键字段摘要] ${brief}\n` : ''
      })()
    : ''
  const budget = Math.max(200, maxChars - headerLine.length - footer.length - 6)
  const headLen = Math.floor(budget * 0.65)
  const tailLen = Math.max(60, budget - headLen)
  const head = safeSliceHead(text, headLen)
  const tail = safeSliceTail(text, tailLen)
  return `${headerLine}${head}\n…\n${tail}${footer}`
}

/**
 * 活跃窗口只读工具索引（扫描 initialMessages + 增量追踪当轮工具轨迹）：
 * - 严格只读，绝不回溯改写任何历史消息；
 * - 仅匹配当前仍位于 workingMessages 活跃窗口内的前序调用，保证引用提示 100% 有效。
 */
export class ActiveWindowToolIndex {
  private readonly priorByFingerprint = new Map<string, PriorReadOnlyEntry>()
  private hasStateBoardSignal = false

  constructor(initialMessages: readonly LlmMessage[] = []) {
    this.seedFromMessages(initialMessages)
  }

  hasActiveStateBoard(): boolean {
    return this.hasStateBoardSignal
  }

  getPrior(fingerprint: string): PriorReadOnlyEntry | undefined {
    return this.priorByFingerprint.get(fingerprint)
  }

  record(fingerprint: string, callId: string, toolName: string, content: string, parsed?: unknown): void {
    if (content.length < READ_ONLY_DEDUP_MIN_CHARS || content.startsWith(DEDUP_STUB_PREFIX)) return
    this.priorByFingerprint.set(fingerprint, {
      callId,
      normalizedHash: computeNormalizedToolOutputHash(content),
      chars: content.length,
      brief: buildBriefForToolOutput(toolName, content, parsed),
    })
  }

  private seedFromMessages(messages: readonly LlmMessage[]): void {
    const callById = new Map<string, { name: string; fingerprint: string }>()
    for (const msg of messages) {
      if (msg.role === 'user') {
        if (msg.content.includes('【状态基线】') || msg.content.includes('【状态变更】')) {
          this.hasStateBoardSignal = true
        }
        continue
      }
      if (msg.role === 'assistant') {
        for (const call of msg.toolCalls) {
          callById.set(call.callId, {
            name: call.name,
            fingerprint: toolCallFingerprint(call.name, call.input),
          })
        }
        continue
      }
      for (const res of msg.results) {
        if (res.isError === true) continue
        const meta = callById.get(res.callId)
        if (meta === undefined) continue
        if (classifyTool(meta.name) === 'other') continue
        this.record(meta.fingerprint, res.callId, meta.name, res.content)
      }
    }
  }
}

/**
 * 写入前确定性工具结果剪枝（Ingestion-time DCP）：
 * 1) 按工具类型做无损结构化瘦身（剥离冗余空字段、挥发时间戳与 JSON 缩进）；
 * 2) 结合活跃窗口与当轮轨迹对同参且输出未变的只读调用返回轻量引用提示；
 * 3) 对超限快照/详情/报错输出做结构化收敛与头尾高密度保留，并附明确续读/回溯指引。
 */
export function ingestToolResult(input: IngestToolResultInput): IngestToolResultOutput {
  const { call, toolDef, rawText, isError, activeIndex } = input
  const category = classifyTool(call.name, toolDef)
  const rawLen = rawText.length

  if (isError) {
    const collapsed = rawText.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
    if (collapsed.length <= ERROR_INGESTION_MAX_CHARS) {
      return {
        content: collapsed.length < rawLen ? collapsed : rawText,
        pruned: rawLen - collapsed.length >= MEANINGFUL_SLIM_MIN_SAVED_CHARS,
        deduped: false,
      }
    }
    return {
      content: convergeBoundedText({
        toolName: call.name,
        category,
        input: call.input,
        text: collapsed,
        rawLength: rawLen,
        maxChars: ERROR_INGESTION_MAX_CHARS,
        isError: true,
        isJsonObject: false,
      }),
      pruned: true,
      deduped: false,
    }
  }

  const structured = compactStructuredJsonForIngestion(rawText, category)
  const isReadOnly = category === 'snapshot' || category === 'detail'
  const fp = isReadOnly ? toolCallFingerprint(call.name, call.input) : undefined

  const maxChars = hasExplicitFullOrSliceInput(call.input)
    ? MAX_TOOL_OUTPUT_CHARS
    : category === 'snapshot'
      ? SNAPSHOT_INGESTION_MAX_CHARS
      : category === 'detail'
        ? DETAIL_INGESTION_MAX_CHARS
        : MAX_TOOL_OUTPUT_CHARS

  let finalContent = structured.text
  let truncated = false
  if (finalContent.length > maxChars) {
    truncated = true
    if (Array.isArray(structured.parsed)) {
      finalContent = convergeJsonArray(structured.parsed, rawLen, maxChars, call.name, category, call.input)
    } else {
      finalContent = convergeBoundedText({
        toolName: call.name,
        category,
        input: call.input,
        text: finalContent,
        rawLength: rawLen,
        maxChars,
        isError: false,
        isJsonObject: isPlainObject(structured.parsed),
      })
    }
  }

  if (
    isReadOnly &&
    fp !== undefined &&
    activeIndex !== undefined &&
    finalContent.length >= READ_ONLY_DEDUP_MIN_CHARS
  ) {
    const normHash = computeNormalizedToolOutputHash(finalContent)
    const prior = activeIndex.getPrior(fp)
    if (prior !== undefined && prior.normalizedHash === normHash) {
      const keyArgs = extractKeyToolArgs(call.rawInputJson)
      const callLabel = keyArgs.length > 0 ? `${call.name}(${keyArgs})` : call.name
      const briefPart = prior.brief.length > 0 ? `；摘要：${prior.brief}` : ''
      const boardPart =
        category === 'snapshot' && activeIndex.hasActiveStateBoard() ? '（亦以最新状态基线/变更为准）' : ''
      const stub = `${DEDUP_STUB_PREFIX}：与前文 ${callLabel}（callId=${prior.callId}，${rawLen} 字符）一致${briefPart}${boardPart}，请直接复用前文结果]`
      if (stub.length < finalContent.length) {
        return { content: stub, pruned: true, deduped: true }
      }
    }
  }

  if (isReadOnly && fp !== undefined && activeIndex !== undefined) {
    activeIndex.record(fp, call.callId, call.name, finalContent, structured.parsed)
  }

  return {
    content: finalContent,
    pruned: truncated || structured.slimmed,
    deduped: false,
  }
}

/**
 * 报错调用的冗余大入参精简（仅作用于当前步尚未发往上游 LLM 的新 assistantMsg）：
 * 保留关键定位参数摘要与原始字符数，避免数 KB 失败载荷污染后续步骤与 wire-journal.jsonl。
 */
export function compactErroredToolCallInput(
  call: LlmToolCall,
): { input: Record<string, unknown>; rawInputJson: string } | null {
  if (call.rawInputJson.length <= ERROR_CALL_INPUT_MAX_CHARS) return null
  const keyArgs = extractKeyToolArgs(call.rawInputJson)
  const preview = safeSliceHead(call.rawInputJson.replace(/\s+/g, ' '), 180)
  const compactInput: Record<string, unknown> = {
    _prunedErrorInput: true,
    ...(keyArgs.length > 0 ? { keyArgs } : {}),
    originalChars: call.rawInputJson.length,
    preview,
  }
  return {
    input: compactInput,
    rawInputJson: JSON.stringify(compactInput),
  }
}
