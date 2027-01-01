import { closeSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import { resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'
import {
  countToolCallsInLine,
  extractShortPromptTitle,
  type AgyTranscriptTail,
} from './subagentHelpers.js'

export const TRANSCRIPT_TAIL_WINDOW_BYTES = 128 * 1024
export const MAX_TRANSCRIPT_TAIL_WINDOW_BYTES = 2 * 1024 * 1024
const TRANSCRIPT_HEAD_WINDOW_BYTES = 16 * 1024
const TRANSCRIPT_RECENT_LIMIT = 3
export const MAX_STEP_SCAN_CHUNK_BYTES = 4 * 1024 * 1024

export type AgyTranscriptTailAsyncResult =
  | { kind: 'missing' }
  | { kind: 'unchanged'; mtimeMs: number; size: number }
  | { kind: 'read'; mtimeMs: number; size: number; tail: AgyTranscriptTail | undefined }

export type AgyTranscriptStepsAsyncResult =
  | { kind: 'missing' }
  | { kind: 'unchanged'; mtimeMs: number; size: number }
  | { kind: 'read'; mtimeMs: number; size: number; nextOffset: number; deltaSteps: number; reset: boolean }

export interface AgyTranscriptTerminalResult {
  status: 'succeeded' | 'failed' | 'cancelled'
  output?: string
}

/** 同步校验 `baseDir` 及逐级子路径均非符号链接且严格位于 `baseDir` 内，返回最终路径与元信息。 */
export function resolveSafeAgyFileSync(
  baseDir: string,
  segments: readonly string[],
  expectDir: boolean,
): { path: string; size: number; mtimeMs: number } | undefined {
  const root = resolve(baseDir)
  try {
    const rootStat = lstatSync(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined
  } catch {
    return undefined
  }
  let cursor = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return undefined
    }
    cursor = resolve(cursor, seg)
    const rel = relative(root, cursor)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
    let info
    try {
      info = lstatSync(cursor)
    } catch {
      return undefined
    }
    if (info.isSymbolicLink()) return undefined
    const isLast = i === segments.length - 1
    if (!isLast) {
      if (!info.isDirectory()) return undefined
    } else if (expectDir ? !info.isDirectory() : !info.isFile()) {
      return undefined
    } else {
      return { path: cursor, size: info.size, mtimeMs: info.mtimeMs }
    }
  }
  return undefined
}

/** 异步校验 `baseDir` 及逐级子路径均非符号链接且严格位于 `baseDir` 内，返回最终路径与 lstat。 */
export async function resolveSafeAgyFileAsync(
  baseDir: string,
  segments: readonly string[],
): Promise<{ path: string; size: number; mtimeMs: number } | undefined> {
  const root = resolve(baseDir)
  try {
    const rootStat = await lstat(root)
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return undefined
  } catch {
    return undefined
  }
  let cursor = root
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!
    if (seg.length === 0 || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\')) {
      return undefined
    }
    cursor = resolve(cursor, seg)
    const rel = relative(root, cursor)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return undefined
    let info
    try {
      info = await lstat(cursor)
    } catch {
      return undefined
    }
    if (info.isSymbolicLink()) return undefined
    const isLast = i === segments.length - 1
    if (!isLast) {
      if (!info.isDirectory()) return undefined
    } else if (!info.isFile()) {
      return undefined
    } else {
      return { path: cursor, size: info.size, mtimeMs: info.mtimeMs }
    }
  }
  return undefined
}

function decodeTailSlice(buf: Buffer, droppedHead: boolean): string {
  if (!droppedHead) return buf.toString('utf8')
  const firstNl = buf.indexOf(0x0a)
  if (firstNl < 0) return ''
  return buf.subarray(firstNl + 1).toString('utf8')
}

/** 从尾部文本窗口解析最近 1~3 条合法 JSON 对象（从尾向前扫描）。 */
export function parseAgyTranscriptTail(
  raw: string,
  fileSize = Buffer.byteLength(raw, 'utf8'),
): AgyTranscriptTail | undefined {
  const lines = raw.split(/\r?\n/)
  const reversed: Record<string, unknown>[] = []
  let lastLineRaw: string | undefined
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? ''
    if (trimmed.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue
      if (lastLineRaw === undefined) lastLineRaw = trimmed
      reversed.push(parsed)
      if (reversed.length >= TRANSCRIPT_RECENT_LIMIT) break
    } catch {
      // 忽略写入中的半行，继续向前找最近完整 JSON
    }
  }
  if (reversed.length === 0 || lastLineRaw === undefined) return undefined
  const recent = reversed.reverse()
  return { fileSize, lastLineRaw, last: recent[recent.length - 1]!, recent }
}

