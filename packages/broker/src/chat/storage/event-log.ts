import { randomUUID } from 'node:crypto'
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'

import {
  MAX_TEXT_FRAME_BYTES,
  chatStreamEventSchema,
  type ChatStreamEvent,
} from '@starhive/protocol'

import type { Logger } from '../../log.js'
import { chatPaths, ensureChatDir, type LoggedChatEvent } from './paths.js'
import { compactLoggedEventsForLazy } from './lazy-compact.js'

export interface ChatLogReadResult {
  events: LoggedChatEvent[]
  lastSeq: number
  truncated: boolean
  /** 未来格式事件（schema 校验失败）的 seq；保留在文件里，但不应用到状态。 */
  unknownSeqs: number[]
  unknownCount: number
  /** 检测到的非单调递增（重复或倒退）seq 列表（用于诊断双写撞号异常）。 */
  nonMonotonicSeqs?: number[]
}

type ParsedLogLine =
  | { kind: 'event'; entry: LoggedChatEvent }
  | { kind: 'unknown'; seq: number }
  | { kind: 'bad' }

function parseLoggedLine(line: string): ParsedLogLine {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return { kind: 'bad' }
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { kind: 'bad' }
  const record = raw as Record<string, unknown>
  const seq = record.seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return { kind: 'bad' }
  const event = record.event
  if (typeof event !== 'object' || event === null || Array.isArray(event)) return { kind: 'bad' }
  if (typeof (event as Record<string, unknown>).type !== 'string') return { kind: 'bad' }
  const parsed = chatStreamEventSchema.safeParse(event)
  // 未来版本写的未知 type / 未知字段：保留原行、计入 seq，但不应用。
  if (!parsed.success) return { kind: 'unknown', seq }
  return { kind: 'event', entry: { seq, event: parsed.data } }
}

/** 历史分页与回放时单个 file_diff.patch 预览上限（完整 diff 由 Monaco 经 git.diffBase 打开）。 */
const REPLAY_DIFF_PATCH_LIMIT = 8 * 1024
/** 逆向分页读盘块大小（2 MiB）：保证大日志只需读尾部少量字节即可返回最近若干轮。 */
const HISTORY_READ_CHUNK_BYTES = 2 * 1024 * 1024
export const HISTORY_PAGE_DEFAULT_TURNS = 8
export const HISTORY_PAGE_DEFAULT_BYTES = 512 * 1024
/** 单页硬上限严格低于单帧 WS 上限（1 MiB），给 JSON 数组与 RPC 响应信封留足余量。 */
export const HISTORY_PAGE_HARD_MAX_BYTES = 768 * 1024
const HISTORY_PAGE_FRAME_SAFETY_CAP = MAX_TEXT_FRAME_BYTES - 128 * 1024

export interface ChatLogPageResult {
  events: LoggedChatEvent[]
  unknownSeqs: number[]
  hasMore: boolean
  oldestSeq?: number
}

/** 回放/历史分页时裁剪超长内联 patch，避免单条 file_diff 撑爆单页预算。 */
export function compactEventForReplay(event: ChatStreamEvent): ChatStreamEvent {
  if (
    event.type === 'file_diff' &&
    event.patch !== undefined &&
    event.patch.length > REPLAY_DIFF_PATCH_LIMIT
  ) {
    const slice = event.patch.slice(0, REPLAY_DIFF_PATCH_LIMIT)
    const cut = slice.lastIndexOf('\n')
    return { ...event, patch: cut > 256 ? slice.slice(0, cut + 1) : slice }
  }
  return event
}

