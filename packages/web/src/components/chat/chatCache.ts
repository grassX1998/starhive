import {
  CHAT_ENGINE_MODES,
  DEFAULT_ENGINE,
  getAgentPlugin,
  type ChatEngine,
  type ChatMode,
  type ChatStreamEvent,
  type DeviceSummary,
} from '@starhive/protocol'

import { ConnectionError } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI, sessionKindAvailable } from '../../copy'
import { foldChatStreamEvents, type ChatItem, type ChatState } from '../../state/chatStore'

/** 新建对话的托管引擎（由 starhive 安装，缺失时去「引擎版本」处理）。 */
export const MANAGED_CHAT_ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode']
/** 最近访问的对话状态内存缓存上限（同连接切换对话秒开，仅增量订阅）。 */
const MAX_CACHED_CHAT_STATES = 12
const LAST_ENGINE_KEY = 'starhive.chat.lastEngine'
const READ_SEQ_KEY_PREFIX = 'starhive.chat.readSeq.'
/** 子会话下钻：父工具卡仍在运行时重新拉取子会话历史的间隔。 */
export const CHILD_LIVE_REFRESH_MS = 3_000
/** 子会话历史最多跟随的页数（单页同时受条数与帧字节预算约束）。 */
const CHILD_HISTORY_MAX_PAGES = 40

interface CachedChatEntry {
  connection: UiConnection
  state: ChatState
}

const chatStateCache = new Map<string, CachedChatEntry>()

function chatCacheKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

export function readCachedChatState(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  engine: ChatEngine,
): ChatState | undefined {
  if (connection === null) return undefined
  const key = chatCacheKey(deviceId, chatId)
  const entry = chatStateCache.get(key)
  if (entry === undefined || entry.connection !== connection || entry.state.engine !== engine) {
    return undefined
  }
  chatStateCache.delete(key)
  chatStateCache.set(key, entry)
  return entry.state
}

export function writeCachedChatState(connection: UiConnection | null, state: ChatState): void {
  if (connection === null || state.lastSeq <= 0) return
  const key = chatCacheKey(state.deviceId, state.chatId)
  chatStateCache.delete(key)
  chatStateCache.set(key, { connection, state })
  if (chatStateCache.size > MAX_CACHED_CHAT_STATES) {
    const oldest = chatStateCache.keys().next().value
    if (oldest !== undefined) chatStateCache.delete(oldest)
  }
}

/**
 * 新建对话可列出的引擎：Antigravity（agy）排第一位，只在设备上报了 `engines.agy` 时出现（A4）；
 * 若传入设备启用的引擎集合，则过滤掉该设备上已停用的引擎。
 */
export function pickerEngines(
  device: DeviceSummary | undefined,
  enabledEngines?: ReadonlySet<ChatEngine>,
): readonly ChatEngine[] {
  const base: readonly ChatEngine[] =
    device?.engines?.agy === undefined ? MANAGED_CHAT_ENGINES : ['agy', ...MANAGED_CHAT_ENGINES]
  if (enabledEngines === undefined) return base
  return base.filter(engine => enabledEngines.has(engine))
}

