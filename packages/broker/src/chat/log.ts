import { randomUUID } from 'node:crypto'
import { open, readFile, readdir, rename, truncate, unlink, writeFile } from 'node:fs/promises'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  chatApprovalRequestEventSchema,
  chatEventSchema,
  chatMessageSchema,
  chatModeSchema,
  chatTurnStateSchema,
  defaultChatModeFor,
  isChatModeFor,
  type ChatApprovalDecision,
  type ChatApprovalKind,
  type ChatEngine,
  type ChatEvent,
  type ChatMessage,
  type ChatMode,
  type ChatSummary,
  type ChatTurnReason,
  type ChatTurnState,
} from '@starhive/protocol'

import { chatStateDir } from './socket-path.js'

export type ChatSnapshotEvent = Extract<ChatEvent, { type: 'snapshot' }>

/** 日志超过该大小后，在已完成轮次边界压缩（生成 snapshot，清空已覆盖事件）。 */
export const CHAT_LOG_COMPACT_BYTES = 32 * 1024 * 1024

/** snapshot.messages 的编码后字节预算；超出时从最旧消息开始丢弃。 */
export const CHAT_SNAPSHOT_MESSAGE_BUDGET_BYTES = 256 * 1024

export const CHAT_SNAPSHOT_MAX_MESSAGES = 200

export type ChatApprovalRequestEvent = Extract<ChatEvent, { type: 'approval_req' }>
export type ChatApprovalResponseEvent = Extract<ChatEvent, { type: 'approval_res' }>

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
  resumeId?: string
  configRev: number
  engineVersion?: string
  baseSeq: number
  hostInstances: ChatHostInstanceRecord[]
  pendingNativeConfirms: string[]
}

export interface LoggedChatEvent {
  seq: number
  event: ChatEvent
}

/**
 * 未来格式事件在回放/转发时投影成同 seq 的 gap：Web 端会按 seq 连续应用，
 * 既不会断流重订阅，也不会把未知事件误当成已知内容。
 */
export function unsupportedEventGap(seq: number): ChatEvent {
  return { type: 'gap', fromSeq: seq, toSeq: seq, reason: 'unsupported_event' }
}

export interface ChatPathSet {
  dir: string
  metaPath: string
  eventsPath: string
  snapshotPath: string
}

