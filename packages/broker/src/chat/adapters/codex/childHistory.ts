import { readFile, stat } from 'node:fs/promises'

import type { ChatChildHistoryResponse, ChatStreamEvent } from '@starhive/protocol'

import {
  paginateChildHistoryEntries,
  sanitizeChildHistoryMessage,
  type ChildHistoryEntry,
} from '../shared/childHistory.js'
import { isRecord } from '../shared/parse.js'
import { mapCodexItem } from './items.js'

const CHILD_HISTORY_CACHE_TTL_MS = 10_000
const CHILD_HISTORY_CACHE_MAX = 8
const MAX_ROLLOUT_HISTORY_BYTES = 16 * 1024 * 1024
const VALID_THREAD_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/

function extractUserInputText(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    if (!isRecord(part)) continue
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim().length > 0) {
      parts.push(part.text)
    } else if (part.type === 'mention' && typeof part.path === 'string' && part.path.length > 0) {
      parts.push(`@${part.path}`)
    } else if (part.type === 'skill' && typeof part.name === 'string' && part.name.length > 0) {
      parts.push(`$${part.name}`)
    }
  }
  return parts.join('\n').trim()
}

function adapterEventToChildStreamEvent(event: ReturnType<typeof mapCodexItem>['events'][number]): ChatStreamEvent | null {
  if (event.type === 'tool_call') {
    return {
      type: 'tool_call',
      id: event.id,
      name: event.name,
      status: event.status,
      summary: event.summary,
      ...(event.input !== undefined ? { input: event.input } : {}),
      ...(event.output !== undefined ? { output: event.output } : {}),
      ...(event.kind !== undefined ? { kind: event.kind } : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
    }
  }
  if (event.type === 'file_diff') {
    return {
      type: 'file_diff',
      path: event.path,
      added: event.added,
      removed: event.removed,
      ...(event.patch !== undefined ? { patch: event.patch } : {}),
    }
  }
  return null
}

/** 从 Codex `thread/read` (`includeTurns: true`) 的 `thread` 对象解析有序子会话历史条目。 */
export function parseCodexThreadHistory(
  thread: unknown,
  fallbackIso: string,
): ChildHistoryEntry[] {
  if (!isRecord(thread) || !Array.isArray(thread.turns)) return []
  const entries: ChildHistoryEntry[] = []
  let index = 0
  for (const turn of thread.turns) {
    if (!isRecord(turn) || !Array.isArray(turn.items)) continue
    const turnTimestamp =
      typeof turn.createdAt === 'string' || typeof turn.createdAt === 'number'
        ? turn.createdAt
        : undefined
    for (const item of turn.items) {
      if (!isRecord(item) || typeof item.type !== 'string') continue
      const itemId = typeof item.id === 'string' && item.id.length > 0 ? item.id : undefined
      if (item.type === 'userMessage') {
        const text = extractUserInputText(item.content)
        if (text.length === 0) continue
        const msg = sanitizeChildHistoryMessage(
          { ...(itemId !== undefined ? { id: itemId } : {}), role: 'user', text, at: turnTimestamp },
          index++,
          fallbackIso,
        )
        entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
        continue
      }
      if (item.type === 'agentMessage') {
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (text.length === 0) continue
        const msg = sanitizeChildHistoryMessage(
          { ...(itemId !== undefined ? { id: itemId } : {}), role: 'assistant', text, at: turnTimestamp },
          index++,
          fallbackIso,
        )
        entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
        continue
      }
      const mapped = mapCodexItem({ item }, true)
      const streamEvents = mapped.events
        .map(adapterEventToChildStreamEvent)
        .filter((ev): ev is ChatStreamEvent => ev !== null)
      if (streamEvents.length > 0) {
        entries.push({ events: streamEvents })
      }
    }
  }
  return entries
}

function extractRolloutMessageText(content: unknown): string {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!isRecord(item)) continue
    if (typeof item.text === 'string' && item.text.trim().length > 0) {
      parts.push(item.text.trim())
    }
  }
  return parts.join('\n').trim()
}

