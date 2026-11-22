import { createHash, randomUUID } from 'node:crypto'
import {
  copyFile,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  truncate,
  unlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'

import {
  CHAT_ENGINES,
  MAX_CHAT_BLOB_BYTES,
  MAX_CHAT_BLOB_CHUNK_BYTES,
  isSystemEngine,
  MAX_CHAT_BLOBS_BYTES_PER_CHAT,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  buildChatSnapshotEvent,
  chatApprovalRequestEventAnySchema,
  chatMessageSchema,
  chatModeSchema,
  chatQuestionRequestEventSchema,
  chatStreamEventSchema,
  chatTodoSnapshotSchema,
  chatTurnStateSchema,
  chatUsageSnapshotSchema,
  chatRevertSnapshotSchema,
  chatModelSnapshotSchema,
  chatQueueSnapshotSchema,
  defaultChatModeFor,
  isChatModeFor,
  type ChatApprovalDecision,
  type ChatApprovalKind,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMessage,
  type ChatMessageAction,
  type ChatMode,
  type ChatModelState,
  type ChatQueueState,
  type ChatRevertState,
  type ChatSnapshotEventV3,
  type ChatStreamEvent,
  type ChatSummary,
  type ChatTodoState,
  type ChatTurnReason,
  type ChatTurnState,
  type ChatUsageState,
} from '@starhive/protocol'

import { ChatOpError } from './errors.js'
import { chatStateDir } from './socket-path.js'

/** chat.v3 快照（写入 snapshot.json 并回放）。v2 快照是它的子集。 */
export type ChatSnapshotEvent = ChatSnapshotEventV3

/** 日志超过该大小后，在已完成轮次边界压缩（生成 snapshot，清空已覆盖事件）。 */
export const CHAT_LOG_COMPACT_BYTES = 32 * 1024 * 1024

/** snapshot.messages 的编码后字节预算；超出时从最旧消息开始丢弃。 */
export const CHAT_SNAPSHOT_MESSAGE_BUDGET_BYTES = 256 * 1024

export const CHAT_SNAPSHOT_MAX_MESSAGES = 200

export type ChatApprovalRequestEvent = Extract<ChatStreamEvent, { type: 'approval_req' }>
export type ChatApprovalResponseEvent = Extract<ChatStreamEvent, { type: 'approval_res' }>
export type ChatQuestionRequestEvent = Extract<ChatStreamEvent, { type: 'question_req' }>

export interface ChatHostInstanceRecord {
  instance: string
  startedAt: string
  endedAt?: string
}

/**
 * `<root>/state/chats/<chatId>/meta.json`。
 *
 * - `baseSeq`：压缩点；≤ baseSeq 的事件已被 snapshot.json 覆盖并从 jsonl 删除。
 * - `hostInstances`：历次 host 实例（requestId 前缀来源与审计）。
 * - `pendingNativeConfirms`：已写 approval_res 决定、但原生 answer 尚未返回的 requestId；
 *   恢复时据此写 expired + note「结果未知」。
 */
export interface ChatMeta {
  chatId: string
  engine: ChatEngine
  cwd: string
  mode: ChatMode
  title?: string
  createdAt: string
  updatedAt: string
  closedAt?: string
  /** chat.v3：归档标记（必须已关闭才能归档）。 */
  archived?: boolean
  resumeId?: string
  configRev: number
  engineVersion?: string
  baseSeq: number
  hostInstances: ChatHostInstanceRecord[]
  pendingNativeConfirms: string[]
  /** chat.v3（V10）：OpenCode fork 家族的根 chatId；数据共享在 `<chatDir(familyRoot)>/opencode/`。 */
  familyRoot?: string
  /** chat.v3（V9）：Claude 子会话首次启动时的 fork 参数；启动成功后清除。 */
  forkFrom?: { resumeId: string; prevUuid?: string; messageId?: string }
  /** chat.v3（V9）：破坏性操作 opId 幂等记录。 */
  opRecords?: Record<string, unknown>
}

export interface LoggedChatEvent {
  seq: number
  event: ChatStreamEvent
}

/**
 * 未来格式事件在回放/转发时投影成同 seq 的 gap：Web 端会按 seq 连续应用，
 * 既不会断流重订阅，也不会把未知事件误当成已知内容。
 */
export function unsupportedEventGap(seq: number): ChatStreamEvent {
  return { type: 'gap', fromSeq: seq, toSeq: seq, reason: 'unsupported_event' }
}

export interface ChatPathSet {
  dir: string
  metaPath: string
  eventsPath: string
  snapshotPath: string
  anchorsPath: string
  blobsDir: string
  blobsIndexPath: string
}

export function chatPaths(root: string, chatId: string): ChatPathSet {
  const dir = chatStateDir(root, chatId)
  const blobsDir = join(dir, 'blobs')
  return {
    dir,
    metaPath: join(dir, 'meta.json'),
    eventsPath: join(dir, 'events.jsonl'),
    snapshotPath: join(dir, 'snapshot.json'),
    anchorsPath: join(dir, 'anchors.jsonl'),
    blobsDir,
    blobsIndexPath: join(blobsDir, 'index.jsonl'),
  }
}

export async function ensureChatDir(root: string, chatId: string): Promise<ChatPathSet> {
  const paths = chatPaths(root, chatId)
  await mkdir(paths.dir, { recursive: true, mode: 0o700 })
  return paths
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  // 临时名必须逐次唯一：同一毫秒内并发写同一路径时，固定名会让后一个 rename 撞 ENOENT。
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temp, path)
}

/** 进程内按目标路径串行化「读-改-写」，避免并发调用互相覆盖。 */
const jsonWriteChains = new Map<string, Promise<unknown>>()

async function withPathWriteLock<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = jsonWriteChains.get(path) ?? Promise.resolve()
  const run = previous.then(action, action)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  jsonWriteChains.set(path, settled)
  try {
    return await run
  } finally {
    if (jsonWriteChains.get(path) === settled) jsonWriteChains.delete(path)
  }
}

async function readRawObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
    return raw as Record<string, unknown>
  } catch {
    return null
  }
}

/**
 * meta 落盘形状（A4 broker 回滚保护）：系统引擎（agy）**不写** `engine` 键，改写
 * `engineExt`。旧 broker 的 normalizeMeta 因缺 `engine` 跳过该对话，不会在
 * `isChatModeFor` 上崩溃。三个托管引擎的形状不变。
 */
