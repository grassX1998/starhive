import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'

import { isValidAgyConversationId, resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'
import {
  countToolCallsInLine,
  estimateToolEventTimes,
  extractSubagentMetaFromToolEvent,
  pickDescriptorForEvent,
  type AgySubagentDescriptor,
  type AgyTranscriptTail,
} from './subagentHelpers.js'

export type { AgySubagentDescriptor, AgyTranscriptTail }

export const TRANSCRIPT_TAIL_WINDOW_BYTES = 128 * 1024

export type AgyTranscriptTailAsyncResult =
  | { kind: 'missing' }
  | { kind: 'unchanged'; mtimeMs: number; size: number }
  | { kind: 'read'; mtimeMs: number; size: number; tail: AgyTranscriptTail | undefined }

export type AgyTranscriptStepsAsyncResult =
  | { kind: 'missing' }
  | { kind: 'unchanged'; mtimeMs: number; size: number }
  | { kind: 'read'; mtimeMs: number; size: number; nextOffset: number; deltaSteps: number; reset: boolean }

export const MAX_STEP_SCAN_CHUNK_BYTES = 4 * 1024 * 1024

export interface EnrichAgySubagentOptions {
  /** 整段对话中已被其他页或快照占用的 childRef 集合。 */
  claimedChildIds?: ReadonlySet<string>
  /** 整段对话中已知的 toolId -> childRef 映射。 */
  knownToolRefs?: ReadonlyMap<string, string>
  /** 可选全量事件流：分页回放时先基于全量事件算出确定性 toolId -> childRef 映射再应用到当前页。 */
  globalEntries?: readonly { event: ChatStreamEvent }[]
  /** 可选 toolId -> 发生时间戳（毫秒），用于按最接近 descriptor.mtimeMs 匹配。 */
  eventTimestampsMs?: ReadonlyMap<string, number>
}

/** 同步校验 `baseDir` 及逐级子路径均非符号链接且严格位于 `baseDir` 内，返回最终路径与元信息。 */
function resolveSafeFileSync(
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

/** 解析 `<parentBrainDir>/.system_generated/subagents/*.json` 元数据列表。 */
export function readAgySubagentDescriptorsSync(
  parentSessionId: string | undefined,
): AgySubagentDescriptor[] {
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return []
  const subagentsDirInfo = resolveSafeFileSync(brainDir, ['.system_generated', 'subagents'], true)
  if (subagentsDirInfo === undefined) return []
  const dir = subagentsDirInfo.path
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  const descriptors: AgySubagentDescriptor[] = []
  for (const file of files) {
    if (!file.endsWith('.json')) continue
    const stem = file.slice(0, -'.json'.length)
    if (!isValidAgyConversationId(stem)) continue
    const fullPath = resolve(dir, file)
    const rel = relative(dir, fullPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue
    try {
      const info = lstatSync(fullPath)
      if (info.isSymbolicLink() || !info.isFile()) continue
      const parsed: unknown = JSON.parse(readFileSync(fullPath, 'utf8'))
      if (!isRecord(parsed)) continue
      const conversationId = stringField(parsed.conversationId)
      if (!isValidAgyConversationId(conversationId)) continue
      const desc = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {}
      const spawnStepIndex =
        typeof parsed.spawnStepIndex === 'number' && Number.isFinite(parsed.spawnStepIndex)
          ? parsed.spawnStepIndex
          : undefined
      descriptors.push({
        conversationId,
        ...(stringField(desc.typeName) !== undefined ? { typeName: stringField(desc.typeName) } : {}),
        ...(stringField(desc.role) !== undefined ? { role: stringField(desc.role) } : {}),
        ...(stringField(parsed.state) !== undefined ? { state: stringField(parsed.state) } : {}),
        ...(spawnStepIndex !== undefined ? { spawnStepIndex } : {}),
        mtimeMs: info.mtimeMs,
      })
    } catch {
      // 跳过并发写入中的半成品文件
    }
  }
  descriptors.sort((a, b) => {
    const stepDiff =
      (a.spawnStepIndex ?? Number.MAX_SAFE_INTEGER) - (b.spawnStepIndex ?? Number.MAX_SAFE_INTEGER)
    return stepDiff !== 0 ? stepDiff : a.mtimeMs - b.mtimeMs
  })
  return descriptors
}

/** 读取单个 `<parentBrainDir>/.system_generated/subagents/<childConvId>.json` 描述符。 */
export function readSingleSubagentDescriptorSync(
  parentSessionId: string | undefined,
  childConvId: string,
): AgySubagentDescriptor | undefined {
  if (!isValidAgyConversationId(childConvId)) return undefined
  const brainDir = resolveAgyBrainDir(parentSessionId)
  if (brainDir === undefined) return undefined
  const safeFile = resolveSafeFileSync(
    brainDir,
    ['.system_generated', 'subagents', `${childConvId}.json`],
    false,
  )
  if (safeFile === undefined) return undefined
  try {
    const parsed: unknown = JSON.parse(readFileSync(safeFile.path, 'utf8'))
    if (!isRecord(parsed)) return undefined
    const desc = isRecord(parsed.subagentDescriptor) ? parsed.subagentDescriptor : {}
    const parsedConvId = stringField(parsed.conversationId)
    return {
      conversationId:
        parsedConvId !== undefined && isValidAgyConversationId(parsedConvId)
          ? parsedConvId
          : childConvId,
      ...(stringField(desc.typeName) !== undefined ? { typeName: stringField(desc.typeName) } : {}),
      ...(stringField(desc.role) !== undefined ? { role: stringField(desc.role) } : {}),
      ...(stringField(parsed.state) !== undefined ? { state: stringField(parsed.state) } : {}),
      mtimeMs: safeFile.mtimeMs,
    }
  } catch {
    return undefined
  }
}

export function isFailedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /FAILED|ERROR/i.test(state)
}

export function isTerminatedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /KILLED|TERMINATED|CANCELLED/i.test(state)
}

export function isCompletedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /(?:^|_)(IDLE|DONE|COMPLETED|FINISHED)(?:$|_)/i.test(state)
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
  const safeFile = resolveSafeFileSync(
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

function decodeTailSlice(buf: Buffer, droppedHead: boolean): string {
  if (!droppedHead) return buf.toString('utf8')
  const firstNl = buf.indexOf(0x0a)
  if (firstNl < 0) return buf.toString('utf8')
  return buf.subarray(firstNl + 1).toString('utf8')
}

/** 从尾部文本窗口解析最后一条合法 JSON 对象（从尾向前扫描，O(末行长度)）。 */
export function parseAgyTranscriptTail(
  raw: string,
  fileSize = Buffer.byteLength(raw, 'utf8'),
): AgyTranscriptTail | undefined {
  const lines = raw.split(/\r?\n/)
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? ''
    if (trimmed.length === 0) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue
      return { fileSize, lastLineRaw: trimmed, last: parsed }
    } catch {
      // 忽略写入中的半行，继续向前找最近一条完整 JSON
    }
  }
  return undefined
}