function extractQuickSeq(line: string): number | undefined {
  const match = /^\{\s*"seq"\s*:\s*(\d+)/.exec(line)
  if (match?.[1] === undefined) return undefined
  const value = Number(match[1])
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/**
 * 从 events.jsonl 尾部逆向按轮次/字节分页读取事件（不加载整文件到内存、不截断 UTF-8 多字节字符）。
 *
 * - 只返回 `seq < beforeSeq` 且 `seq >= minSeq` 的事件，最终按 seq 升序输出。
 * - 默认最多取 `maxTurns` 个用户轮次或 `maxBytes`（尽量对齐到用户消息边界，避免把单轮拆半）。
 * - `hasMore` 精确指示在 `oldestSeq` 之前是否仍有满足 `seq >= minSeq` 的有效历史行。
 */
export async function readChatLogPage(
  root: string,
  chatId: string,
  options: {
    beforeSeq?: number
    minSeq?: number
    maxTurns?: number
    maxBytes?: number
    hardMaxBytes?: number
    lazyMode?: boolean
  } = {},
): Promise<ChatLogPageResult> {
  const beforeSeq = options.beforeSeq
  const minSeq = options.minSeq ?? 1
  const maxTurns = options.maxTurns ?? HISTORY_PAGE_DEFAULT_TURNS
  const lazyMode = options.lazyMode === true
  const maxBytes = options.maxBytes ?? HISTORY_PAGE_DEFAULT_BYTES
  const requestedHardMax =
    options.hardMaxBytes ?? Math.max(maxBytes, HISTORY_PAGE_HARD_MAX_BYTES)
  const hardMaxBytes = Math.min(requestedHardMax, HISTORY_PAGE_FRAME_SAFETY_CAP)
  const rawScanMaxBytes = lazyMode ? Math.max(maxBytes, 4 * 1024 * 1024) : maxBytes
  const rawScanHardMaxBytes = lazyMode ? Math.max(hardMaxBytes, 8 * 1024 * 1024) : hardMaxBytes
  const paths = chatPaths(root, chatId)

  let handle
  try {
    handle = await open(paths.eventsPath, 'r')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], unknownSeqs: [], hasMore: false }
    }
    throw error
  }

  const revEvents: LoggedChatEvent[] = []
  const revUnknownSeqs: number[] = []
  const seenUserMessageKeys = new Set<string>()
  let oldestSeq: number | undefined
  let hasMore = false
  let bytes = 0
  let userTurns = 0
  let reachedLimit = false
  let stopReading = false

  try {
    const fileSize = (await handle.stat()).size
    if (fileSize === 0) return { events: [], unknownSeqs: [], hasMore: false }

    let pos = fileSize
    let trailing: Buffer = Buffer.alloc(0)

    while (pos > 0 && !stopReading) {
      const readLen = Math.min(HISTORY_READ_CHUNK_BYTES, pos)
      const chunkStart = pos - readLen
      const chunk = Buffer.allocUnsafe(readLen)
      let filled = 0
      while (filled < readLen) {
        const { bytesRead } = await handle.read(chunk, filled, readLen - filled, chunkStart + filled)
        if (bytesRead <= 0) break
        filled += bytesRead
      }
      pos = chunkStart
      const slice = filled === readLen ? chunk : chunk.subarray(0, filled)
      const combined = trailing.length > 0 ? Buffer.concat([slice, trailing]) : slice

      let complete: Buffer
      if (chunkStart > 0) {
        const firstNl = combined.indexOf(0x0a)
        if (firstNl < 0) {
          trailing = combined
          continue
        }
        trailing = combined.subarray(0, firstNl)
        complete = combined.subarray(firstNl + 1)
      } else {
        trailing = Buffer.alloc(0)
        complete = combined
      }

      const lines = complete.toString('utf8').split('\n')
      for (let index = lines.length - 1; index >= 0; index -= 1) {
        const line = lines[index]
        if (line === undefined || line.trim().length === 0) continue
        const quickSeq = extractQuickSeq(line)
        if (quickSeq !== undefined) {
          if (beforeSeq !== undefined && quickSeq >= beforeSeq) continue
          if (quickSeq < minSeq) {
            stopReading = true
            break
          }
          if (oldestSeq !== undefined && quickSeq >= oldestSeq) continue
        }
        if (reachedLimit) {
          const probe = parseLoggedLine(line)
          if (probe.kind === 'bad') continue
          const probeSeq = probe.kind === 'event' ? probe.entry.seq : probe.seq
          if (beforeSeq !== undefined && probeSeq >= beforeSeq) continue
          if (probeSeq < minSeq) {
            stopReading = true
            break
          }
          hasMore = true
          stopReading = true
          break
        }

        const parsed = parseLoggedLine(line)
        if (parsed.kind === 'bad') continue
        const seq = parsed.kind === 'event' ? parsed.entry.seq : parsed.seq
        if (beforeSeq !== undefined && seq >= beforeSeq) continue
        if (seq < minSeq) {
          stopReading = true
          break
        }
        if (oldestSeq !== undefined && seq >= oldestSeq) continue

        if (parsed.kind === 'event') {
          const compactEvent = lazyMode ? parsed.entry.event : compactEventForReplay(parsed.entry.event)
          const entry: LoggedChatEvent = { seq, event: compactEvent }
          const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 1
          if (
            (revEvents.length > 0 || revUnknownSeqs.length > 0) &&
            bytes + entryBytes > rawScanHardMaxBytes
          ) {
            hasMore = true
            stopReading = true
            break
          }
          oldestSeq = seq
          revEvents.push(entry)
          bytes += entryBytes
          const isUserMsg =
            compactEvent.type === 'message' && compactEvent.message.role === 'user'
          const userKey = isUserMsg
            ? compactEvent.message.id !== undefined && compactEvent.message.id.length > 0
              ? `id:${compactEvent.message.id}`
              : compactEvent.message.clientMessageId !== undefined
                ? `cid:${compactEvent.message.clientMessageId}`
                : undefined
            : undefined
          const isNewUserTurn =
            isUserMsg && (userKey === undefined || !seenUserMessageKeys.has(userKey))
          if (userKey !== undefined) seenUserMessageKeys.add(userKey)
          if (isNewUserTurn) userTurns += 1
          if (
            userTurns >= maxTurns ||
            (bytes >= rawScanMaxBytes && isNewUserTurn) ||
            bytes >= rawScanHardMaxBytes
          ) {
            reachedLimit = true
          }
        } else {
          const entryBytes = 64
          if (
            (revEvents.length > 0 || revUnknownSeqs.length > 0) &&
            bytes + entryBytes > rawScanHardMaxBytes
          ) {
            hasMore = true
            stopReading = true
            break
          }
          oldestSeq = seq
          revUnknownSeqs.push(seq)
          bytes += entryBytes
          if (bytes >= rawScanHardMaxBytes) reachedLimit = true
        }
      }
    }
  } finally {
    await handle.close()
  }

  revEvents.reverse()
  revUnknownSeqs.reverse()

  if (!lazyMode) {
    return {
      events: revEvents,
      unknownSeqs: revUnknownSeqs,
      hasMore,
      ...(oldestSeq !== undefined ? { oldestSeq } : {}),
    }
  }

  const compactedEvents = await compactLoggedEventsForLazy(root, chatId, revEvents)
  // 压缩完成后按实际传输硬上限从新到旧裁剪，确保严格低于 1 MiB 帧预算。
  type TaggedEntry =
    | { kind: 'event'; seq: number; item: LoggedChatEvent; bytes: number }
    | { kind: 'unknown'; seq: number; bytes: number }
  const combined: TaggedEntry[] = [
    ...compactedEvents.map(item => ({
      kind: 'event' as const,
      seq: item.seq,
      item,
      bytes: Buffer.byteLength(JSON.stringify(item), 'utf8') + 1,
    })),
    ...revUnknownSeqs.map(seq => ({ kind: 'unknown' as const, seq, bytes: 64 })),
  ]
  combined.sort((a, b) => a.seq - b.seq)

  let usedBytes = 0
  let cutIndex = 0
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const entry = combined[i]!
    if (usedBytes + entry.bytes > hardMaxBytes && i < combined.length - 1) {
      cutIndex = i + 1
      hasMore = true
      break
    }
    usedBytes += entry.bytes
  }
  const kept = cutIndex > 0 ? combined.slice(cutIndex) : combined
  const finalEvents = kept
    .filter((entry): entry is Extract<TaggedEntry, { kind: 'event' }> => entry.kind === 'event')
    .map(entry => entry.item)
  const finalUnknowns = kept
    .filter((entry): entry is Extract<TaggedEntry, { kind: 'unknown' }> => entry.kind === 'unknown')
    .map(entry => entry.seq)
  const finalOldest = kept[0]?.seq ?? oldestSeq

  return {
    events: finalEvents,
    unknownSeqs: finalUnknowns,
    hasMore,
    ...(finalOldest !== undefined ? { oldestSeq: finalOldest } : {}),
  }
}