export function serializeChatMeta(meta: ChatMeta): Record<string, unknown> {
  if (!isSystemEngine(meta.engine)) return { ...meta }
  const { engine, ...rest } = meta
  return { ...rest, engineExt: engine }
}

/**
 * 写 meta。先读磁盘上的原始对象，再把已知字段覆盖上去，从而保留未来版本写入的
 * 未知字段——回滚到本版本后再升级，这些字段不会丢失。
 *
 * 读改写按 metaPath 串行化：并发调用（例如 host 内 engine_session 与 setMode）的
 * 后者一定在前者落盘之后才读盘，不会用旧快照覆盖先写的字段。
 *
 * 引擎键互斥：系统引擎显式删掉磁盘上已有的 `engine`（合并不得把它带回），
 * 托管引擎删掉残留的 `engineExt`。
 */
export async function writeChatMeta(root: string, meta: ChatMeta): Promise<void> {
  const paths = await ensureChatDir(root, meta.chatId)
  await withPathWriteLock(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    const serialized = serializeChatMeta(meta)
    const merged: Record<string, unknown> =
      existing === null ? serialized : { ...existing, ...serialized }
    if (isSystemEngine(meta.engine)) delete merged.engine
    else delete merged.engineExt
    await writeJsonAtomic(paths.metaPath, merged)
  })
}

export async function readChatMeta(root: string, chatId: string): Promise<ChatMeta | null> {
  try {
    const raw = await readFile(chatPaths(root, chatId).metaPath, 'utf8')
    return normalizeMeta(JSON.parse(raw) as unknown)
  } catch {
    return null
  }
}

function normalizeMeta(value: unknown): ChatMeta | null {
  if (typeof value !== 'object' || value === null) return null
  const record = value as Record<string, unknown>
  const required = ['chatId', 'cwd', 'mode', 'createdAt', 'updatedAt']
  for (const key of required) {
    if (typeof record[key] !== 'string' || (record[key] as string).length === 0) return null
  }
  // A4：系统引擎写在 engineExt；只接受已知引擎（未知引擎的对话跳过）。
  const engine = record.engine ?? record.engineExt
  if (typeof engine !== 'string' || !(CHAT_ENGINES as readonly string[]).includes(engine)) {
    return null
  }
  const baseSeq = typeof record.baseSeq === 'number' ? record.baseSeq : 0
  const hostInstances = Array.isArray(record.hostInstances)
    ? record.hostInstances.filter((item): item is ChatHostInstanceRecord => {
        if (typeof item !== 'object' || item === null) return false
        const entry = item as Record<string, unknown>
        return typeof entry.instance === 'string' && typeof entry.startedAt === 'string'
      })
    : []
  const pendingNativeConfirms = Array.isArray(record.pendingNativeConfirms)
    ? record.pendingNativeConfirms.filter((item): item is string => typeof item === 'string')
    : []
  const meta: ChatMeta = {
    chatId: record.chatId as string,
    engine: engine as ChatEngine,
    cwd: record.cwd as string,
    mode: record.mode as string,
    createdAt: record.createdAt as string,
    updatedAt: record.updatedAt as string,
    configRev: typeof record.configRev === 'number' ? record.configRev : 0,
    baseSeq: Number.isSafeInteger(baseSeq) && baseSeq >= 0 ? baseSeq : 0,
    hostInstances,
    pendingNativeConfirms,
  }
  if (typeof record.title === 'string') meta.title = record.title
  if (typeof record.closedAt === 'string') meta.closedAt = record.closedAt
  if (typeof record.archived === 'boolean') meta.archived = record.archived
  if (typeof record.resumeId === 'string') meta.resumeId = record.resumeId
  if (typeof record.engineVersion === 'string') meta.engineVersion = record.engineVersion
  if (typeof record.familyRoot === 'string' && record.familyRoot.length > 0) {
    meta.familyRoot = record.familyRoot
  }
  if (
    typeof record.forkFrom === 'object' &&
    record.forkFrom !== null &&
    !Array.isArray(record.forkFrom)
  ) {
    const forkObj = record.forkFrom as Record<string, unknown>
    if (typeof forkObj.resumeId === 'string' && forkObj.resumeId.length > 0) {
      meta.forkFrom = {
        resumeId: forkObj.resumeId,
        ...(typeof forkObj.prevUuid === 'string' ? { prevUuid: forkObj.prevUuid } : {}),
        ...(typeof forkObj.messageId === 'string' ? { messageId: forkObj.messageId } : {}),
      }
    }
  }
  if (
    typeof record.opRecords === 'object' &&
    record.opRecords !== null &&
    !Array.isArray(record.opRecords)
  ) {
    meta.opRecords = { ...(record.opRecords as Record<string, unknown>) }
  }
  return meta
}

export async function listChatMetas(root: string): Promise<ChatMeta[]> {
  const chatsDir = join(root, 'state', 'chats')
  let entries
  try {
    entries = await readdir(chatsDir, { withFileTypes: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const metas: ChatMeta[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const meta = await readChatMeta(root, entry.name)
    if (meta !== null) metas.push(meta)
  }
  return metas
}

export interface ChatLogReadResult {
  events: LoggedChatEvent[]
  lastSeq: number
  truncated: boolean
  /** 未来格式事件（schema 校验失败）的 seq；保留在文件里，但不应用到状态。 */
  unknownSeqs: number[]
  unknownCount: number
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
const HISTORY_PAGE_HARD_MAX_BYTES = 2 * 1024 * 1024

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
  } = {},
): Promise<ChatLogPageResult> {
  const beforeSeq = options.beforeSeq
  const minSeq = options.minSeq ?? 1
  const maxTurns = options.maxTurns ?? HISTORY_PAGE_DEFAULT_TURNS
  const maxBytes = options.maxBytes ?? HISTORY_PAGE_DEFAULT_BYTES
  const hardMaxBytes = Math.max(maxBytes * 2, HISTORY_PAGE_HARD_MAX_BYTES)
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

        oldestSeq = seq
        if (parsed.kind === 'event') {
          const compactEvent = compactEventForReplay(parsed.entry.event)
          const entry: LoggedChatEvent = { seq, event: compactEvent }
          revEvents.push(entry)
          bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8')
          const isUserMsg =
            compactEvent.type === 'message' && compactEvent.message.role === 'user'
          if (isUserMsg) userTurns += 1
          if (
            userTurns >= maxTurns ||
            (bytes >= maxBytes && isUserMsg) ||
            bytes >= hardMaxBytes
          ) {
            reachedLimit = true
          }
        } else {
          revUnknownSeqs.push(seq)
          bytes += 64
          if (bytes >= hardMaxBytes) reachedLimit = true
        }
      }
    }
  } finally {
    await handle.close()
  }

  revEvents.reverse()
  revUnknownSeqs.reverse()
  return {
    events: revEvents,
    unknownSeqs: revUnknownSeqs,
    hasMore,
    ...(oldestSeq !== undefined ? { oldestSeq } : {}),
  }
}