/** 同步读取子会话 transcript.jsonl 尾部窗口（默认 128 KiB）的最后有效行（用于唤醒基线）。 */
export function readChildTranscriptTailSync(
  childConvId: string,
  windowBytes = TRANSCRIPT_TAIL_WINDOW_BYTES,
): AgyTranscriptTail | undefined {
  const childBrainDir = resolveAgyBrainDir(childConvId)
  if (childBrainDir === undefined) return undefined
  const safeFile = resolveSafeFileSync(
    childBrainDir,
    ['.system_generated', 'logs', 'transcript.jsonl'],
    false,
  )
  if (safeFile === undefined || safeFile.size <= 0) return undefined
  const fileSize = safeFile.size
  const readLen = Math.min(windowBytes, fileSize)
  const start = fileSize - readLen
  let fd: number | undefined
  try {
    fd = openSync(safeFile.path, 'r')
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const n = readSync(fd, buf, filled, readLen - filled, start + filled)
      if (n <= 0) break
      filled += n
    }
    const text = decodeTailSlice(filled === readLen ? buf : buf.subarray(0, filled), start > 0)
    return parseAgyTranscriptTail(text, fileSize)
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

/** 异步按尾部窗口（默认 128 KiB）读取子会话 transcript.jsonl 最后有效行，避免全量读盘。 */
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
  const windowBytes = options.windowBytes ?? TRANSCRIPT_TAIL_WINDOW_BYTES
  const readLen = Math.min(windowBytes, safeFile.size)
  const start = safeFile.size - readLen
  let handle
  try {
    handle = await open(safeFile.path, 'r')
    const buf = Buffer.allocUnsafe(readLen)
    let filled = 0
    while (filled < readLen) {
      const { bytesRead } = await handle.read(buf, filled, readLen - filled, start + filled)
      if (bytesRead <= 0) break
      filled += bytesRead
    }
    const text = decodeTailSlice(filled === readLen ? buf : buf.subarray(0, filled), start > 0)
    return {
      kind: 'read',
      mtimeMs: safeFile.mtimeMs,
      size: safeFile.size,
      tail: parseAgyTranscriptTail(text, safeFile.size),
    }
  } catch {
    return { kind: 'missing' }
  } finally {
    if (handle !== undefined) await handle.close().catch(() => undefined)
  }
}