function corruptBackupPath(eventsPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${eventsPath}.corrupt-${stamp}`
}

export interface ReadChatLogOptions {
  /**
   * 是否允许在检测到尾部坏行时备份并原子重写 `events.jsonl`。
   * 默认 `false`（严格只读）；仅允许持有 `host.lock` 的 AgentHost 启动恢复时开启，
   * 避免 Broker 并发只读路径在写入窗口内截断正在追加的事件。
   */
  repair?: boolean
  /** `repair` 的兼容别名（与 `repair` 等价）。 */
  repairTail?: boolean
  /** 可选结构化告警日志器（检测到非递增/撞号 seq 时输出告警）。 */
  logger?: Logger
}

/**
 * 读取 jsonl，容忍未来格式；默认严格只读（绝不修改磁盘文件）。
 *
 * 仅当 `options.repair === true` 或 `options.repairTail === true` 且存在尾部坏行时，
 * 先备份原始字节为 `events.jsonl.corrupt-<时间戳>`，再通过 `temp -> fsync -> rename` 原子替换。
 */
export async function readChatLog(
  root: string,
  chatId: string,
  options: ReadChatLogOptions = {},
): Promise<ChatLogReadResult> {
  const paths = chatPaths(root, chatId)
  let buffer: Buffer
  try {
    buffer = await readFile(paths.eventsPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], lastSeq: 0, truncated: false, unknownSeqs: [], unknownCount: 0 }
    }
    throw error
  }
  const events: LoggedChatEvent[] = []
  const unknownSeqs: number[] = []
  const nonMonotonicSeqs: number[] = []
  const keptLines: string[] = []
  const lines = buffer.toString('utf8').split('\n')
  let previousSeq = 0
  let lastAccepted = -1
  let lastBad = -1
  for (const [index, line] of lines.entries()) {
    if (line === undefined || line.trim().length === 0) continue
    const parsed = parseLoggedLine(line)
    const seq = parsed.kind === 'bad' ? null : parsed.kind === 'event' ? parsed.entry.seq : parsed.seq
    if (seq === null || seq <= previousSeq) {
      if (seq !== null && seq <= previousSeq) {
        nonMonotonicSeqs.push(seq)
        options.logger?.warn(
          JSON.stringify({
            event: 'chat_log_non_monotonic_seq',
            chatId,
            lineNumber: index + 1,
            seq,
            previousSeq,
            eventType: parsed.kind === 'event' ? parsed.entry.event.type : parsed.kind,
          }),
        )
      }
      lastBad = index
      continue
    }
    if (parsed.kind === 'event') {
      previousSeq = seq
      events.push(parsed.entry)
    } else {
      previousSeq = seq
      unknownSeqs.push(seq)
    }
    keptLines.push(line)
    lastAccepted = index
  }
  const truncated = lastBad > lastAccepted
  if (truncated && (options.repair === true || options.repairTail === true)) {
    // 先备份原始字节（含中间坏行），再通过 temp -> fsync -> rename 原子替换为合法前缀。
    await writeFile(corruptBackupPath(paths.eventsPath), buffer, { mode: 0o600 })
    const repaired = keptLines.length > 0 ? `${keptLines.join('\n')}\n` : ''
    const tempPath = `${paths.eventsPath}.repair-${process.pid}-${randomUUID()}`
    const handle = await open(tempPath, 'w', 0o600)
    try {
      if (repaired.length > 0) {
        await handle.writeFile(repaired, 'utf8')
      }
      await handle.sync()
    } catch (error) {
      await handle.close().catch(() => undefined)
      await unlink(tempPath).catch(() => undefined)
      throw error
    }
    await handle.close()
    try {
      await rename(tempPath, paths.eventsPath)
    } catch (error) {
      await unlink(tempPath).catch(() => undefined)
      throw error
    }
  }
  return {
    events,
    lastSeq: previousSeq,
    truncated,
    unknownSeqs,
    unknownCount: unknownSeqs.length,
    ...(nonMonotonicSeqs.length > 0 ? { nonMonotonicSeqs } : {}),
  }
}

/** 先写日志（fsync）再发布；调用方保证 seq 单调。 */
export async function appendChatEvent(
  root: string,
  chatId: string,
  seq: number,
  event: ChatStreamEvent,
): Promise<void> {
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.eventsPath, 'a', 0o600)
  try {
    await handle.write(`${JSON.stringify({ seq, event })}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function appendChatEvents(
  root: string,
  chatId: string,
  entries: readonly LoggedChatEvent[],
): Promise<void> {
  if (entries.length === 0) return
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.eventsPath, 'a', 0o600)
  try {
    for (const entry of entries) {
      await handle.write(`${JSON.stringify(entry)}\n`)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function chatLogSize(root: string, chatId: string): Promise<number> {
  try {
    return (await stat(chatPaths(root, chatId).eventsPath)).size
  } catch {
    return 0
  }
}
