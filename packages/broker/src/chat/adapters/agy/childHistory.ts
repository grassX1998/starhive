import { open } from 'node:fs/promises'

import {
  MAX_CHAT_DELTA_CHARS,
  type ChatChildHistoryResponse,
  type ChatStreamEvent,
} from '@starhive/protocol'

import { isValidAgyConversationId, resolveAgyBrainDir } from '../../shared/planEnv.js'
import {
  paginateChildHistoryEntries,
  sanitizeChildHistoryMessage,
  type ChildHistoryEntry,
} from '../shared/childHistory.js'
import { isRecord, safeJson, stringField, truncate } from '../shared/parse.js'
import { resolveSafeAgyFileAsync } from './subagentDisk.js'

const TRANSCRIPT_OUTPUT_LIMIT = 4_000
const SUMMARY_LIMIT = 200
/** 单份子会话 transcript.jsonl 的最大读取字节数（32 MiB），超大时仅解析尾部窗口以防 OOM。 */
export const MAX_AGY_TRANSCRIPT_BYTES = 32 * 1024 * 1024
const CHILD_HISTORY_CACHE_MAX = 32
const CHILD_HISTORY_CACHE_TTL_MS = 30_000

interface CachedChildHistory {
  mtimeMs: number
  size: number
  cachedAt: number
  entries: ChildHistoryEntry[]
}

const childHistoryCache = new Map<string, CachedChildHistory>()

/** 仅供测试清理子会话历史缓存。 */
export function clearAgyChildHistoryCache(): void {
  childHistoryCache.clear()
}

function unwrapSystemMessagePrompt(raw: string): string {
  const backtickMatch = /\[Message\][^\n]*?content=`([\s\S]*?)`(?:\s*<\/SYSTEM_MESSAGE>|\s*$)/.exec(raw)
  if (backtickMatch?.[1] !== undefined && backtickMatch[1].trim().length > 0) {
    return backtickMatch[1].trim()
  }
  const plainMatch = /\[Message\][^\n]*?content=([\s\S]*?)(?:\s*<\/SYSTEM_MESSAGE>|\s*$)/.exec(raw)
  if (plainMatch?.[1] !== undefined && plainMatch[1].trim().length > 0) {
    return plainMatch[1].trim()
  }
  const inner = /<SYSTEM_MESSAGE>([\s\S]*?)<\/SYSTEM_MESSAGE>/.exec(raw)
  if (inner?.[1] !== undefined && inner[1].trim().length > 0) return inner[1].trim()
  return raw.trim()
}

function summarizeTranscriptToolCall(name: string, args: unknown): string {
  if (!isRecord(args)) return `调用工具 ${name}`
  const pick = (keys: readonly string[]): string | undefined => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value.trim().length > 0) {
        return value.trim().replace(/^"(.*)"$/, '$1')
      }
    }
    return undefined
  }
  const summary = pick(['toolSummary', 'CommandLine', 'Path', 'Query', 'Pattern', 'Url'])
  return summary !== undefined ? truncate(`${name}: ${summary}`, SUMMARY_LIMIT) : `调用工具 ${name}`
}

/**
 * 解析 Antigravity 子会话 `transcript.jsonl` 为结构化 `ChildHistoryEntry[]`。
 * 同时兼容：
 * 1. Antigravity 真实落盘格式（`SYSTEM_MESSAGE` / `USER_INPUT` / `PLANNER_RESPONSE` + 配对 `GENERIC` 工具输出）；
 * 2. 旧测试/简化格式（`{ role: 'user'|'assistant', text|content, timestamp|at }`）。
 */