/** 从 Codex 子线程 rollout JSONL 兜底解析历史消息（当 `thread/read` 未内嵌 turns 时）。 */
export async function readCodexRolloutHistory(
  rolloutPath: string,
  fallbackIso: string,
): Promise<ChildHistoryEntry[]> {
  if (rolloutPath.length === 0) return []
  try {
    const info = await stat(rolloutPath)
    if (!info.isFile() || info.size === 0 || info.size > MAX_ROLLOUT_HISTORY_BYTES) return []
    const raw = await readFile(rolloutPath, 'utf8')
    const entries: ChildHistoryEntry[] = []
    let index = 0
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        continue
      }
      if (!isRecord(parsed)) continue
      const timestamp =
        typeof parsed.timestamp === 'string' || typeof parsed.timestamp === 'number'
          ? parsed.timestamp
          : undefined
      if (parsed.type === 'response_item' && isRecord(parsed.payload)) {
        const payload = parsed.payload
        if (payload.type === 'message') {
          const rawRole = typeof payload.role === 'string' ? payload.role : ''
          const role: 'user' | 'assistant' | null =
            rawRole === 'user' ? 'user' : rawRole === 'assistant' ? 'assistant' : null
          if (role === null) continue
          const text = extractRolloutMessageText(payload.content)
          if (text.length === 0) continue
          const msg = sanitizeChildHistoryMessage(
            { role, text, at: timestamp },
            index++,
            fallbackIso,
          )
          entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
        }
      } else if (parsed.type === 'event_msg' && isRecord(parsed.payload)) {
        const payload = parsed.payload
        if (payload.type === 'user_message' && typeof payload.message === 'string') {
          const text = payload.message.trim()
          if (text.length === 0) continue
          const msg = sanitizeChildHistoryMessage(
            { role: 'user', text, at: timestamp },
            index++,
            fallbackIso,
          )
          entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
        } else if (payload.type === 'agent_message' && typeof payload.message === 'string') {
          const text = payload.message.trim()
          if (text.length === 0) continue
          const msg = sanitizeChildHistoryMessage(
            { role: 'assistant', text, at: timestamp },
            index++,
            fallbackIso,
          )
          entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
        }
      }
    }
    return entries
  } catch {
    return []
  }
}

export class CodexChildHistoryReader {
  private readonly cache = new Map<string, { entries: ChildHistoryEntry[]; fetchedAt: number }>()

  constructor(
    private readonly requestThreadRead: (childThreadId: string, includeTurns: boolean) => Promise<unknown>,
  ) {}

  clear(): void {
    this.cache.clear()
  }

  async read(req: { childRef: string; cursor?: string }): Promise<ChatChildHistoryResponse> {
    if (!VALID_THREAD_ID_RE.test(req.childRef)) {
      throw new Error('无效的 Codex 子会话引用')
    }
    const nowMs = Date.now()
    const cached = req.cursor !== undefined ? this.cache.get(req.childRef) : undefined
    let entries: ChildHistoryEntry[]
    if (cached !== undefined && nowMs - cached.fetchedAt <= CHILD_HISTORY_CACHE_TTL_MS) {
      entries = cached.entries
    } else {
      const fallbackIso = new Date(nowMs).toISOString()
      const result = await this.requestThreadRead(req.childRef, true)
      const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
      if (thread === null) {
        throw new Error('子会话记录不存在')
      }
      entries = parseCodexThreadHistory(thread, fallbackIso)
      if (entries.length === 0 && typeof thread.path === 'string' && thread.path.length > 0) {
        entries = await readCodexRolloutHistory(thread.path, fallbackIso)
      }
      this.cache.delete(req.childRef)
      this.cache.set(req.childRef, { entries, fetchedAt: nowMs })
      if (this.cache.size > CHILD_HISTORY_CACHE_MAX) {
        const oldest = this.cache.keys().next().value
        if (oldest !== undefined) this.cache.delete(oldest)
      }
    }
    return paginateChildHistoryEntries(entries, req.cursor)
  }
}