export function chatPaths(root: string, chatId: string): ChatPathSet {
  const dir = chatStateDir(root, chatId)
  return {
    dir,
    metaPath: join(dir, 'meta.json'),
    eventsPath: join(dir, 'events.jsonl'),
    snapshotPath: join(dir, 'snapshot.json'),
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
 * 写 meta。先读磁盘上的原始对象，再把已知字段覆盖上去，从而保留未来版本写入的
 * 未知字段——回滚到本版本后再升级，这些字段不会丢失。
 *
 * 读改写按 metaPath 串行化：并发调用（例如 host 内 engine_session 与 setMode）的
 * 后者一定在前者落盘之后才读盘，不会用旧快照覆盖先写的字段。
 */
export async function writeChatMeta(root: string, meta: ChatMeta): Promise<void> {
  const paths = await ensureChatDir(root, meta.chatId)
  await withPathWriteLock(paths.metaPath, async () => {
    const existing = await readRawObject(paths.metaPath)
    await writeJsonAtomic(paths.metaPath, existing === null ? meta : { ...existing, ...meta })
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
  const required = ['chatId', 'engine', 'cwd', 'mode', 'createdAt', 'updatedAt']
  for (const key of required) {
    if (typeof record[key] !== 'string' || (record[key] as string).length === 0) return null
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
    engine: record.engine as ChatEngine,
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
  if (typeof record.resumeId === 'string') meta.resumeId = record.resumeId
  if (typeof record.engineVersion === 'string') meta.engineVersion = record.engineVersion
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
  const parsed = chatEventSchema.safeParse(event)
  // 未来版本写的未知 type / 未知字段：保留原行、计入 seq，但不应用。
  if (!parsed.success) return { kind: 'unknown', seq }
  return { kind: 'event', entry: { seq, event: parsed.data } }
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
  event: ChatEvent,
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
      const parsed = chatApprovalRequestEventSchema.safeParse(item)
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
  const draft = parseDraftLoose(record.draft)
  if (draft !== undefined) snapshot.draft = draft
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
  const strict = chatEventSchema.safeParse(raw)
  if (strict.success && strict.data.type === 'snapshot') {
    return { snapshot: strict.data, unknownFormat: false }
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
  const messages: ChatMessage[] = snapshot === null ? [] : [...snapshot.messages]
  const pending = new Map<string, ChatApprovalRequestEvent>()
  const approvalPrefixes = new Set<string>()
  if (snapshot !== null) {
    for (const request of snapshot.pending) {
      pending.set(request.requestId, request)
      approvalPrefixes.add(request.requestId.slice(0, 8))
    }
  }
  let turnState: ChatTurnState = snapshot?.turnState ?? 'idle'
  let turnId: string | undefined = snapshot?.draft?.turnId
  let mode: ChatMode = snapshot?.mode ?? meta.mode
  let draftText = snapshot?.draft?.text ?? ''
  let draftTruncated = snapshot?.draft?.truncated ?? false
  let lastSeq = baseSeq
  let resumeId = meta.resumeId

  for (const { seq, event } of events) {
    // 快照覆盖的事件（含压缩崩溃窗口里尚未截断的旧事件）一律跳过。
    if (seq <= baseSeq) continue
    lastSeq = Math.max(lastSeq, seq)
    switch (event.type) {
      case 'message':
        messages.push(event.message)
        break
      case 'approval_req': {
        pending.set(event.requestId, event)
        approvalPrefixes.add(event.requestId.slice(0, 8))
        break
      }
      case 'approval_res':
        pending.delete(event.requestId)
        break
      case 'turn_state':
        turnState = event.state
        turnId = event.state === 'running' ? event.turnId : undefined
        if (event.state !== 'running') {
          draftText = ''
          draftTruncated = false
        }
        break
      case 'mode_changed':
        mode = event.mode
        break
      case 'text_delta':
        if (turnState === 'running') {
          draftText += event.text
          if (draftText.length > MAX_CHAT_TEXT_CHARS) {
            draftText = draftText.slice(-MAX_CHAT_TEXT_CHARS)
            draftTruncated = true
          }
        }
        break
      case 'snapshot':
        // snapshot 事件不写入日志。
        break
      default:
        break
    }
  }

  return {
    messages,
    pending,
    turnState,
    ...(turnId !== undefined ? { turnId } : {}),
    mode,
    draftText,
    draftTruncated,
    lastSeq,
    approvalPrefixes,
    ...(resumeId !== undefined ? { resumeId } : {}),
    unknownFormat: options.unknownFormat === true,
  }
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
    if (event.type === 'approval_req') prefixes.add(event.requestId.slice(0, 8))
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

export function buildChatSnapshot(
  meta: ChatMeta,
  state: ReconstructedChat,
  options: { budgetBytes?: number; baseSeq?: number } = {},
): ChatSnapshotEvent {
  const budget = options.budgetBytes ?? CHAT_SNAPSHOT_MESSAGE_BUDGET_BYTES
  const recent = state.messages.slice(-CHAT_SNAPSHOT_MAX_MESSAGES)
  const kept: ChatMessage[] = []
  let used = 0
  let truncated = recent.length < state.messages.length
  for (let index = recent.length - 1; index >= 0; index -= 1) {
    const message = recent[index]
    if (message === undefined) continue
    const bytes = Buffer.byteLength(JSON.stringify(message), 'utf8')
    if (used + bytes > budget) {
      truncated = true
      break
    }
    used += bytes
    kept.unshift(message)
  }

  const baseSeq = options.baseSeq ?? meta.baseSeq
  const snapshot: ChatSnapshotEvent = {
    type: 'snapshot',
    baseSeq: baseSeq > 0 ? baseSeq : state.lastSeq > 0 ? state.lastSeq : 1,
    messages: kept,
    pending: [...state.pending.values()],
    turnState: state.turnState,
    mode: state.mode,
    truncated,
  }
  if (state.turnState === 'running' && state.turnId !== undefined) {
    snapshot.draft = {
      turnId: state.turnId,
      text: state.draftText.slice(0, MAX_CHAT_TEXT_CHARS),
      truncated: state.draftTruncated || state.draftText.length > MAX_CHAT_TEXT_CHARS,
    }
  }
  return snapshot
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

export async function removeChatFiles(root: string, chatId: string): Promise<void> {
  const paths = chatPaths(root, chatId)
  for (const path of [paths.eventsPath, paths.snapshotPath, paths.metaPath]) {
    try {
      await unlink(path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
}