export function parseAgyTranscriptEntries(raw: string): ChildHistoryEntry[] {
  const entries: ChildHistoryEntry[] = []
  const fallbackIso = new Date().toISOString()
  let index = 0
  let pendingToolEvents: Array<Extract<ChatStreamEvent, { type: 'tool_call' }>> = []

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

    const nativeType = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : ''
    if (nativeType === 'GENERIC') {
      const nextTool = pendingToolEvents.shift()
      const output = typeof parsed.content === 'string' ? parsed.content.trim() : ''
      if (nextTool !== undefined && output.length > 0) {
        nextTool.output = truncate(output, TRANSCRIPT_OUTPUT_LIMIT)
      }
      continue
    }

    if (nativeType === 'SYSTEM_MESSAGE' || nativeType === 'USER_INPUT') {
      pendingToolEvents = []
      const rawContent = typeof parsed.content === 'string' ? parsed.content : ''
      const clean =
        nativeType === 'SYSTEM_MESSAGE' ? unwrapSystemMessagePrompt(rawContent) : rawContent.trim()
      if (clean.length === 0) continue
      const at =
        typeof parsed.created_at === 'string' || typeof parsed.created_at === 'number'
          ? parsed.created_at
          : undefined
      const stepSuffix = typeof parsed.step_index === 'number' ? String(parsed.step_index) : String(index)
      const msg = sanitizeChildHistoryMessage(
        { id: `agy-u-${stepSuffix}`, role: 'user', text: clean, at },
        index++,
        fallbackIso,
      )
      entries.push({ message: msg, events: [{ type: 'message', message: msg }] })
      continue
    }

    if (nativeType === 'PLANNER_RESPONSE') {
      pendingToolEvents = []
      const stepSuffix = typeof parsed.step_index === 'number' ? String(parsed.step_index) : String(index)
      const at =
        typeof parsed.created_at === 'string' || typeof parsed.created_at === 'number'
          ? parsed.created_at
          : undefined
      const events: ChatStreamEvent[] = []
      const thinking = typeof parsed.thinking === 'string' ? parsed.thinking.trim() : ''
      if (thinking.length > 0) {
        const blockId = `agy-think-${stepSuffix}`.slice(0, 128)
        events.push({
          type: 'reasoning_delta',
          blockId,
          text: truncate(thinking, MAX_CHAT_DELTA_CHARS),
        })
        events.push({ type: 'reasoning_end', blockId, durationMs: 0 })
      }
      const toolCalls = Array.isArray(parsed.tool_calls) ? parsed.tool_calls.filter(isRecord) : []
      const failed = typeof parsed.status === 'string' && /ERROR|FAILED|CANCELLED/i.test(parsed.status)
      toolCalls.forEach((tc, tcIndex) => {
        const name = stringField(tc.name) ?? 'tool'
        const inputStr = tc.args !== undefined ? truncate(safeJson(tc.args), TRANSCRIPT_OUTPUT_LIMIT) : undefined
        const toolEvent: Extract<ChatStreamEvent, { type: 'tool_call' }> = {
          type: 'tool_call',
          id: `agy-tc-${stepSuffix}-${tcIndex}`.slice(0, 128),
          name: truncate(name, 128),
          status: failed ? 'failed' : 'succeeded',
          summary: summarizeTranscriptToolCall(name, tc.args),
          ...(inputStr !== undefined && inputStr.length > 0 ? { input: inputStr } : {}),
        }
        events.push(toolEvent)
        pendingToolEvents.push(toolEvent)
      })
      const content = typeof parsed.content === 'string' ? parsed.content.trim() : ''
      let message: ChildHistoryEntry['message']
      if (content.length > 0) {
        message = sanitizeChildHistoryMessage(
          { id: `agy-a-${stepSuffix}`, role: 'assistant', text: content, at },
          index++,
          fallbackIso,
        )
        events.push({ type: 'message', message })
      }
      if (message !== undefined || events.length > 0) {
        entries.push({ ...(message !== undefined ? { message } : {}), events })
      }
      continue
    }

    // 兼容旧格式：{ role: 'user'|'assistant', text|content, timestamp|at }
    const roleRaw =
      typeof parsed.role === 'string'
        ? parsed.role.toLowerCase()
        : typeof parsed.type === 'string'
          ? parsed.type.toLowerCase()
          : ''
    const role: 'user' | 'assistant' | null =
      roleRaw === 'user' || roleRaw === 'human'
        ? 'user'
        : roleRaw === 'assistant' || roleRaw === 'model' || roleRaw === 'agent'
          ? 'assistant'
          : null
    if (role === null) continue
    let text = ''
    if (typeof parsed.text === 'string') {
      text = parsed.text
    } else if (typeof parsed.content === 'string') {
      text = parsed.content
    } else if (Array.isArray(parsed.content)) {
      text = parsed.content
        .map(part => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
        .filter(part => part.length > 0)
        .join('\n')
    }
    const clean = text.trim()
    if (clean.length === 0) continue
    const at =
      typeof parsed.timestamp === 'string' || typeof parsed.timestamp === 'number'
        ? parsed.timestamp
        : typeof parsed.at === 'string' || typeof parsed.at === 'number'
          ? parsed.at
          : undefined
    const id = typeof parsed.id === 'string' ? parsed.id : `agy-child-${index}`
    const msg = sanitizeChildHistoryMessage({ id, role, text: clean, at }, index++, fallbackIso)
    entries.push({
      message: msg,
      events: [{ type: 'message', message: msg }],
    })
  }
  return entries
}