function buildWindowLadder(initialWindowBytes: number): number[] {
  const first = Math.max(1, initialWindowBytes)
  const ladder = [first]
  let next = first
  while (next < MAX_TRANSCRIPT_TAIL_WINDOW_BYTES) {
    next = Math.min(MAX_TRANSCRIPT_TAIL_WINDOW_BYTES, next * 4)
    if (next > ladder[ladder.length - 1]!) ladder.push(next)
  }
  return ladder
}

/** 同步读取子会话 transcript.jsonl 尾部窗口（128 KiB → 512 KiB → 2 MiB 自适应扩窗）的最后 1~3 条有效行。 */
export function readChildTranscriptTailSync(
  childConvId: string,
  windowBytes = TRANSCRIPT_TAIL_WINDOW_BYTES,
): AgyTranscriptTail | undefined {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return undefined
  const safeFile = resolveSafeAgyFileSync(
    childBrainDir,
    ['.system_generated', 'logs', 'transcript.jsonl'],
    false,
  )
  if (safeFile === undefined || safeFile.size <= 0) return undefined
  const fileSize = safeFile.size
  let fd: number | undefined
  try {
    fd = openSync(safeFile.path, 'r')
    for (const currentWindow of buildWindowLadder(windowBytes)) {
      const readLen = Math.min(currentWindow, fileSize)
      const start = fileSize - readLen
      const buf = Buffer.allocUnsafe(readLen)
      let filled = 0
      while (filled < readLen) {
        const n = readSync(fd, buf, filled, readLen - filled, start + filled)
        if (n <= 0) break
        filled += n
      }
      const text = decodeTailSlice(filled === readLen ? buf : buf.subarray(0, filled), start > 0)
      const parsed = parseAgyTranscriptTail(text, fileSize)
      if (parsed !== undefined || start === 0) return parsed
    }
    return undefined
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

/** 异步按尾部窗口读取子会话 transcript.jsonl 末 1~3 条有效行；超长末行自动扩窗（128 KiB → 512 KiB → 2 MiB）。 */
export async function readChildTranscriptTailAsync(
  childConvId: string,
  options: { windowBytes?: number; knownMtimeMs?: number; knownSize?: number } = {},
): Promise<AgyTranscriptTailAsyncResult> {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return { kind: 'missing' }
  const safeFile = await resolveSafeAgyFileAsync(childBrainDir, [
    '.system_generated',
    'logs',
    'transcript.jsonl',
  ])
  if (safeFile === undefined) return { kind: 'missing' }
  if (
    options.knownMtimeMs !== undefined &&
    options.knownSize !== undefined &&
    options.knownMtimeMs === safeFile.mtimeMs &&
    options.knownSize === safeFile.size
  ) {
    return { kind: 'unchanged', mtimeMs: safeFile.mtimeMs, size: safeFile.size }
  }
  if (safeFile.size <= 0) {
    return { kind: 'read', mtimeMs: safeFile.mtimeMs, size: safeFile.size, tail: undefined }
  }
  const initialWindow = options.windowBytes ?? TRANSCRIPT_TAIL_WINDOW_BYTES
  let handle
  try {
    handle = await open(safeFile.path, 'r')
    let tail: AgyTranscriptTail | undefined
    for (const currentWindow of buildWindowLadder(initialWindow)) {
      const readLen = Math.min(currentWindow, safeFile.size)
      const start = safeFile.size - readLen
      const buf = Buffer.allocUnsafe(readLen)
      let filled = 0
      while (filled < readLen) {
        const { bytesRead } = await handle.read(buf, filled, readLen - filled, start + filled)
        if (bytesRead <= 0) break
        filled += bytesRead
      }
      const text = decodeTailSlice(filled === readLen ? buf : buf.subarray(0, filled), start > 0)
      tail = parseAgyTranscriptTail(text, safeFile.size)
      if (tail !== undefined || start === 0) break
    }
    return { kind: 'read', mtimeMs: safeFile.mtimeMs, size: safeFile.size, tail }
  } catch {
    return { kind: 'missing' }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

function isErrorTranscriptStatus(status: string): boolean {
  return status === 'ERROR' || status === 'FAILED'
}

function isCancelledTranscriptStatus(status: string): boolean {
  return status === 'CANCELLED' || status === 'CANCELED'
}

function extractRecordText(record: Record<string, unknown>): string | undefined {
  return (
    stringField(record.content) ??
    stringField(record.output) ??
    stringField(record.error) ??
    stringField(record.message)
  )
}

function hasFinishToolCall(plannerRecord: Record<string, unknown>): boolean {
  if (!Array.isArray(plannerRecord.tool_calls)) return false
  return plannerRecord.tool_calls.some(
    call => isRecord(call) && typeof call.name === 'string' && call.name.toLowerCase() === 'finish',
  )
}

function extractFinishCallSummary(plannerRecord: Record<string, unknown>): string | undefined {
  if (!Array.isArray(plannerRecord.tool_calls)) return undefined
  for (const call of plannerRecord.tool_calls) {
    if (!isRecord(call) || typeof call.name !== 'string' || call.name.toLowerCase() !== 'finish') {
      continue
    }
    const args = isRecord(call.args) ? call.args : isRecord(call.arguments) ? call.arguments : undefined
    if (args !== undefined) {
      const text =
        stringField(args.summary) ??
        stringField(args.result) ??
        stringField(args.output) ??
        stringField(args.message)
      if (text !== undefined) return text
    }
  }
  return undefined
}

/**
 * 对齐 Antigravity 真实子会话 transcript 终态协议：
 * - `PLANNER_RESPONSE`：`ERROR/FAILED` → `failed`，`CANCELLED/CANCELED` → `cancelled`，`DONE` 且无 `tool_calls` → `succeeded`；
 * - `GENERIC`：`ERROR/FAILED` → `failed`，`CANCELLED/CANCELED` → `cancelled`；
 * - `run_workflow` Agent 收尾：`PLANNER_RESPONSE(DONE, tool_calls 含 finish)` 紧接 `GENERIC(DONE)` → `succeeded`。
 */
export function evaluateChildTranscriptTerminal(
  tail: AgyTranscriptTail,
): AgyTranscriptTerminalResult | undefined {
  const { last, recent } = tail
  const type = typeof last.type === 'string' ? last.type.toUpperCase() : ''
  const status = typeof last.status === 'string' ? last.status.toUpperCase() : ''

  if (type === 'PLANNER_RESPONSE') {
    if (isErrorTranscriptStatus(status)) {
      return { status: 'failed', output: extractRecordText(last) ?? '子代理执行失败' }
    }
    if (isCancelledTranscriptStatus(status)) {
      const output = extractRecordText(last)
      return { status: 'cancelled', ...(output !== undefined ? { output } : {}) }
    }
    const toolCalls = Array.isArray(last.tool_calls) ? last.tool_calls : []
    if (status === 'DONE' && toolCalls.length === 0) {
      const output = extractRecordText(last)
      return { status: 'succeeded', ...(output !== undefined ? { output } : {}) }
    }
    return undefined
  }

  if (type === 'GENERIC') {
    if (isErrorTranscriptStatus(status)) {
      return { status: 'failed', output: extractRecordText(last) ?? '子代理执行失败' }
    }
    if (isCancelledTranscriptStatus(status)) {
      const output = extractRecordText(last)
      return { status: 'cancelled', ...(output !== undefined ? { output } : {}) }
    }
    if (status === 'DONE') {
      for (let i = recent.length - 2; i >= 0; i -= 1) {
        const prev = recent[i]!
        const prevType = typeof prev.type === 'string' ? prev.type.toUpperCase() : ''
        if (prevType !== 'PLANNER_RESPONSE') continue
        const prevStatus = typeof prev.status === 'string' ? prev.status.toUpperCase() : ''
        if (prevStatus === 'DONE' && hasFinishToolCall(prev)) {
          const output =
            extractRecordText(last) ??
            extractFinishCallSummary(prev) ??
            extractRecordText(prev)
          return { status: 'succeeded', ...(output !== undefined ? { output } : {}) }
        }
        break
      }
    }
  }

  return undefined
}

function parseTitleFromHeadText(raw: string): string | undefined {
  let fallback: string | undefined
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
    const type = typeof parsed.type === 'string' ? parsed.type.toUpperCase() : ''
    const text = stringField(parsed.content) ?? stringField(parsed.prompt)
    const candidate = extractShortPromptTitle(text)
    if (candidate === undefined) continue
    if (type === 'USER_MESSAGE' || type === 'USER_INPUT' || type === 'SYSTEM_MESSAGE') {
      return candidate
    }
    fallback ??= candidate
  }
  return fallback
}

/** 同步读取子会话 transcript.jsonl 头部（≤16 KiB），提取首条 prompt / SYSTEM_MESSAGE 的短标题。 */
export function readChildTranscriptTitleSync(childConvId: string): string | undefined {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return undefined
  const safeFile = resolveSafeAgyFileSync(
    childBrainDir,
    ['.system_generated', 'logs', 'transcript.jsonl'],
    false,
  )
  if (safeFile === undefined || safeFile.size <= 0) return undefined
  const readLen = Math.min(TRANSCRIPT_HEAD_WINDOW_BYTES, safeFile.size)
  let fd: number | undefined
  try {
    fd = openSync(safeFile.path, 'r')
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const n = readSync(fd, buf, filled, readLen - filled, filled)
      if (n <= 0) break
      filled += n
    }
    return parseTitleFromHeadText(buf.subarray(0, filled).toString('utf8'))
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // ignore close error
      }
    }
  }
}

