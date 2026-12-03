import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'

import { isValidAgyConversationId, resolveAgyBrainDir } from '../../shared/planEnv.js'
import { isRecord, stringField } from '../shared/parse.js'

export const TRANSCRIPT_TAIL_WINDOW_BYTES = 128 * 1024

export interface AgySubagentDescriptor {
  conversationId: string
  typeName?: string
  role?: string
  state?: string
  spawnStepIndex?: number
  mtimeMs: number
}

export interface AgyTranscriptTail {
  fileSize: number
  lastLineRaw: string
  last: Record<string, unknown>
}

export type AgyTranscriptTailAsyncResult =
  | { kind: 'missing' }
  | { kind: 'unchanged'; mtimeMs: number; size: number }
  | { kind: 'read'; mtimeMs: number; size: number; tail: AgyTranscriptTail | undefined }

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

export function isKilledSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /KILLED|TERMINATED|FAILED|ERROR|CANCELLED/i.test(state)
}

export function isCompletedSubagentState(state: string | undefined): boolean {
  if (state === undefined) return false
  return /(?:^|_)(IDLE|DONE|COMPLETED|FINISHED)(?:$|_)/i.test(state)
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

function extractSubagentMetaFromToolEvent(
  event: Extract<ChatStreamEvent, { type: 'tool_call' }>,
): { role?: string; typeName?: string } {
  let role: string | undefined
  let typeName: string | undefined
  if (event.detail !== undefined && 'description' in event.detail) {
    if (typeof event.detail.description === 'string' && event.detail.description.trim().length > 0) {
      role = event.detail.description.trim()
    }
    if (typeof event.detail.subagentType === 'string' && event.detail.subagentType.trim().length > 0) {
      typeName = event.detail.subagentType.trim()
    }
  }
  if ((role === undefined || typeName === undefined) && event.input !== undefined) {
    try {
      const parsed: unknown = JSON.parse(event.input)
      if (isRecord(parsed)) {
        role ??= stringField(parsed.Role) ?? stringField(parsed.role) ?? stringField(parsed.description)
        typeName ??=
          stringField(parsed.TypeName) ??
          stringField(parsed.typeName) ??
          stringField(parsed.type_name) ??
          stringField(parsed.subagent_type)
      }
    } catch {
      // 忽略非 JSON 入参
    }
  }
  if (role === undefined && event.summary.startsWith('委派子任务 ')) {
    const stripped = event.summary.slice('委派子任务 '.length).trim()
    if (stripped.length > 0) role = stripped
  }
  return {
    ...(role !== undefined ? { role } : {}),
    ...(typeName !== undefined ? { typeName } : {}),
  }
}

function estimateToolEventTimes(
  entries: readonly { event: ChatStreamEvent }[],
  explicit?: ReadonlyMap<string, number>,
): Map<string, number> {
  const result = new Map<string, number>()
  let lastMsgMs: number | undefined
  for (const entry of entries) {
    if (entry.event.type === 'message') {
      const ms = Date.parse(entry.event.message.at)
      if (Number.isFinite(ms)) lastMsgMs = ms
    } else if (entry.event.type === 'tool_call' && !result.has(entry.event.id)) {
      const provided = explicit?.get(entry.event.id)
      if (provided !== undefined) result.set(entry.event.id, provided)
      else if (lastMsgMs !== undefined) result.set(entry.event.id, lastMsgMs)
    }
  }
  // 反向补充首条消息前出现的工具调用时间戳
  let nextMsgMs: number | undefined
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const ev = entries[i]!.event
    if (ev.type === 'message') {
      const ms = Date.parse(ev.message.at)
      if (Number.isFinite(ms)) nextMsgMs = ms
    } else if (ev.type === 'tool_call' && !result.has(ev.id) && nextMsgMs !== undefined) {
      result.set(ev.id, nextMsgMs)
    }
  }
  return result
}

function pickDescriptorForEvent(
  candidates: readonly AgySubagentDescriptor[],
  approxTimeMs: number | undefined,
): AgySubagentDescriptor | undefined {
  if (candidates.length === 0) return undefined
  if (candidates.length === 1 || approxTimeMs === undefined) return candidates[0]
  // 若同 role 候选 descriptor 具有明显时间区分（>= 1s），优先匹配最接近事件时间的子会话。
  const mtimes = candidates.map(item => item.mtimeMs)
  const spread = Math.max(...mtimes) - Math.min(...mtimes)
  if (spread < 1_000) return candidates[0]
  let best = candidates[0]!
  let bestDelta = Math.abs(best.mtimeMs - approxTimeMs)
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!
    const delta = Math.abs(candidate.mtimeMs - approxTimeMs)
    if (delta < bestDelta) {
      best = candidate
      bestDelta = delta
    }
  }
  return best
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
 * 为历史/回放事件流中缺失 `childRef` 的 `agy` `invoke_subagent` 工具事件做只读补齐：
 * 支持传入全量事件流 / 已占用 `childRef` / 事件时间提示，避免分页回放跨页错绑同 role 旧子会话。
 */
export function enrichAgySubagentEvents<T extends { event: ChatStreamEvent }>(
  resumeId: string | undefined,
  entries: readonly T[],
  options: EnrichAgySubagentOptions = {},
): T[] {
  if (resumeId === undefined || resumeId.length === 0 || entries.length === 0) {
    return [...entries]
  }
  const hasMissing = entries.some(
    entry =>
      entry.event.type === 'tool_call' &&
      entry.event.name === 'invoke_subagent' &&
      entry.event.childRef === undefined,
  )
  if (!hasMissing) return [...entries]

  const descriptors = readAgySubagentDescriptorsSync(resumeId)
  if (descriptors.length === 0) return [...entries]

  const claimedChildIds = new Set<string>(options.claimedChildIds)
  const refByToolId = new Map<string, string>(options.knownToolRefs)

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

  if (refByToolId.size === 0) return [...entries]

  return entries.map(entry => {
    if (entry.event.type !== 'tool_call' || entry.event.childRef !== undefined) return entry
    const resolved = refByToolId.get(entry.event.id)
    if (resolved === undefined) return entry
    return {
      ...entry,
      event: {
        ...entry.event,
        childRef: resolved,
      },
    }
  })
}