/** 拉取子会话历史（跟随 nextCursor 分页）并映射为与主对话一致的消息项。 */
export async function loadChildItems(
  connection: UiConnection,
  deviceId: string,
  chatId: string,
  childRef: string,
  engine: ChatEngine = DEFAULT_ENGINE,
): Promise<ChatItem[]> {
  const fallbackItems: ChatItem[] = []
  const streamEvents: ChatStreamEvent[] = []
  let hasStructuredEvents = false
  let cursor: string | undefined
  for (let page = 0; page < CHILD_HISTORY_MAX_PAGES; page += 1) {
    const result = await connection.chatChildHistory(deviceId, chatId, {
      childRef,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (result.events !== undefined) {
      hasStructuredEvents = true
      streamEvents.push(...result.events)
    }
    for (const msg of result.messages) {
      const hasAttachments = msg.attachments !== undefined && msg.attachments.length > 0
      if (msg.text.trim() === '' && !hasAttachments) continue
      const idx = fallbackItems.length
      fallbackItems.push(
        msg.role === 'user'
          ? {
              kind: 'user',
              id: msg.id || `cuser-${idx}`,
              text: msg.text,
              at: msg.at,
              ...(msg.attachments === undefined ? {} : { attachments: msg.attachments }),
            }
          : {
              kind: 'assistant',
              id: msg.id || `casst-${idx}`,
              text: msg.text,
              at: msg.at,
              draft: false,
            },
      )
    }
    cursor = result.nextCursor
    if (cursor === undefined) break
  }
  if (hasStructuredEvents && streamEvents.length > 0) {
    return foldChatStreamEvents(streamEvents, engine)
  }
  return fallbackItems
}

/** 将子会话历史拉取失败映射为面向用户的明确提示，避免吞掉具体原因。 */
export function describeChildHistoryError(error: unknown): string {
  if (error instanceof ConnectionError) {
    if (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED') {
      return '当前设备或引擎版本不支持查看子会话，请更新设备 broker 后重试'
    }
    if (error.code === 'BROKER_DISCONNECTED') return '设备已离线，暂无法读取子会话'
    if (error.code === 'BROKER_UPDATING') return '设备正在更新，请稍后重试'
    if (error.code === 'TIMEOUT') return '读取子会话超时，请点击重试'
    if (error.code === 'NOT_FOUND') return '未找到对应的子会话记录'
    if (error.message.trim().length > 0) return `${CHAT_UI.childFailed}（${error.message.trim()}）`
    return CHAT_UI.childFailed
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return `${CHAT_UI.childFailed}（${error.message.trim()}）`
  }
  return CHAT_UI.childFailed
}

const seenSeqListeners = new Set<() => void>()

function emitChatSeenSeqChanged(): void {
  for (const listener of seenSeqListeners) listener()
}

/** 订阅本地已读游标变更（点开对话或后台完成同步后即时驱动侧栏刷新）。 */
export function subscribeChatSeenSeq(listener: () => void): () => void {
  seenSeqListeners.add(listener)
  return () => {
    seenSeqListeners.delete(listener)
  }
}

/** 读取本地已读游标原始记录：`null` 表示尚未记录过基线，`>= 0` 表示已记录。 */
export function readChatSeenSeqRecord(chatId: string): number | null {
  try {
    const raw = window.localStorage.getItem(`${READ_SEQ_KEY_PREFIX}${chatId}`)
    if (raw === null) return null
    const parsed = Number.parseInt(raw, 10)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null
  } catch {
    return null
  }
}

export function readChatSeenSeq(chatId: string): number {
  const record = readChatSeenSeqRecord(chatId)
  return record !== null && record > 0 ? record : 0
}

/** 首次发现某对话时静默写入基线游标，避免历史已完成任务在首次加载时全量误报未读。 */
export function seedChatSeenBaseline(chatId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  try {
    if (readChatSeenSeqRecord(chatId) !== null) return
    window.localStorage.setItem(`${READ_SEQ_KEY_PREFIX}${chatId}`, String(Math.floor(seq)))
  } catch {
    // 忽略。
  }
}

export function writeChatSeenSeq(chatId: string, seq: number): void {
  if (!Number.isFinite(seq) || seq < 0) return
  const normalized = Math.floor(seq)
  if (normalized <= 0) return
  try {
    const prev = readChatSeenSeqRecord(chatId)
    if (prev === null || normalized > prev) {
      window.localStorage.setItem(`${READ_SEQ_KEY_PREFIX}${chatId}`, String(normalized))
      emitChatSeenSeqChanged()
    }
  } catch {
    // 忽略。
  }
}

export type EngineState = 'ready' | 'installing' | 'failed' | 'missing'

export function engineState(device: DeviceSummary | undefined, engine: ChatEngine): EngineState {
  const status = device?.engines?.[engine]
  if (status !== undefined) {
    // 更新失败但设备已有可用版本时，原有版本不受影响，对话可正常使用。
    if (status.status === 'failed' && status.activeVersion !== undefined) return 'ready'
    return status.status
  }
  if (engine === 'agy') return 'missing'
  return sessionKindAvailable(device, engine) ? 'ready' : 'missing'
}

export function engineStateHint(state: EngineState, engine: ChatEngine): string | undefined {
  if (state === 'ready') return undefined
  if (state === 'installing') return CHAT_UI.engineInstalling
  if (state === 'failed') return CHAT_UI.engineFailed
  return CHAT_UI.systemEngineMissingFor(getAgentPlugin(engine).lifecycle.binary)
}

export function readLastEngine(): ChatEngine {
  try {
    const value = window.localStorage.getItem(LAST_ENGINE_KEY)
    if (value === 'agy' || value === 'claude' || value === 'codex' || value === 'opencode') {
      return value
    }
  } catch {
    // 隐私模式下 localStorage 可能不可用。
  }
  return DEFAULT_ENGINE
}

export function writeLastEngine(engine: ChatEngine): void {
  try {
    window.localStorage.setItem(LAST_ENGINE_KEY, engine)
  } catch {
    // 忽略。
  }
}

/** 供外部（编辑器引用）使用的会话模式集合；与 protocol 的引擎模式保持同一来源。 */
export function modesForEngine(engine: ChatEngine): readonly ChatMode[] {
  return CHAT_ENGINE_MODES[engine].modes
}
