import {
  MAX_CHAT_DELTA_CHARS,
  MAX_CHAT_TEXT_CHARS,
  type ChatStreamEvent,
  type ChatToolStatus,
} from '@starhive/protocol'

import {
  sanitizeChildHistoryMessage,
  type ChildHistoryEntry,
} from '../shared/childHistory.js'
import {
  dataArrayOf,
  diffFiles,
  extractSubagentSessionFromOutput,
  isRecord,
  isSubagentTool,
  numberField,
  stringField,
  summariseTool,
  toolOutputOf,
  toolPresentation,
  truncate,
  type ExtractedSessionMessage,
} from './helpers.js'

const OPENCODE_CHILD_TOOL_TEXT_LIMIT = 4_000
const OPENCODE_CHILD_REASONING_LIMIT = Math.min(16_000, MAX_CHAT_DELTA_CHARS)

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
      if (text !== undefined && text.trim().length > 0) chunks.push(text)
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

function stringifyChildValue(value: unknown, limit = OPENCODE_CHILD_TOOL_TEXT_LIMIT): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trimEnd()
    return trimmed.length > 0 ? truncate(trimmed, limit) : undefined
  }
  try {
    const text = JSON.stringify(value, null, 2)
    return text.length > 0 ? truncate(text, limit) : undefined
  } catch {
    const text = String(value)
    return text.length > 0 ? truncate(text, limit) : undefined
  }
}

function resolveChildToolStatus(
  part: Record<string, unknown>,
  state: Record<string, unknown> | null,
): ChatToolStatus {
  const raw = (
    (state !== null ? stringField(state.status) : undefined) ?? stringField(part.status)
  )?.toLowerCase()
  if (raw === 'running' || raw === 'in_progress') return 'running'
  if (raw === 'pending' || raw === 'started' || raw === 'streaming') return 'started'
  if (raw === 'error' || raw === 'failed') return 'failed'
  if (raw === 'completed' || raw === 'succeeded' || raw === 'success' || raw === 'done') {
    return 'succeeded'
  }
  if (state !== null && state.error !== undefined) return 'failed'
  return 'succeeded'
}

function resolveChildToolOutput(
  part: Record<string, unknown>,
  state: Record<string, unknown> | null,
): string | undefined {
  if (state !== null) {
    const fromState =
      stringifyChildValue(state.output) ??
      stringifyChildValue(state.result) ??
      (isRecord(state.error) ? stringField(state.error.message) : stringifyChildValue(state.error)) ??
      toolOutputOf(state)
    if (fromState !== undefined) return truncate(fromState, OPENCODE_CHILD_TOOL_TEXT_LIMIT)
  }
  const fromPart =
    stringifyChildValue(part.output) ??
    stringifyChildValue(part.result) ??
    toolOutputOf(part)
  return fromPart !== undefined ? truncate(fromPart, OPENCODE_CHILD_TOOL_TEXT_LIMIT) : undefined
}

function resolvePartDurationMs(container: Record<string, unknown> | null): number | undefined {
  if (container === null) return undefined
  const time = isRecord(container.time) ? container.time : null
  if (time === null) return undefined
  const start = numberField(time.start) ?? numberField(time.ran) ?? numberField(time.created)
  const end = numberField(time.end) ?? numberField(time.completed)
  if (start === undefined || end === undefined || end < start) return undefined
  return Math.round(end - start)
}

/**
 * 将 OpenCode `/api/session/:id/message` 原始响应转为结构化子会话条目（含思考、工具卡、改动与消息），
 * 同时生成旧客户端兼容的纯文本 message。
 */
