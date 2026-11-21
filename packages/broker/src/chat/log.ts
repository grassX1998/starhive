import { open, readFile, readdir, rename, truncate, unlink, writeFile } from 'node:fs/promises'
import { mkdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

import {
  MAX_CHAT_TEXT_CHARS,
  chatEventSchema,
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
  const temp = `${path}.tmp-${process.pid}-${Date.now().toString(36)}`
  await writeFile(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 })
  await rename(temp, path)
}

export async function writeChatMeta(root: string, meta: ChatMeta): Promise<void> {
  const paths = await ensureChatDir(root, meta.chatId)
  await writeJsonAtomic(paths.metaPath, meta)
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

function parseLoggedLine(line: string): LoggedChatEvent | null {
  let raw: unknown
  try {
    raw = JSON.parse(line) as unknown
  } catch {
    return null
  }
  if (typeof raw !== 'object' || raw === null) return null
  const record = raw as Record<string, unknown>
  if (Object.keys(record).some(key => key !== 'seq' && key !== 'event')) return null
  const seq = record.seq
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return null
  const event = chatEventSchema.safeParse(record.event)
  if (!event.success) return null
  return { seq, event: event.data }
}

/**
 * 读取 jsonl。遇到坏尾行（进程在写一半时崩溃）时截断到最后一条合法记录，
 * 返回 `truncated: true`，并把文件重写为合法前缀，后续 append 从干净位置续写。
 */
export async function readChatLog(
  root: string,
  chatId: string,
): Promise<{ events: LoggedChatEvent[]; lastSeq: number; truncated: boolean }> {
  const paths = await ensureChatDir(root, chatId)
  let text: string
  try {
    text = await readFile(paths.eventsPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { events: [], lastSeq: 0, truncated: false }
    }
    throw error
  }
  const events: LoggedChatEvent[] = []
  let truncated = false
  let previousSeq = 0
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    const parsed = parseLoggedLine(line)
    if (parsed === null || parsed.seq <= previousSeq) {
      // 坏尾行/乱序都从这里截断，保留此前的合法前缀。
      truncated = true
      break
    }
    previousSeq = parsed.seq
    events.push(parsed)
  }
  if (truncated) {
    const valid = events.map(entry => JSON.stringify(entry)).join('\n')
    await writeFile(paths.eventsPath, valid.length > 0 ? `${valid}\n` : '', { mode: 0o600 })
  }
  return { events, lastSeq: previousSeq, truncated }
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

export async function readChatSnapshot(
  root: string,
  chatId: string,
): Promise<ChatSnapshotEvent | null> {
  try {
    const raw = await readFile(chatPaths(root, chatId).snapshotPath, 'utf8')
    const event = chatEventSchema.safeParse(JSON.parse(raw) as unknown)
    if (!event.success || event.data.type !== 'snapshot') return null
    return event.data
  } catch {
    return null
  }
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
}

const TURN_REASONS: readonly ChatTurnReason[] = [
  'rejected',
  'host_restart',
  'engine_exit',
  'user_interrupt',
  'user_close',
]

export function reconstructChat(
  meta: ChatMeta,
  events: readonly LoggedChatEvent[],
): ReconstructedChat {
  const messages: ChatMessage[] = []
  const pending = new Map<string, ChatApprovalRequestEvent>()
  const approvalPrefixes = new Set<string>()
  let turnState: ChatTurnState = 'idle'
  let turnId: string | undefined
  let mode: ChatMode = meta.mode
  let draftText = ''
  let draftTruncated = false
  let lastSeq = 0
  let resumeId = meta.resumeId

  for (const { seq, event } of events) {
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
        if (event.state !== 'running') draftText = ''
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
  }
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
  const summary: ChatSummary = {
    chatId: meta.chatId,
    engine: meta.engine,
    cwd: meta.cwd,
    mode: state.mode,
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
 * 已完成轮次边界压缩日志：把当前状态写成 snapshot.json，清空 jsonl，
 * 并把 meta.baseSeq 推进到 lastSeq。调用方保证 turnState 为 idle。
 */
export async function compactChatLog(
  root: string,
  meta: ChatMeta,
  state: ReconstructedChat,
): Promise<ChatMeta> {
  const baseSeq = Math.max(meta.baseSeq, state.lastSeq)
  if (baseSeq <= 0) return meta
  const snapshot = buildChatSnapshot(meta, state, { baseSeq })
  await writeChatSnapshot(root, meta.chatId, snapshot)
  const paths = await ensureChatDir(root, meta.chatId)
  await truncate(paths.eventsPath, 0)
  const nextMeta: ChatMeta = {
    ...meta,
    baseSeq,
    updatedAt: new Date().toISOString(),
  }
  await writeChatMeta(root, nextMeta)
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