function resolveToolRefsFromEntries(
  descriptors: readonly AgySubagentDescriptor[],
  entries: readonly { event: ChatStreamEvent }[],
  claimedChildIds: Set<string>,
  refByToolId: Map<string, string>,
  explicitTimes?: ReadonlyMap<string, number>,
): void {
  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.childRef !== undefined) {
      claimedChildIds.add(entry.event.childRef)
      refByToolId.set(entry.event.id, entry.event.childRef)
    }
  }
  const approxTimes = estimateToolEventTimes(entries, explicitTimes)
  for (const entry of entries) {
    if (entry.event.type !== 'tool_call') continue
    if (entry.event.name !== 'invoke_subagent') continue
    if (refByToolId.has(entry.event.id)) continue
    const meta = extractSubagentMetaFromToolEvent(entry.event)
    if (meta.role === undefined) continue
    const exactPool = descriptors.filter(
      desc =>
        !claimedChildIds.has(desc.conversationId) &&
        desc.role === meta.role &&
        (meta.typeName === undefined || desc.typeName === meta.typeName),
    )
    const fallbackPool =
      exactPool.length > 0
        ? exactPool
        : descriptors.filter(desc => !claimedChildIds.has(desc.conversationId) && desc.role === meta.role)
    const matched = pickDescriptorForEvent(fallbackPool, approxTimes.get(entry.event.id))
    if (matched === undefined) continue
    claimedChildIds.add(matched.conversationId)
    refByToolId.set(entry.event.id, matched.conversationId)
  }
}

/**
 * 为历史/回放事件流中的 `agy` `invoke_subagent` 工具事件做只读补齐：
 * 1) 补齐缺失的 `childRef`（支持全量事件流 / 已占用集合 / 时间提示，避免跨页错绑）；
 * 2) 从子会话 `transcript.jsonl` 统计并补齐权威 `detail.stepCount`。
 */
export function enrichAgySubagentEvents<T extends { event: ChatStreamEvent }>(
  resumeId: string | undefined,
  entries: readonly T[],
  options: EnrichAgySubagentOptions = {},
): T[] {
  if (resumeId === undefined || resumeId.length === 0 || entries.length === 0) {
    return [...entries]
  }
  const hasSubagentEvents = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      (entry.event.name === 'invoke_subagent' || entry.event.childRef !== undefined),
  )
  if (!hasSubagentEvents) return [...entries]

  const hasMissingRef = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      entry.event.name === 'invoke_subagent' &&
      entry.event.childRef === undefined,
  )
  const refByToolId = new Map<string, string>(options.knownToolRefs)
  if (hasMissingRef) {
    const descriptors = readAgySubagentDescriptorsSync(resumeId)
    if (descriptors.length > 0) {
      const claimedChildIds = new Set<string>(options.claimedChildIds)
      if (options.globalEntries !== undefined && options.globalEntries.length > 0) {
        resolveToolRefsFromEntries(
          descriptors,
          options.globalEntries,
          claimedChildIds,
          refByToolId,
          options.eventTimestampsMs,
        )
      }
      resolveToolRefsFromEntries(
        descriptors,
        entries,
        claimedChildIds,
        refByToolId,
        options.eventTimestampsMs,
      )
    }
  }

  const stepCountCache = new Map<string, number>()
  const readStepCount = (childId: string): number => {
    const cached = stepCountCache.get(childId)
    if (cached !== undefined) return cached
    const count = countChildTranscriptStepsSync(childId)
    stepCountCache.set(childId, count)
    return count
  }

  return entries.map(entry => {
    if (entry.event.type !== 'tool_call') return entry
    const resolvedRef = entry.event.childRef ?? refByToolId.get(entry.event.id)
    if (resolvedRef === undefined) return entry
    const needsRef = entry.event.childRef === undefined
    const isTaskLike =
      entry.event.kind === 'task' ||
      entry.event.name === 'invoke_subagent' ||
      (entry.event.detail !== undefined && 'description' in entry.event.detail)
    let nextDetail = entry.event.detail
    let detailChanged = false
    if (isTaskLike) {
      const existingSteps =
        nextDetail !== undefined && 'stepCount' in nextDetail ? (nextDetail.stepCount ?? 0) : 0
      const diskSteps = readStepCount(resolvedRef)
      if (diskSteps > existingSteps) {
        if (nextDetail !== undefined && 'description' in nextDetail) {
          nextDetail = { ...nextDetail, stepCount: diskSteps }
          detailChanged = true
        } else if (nextDetail === undefined) {
          const meta = extractSubagentMetaFromToolEvent(entry.event)
          nextDetail = {
            description: meta.role ?? (entry.event.summary || '子代理任务'),
            ...(meta.typeName !== undefined && meta.typeName.length <= 128
              ? { subagentType: meta.typeName }
              : {}),
            stepCount: diskSteps,
          }
          detailChanged = true
        }
      }
    }
    if (!needsRef && !detailChanged) return entry
    return {
      ...entry,
      event: {
        ...entry.event,
        childRef: resolvedRef,
        ...(detailChanged && nextDetail !== undefined
          ? { kind: entry.event.kind ?? 'task', detail: nextDetail }
          : {}),
      },
    }
  })
}