function corruptBackupPath(eventsPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return `${eventsPath}.corrupt-${stamp}`
}

/**
 * 读取 jsonl，容忍未来格式并修复真正的坏尾巴。
 *
 * 行分三类：
 * (a) 合法已知事件 → 应用；
 * (b) JSON 合法、seq 为正安全整数且单调、`event` 是带字符串 `type` 的对象，但
 *     chatEventSchema 校验失败 → 未知事件：原样保留、不应用、计入 lastSeq；
 * (c) JSON 损坏或 seq 不单调 → 坏行。只有坏行构成文件尾部（其后没有任何合法行）时
 *     才截断，截断前把原文件备份为 `events.jsonl.corrupt-<时间戳>`；坏行在中间时跳过
 *     继续读，不重写文件。
 *
 * 除 (c) 的坏尾截断外，任何读取路径都不重写 events.jsonl。
 */
export async function readChatLog(
  root: string,
  chatId: string,
): Promise<ChatLogReadResult> {
  const paths = await ensureChatDir(root, chatId)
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
  if (truncated) {
    // 先备份原始字节（含中间坏行），再只保留合法前缀。
    await writeFile(corruptBackupPath(paths.eventsPath), buffer, { mode: 0o600 })
    await writeFile(paths.eventsPath, keptLines.length > 0 ? `${keptLines.join('\n')}\n` : '', {
      mode: 0o600,
    })
  }
  return {
    events,
    lastSeq: previousSeq,
    truncated,
    unknownSeqs,
    unknownCount: unknownSeqs.length,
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

export interface ChatSnapshotRead {
  snapshot: ChatSnapshotEvent | null
  /** snapshot.json 存在但严格解析失败，已用宽松解析恢复；此时禁止压缩。 */
  unknownFormat: boolean
}

function parseDraftLoose(
  value: unknown,
): { turnId: string; text: string; truncated: boolean } | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (typeof record.turnId !== 'string' || record.turnId.length === 0 || record.turnId.length > 128) {
    return undefined
  }
  if (typeof record.text !== 'string') return undefined
  return {
    turnId: record.turnId,
    text: record.text.slice(0, MAX_CHAT_TEXT_CHARS),
    truncated: record.truncated === true,
  }
}

/**
 * 宽松解析：逐条用 chatMessageSchema / approval_req schema 过滤，turnState/mode 回退到
 * 合理值，保留 baseSeq。读不出的条目宁可丢弃也不让整份快照失效。
 */
function parseSnapshotLoose(value: unknown): ChatSnapshotEvent | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  const baseSeq = record.baseSeq
  if (typeof baseSeq !== 'number' || !Number.isSafeInteger(baseSeq) || baseSeq <= 0) return null

  const messages: ChatMessage[] = []
  let filtered = false
  if (Array.isArray(record.messages)) {
    for (const item of record.messages) {
      const parsed = chatMessageSchema.safeParse(item)
      if (parsed.success) {
        if (messages.length < 200) messages.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  } else {
    filtered = true
  }

  const pending: ChatApprovalRequestEvent[] = []
  if (Array.isArray(record.pending)) {
    for (const item of record.pending) {
      const parsed = chatApprovalRequestEventAnySchema.safeParse(item)
      if (parsed.success) {
        if (pending.length < MAX_PENDING_APPROVALS) pending.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  } else {
    filtered = true
  }

  const questions: ChatQuestionRequestEvent[] = []
  if (Array.isArray(record.questions)) {
    for (const item of record.questions) {
      const parsed = chatQuestionRequestEventSchema.safeParse(item)
      if (parsed.success) {
        if (questions.length < MAX_PENDING_APPROVALS) questions.push(parsed.data)
        else filtered = true
      } else {
        filtered = true
      }
    }
  }

  const turnState = chatTurnStateSchema.safeParse(record.turnState)
  const mode = chatModeSchema.safeParse(record.mode)
  const snapshot: ChatSnapshotEvent = {
    type: 'snapshot',
    baseSeq,
    messages,
    pending,
    turnState: turnState.success ? turnState.data : 'unknown',
    mode: mode.success ? mode.data : 'default',
    truncated: typeof record.truncated === 'boolean' ? record.truncated || filtered : filtered,
  }
  if (questions.length > 0) snapshot.questions = questions
  const draft = parseDraftLoose(record.draft)
  if (draft !== undefined) snapshot.draft = draft
  const todo = chatTodoSnapshotSchema.safeParse(record.todo)
  if (todo.success) snapshot.todo = todo.data
  const usage = chatUsageSnapshotSchema.safeParse(record.usage)
  if (usage.success) snapshot.usage = usage.data
  const queue = chatQueueSnapshotSchema.safeParse(record.queue)
  if (queue.success) snapshot.queue = queue.data
  const model = chatModelSnapshotSchema.safeParse(record.model)
  if (model.success) snapshot.model = model.data
  const revert = chatRevertSnapshotSchema.safeParse(record.revert)
  if (revert.success) snapshot.revert = revert.data
  return snapshot
}

export async function readChatSnapshot(
  root: string,
  chatId: string,
): Promise<ChatSnapshotRead> {
  let rawText: string
  try {
    rawText = await readFile(chatPaths(root, chatId).snapshotPath, 'utf8')
  } catch {
    return { snapshot: null, unknownFormat: false }
  }
  let raw: unknown
  try {
    raw = JSON.parse(rawText) as unknown
  } catch {
    // 文件在但读不出：保留原文件、不覆盖，只标记格式未知。
    return { snapshot: null, unknownFormat: true }
  }
  const strict = chatStreamEventSchema.safeParse(raw)
  if (strict.success && strict.data.type === 'snapshot') {
    return { snapshot: strict.data as ChatSnapshotEvent, unknownFormat: false }
  }
  return { snapshot: parseSnapshotLoose(raw), unknownFormat: true }
}

export async function writeChatSnapshot(
  root: string,
  chatId: string,
  snapshot: ChatSnapshotEvent,
): Promise<void> {
  const paths = await ensureChatDir(root, chatId)
  await writeJsonAtomic(paths.snapshotPath, snapshot)
}

export async function chatLogSize(root: string, chatId: string): Promise<number> {
  try {
    return (await stat(chatPaths(root, chatId).eventsPath)).size
  } catch {
    return 0
  }
}

// ---------------------------------------------------------------------------
// 事件重放：从日志推导界面所需状态
// ---------------------------------------------------------------------------

export interface ReconstructedChat {
  messages: ChatMessage[]
  pending: Map<string, ChatApprovalRequestEvent>
  /** chat.v3 第二批：未回答的问题卡（V4）。 */
  questions: Map<string, ChatQuestionRequestEvent>
  /** 仍处于 started/running 的工具调用（供 host 重启恢复收尾与空闲热切换判定）。 */
  runningTools: Map<string, Extract<ChatStreamEvent, { type: 'tool_call' }>>
  turnState: ChatTurnState
  turnId?: string
  mode: ChatMode
  /** 进行中一轮已累积的文本草稿。 */
  draftText: string
  draftTruncated: boolean
  lastSeq: number
  /** 日志里出现过的 host 实例前缀（requestId 的前 8 字符）。 */
  approvalPrefixes: Set<string>
  resumeId?: string
  /** chat.v3 状态：todo / usage / model / revert 各保留最新值；queue 预留（后续批次接线）。 */
  todo?: ChatTodoState
  usage?: ChatUsageState
  model?: ChatModelState
  revert?: ChatRevertState
  queue?: ChatQueueState
  /** 读到未来格式（未知事件行或宽松解析的快照）；此时禁止压缩。 */
  unknownFormat: boolean
}

const TURN_REASONS: readonly ChatTurnReason[] = [
  'rejected',
  'host_restart',
  'engine_exit',
  'user_interrupt',
  'user_close',
]

export interface ReconstructChatOptions {
  /** 压缩点基底：状态从该快照起，只应用 seq > snapshot.baseSeq 的日志事件。 */
  snapshot?: ChatSnapshotEvent | null
  unknownFormat?: boolean
}

/**
 * 把一条已写入日志的协议事件应用到重建状态。host 的实时 applyEvent 与
 * reconstructChat 共用同一套状态迁移，避免两条路径漂移。
 *
 * 不处理 lastSeq（调用方负责推进）。
 */
export function applyChatStateEvent(state: ReconstructedChat, event: ChatStreamEvent): void {
  switch (event.type) {
    case 'message': {
      if (event.message.id !== undefined) {
        const index = state.messages.findIndex(item => item.id === event.message.id)
        if (index >= 0) {
          state.messages[index] = event.message
          break
        }
      }
      state.messages.push(event.message)
      break
    }
    case 'approval_req': {
      state.pending.set(event.requestId, event)
      state.approvalPrefixes.add(event.requestId.slice(0, 8))
      break
    }
    case 'approval_res':
      state.pending.delete(event.requestId)
      break
    case 'question_req':
      state.questions.set(event.requestId, event)
      state.approvalPrefixes.add(event.requestId.slice(0, 8))
      break
    case 'question_res':
      state.questions.delete(event.requestId)
      break
    case 'tool_call':
      if (event.status === 'started' || event.status === 'running') {
        state.runningTools.set(event.id, event)
      } else {
        state.runningTools.delete(event.id)
      }
      break
    case 'turn_state':
      state.turnState = event.state
      state.turnId = event.state === 'running' ? event.turnId : undefined
      if (event.state !== 'running') {
        state.draftText = ''
        state.draftTruncated = false
      }
      break
    case 'mode_changed':
      state.mode = event.mode
      break
    case 'text_delta':
      if (state.turnState === 'running') {
        state.draftText += event.text
        if (state.draftText.length > MAX_CHAT_TEXT_CHARS) {
          state.draftText = state.draftText.slice(-MAX_CHAT_TEXT_CHARS)
          state.draftTruncated = true
        }
      }
      break
    case 'todo':
      state.todo = { items: event.items }
      break
    case 'usage': {
      const { type: _type, ...patch } = event
      const prev = state.usage
      const nextContext =
        patch.context === undefined
          ? prev?.context
          : patch.context.usedTokens === 0 && prev?.context !== undefined && prev.context.usedTokens > 0
            ? prev.context
            : patch.context
      state.usage = {
        ...(prev ?? {}),
        ...patch,
        ...(nextContext === undefined ? {} : { context: nextContext }),
      }
      break
    }
    case 'queue':
      state.queue = { items: event.items }
      break
    case 'model_changed': {
      const { type: _type, ...model } = event
      state.model = model
      break
    }
    case 'revert_state': {
      const { type: _type, ...revert } = event
      state.revert = revert
      break
    }
    case 'snapshot':
      // snapshot 事件不写入日志。
      break
    default:
      break
  }
}

/**
 * 从「快照基底 + 尾日志」重建状态。
 *
 * 不变量：snapshot 恰好覆盖到 S（= snapshot.baseSeq）；这里只应用 seq > S 的事件，
 * 且每条一次；返回的 lastSeq 永远 >= S。
 */
export function reconstructChat(
  meta: ChatMeta,
  events: readonly LoggedChatEvent[],
  options: ReconstructChatOptions = {},
): ReconstructedChat {
  const snapshot = options.snapshot ?? null
  const baseSeq = snapshot?.baseSeq ?? 0
  const state: ReconstructedChat = {
    messages: snapshot === null ? [] : [...snapshot.messages],
    pending: new Map<string, ChatApprovalRequestEvent>(),
    questions: new Map<string, ChatQuestionRequestEvent>(),
    runningTools: new Map<string, Extract<ChatStreamEvent, { type: 'tool_call' }>>(),
    turnState: snapshot?.turnState ?? 'idle',
    turnId: snapshot?.draft?.turnId,
    mode: snapshot?.mode ?? meta.mode,
    draftText: snapshot?.draft?.text ?? '',
    draftTruncated: snapshot?.draft?.truncated ?? false,
    lastSeq: baseSeq,
    approvalPrefixes: new Set<string>(),
    ...(meta.resumeId !== undefined ? { resumeId: meta.resumeId } : {}),
    unknownFormat: options.unknownFormat === true,
  }
  if (snapshot !== null) {
    for (const request of snapshot.pending) {
      state.pending.set(request.requestId, request)
      state.approvalPrefixes.add(request.requestId.slice(0, 8))
    }
    for (const question of snapshot.questions ?? []) {
      state.questions.set(question.requestId, question)
      state.approvalPrefixes.add(question.requestId.slice(0, 8))
    }
    // 快照里的状态分区去掉 truncated 标记后作为当前值。
    if (snapshot.todo !== undefined) {
      const { truncated: _t, ...todo } = snapshot.todo
      state.todo = { items: todo.items }
    }
    if (snapshot.usage !== undefined) {
      const { truncated: _t, ...usage } = snapshot.usage
      state.usage = usage
    }
    if (snapshot.queue !== undefined) {
      const { truncated: _t, ...queue } = snapshot.queue
      state.queue = { items: queue.items }
    }
    if (snapshot.model !== undefined) {
      const { truncated: _t, ...model } = snapshot.model
      state.model = model
    }
    if (snapshot.revert !== undefined) {
      const { truncated: _t, ...revert } = snapshot.revert
      state.revert = revert
    }
  }

  for (const { seq, event } of events) {
    // 快照覆盖的事件（含压缩崩溃窗口里尚未截断的旧事件）一律跳过。
    if (seq <= baseSeq) continue
    state.lastSeq = Math.max(state.lastSeq, seq)
    applyChatStateEvent(state, event)
  }

  return state
}

/**
 * 统一读取入口：快照基底 + 尾日志。所有 reconstruct 调用点都应走这里，
 * 保证 lastSeq 不低于压缩点、且不会把快照已覆盖的事件重复应用。
 */
export async function loadChatState(
  root: string,
  meta: ChatMeta,
): Promise<{
  state: ReconstructedChat
  log: ChatLogReadResult
  base: ChatSnapshotRead
  /** 实际生效的压缩点 max(meta.baseSeq, 可用快照的 baseSeq)。 */
  baseSeq: number
}> {
  const log = await readChatLog(root, meta.chatId)
  const base = await readChatSnapshot(root, meta.chatId)
  // 快照领先于 meta（压缩中途崩溃）时以快照为准；快照落后于 meta 则说明快照不可用。
  let snapshot =
    base.snapshot !== null && base.snapshot.baseSeq >= meta.baseSeq ? base.snapshot : null
  if (snapshot !== null && !isChatModeFor(meta.engine, snapshot.mode)) {
    // 未来版本可能新增引擎模式；旧版本回落后摘要 schema 只接受本引擎已知模式。
    const mode = isChatModeFor(meta.engine, meta.mode) ? meta.mode : defaultChatModeFor(meta.engine)
    snapshot = { ...snapshot, mode }
  }
  const baseSeq = Math.max(meta.baseSeq, snapshot?.baseSeq ?? 0)
  const state = reconstructChat(meta, log.events, {
    snapshot,
    unknownFormat: log.unknownCount > 0 || base.unknownFormat,
  })
  state.lastSeq = Math.max(state.lastSeq, baseSeq)
  return { state, log, base, baseSeq }
}

/** 仅从日志文本中提取已出现过的 host 实例前缀（含坏尾行之前的合法部分）。 */
export function collectApprovalPrefixes(events: readonly LoggedChatEvent[]): Set<string> {
  const prefixes = new Set<string>()
  for (const { event } of events) {
    if (event.type === 'approval_req' || event.type === 'question_req') {
      prefixes.add(event.requestId.slice(0, 8))
    }
  }
  return prefixes
}

export function isTurnReason(value: unknown): value is ChatTurnReason {
  return typeof value === 'string' && (TURN_REASONS as readonly string[]).includes(value)
}

export function isApprovalKind(value: unknown): value is ChatApprovalKind {
  return value === 'command' || value === 'file' || value === 'tool' || value === 'other'
}

export function isApprovalDecision(value: unknown): value is ChatApprovalDecision {
  return value === 'once' || value === 'session' || value === 'reject'
}

// ---------------------------------------------------------------------------
// snapshot / summary / 压缩
// ---------------------------------------------------------------------------

/**
 * 构造 v3 快照事件，帧预算交给 protocol 的 `buildChatSnapshotEvent`
 *（pending 永不截断 → draft ≤64 KiB → todo/queue/usage/model/revert 各 ≤16 KiB →
 * messages 用剩余空间、旧→新丢弃）。整体帧超过 1 MiB 预算时抛错，绝不产出超限帧。
 *
 * `budgetBytes` 只用于测试/嵌入方预先裁剪 messages；默认交给 protocol 按完整信封计量。
 */
export function buildChatSnapshot(
  meta: ChatMeta,
  state: ReconstructedChat,
  options: { budgetBytes?: number; baseSeq?: number; omitMessages?: boolean } = {},
): ChatSnapshotEvent {
  let messages = options.omitMessages === true ? [] : state.messages.slice(-CHAT_SNAPSHOT_MAX_MESSAGES)
  let preTrimmed = options.omitMessages === true ? false : messages.length < state.messages.length
  if (options.omitMessages !== true && options.budgetBytes !== undefined) {
    const kept: ChatMessage[] = []
    let used = 0
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message === undefined) continue
      const bytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
      if (used + bytes > options.budgetBytes) break
      used += bytes
      kept.unshift(message)
    }
    preTrimmed = preTrimmed || kept.length < messages.length
    messages = kept
  }

  const baseSeq = options.baseSeq ?? meta.baseSeq
  const result = buildChatSnapshotEvent({
    chatId: meta.chatId,
    baseSeq: baseSeq > 0 ? baseSeq : state.lastSeq > 0 ? state.lastSeq : 1,
    messages,
    pending: [...state.pending.values()],
    turnState: state.turnState,
    mode: state.mode,
    ...(state.turnState === 'running' && state.turnId !== undefined
      ? {
          draft: {
            turnId: state.turnId,
            text: state.draftText.slice(0, MAX_CHAT_TEXT_CHARS),
            truncated: state.draftTruncated || state.draftText.length > MAX_CHAT_TEXT_CHARS,
          },
        }
      : {}),
    ...(state.todo !== undefined ? { todo: state.todo } : {}),
    ...(state.usage !== undefined ? { usage: state.usage } : {}),
    ...(state.queue !== undefined ? { queue: state.queue } : {}),
    ...(state.model !== undefined ? { model: state.model } : {}),
    ...(state.revert !== undefined ? { revert: state.revert } : {}),
    ...(state.questions.size > 0 ? { questions: [...state.questions.values()] } : {}),
  })
  if (!result.ok) throw new Error(`build chat snapshot failed: ${result.error.message}`)
  const event = result.frame.event as ChatSnapshotEvent
  return preTrimmed && !event.truncated ? { ...event, truncated: true } : event
}

export function buildChatSummary(
  meta: ChatMeta,
  state: ReconstructedChat,
  options: { hostAlive: boolean } = { hostAlive: true },
): ChatSummary {
  const turnState =
    !options.hostAlive && meta.closedAt === undefined ? 'unknown' : state.turnState
  // 未来版本可能写入本版本不认识的模式；摘要 schema 要求 mode 与 engine 匹配。
  const mode = isChatModeFor(meta.engine, state.mode)
    ? state.mode
    : isChatModeFor(meta.engine, meta.mode)
      ? meta.mode
      : defaultChatModeFor(meta.engine)
  const summary: ChatSummary = {
    chatId: meta.chatId,
    engine: meta.engine,
    cwd: meta.cwd,
    mode,
    turnState,
    pendingApprovals: state.pending.size,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    lastSeq: state.lastSeq,
  }
  if (meta.title !== undefined) summary.title = meta.title
  if (meta.engineVersion !== undefined) summary.engineVersion = meta.engineVersion
  if (meta.closedAt !== undefined) summary.closedAt = meta.closedAt
  if (meta.archived !== undefined) summary.archived = meta.archived
  return summary
}

/**
 * 已完成轮次边界压缩日志：把当前状态写成 snapshot.json，推进 meta.baseSeq，再清空 jsonl。
 *
 * 顺序刻意是「快照 → meta → 截断」，每个崩溃窗口都可被 `loadChatState` 覆盖：
 * 1. 快照已写、meta/日志未动：尾日志仍完整；loadChatState 以 baseSeq >= meta.baseSeq 的
 *    快照为基底，只应用 seq > S 的事件（快照已覆盖的旧事件被跳过），不丢不重。
 * 2. meta 已写、日志未截断：同样以快照为基底并跳过 seq <= S 的旧事件。
 * 3. 日志已截断：meta 已在前一步落盘，lastSeq = max(S, 尾日志) = S。
 *
 * 读到未来格式（unknownFormat）时禁止压缩，避免用旧形状快照覆盖新状态。
 */
export async function compactChatLog(
  root: string,
  meta: ChatMeta,
  state: ReconstructedChat,
): Promise<ChatMeta> {
  if (state.unknownFormat) return meta
  const baseSeq = Math.max(meta.baseSeq, state.lastSeq)
  if (baseSeq <= 0) return meta
  const snapshot = buildChatSnapshot(meta, state, { baseSeq })
  await writeChatSnapshot(root, meta.chatId, snapshot)
  const nextMeta: ChatMeta = {
    ...meta,
    baseSeq,
    updatedAt: new Date().toISOString(),
  }
  await writeChatMeta(root, nextMeta)
  const paths = await ensureChatDir(root, meta.chatId)
  await truncate(paths.eventsPath, 0)
  return nextMeta
}

/** 进程内按 OpenCode fork 家族（`<root>::<familyRoot>`）串行化成员增删与目录清理（V10）。 */
const familyLocks = new Map<string, Promise<unknown>>()

export async function withFamilyLock<T>(
  root: string,
  familyRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  const key = `${root}::${familyRoot}`
  const previous = familyLocks.get(key) ?? Promise.resolve()
  const run = previous.then(action, action)
  const settled = run.then(
    () => undefined,
    () => undefined,
  )
  familyLocks.set(key, settled)
  try {
    return await run
  } finally {
    if (familyLocks.get(key) === settled) familyLocks.delete(key)
  }
}

export function opencodeFamilyDir(root: string, familyRoot: string): string {
  return join(chatPaths(root, familyRoot).dir, 'opencode')
}

export async function ensureOpencodeFamilyDir(root: string, familyRoot: string): Promise<string> {
  const dir = opencodeFamilyDir(root, familyRoot)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  await Promise.all(
    ['config', 'data', 'state', 'cache'].map(sub =>
      mkdir(join(dir, sub), { recursive: true, mode: 0o700 }),
    ),
  )
  return dir
}

export async function removeChatFiles(root: string, chatId: string): Promise<void> {
  const meta = await readChatMeta(root, chatId)
  const familyRoot = meta?.familyRoot ?? chatId
  await withFamilyLock(root, familyRoot, async () => {
    const paths = chatPaths(root, chatId)
    for (const path of [paths.eventsPath, paths.snapshotPath, paths.metaPath, paths.anchorsPath]) {
      try {
        await unlink(path)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    await rm(paths.blobsDir, { recursive: true, force: true })

    // OpenCode fork 家族数据：只有当家族内已无任何成员（meta.json）时才清理 <familyRoot>/opencode/。
    const remaining = await listChatMetas(root)
    const familyStillActive = remaining.some(item => (item.familyRoot ?? item.chatId) === familyRoot)
    if (!familyStillActive) {
      await rm(opencodeFamilyDir(root, familyRoot), { recursive: true, force: true })
    }
  })
}

// ---------------------------------------------------------------------------
// chat.v3 内容 blob（V3）
// ---------------------------------------------------------------------------

/** `<chatDir>/blobs/index.jsonl` 的一行：按对话授权，知道 sha256 不等于能读。 */
export interface ChatBlobIndexEntry {
  blobId: string
  sha256: string
  bytes: number
  mime: string
  seq?: number
  requestId?: string
}

export interface ChatBlobLimits {
  maxBlobBytes: number
  maxTotalBytes: number
}

const DEFAULT_CHAT_BLOB_LIMITS: ChatBlobLimits = {
  maxBlobBytes: MAX_CHAT_BLOB_BYTES,
  maxTotalBytes: MAX_CHAT_BLOBS_BYTES_PER_CHAT,
}

/** 配额判定（纯函数，便于用小阈值测试）：'blob-too-large' | 'chat-quota-exceeded' | null。 */
export function blobQuotaViolation(
  newBytes: number,
  existingUniqueBytes: number,
  limits: ChatBlobLimits = DEFAULT_CHAT_BLOB_LIMITS,
): 'blob-too-large' | 'chat-quota-exceeded' | null {
  if (newBytes > limits.maxBlobBytes) return 'blob-too-large'
  if (existingUniqueBytes + newBytes > limits.maxTotalBytes) return 'chat-quota-exceeded'
  return null
}

function parseBlobIndexLine(line: string): ChatBlobIndexEntry | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (
    typeof record.blobId !== 'string' ||
    record.blobId.length === 0 ||
    typeof record.sha256 !== 'string' ||
    !/^[0-9a-f]{64}$/.test(record.sha256) ||
    typeof record.bytes !== 'number' ||
    !Number.isSafeInteger(record.bytes) ||
    record.bytes < 0 ||
    typeof record.mime !== 'string' ||
    record.mime.length === 0
  ) {
    return null
  }
  const entry: ChatBlobIndexEntry = {
    blobId: record.blobId,
    sha256: record.sha256,
    bytes: record.bytes,
    mime: record.mime,
  }
  if (typeof record.seq === 'number' && Number.isSafeInteger(record.seq)) entry.seq = record.seq
  if (typeof record.requestId === 'string' && record.requestId.length > 0) {
    entry.requestId = record.requestId
  }
  return entry
}

export async function readChatBlobIndex(root: string, chatId: string): Promise<ChatBlobIndexEntry[]> {
  let text: string
  try {
    text = await readFile(chatPaths(root, chatId).blobsIndexPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
  const entries: ChatBlobIndexEntry[] = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const entry = parseBlobIndexLine(line)
    if (entry !== null) entries.push(entry)
  }
  return entries
}

function uniqueBlobBytes(entries: readonly ChatBlobIndexEntry[]): number {
  const seen = new Map<string, number>()
  for (const entry of entries) seen.set(entry.sha256, entry.bytes)
  let total = 0
  for (const bytes of seen.values()) total += bytes
  return total
}

/**
 * 写入一个内容寻址 blob：`blobs/<sha256>`（0600）+ `blobs/index.jsonl` 一行。
 * 同 sha256 已存在时复用其文件与 blobId，不重复计费。配额不足时抛
 * `ChatOpError('BAD_REQUEST')`。
 */
export async function putChatBlob(
  root: string,
  chatId: string,
  bytes: Uint8Array,
  mime: string,
  source: { seq?: number; requestId?: string } = {},
  limits: ChatBlobLimits = DEFAULT_CHAT_BLOB_LIMITS,
): Promise<ChatBlobRef> {
  if (mime.length === 0 || mime.length > 200) {
    throw new ChatOpError('BAD_REQUEST', 'blob mime 必须为 1..200 字符')
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const paths = chatPaths(root, chatId)
  const entries = await readChatBlobIndex(root, chatId)
  const existing = entries.find(entry => entry.sha256 === sha256)
  if (existing !== undefined) {
    return { blobId: existing.blobId, bytes: existing.bytes, sha256, mime: existing.mime }
  }

  const violation = blobQuotaViolation(bytes.byteLength, uniqueBlobBytes(entries), limits)
  if (violation === 'blob-too-large') {
    throw new ChatOpError('BAD_REQUEST', `单个 blob 超过上限 ${limits.maxBlobBytes} 字节`)
  }
  if (violation === 'chat-quota-exceeded') {
    throw new ChatOpError('BAD_REQUEST', `对话 blob 总量超过上限 ${limits.maxTotalBytes} 字节`)
  }

  await mkdir(paths.blobsDir, { recursive: true, mode: 0o700 })
  const blobPath = join(paths.blobsDir, sha256)
  try {
    await stat(blobPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    // 内容寻址：临时名 + rename，写失败不会留下半截文件。
    const temp = `${blobPath}.tmp-${process.pid}-${randomUUID()}`
    await writeFile(temp, bytes, { mode: 0o600 })
    await rename(temp, blobPath)
  }

  const blobId = `bl${randomUUID().replace(/-/g, '')}`
  const entry: ChatBlobIndexEntry = {
    blobId,
    sha256,
    bytes: bytes.byteLength,
    mime,
    ...(source.seq !== undefined ? { seq: source.seq } : {}),
    ...(source.requestId !== undefined ? { requestId: source.requestId } : {}),
  }
  const handle = await open(paths.blobsIndexPath, 'a', 0o600)
  try {
    await handle.write(`${JSON.stringify(entry)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  return { blobId, bytes: bytes.byteLength, sha256, mime }
}

/**
 * 读取 blob 分块。只接受本对话 index 里的 blobId；offset 越界或单块超限返回
 * `BAD_REQUEST`，未知 blobId 返回 `NOT_FOUND`。
 */
export async function readChatBlobChunk(
  root: string,
  chatId: string,
  blobId: string,
  offset: number,
  length: number,
): Promise<{ data: Buffer; eof: boolean }> {
  const entry = (await readChatBlobIndex(root, chatId)).find(item => item.blobId === blobId)
  if (entry === undefined) throw new ChatOpError('NOT_FOUND', `blob 不存在：${blobId}`)
  const blobPath = join(chatPaths(root, chatId).blobsDir, entry.sha256)
  const handle = await open(blobPath, 'r')
  try {
    const { size } = await handle.stat()
    if (offset > size) throw new ChatOpError('BAD_REQUEST', `blob offset 越界：${offset} > ${size}`)
    const requested = Math.min(length, MAX_CHAT_BLOB_CHUNK_BYTES)
    const end = Math.min(offset + requested, size)
    const data = Buffer.alloc(end - offset)
    if (data.length > 0) await handle.read(data, 0, data.length, offset)
    return { data, eof: end >= size }
  } finally {
    await handle.close()
  }
}

/**
 * fork 继承 blob（V3）：在子 chat 对外可见之前，把父 chat 的全部 blob 硬链接
 * （跨文件系统 EXDEV 时退回复制）进子 chat 的 blobs/ 并写入子 chat 的 index.jsonl。
 * 每个 chat 持有独立引用，删除父 chat 或压缩父日志都不影响子 chat。
 */
export async function inheritChatBlobs(
  root: string,
  parentChatId: string,
  childChatId: string,
): Promise<void> {
  const entries = await readChatBlobIndex(root, parentChatId)
  if (entries.length === 0) return
  const parentPaths = chatPaths(root, parentChatId)
  const childPaths = await ensureChatDir(root, childChatId)
  await mkdir(childPaths.blobsDir, { recursive: true, mode: 0o700 })
  const linked = new Set<string>()
  for (const entry of entries) {
    if (linked.has(entry.sha256)) continue
    linked.add(entry.sha256)
    const src = join(parentPaths.blobsDir, entry.sha256)
    const dst = join(childPaths.blobsDir, entry.sha256)
    try {
      await link(src, dst)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      if (code === 'EXDEV') {
        await copyFile(src, dst)
        continue
      }
      if (code === 'ENOENT') continue
      throw error
    }
  }
  const handle = await open(childPaths.blobsIndexPath, 'w', 0o600)
  try {
    for (const entry of entries) {
      await handle.write(`${JSON.stringify(entry)}\n`)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

// ---------------------------------------------------------------------------
// chat.v3 原生锚点（V2）：只追加写入 `<chatDir>/anchors.jsonl`，绝不上线
// ---------------------------------------------------------------------------

export const ANCHOR_GENERATION_MARKER_ID = '__gen__'

export interface ChatAnchorEntry {
  /** 对应 ChatMessage.id（如 m12）；代际推进标记行使用 `__gen__`。 */
  id: string
  nativeSession: string
  generation: number
  claude?: { userUuid: string; prevUuid?: string }
  opencode?: { messageId: string }
}

export async function appendChatAnchor(
  root: string,
  chatId: string,
  entry: ChatAnchorEntry,
): Promise<void> {
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.anchorsPath, 'a', 0o600)
  try {
    await handle.write(`${JSON.stringify(entry)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function appendChatAnchors(
  root: string,
  chatId: string,
  entries: readonly ChatAnchorEntry[],
): Promise<void> {
  if (entries.length === 0) return
  const paths = await ensureChatDir(root, chatId)
  const handle = await open(paths.anchorsPath, 'a', 0o600)
  try {
    for (const entry of entries) {
      await handle.write(`${JSON.stringify(entry)}\n`)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

function parseAnchorLine(line: string): ChatAnchorEntry | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  if (
    typeof record.id !== 'string' ||
    record.id.length === 0 ||
    typeof record.nativeSession !== 'string' ||
    typeof record.generation !== 'number' ||
    !Number.isSafeInteger(record.generation) ||
    record.generation < 0
  ) {
    return null
  }
  const entry: ChatAnchorEntry = {
    id: record.id,
    nativeSession: record.nativeSession,
    generation: record.generation,
  }
  if (
    typeof record.claude === 'object' &&
    record.claude !== null &&
    !Array.isArray(record.claude)
  ) {
    const claude = record.claude as Record<string, unknown>
    if (typeof claude.userUuid === 'string' && claude.userUuid.length > 0) {
      entry.claude = {
        userUuid: claude.userUuid,
        ...(typeof claude.prevUuid === 'string' && claude.prevUuid.length > 0
          ? { prevUuid: claude.prevUuid }
          : {}),
      }
    }
  }
  if (
    typeof record.opencode === 'object' &&
    record.opencode !== null &&
    !Array.isArray(record.opencode)
  ) {
    const opencode = record.opencode as Record<string, unknown>
    if (typeof opencode.messageId === 'string' && opencode.messageId.length > 0) {
      entry.opencode = { messageId: opencode.messageId }
    }
  }
  return entry
}

export async function readChatAnchors(
  root: string,
  chatId: string,
): Promise<{ anchors: Map<string, ChatAnchorEntry>; generation: number }> {
  let text: string
  try {
    text = await readFile(chatPaths(root, chatId).anchorsPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { anchors: new Map(), generation: 0 }
    }
    throw error
  }
  const anchors = new Map<string, ChatAnchorEntry>()
  let generation = 0
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const entry = parseAnchorLine(line)
    if (entry === null) continue
    generation = Math.max(generation, entry.generation)
    if (entry.id !== ANCHOR_GENERATION_MARKER_ID) {
      anchors.set(entry.id, entry)
    }
  }
  return { anchors, generation }
}

/**
 * 按 V2/V9 规则计算一条消息此刻可执行的破坏性动作：
 * - 仅 user 消息且有稳定 id 与锚点；
 * - 锚点的 nativeSession 与当前会话一致，且 generation 与当前代际一致；
 * - Claude 首条输入无 prevUuid，因此不提供 fork / forkAndRewind；
 * - 按引擎当前公布的 catalog features 门控。
 */
export function computeMessageActions(
  message: ChatMessage,
  anchor: ChatAnchorEntry | undefined,
  context: {
    engine: ChatEngine
    nativeSession: string | undefined
    generation: number
    features: ReadonlySet<string>
  },
): ChatMessageAction[] | undefined {
  if (message.role !== 'user' || message.id === undefined || anchor === undefined) return undefined
  if (
    context.nativeSession === undefined ||
    context.nativeSession.length === 0 ||
    anchor.nativeSession !== context.nativeSession ||
    anchor.generation !== context.generation
  ) {
    return undefined
  }
  const actions: ChatMessageAction[] = []
  if (context.engine === 'claude') {
    const claude = anchor.claude
    if (claude === undefined || claude.userUuid.length === 0) return undefined
    const hasPrev = claude.prevUuid !== undefined && claude.prevUuid.length > 0
    const canFork = hasPrev && context.features.has('fork')
    const canRewind = context.features.has('rewindFiles')
    if (canFork) actions.push('fork')
    if (canRewind) actions.push('rewindFiles')
    if (canFork && canRewind) actions.push('forkAndRewind')
  } else if (context.engine === 'opencode') {
    const opencode = anchor.opencode
    if (opencode === undefined || opencode.messageId.length === 0) return undefined
    if (context.features.has('fork')) actions.push('fork')
    if (context.features.has('revert')) actions.push('revert')
  }
  return actions.length > 0 ? actions : undefined
}