export function extractChildHistoryEntries(
  raw: unknown,
  fallbackIso: string,
): ChildHistoryEntry[] {
  const list = Array.isArray(raw) ? raw : dataArrayOf(raw)
  const entries: ChildHistoryEntry[] = []
  let reasoningSeq = 0
  let fallbackToolSeq = 0

  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    if (!isRecord(item)) continue
    const info = isRecord(item.info) ? item.info : null
    const id = stringField(item.id) ?? (info !== null ? stringField(info.id) : undefined)
    if (id === undefined) continue
    const rawRole =
      stringField(item.role) ??
      stringField(item.type) ??
      (info !== null ? (stringField(info.role) ?? stringField(info.type)) : undefined)
    if (rawRole !== 'user' && rawRole !== 'assistant') continue

    const time = isRecord(item.time) ? item.time : info !== null && isRecord(info.time) ? info.time : null
    const createdMs =
      numberField(item.time_created) ??
      (time !== null ? numberField(time.created) : undefined)
    const completedMs = time !== null ? numberField(time.completed) : undefined
    const atRaw =
      stringField(item.updatedAt) ??
      stringField(item.createdAt) ??
      stringField(item.at) ??
      (info !== null ? (stringField(info.updatedAt) ?? stringField(info.createdAt)) : undefined) ??
      (completedMs !== undefined && completedMs > 0
        ? new Date(completedMs).toISOString()
        : createdMs !== undefined && createdMs > 0
          ? new Date(createdMs).toISOString()
          : undefined)

    const fallbackText = extractMessageText(item, { includeToolSummary: true })
    const fallbackMessage =
      fallbackText.trim().length > 0
        ? sanitizeChildHistoryMessage(
            { id, role: rawRole, text: fallbackText, ...(atRaw !== undefined ? { at: atRaw } : {}) },
            index,
            fallbackIso,
          )
        : undefined

    if (rawRole === 'user') {
      if (fallbackMessage === undefined) continue
      entries.push({
        message: fallbackMessage,
        events: [{ type: 'message', message: fallbackMessage }],
      })
      continue
    }

    const events: ChatStreamEvent[] = []
    const parts = Array.isArray(item.parts)
      ? item.parts
      : Array.isArray(item.content)
        ? item.content
        : null

    let textBuffer: string[] = []
    let segmentSeq = 0
    const flushTextBuffer = (): void => {
      if (textBuffer.length === 0) return
      const joined = textBuffer.join('\n\n').trim()
      textBuffer = []
      if (joined.length === 0) return
      segmentSeq += 1
      const segId = segmentSeq === 1 ? id : `${id}-t${segmentSeq}`
      const msg = sanitizeChildHistoryMessage(
        { id: segId, role: 'assistant', text: joined, ...(atRaw !== undefined ? { at: atRaw } : {}) },
        index,
        fallbackIso,
      )
      events.push({ type: 'message', message: msg })
    }

    if (parts !== null && parts.length > 0) {
      for (const part of parts) {
        if (!isRecord(part)) continue
        const partType = stringField(part.type)
        if (partType === undefined || partType === 'text') {
          const text = stringField(part.text)
          if (text !== undefined && text.trim().length > 0) textBuffer.push(text)
          continue
        }
        if (partType === 'reasoning') {
          flushTextBuffer()
          const reasoningText = (stringField(part.text) ?? stringField(part.reasoning))?.trim()
          if (reasoningText !== undefined && reasoningText.length > 0) {
            reasoningSeq += 1
            const blockId = `sub-reason-${reasoningSeq}`
            events.push({
              type: 'reasoning_delta',
              text: truncate(reasoningText, OPENCODE_CHILD_REASONING_LIMIT),
              blockId,
            })
            const durationMs = resolvePartDurationMs(part)
            if (durationMs !== undefined) {
              events.push({ type: 'reasoning_end', blockId, durationMs })
            }
          }
          continue
        }
        if (partType === 'tool' || partType === 'tool_use' || partType === 'tool-invocation') {
          flushTextBuffer()
          const name =
            stringField(part.name) ?? stringField(part.tool) ?? stringField(part.toolName)
          if (name === undefined) continue
          const state = isRecord(part.state) ? part.state : null
          const input =
            part.input ?? part.args ?? (state !== null ? (state.input ?? state.args) : undefined)
          const metadata = state !== null ? state.metadata : part.metadata
          const output = resolveChildToolOutput(part, state)
          const status = resolveChildToolStatus(part, state)
          const durationMs = resolvePartDurationMs(state) ?? resolvePartDurationMs(part)
          const presentation = toolPresentation(name, input, metadata)
          fallbackToolSeq += 1
          const rawToolId =
            stringField(part.callID) ??
            stringField(part.id) ??
            stringField(part.toolCallId) ??
            `${id}-tool-${fallbackToolSeq}`
          const toolId = rawToolId.slice(0, 128)
          const inputText = stringifyChildValue(input)
          const rawChildRef =
            isSubagentTool(name)
              ? ((isRecord(metadata) ? stringField(metadata.sessionID) : undefined) ??
                  extractSubagentSessionFromOutput(output))
              : undefined
          const childRef =
            rawChildRef !== undefined && rawChildRef.length <= 128 ? rawChildRef : undefined
          events.push({
            type: 'tool_call',
            id: toolId,
            name: name.slice(0, 128),
            status,
            summary: summariseTool(name, input).slice(0, MAX_CHAT_TEXT_CHARS),
            ...(inputText !== undefined ? { input: inputText } : {}),
            ...(output !== undefined ? { output } : {}),
            ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
            ...(presentation.detail !== undefined ? { detail: presentation.detail } : {}),
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(childRef !== undefined ? { childRef } : {}),
          })
          for (const file of diffFiles(metadata)) {
            events.push({
              type: 'file_diff',
              path: file.file,
              added: file.additions ?? 0,
              removed: file.deletions ?? 0,
              ...(file.patch !== undefined && file.patch.length > 0
                ? { patch: truncate(file.patch, OPENCODE_CHILD_TOOL_TEXT_LIMIT) }
                : {}),
            })
          }
        }
      }
      flushTextBuffer()
    } else if (fallbackMessage !== undefined) {
      events.push({ type: 'message', message: fallbackMessage })
    }

    if (fallbackMessage === undefined && events.length === 0) continue
    entries.push({
      ...(fallbackMessage !== undefined ? { message: fallbackMessage } : {}),
      events,
    })
  }
  return entries
}

/** 按时间正序拉取 OpenCode 子会话的结构化历史条目（自动跟随 `cursor.next` 翻页）。 */
export async function fetchChildHistoryEntriesAsc(
  http: {
    request: (
      method: 'GET',
      path: string,
      body?: unknown,
    ) => Promise<{ status: number; body: string }>
    parseJson: (text: string) => unknown
  },
  sessionId: string,
  fallbackIso: string,
  maxPages = OPENCODE_MESSAGES_MAX_PAGES,
): Promise<{ ok: true; entries: ChildHistoryEntry[] } | { ok: false; status: number }> {
  const encoded = encodeURIComponent(sessionId)
  const entries: ChildHistoryEntry[] = []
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
    entries.push(...extractChildHistoryEntries(parsed, fallbackIso))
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
  return { ok: true, entries }
}
