import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import type { ChatItem } from '../state/chat/types'
import {
  MAX_CHAT_ITEMS,
  MAX_HOST_AGENT_ENTRIES,
  MAX_INLINE_TEXT_CHARS,
} from './types'

const DATA_URI_BASE64_RE = /^data:[^;,]+;base64,/i
const INLINE_DATA_URI_RE = /data:[^;\s)'"]+?;base64,[A-Za-z0-9+/=]{256,}/gi

function stripDataUriFromText(text: string): string {
  const cleaned = INLINE_DATA_URI_RE.test(text)
    ? text.replace(INLINE_DATA_URI_RE, '[attachment omitted]')
    : text
  if (cleaned.length <= MAX_INLINE_TEXT_CHARS) return cleaned
  return cleaned.slice(0, MAX_INLINE_TEXT_CHARS)
}

function stripLargeBase64Value(value: unknown, depth = 0): unknown {
  if (depth > 6 || value === null || value === undefined) return value
  if (typeof value === 'string') {
    if (DATA_URI_BASE64_RE.test(value)) return undefined
    if (value.length > MAX_INLINE_TEXT_CHARS) {
      return stripDataUriFromText(value)
    }
    return INLINE_DATA_URI_RE.test(value) ? stripDataUriFromText(value) : value
  }
  if (Array.isArray(value)) {
    return value.map(item => stripLargeBase64Value(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'dataUrl' || key === 'base64' || key === 'bytesBase64') continue
      const sanitized = stripLargeBase64Value(val, depth + 1)
      if (sanitized !== undefined) out[key] = sanitized
    }
    return out
  }
  return value
}

/**
 * 裁剪并清洗 HostAgent 消息条目：
 * - 仅保留最新 60 条热窗口（按 seq 升序）；
 * - 剥离大体积 base64 附件与超长内联文本，避免撑爆 IDB 配额。
 */
export function sanitizeHostAgentEntries(
  entries: readonly HostAgentTranscriptEntry[],
): HostAgentTranscriptEntry[] {
  const sliced = entries.length > MAX_HOST_AGENT_ENTRIES
    ? entries.slice(-MAX_HOST_AGENT_ENTRIES)
    : entries
  return sliced.map(entry => stripLargeBase64Value(entry) as HostAgentTranscriptEntry)
}

/**
 * 裁剪并清洗普通任务/会话消息条目：
 * - 仅保留最新 80 条；
 * - 剥离大体积 base64 数据与超长 tool 输出，保留文本与元数据引用。
 */
export function sanitizeChatItems(items: readonly ChatItem[]): ChatItem[] {
  const sliced = items.length > MAX_CHAT_ITEMS ? items.slice(-MAX_CHAT_ITEMS) : items
  return sliced.map(item => stripLargeBase64Value(item) as ChatItem)
}

/** 计算 HostAgent 条目与摘要中的最新 seq。 */
export function computeHostAgentLastSeq(
  entries: readonly HostAgentTranscriptEntry[],
  summaryLastSeq?: number,
): number {
  let maxSeq = typeof summaryLastSeq === 'number' && Number.isFinite(summaryLastSeq) ? summaryLastSeq : 0
  for (const entry of entries) {
    if (entry.seq > maxSeq) maxSeq = entry.seq
  }
  return maxSeq
}