/** 异步读取子会话 transcript.jsonl 头部（≤16 KiB），提取首条 prompt / SYSTEM_MESSAGE 的短标题。 */
export async function readChildTranscriptTitleAsync(childConvId: string): Promise<string | undefined> {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return undefined
  const safeFile = await resolveSafeAgyFileAsync(childBrainDir, [
    '.system_generated',
    'logs',
    'transcript.jsonl',
  ])
  if (safeFile === undefined || safeFile.size <= 0) return undefined
  const readLen = Math.min(TRANSCRIPT_HEAD_WINDOW_BYTES, safeFile.size)
  let handle
  try {
    handle = await open(safeFile.path, 'r')
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    return parseTitleFromHeadText(buf.subarray(0, filled).toString('utf8'))
  } catch {
    return undefined
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

/** 增量按字节偏移扫描子会话 transcript.jsonl，累加 PLANNER_RESPONSE.tool_calls 数量。 */
export async function scanChildTranscriptStepsAsync(
  childConvId: string,
  options: { offset?: number; knownMtimeMs?: number; knownSize?: number } = {},
): Promise<AgyTranscriptStepsAsyncResult> {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return { kind: 'missing' }
  const safeFile = await resolveSafeAgyFileAsync(childBrainDir, [
    '.system_generated',
    'logs',
    'transcript.jsonl',
  ])
  if (safeFile === undefined) return { kind: 'missing' }
  const rawOffset = Math.max(0, options.offset ?? 0)
  const reset = safeFile.size < rawOffset
  const startOffset = reset ? 0 : rawOffset
  if (
    !reset &&
    options.knownMtimeMs === safeFile.mtimeMs &&
    options.knownSize === safeFile.size &&
    startOffset >= safeFile.size
  ) {
    return { kind: 'unchanged', mtimeMs: safeFile.mtimeMs, size: safeFile.size }
  }
  if (safeFile.size <= startOffset) {
    return { kind: 'read', mtimeMs: safeFile.mtimeMs, size: safeFile.size, nextOffset: startOffset, deltaSteps: 0, reset }
  }
  const readLen = Math.min(safeFile.size - startOffset, MAX_STEP_SCAN_CHUNK_BYTES)
  let handle
  try {
    handle = await open(safeFile.path, 'r')
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, startOffset + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    const slice = filled === readLen ? buf : buf.subarray(0, filled)
    const lastNl = slice.lastIndexOf(0x0a)
    let deltaSteps = 0
    let consumed = 0
    if (lastNl >= 0) {
      const complete = slice.subarray(0, lastNl + 1).toString('utf8')
      for (const line of complete.split(/\r?\n/)) {
        const n = countToolCallsInLine(line.trim())
        if (n > 0) deltaSteps += n
      }
      consumed = lastNl + 1
    }
    if (consumed < slice.length) {
      const trailing = slice.subarray(consumed).toString('utf8').trim()
      if (trailing.length === 0) {
        consumed = slice.length
      } else {
        const n = countToolCallsInLine(trailing)
        if (n >= 0) {
          deltaSteps += n
          consumed = slice.length
        }
      }
    }
    return {
      kind: 'read',
      mtimeMs: safeFile.mtimeMs,
      size: safeFile.size,
      nextOffset: startOffset + consumed,
      deltaSteps,
      reset,
    }
  } catch {
    return { kind: 'missing' }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

/** 同步统计子会话 transcript.jsonl 的累计工具调用数（用于历史回放补齐 stepCount）。 */
export function countChildTranscriptStepsSync(childConvId: string): number {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return 0
  const safeFile = resolveSafeAgyFileSync(
    childBrainDir,
    ['.system_generated', 'logs', 'transcript.jsonl'],
    false,
  )
  if (safeFile === undefined || safeFile.size <= 0 || safeFile.size > 32 * 1024 * 1024) return 0
  try {
    const raw = readFileSync(safeFile.path, 'utf8')
    let total = 0
    for (const line of raw.split(/\r?\n/)) {
      const n = countToolCallsInLine(line.trim())
      if (n > 0) total += n
    }
    return total
  } catch {
    return 0
  }
}
