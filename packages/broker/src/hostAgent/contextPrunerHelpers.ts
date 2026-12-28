import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import { extractKeyToolArgs } from './historyRecall.js'
import { safeSliceChars, type CompressionSpan } from './store.js'
import type { LlmMessage } from './types.js'

const SNAPSHOT_TOOL_NAMES = new Set([
  'get_state_snapshot',
  'list_devices',
  'list_projects',
  'list_tasks',
  'list_pending_decisions',
  'list_crons',
  'list_missions',
  'list_flows',
  'list_bots',
])

const DETAIL_TOOL_NAMES = new Set([
  'get_task_detail',
  'get_flow',
  'list_flow_runs',
  'memory_list',
  'memory_read',
  'get_mission',
  'search_history',
  'read_history',
])

/** Layer 1 完整展开的近期压缩段数量上限；更早的压缩段折叠为紧凑的「历史里程碑冷索引」。 */
export const RECENT_FULL_COMPRESSED_SPANS = 8
export const MAX_COMPRESSED_INDEX_BATCH = 12
export const MAX_COLD_INDEX_BATCH = 24
export const COLD_SPAN_LINE_MAX_CHARS = 140
const MAX_STRUCTURED_DETAIL_SUMMARY_CHARS = 260

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function readStringField(obj: Record<string, unknown>, key: string): string | undefined {
  const val = obj[key]
  if (typeof val !== 'string') return undefined
  const trimmed = val.replace(/[\r\n\s]+/g, ' ').trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function formatPrBrief(pr: unknown): string | undefined {
  if (!isRecord(pr)) return undefined
  const num = typeof pr.number === 'number' ? pr.number : undefined
  const state = readStringField(pr, 'state')
  const ci = readStringField(pr, 'ciState') ?? readStringField(pr, 'ci')
  if (num === undefined && state === undefined) return undefined
  const tag = num !== undefined ? `PR#${num}` : 'PR'
  const meta = [state, ci !== undefined ? `CI:${ci}` : undefined].filter(Boolean).join(',')
  return meta.length > 0 ? `${tag}(${meta})` : tag
}

function formatDeliveryBrief(delivery: unknown): string | undefined {
  if (!isRecord(delivery)) return undefined
  const phase = readStringField(delivery, 'phase')
  const mode = readStringField(delivery, 'mode')
  const parts = [phase, mode].filter(Boolean)
  return parts.length > 0 ? parts.join('/') : undefined
}

/**
 * 为详情类工具（get_task_detail / get_mission / get_flow 等）提取高密度结构化摘要，
 * 优先抽取核心业务字段而非盲截前 200 字符 JSON 元数据头。
 */
export function summarizeDetailToolOutput(_toolName: string, outputText?: string): string {
  const raw = (outputText ?? '').trim()
  if (raw.length === 0) return ''
  if (!raw.startsWith('{')) {
    return raw.replace(/[\r\n]+/g, ' ').slice(0, 200)
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return raw.replace(/[\r\n]+/g, ' ').slice(0, 200)
  }
  if (!isRecord(parsed)) {
    return raw.replace(/[\r\n]+/g, ' ').slice(0, 200)
  }

  const fields: string[] = []
  const chatId = readStringField(parsed, 'chatId') ?? readStringField(parsed, 'id')
  const name = readStringField(parsed, 'name')
  const title = readStringField(parsed, 'title')
  if (chatId !== undefined) fields.push(`chatId=${safeSliceChars(chatId, 48)}`)
  else if (name !== undefined) fields.push(`name=${safeSliceChars(name, 48)}`)
  if (title !== undefined) fields.push(`title=${safeSliceChars(title, 48)}`)

  const turnState =
    readStringField(parsed, 'turnState') ??
    readStringField(parsed, 'status') ??
    readStringField(parsed, 'state')
  if (turnState !== undefined) fields.push(`turnState=${turnState}`)

  if (typeof parsed.archived === 'boolean') {
    fields.push(`archived=${parsed.archived ? 'true' : 'false'}`)
  }

  const remoteStatus = isRecord(parsed.remoteStatus) ? parsed.remoteStatus : undefined
  const prBrief = formatPrBrief(parsed.pr) ?? formatPrBrief(remoteStatus?.pr)
  if (prBrief !== undefined) fields.push(`pr=${prBrief}`)

  const deliveryBrief =
    formatDeliveryBrief(parsed.delivery) ?? formatDeliveryBrief(remoteStatus?.delivery)
  if (deliveryBrief !== undefined) fields.push(`delivery=${deliveryBrief}`)

  if (Array.isArray(parsed.stages)) {
    const done = parsed.stages.filter(
      s => isRecord(s) && (s.status === 'completed' || s.status === 'done'),
    ).length
    fields.push(`stages=${done}/${parsed.stages.length}`)
  }

  const summary =
    readStringField(parsed, 'summary') ??
    readStringField(parsed, 'conclusion') ??
    readStringField(parsed, 'error') ??
    readStringField(parsed, 'lastAssistantText')
  if (summary !== undefined) {
    fields.push(`summary=${safeSliceChars(summary, 110)}`)
  }

  if (fields.length === 0) {
    return raw.replace(/\s+/g, ' ').slice(0, 200)
  }
  const joined = fields.join(' | ')
  return joined.length <= MAX_STRUCTURED_DETAIL_SUMMARY_CHARS
    ? joined
    : `${safeSliceChars(joined, MAX_STRUCTURED_DETAIL_SUMMARY_CHARS - 1)}…`
}

/**
 * 稳定化历史工具投影（跨轮次字节恒定以提升 Prompt Cache 命中率），
 * 同时保留关键业务入参（chatId / title / deviceId 等）。
 */
export function summarizeAssistantToolHistory(
  entry: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>,
  clampSingleText: (text: string, maxChars: number) => string,
  maxSingleMessageChars: number,
): { text: string; prunedCount: number } {
  const calls = entry.toolCalls
  if (calls === undefined || calls.length === 0) {
    return {
      text: `[seq:${entry.seq}] ${clampSingleText(entry.text, maxSingleMessageChars)}`,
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
      const snippet = summarizeDetailToolOutput(call.name, call.outputText)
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
  return { text: clampSingleText(combined, maxSingleMessageChars), prunedCount }
}

/** 从一段历史压缩摘要中提取单行紧凑里程碑文本（用于二级冷索引折叠）。 */
export function compactColdSpanSummaryLine(
  span: CompressionSpan,
  maxChars = COLD_SPAN_LINE_MAX_CHARS,
): string {
  const flat = span.summary
    .split(/\r?\n/)
    .map(l => l.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter(Boolean)
    .join('；')
    .replace(/\s+/g, ' ')
    .trim()
  const dateTag = span.createdAt.length >= 10 ? `[${span.createdAt.slice(0, 10)}]` : ''
  const clipped = flat.length <= maxChars ? flat : `${safeSliceChars(flat, maxChars - 1)}…`
  return `- [seq:${span.startSeq}-${span.endSeq}]${dateTag} ${clipped || '已归档'}`
}

export interface RenderedPrunerChunk {
  startSeq: number
  endSeq: number
  messages: LlmMessage[]
  isCompressed: boolean
  isColdAnchor?: boolean
  isColdIndex?: boolean
  entryCount: number
  tokens: number
}

/**
 * 将连续的早期压缩段按冷/热两层合并为索引块：
 * - 头部固定冷归档锚点（isColdAnchor=true）原样透传；
 * - 冷摘要段（isColdIndex=true）按每批最多 24 段聚合为极紧凑的「历史里程碑冷索引」；
 * - 热摘要段（最近 N 段完整摘要）按每批最多 12 段合并，消除重复模板回复并降低消息条数。
 */
export function coalesceAdjacentCompressedChunks(
  chunks: readonly RenderedPrunerChunk[],
  makeChunk: (
    startSeq: number,
    endSeq: number,
    messages: LlmMessage[],
    isCompressed: boolean,
    isColdAnchor?: boolean,
    entryCount?: number,
    isColdIndex?: boolean,
  ) => RenderedPrunerChunk,
  maxSingleMessageChars: number,
): RenderedPrunerChunk[] {
  const out: RenderedPrunerChunk[] = []
  let run: RenderedPrunerChunk[] = []
  let runCold = false

  const flush = (): void => {
    if (run.length === 0) return
    if (!runCold && run.length === 1) {
      out.push(run[0]!)
      run = []
      return
    }
    const maxBatch = runCold ? MAX_COLD_INDEX_BATCH : MAX_COMPRESSED_INDEX_BATCH
    for (let idx = 0; idx < run.length; ) {
      const batch: RenderedPrunerChunk[] = []
      const lines: string[] = []
      let chars = 0
      while (idx < run.length && batch.length < maxBatch) {
        const c = run[idx]!
        const body = c.messages[0]?.role === 'user' ? c.messages[0].content : ''
        const line = runCold
          ? body
          : `- ${body.replace(/^\[历史阶段折叠 (seq:\d+-\d+)\]\s*/, '[$1] ')}`
        if (batch.length > 0 && chars + line.length + 1 > maxSingleMessageChars) break
        batch.push(c)
        lines.push(line)
        chars += line.length + 1
        idx += 1
      }
      if (!runCold && batch.length === 1) {
        out.push(batch[0]!)
        continue
      }
      const s = batch[0]!.startSeq
      const e = batch[batch.length - 1]!.endSeq
      const header = runCold
        ? `[历史里程碑冷索引 seq:${s}-${e}，共 ${batch.length} 段；完整详情可调 search_history / read_history 回溯]`
        : `[历史阶段索引 seq:${s}-${e}，共 ${batch.length} 段]`
      out.push(
        makeChunk(
          s,
          e,
          [
            { role: 'user', content: `${header}\n${lines.join('\n')}` },
            { role: 'assistant', text: '已记录。', toolCalls: [] },
          ],
          true,
          false,
          1,
          runCold,
        ),
      )
    }
    run = []
  }

  for (const chunk of chunks) {
    if (chunk.isColdAnchor) {
      flush()
      out.push(chunk)
    } else if (chunk.isCompressed) {
      const chunkCold = chunk.isColdIndex === true
      if (run.length > 0 && chunkCold !== runCold) {
        flush()
      }
      runCold = chunkCold
      run.push(chunk)
    } else {
      flush()
      out.push(chunk)
    }
  }
  flush()
  return out
}