async function readBoundedTranscript(
  filePath: string,
  fileSize: number,
  maxBytes: number,
): Promise<string> {
  if (fileSize <= 0) return ''
  const readLen = Math.min(fileSize, maxBytes)
  const start = fileSize - readLen
  const handle = await open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, start + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    const slice = filled === readLen ? buf : buf.subarray(0, filled)
    if (start > 0) {
      const firstNl = slice.indexOf(0x0a)
      return firstNl >= 0 ? slice.subarray(firstNl + 1).toString('utf8') : slice.toString('utf8')
    }
    return slice.toString('utf8')
  } finally {
    await handle.close()
  }
}

/** 读取并分页返回 Antigravity 子会话历史（带边界/符号链接校验、32 MiB 上限与短时缓存）。 */
export async function readAgyChildHistory(req: {
  childRef: string
  cursor?: string
  maxBytes?: number
}): Promise<ChatChildHistoryResponse> {
  if (!isValidAgyConversationId(req.childRef)) return { messages: [] }
  const brainDir = resolveAgyBrainDir(req.childRef)
  if (brainDir === undefined) return { messages: [] }
  const safeFile = await resolveSafeAgyFileAsync(brainDir, [
    '.system_generated',
    'logs',
    'transcript.jsonl',
  ])
  if (safeFile === undefined) return { messages: [] }

  const maxBytes = Math.max(1024, req.maxBytes ?? MAX_AGY_TRANSCRIPT_BYTES)
  const cacheKey = `${safeFile.path}:${maxBytes}`
  const nowMs = Date.now()
  const cached = childHistoryCache.get(cacheKey)
  if (
    cached !== undefined &&
    cached.mtimeMs === safeFile.mtimeMs &&
    cached.size === safeFile.size &&
    nowMs - cached.cachedAt <= CHILD_HISTORY_CACHE_TTL_MS
  ) {
    return paginateChildHistoryEntries(cached.entries, req.cursor)
  }

  let raw: string
  try {
    raw = await readBoundedTranscript(safeFile.path, safeFile.size, maxBytes)
  } catch {
    return { messages: [] }
  }
  const entries = parseAgyTranscriptEntries(raw)
  childHistoryCache.delete(cacheKey)
  childHistoryCache.set(cacheKey, {
    mtimeMs: safeFile.mtimeMs,
    size: safeFile.size,
    cachedAt: nowMs,
    entries,
  })
  if (childHistoryCache.size > CHILD_HISTORY_CACHE_MAX) {
    const oldest = childHistoryCache.keys().next().value
    if (oldest !== undefined) childHistoryCache.delete(oldest)
  }
  return paginateChildHistoryEntries(entries, req.cursor)
}
