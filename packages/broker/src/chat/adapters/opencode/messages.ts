import {
  dataArrayOf,
  isRecord,
  numberField,
  stringField,
  summariseTool,
  type ExtractedSessionMessage,
} from './helpers.js'

function extractChildToolSummary(part: Record<string, unknown>): string | undefined {
  const name =
    stringField(part.name) ?? stringField(part.tool) ?? stringField(part.toolName)
  if (name === undefined) return undefined
  const state = isRecord(part.state) ? part.state : null
  const input =
    part.input ?? part.args ?? (state !== null ? (state.input ?? state.args) : undefined)
  return `[${name}] ${summariseTool(name, input)}`
}

function extractMessageText(
  record: Record<string, unknown>,
  options: { includeToolSummary?: boolean } = {},
): string {
  const direct = stringField(record.text)
  if (direct !== undefined) return direct
  const parts = Array.isArray(record.parts)
    ? record.parts
    : Array.isArray(record.content)
      ? record.content
      : []
  const chunks: string[] = []
  for (const part of parts) {
    if (!isRecord(part)) continue
    const partType = stringField(part.type)
    if (partType === undefined || partType === 'text') {
      const text = stringField(part.text)
      if (text !== undefined) chunks.push(text)
      continue
    }
    if (
      options.includeToolSummary === true &&
      (partType === 'tool' || partType === 'tool_use' || partType === 'tool-invocation')
    ) {
      const line = extractChildToolSummary(part)
      if (line !== undefined) chunks.push(line)
    }
  }
  if (chunks.length > 0) return chunks.join(options.includeToolSummary === true ? '\n\n' : '\n')
  const payload = isRecord(record.payload) ? record.payload : null
  if (payload !== null) {
    const payloadText = stringField(payload.text)
    if (payloadText !== undefined) return payloadText
  }
  return ''
}

export function extractSessionMessages(
  raw: unknown,
  options: { includeToolSummary?: boolean; skipEmpty?: boolean } = {},
): ExtractedSessionMessage[] {
  const list = Array.isArray(raw) ? raw : dataArrayOf(raw)
  const result: ExtractedSessionMessage[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    const info = isRecord(item.info) ? item.info : null
    const id = stringField(item.id) ?? (info !== null ? stringField(info.id) : undefined)
    if (id === undefined) continue
    const rawRole =
      stringField(item.role) ??
      stringField(item.type) ??
      (info !== null ? (stringField(info.role) ?? stringField(info.type)) : undefined)
    if (rawRole !== 'user' && rawRole !== 'assistant') continue
    const text = extractMessageText(item, options)
    if (options.skipEmpty === true && text.trim().length === 0) continue
    const time = isRecord(item.time) ? item.time : info !== null && isRecord(info.time) ? info.time : null
    const createdMs =
      numberField(item.time_created) ??
      (time !== null ? numberField(time.created) : undefined)
    const createdAt =
      stringField(item.createdAt) ??
      stringField(item.at) ??
      (info !== null ? stringField(info.createdAt) : undefined) ??
      (createdMs !== undefined && createdMs > 0 ? new Date(createdMs).toISOString() : undefined)
    result.push({
      id,
      role: rawRole,
      text,
      ...(createdAt !== undefined ? { createdAt } : {}),
    })
  }
  return result
}

const OPENCODE_MESSAGES_PAGE_LIMIT = 200
const OPENCODE_MESSAGES_MAX_PAGES = 10

/**
 * 按时间正序（`order=asc`）拉取 OpenCode 会话全部消息（自动跟随 `cursor.next` 翻页）。
 * OpenCode `/api/session/:id/message` 缺省为 `order=desc`（最新在前），且带 `cursor` 时禁止同时带 `order`。
 */
export async function fetchSessionMessagesAsc(
  http: {
    request: (
      method: 'GET',
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; body: string }>
    parseJson: (text: string) => unknown
  },
  sessionId: string,
  maxPages = OPENCODE_MESSAGES_MAX_PAGES,
  extractOptions?: { includeToolSummary?: boolean; skipEmpty?: boolean },
): Promise<{ ok: true; messages: ExtractedSessionMessage[] } | { ok: false; status: number }> {
  const encoded = encodeURIComponent(sessionId)
  const messages: ExtractedSessionMessage[] = []
  const seenCursors = new Set<string>()
  let cursor: string | undefined
  for (let page = 0; page < maxPages; page += 1) {
    const query =
      cursor === undefined
        ? `order=asc&limit=${OPENCODE_MESSAGES_PAGE_LIMIT}`
        : `cursor=${encodeURIComponent(cursor)}&limit=${OPENCODE_MESSAGES_PAGE_LIMIT}`
    const response = await http.request('GET', `/api/session/${encoded}/message?${query}`)
    if (response.status < 200 || response.status >= 300) {
      return { ok: false, status: response.status }
    }
    const parsed = http.parseJson(response.body)
    const rawList = Array.isArray(parsed) ? parsed : dataArrayOf(parsed)
    messages.push(...extractSessionMessages(parsed, extractOptions))
    const nextCursor =
      isRecord(parsed) && isRecord(parsed.cursor) ? stringField(parsed.cursor.next) : undefined
    if (
      rawList.length < OPENCODE_MESSAGES_PAGE_LIMIT ||
      nextCursor === undefined ||
      seenCursors.has(nextCursor)
    ) {
      break
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
  return { ok: true, messages }
}
