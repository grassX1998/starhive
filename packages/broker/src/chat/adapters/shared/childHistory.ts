import { MAX_CHAT_TEXT_CHARS, type ChatMessage } from '@starhive/protocol'

/** childHistory 单页最大条数（与 Web 分页跟随上限配合）。 */
export const CHILD_HISTORY_PAGE_SIZE = 50

/**
 * childHistory 单页 UTF-8 字节预算：严格低于 1 MiB WebSocket 帧上限，
 * 为 JSON 外壳、转义与网关转发留足余量，避免长子会话把整帧撑爆。
 */
export const CHILD_HISTORY_PAGE_MAX_BYTES = 480 * 1024

/** 把原始时间戳（ISO 字符串或毫秒数）归一化为协议要求的 UTC ISO-8601 字符串。 */
export function normalizeChildHistoryTimestamp(
  value: string | number | undefined,
  fallbackIso: string,
): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const date = new Date(value)
    if (!Number.isNaN(date.getTime())) return date.toISOString()
  }
  if (typeof value === 'string' && value.length > 0) {
    const ms = Date.parse(value)
    if (!Number.isNaN(ms)) return new Date(ms).toISOString()
  }
  return fallbackIso
}

/** 清洗单条子会话历史消息，确保满足 protocol `chatMessageSchema` 的全部约束。 */
export function sanitizeChildHistoryMessage(
  raw: { id?: string; role: 'user' | 'assistant'; text: string; at?: string | number },
  index: number,
  fallbackIso: string,
): ChatMessage {
  const rawId = raw.id?.trim() ?? ''
  const id = rawId.length > 0 ? rawId.slice(0, 128) : `cmsg-${index}`
  return {
    id,
    role: raw.role,
    text: raw.text.slice(0, MAX_CHAT_TEXT_CHARS),
    at: normalizeChildHistoryTimestamp(raw.at, fallbackIso),
  }
}

/**
 * 按数字偏移游标分页，并同时受条数与 UTF-8 字节预算约束。
 * 每页至少推进 1 条（单条已截断至 MAX_CHAT_TEXT_CHARS <= 192 KiB），保证游标严格单调前进。
 */
export function paginateChildHistoryMessages(
  all: readonly ChatMessage[],
  cursor: string | undefined,
  options: { pageSize?: number; maxBytes?: number } = {},
): { messages: ChatMessage[]; nextCursor?: string } {
  const pageSize = options.pageSize ?? CHILD_HISTORY_PAGE_SIZE
  const maxBytes = options.maxBytes ?? CHILD_HISTORY_PAGE_MAX_BYTES
  const offset =
    cursor !== undefined && /^\d+$/.test(cursor) ? Number.parseInt(cursor, 10) : 0
  if (offset >= all.length) return { messages: [] }

  const messages: ChatMessage[] = []
  let usedBytes = 0
  const limit = Math.min(all.length, offset + pageSize)
  for (let index = offset; index < limit; index += 1) {
    const item = all[index]
    if (item === undefined) break
    const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + 1
    if (messages.length > 0 && usedBytes + itemBytes > maxBytes) break
    messages.push(item)
    usedBytes += itemBytes
  }

  const nextOffset = offset + messages.length
  return {
    messages,
    ...(nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
  }
}
