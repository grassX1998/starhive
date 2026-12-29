import type { ChatEngine } from '@starhive/protocol'

import { getPersistentCache } from '../cache'
import type { UiConnection } from '../conn/UiConnection'
import type { ChatItem, ChatState } from '../state/chat/types'
import type {
  CachedChildSessionSnapshot,
  CachedHostAgentSnapshot,
  CachedStandardChatSnapshot,
} from './types'

/** 标准对话（Task / Session / Subtask / Preview）SWR 内存 LRU 上限。 */
const MAX_STANDARD_CACHE = 48
/** 子 Agent 会话 SWR 内存 LRU 上限。 */
const MAX_CHILD_CACHE = 48
/** Host Agent 作用域 SWR 内存 LRU 上限（与 IDB 配额对齐）。 */
const MAX_HOST_AGENT_CACHE = 24

/** Bot 连接代理暴露底层真实 UiConnection 引用的内部符号。 */
export const UNDERLYING_CONNECTION_SYMBOL = Symbol.for('starhive.underlyingUiConnection')
/** Bot 连接代理暴露所绑定 botId 的内部符号。 */
export const BOT_ADAPTER_ID_SYMBOL = Symbol.for('starhive.botAdapterId')

/** 解包 createBotConnectionAdapter 包装代理，返回真实底层 UiConnection 引用。 */
export function unwrapUiConnection(connection: UiConnection | null): UiConnection | null {
  if (connection === null) return null
  const underlying = (connection as unknown as Record<symbol, unknown>)[UNDERLYING_CONNECTION_SYMBOL]
  return (underlying as UiConnection | undefined) ?? connection
}

/** 读取 createBotConnectionAdapter 代理绑定的 botId（普通连接返回 undefined）。 */
export function getAdaptedBotId(connection: UiConnection | null): string | undefined {
  if (connection === null) return undefined
  const botId = (connection as unknown as Record<symbol, unknown>)[BOT_ADAPTER_ID_SYMBOL]
  return typeof botId === 'string' && botId.length > 0 ? botId : undefined
}

/**
 * 以真实底层 UiConnection 实例为作用域的 WeakMap 缓存池：
 * - 生产环境中单标签页整个生命周期复用同一个 UiConnection（WS 断线重连不换实例），
 *   跨重连、跨 Bot 切换（不再因 createBotConnectionAdapter 重建 Proxy 而穿透）与跨视图切换均可 0ms SWR 命中；
 * - 登出或释放连接后自动 GC，同时天然保证多组单测 mock 连接之间的完全隔离。
 */
let standardCaches = new WeakMap<UiConnection, Map<string, CachedStandardChatSnapshot>>()
let childCaches = new WeakMap<UiConnection, Map<string, CachedChildSessionSnapshot>>()
let hostAgentCaches = new WeakMap<UiConnection, Map<string, CachedHostAgentSnapshot>>()

/** 登出 / 设备吊销 / 切换工作区时原子清空全部内存 SWR 缓存。 */
export function clearAllInMemoryChatCaches(): void {
  standardCaches = new WeakMap()
  childCaches = new WeakMap()
  hostAgentCaches = new WeakMap()
}

function mapFor<V>(
  bucket: WeakMap<UiConnection, Map<string, V>>,
  connection: UiConnection,
): Map<string, V> {
  let map = bucket.get(connection)
  if (map === undefined) {
    map = new Map()
    bucket.set(connection, map)
  }
  return map
}

function touchLru<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

export function standardChatCacheKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

export function childChatCacheKey(deviceId: string, chatId: string, childRef: string): string {
  return `${deviceId}\u0000${chatId}\u0000${childRef}`
}

export function readCachedStandardChat(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  engine?: ChatEngine,
): ChatState | undefined {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return undefined
  const map = standardCaches.get(realConn)
  if (map === undefined) return undefined
  const key = standardChatCacheKey(deviceId, chatId)
  const entry = map.get(key)
  if (entry === undefined) return undefined
  if (engine !== undefined && entry.engine !== engine) return undefined
  map.delete(key)
  map.set(key, entry)
  return entry.state
}

export function writeCachedStandardChat(connection: UiConnection | null, state: ChatState): void {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return
  if (state.lastSeq <= 0 && state.items.length === 0) return
  const key = standardChatCacheKey(state.deviceId, state.chatId)
  touchLru(
    mapFor(standardCaches, realConn),
    key,
    { engine: state.engine, state, updatedAt: Date.now() },
    MAX_STANDARD_CACHE,
  )
  getPersistentCache().scheduleWriteChatSnapshot({
    deviceId: state.deviceId,
    chatId: state.chatId,
    engine: state.engine,
    ...(state.summary !== undefined ? { summary: state.summary } : {}),
    items: state.items,
    lastSeq: state.lastSeq,
    ...(state.historyBeforeSeq !== undefined ? { historyBeforeSeq: state.historyBeforeSeq } : {}),
    turnState: state.turnState,
  })
}

export function readCachedChildChat(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  childRef: string,
): readonly ChatItem[] | undefined {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return undefined
  const map = childCaches.get(realConn)
  if (map === undefined) return undefined
  const key = childChatCacheKey(deviceId, chatId, childRef)
  const entry = map.get(key)
  if (entry === undefined) return undefined
  map.delete(key)
  map.set(key, entry)
  return entry.items
}

export function writeCachedChildChat(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  childRef: string,
  items: readonly ChatItem[],
): void {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null || items.length === 0) return
  const key = childChatCacheKey(deviceId, chatId, childRef)
  touchLru(
    mapFor(childCaches, realConn),
    key,
    { items, updatedAt: Date.now() },
    MAX_CHILD_CACHE,
  )
}

export function readCachedHostAgent(
  connection: UiConnection | null,
  scopeKey: string,
): CachedHostAgentSnapshot | undefined {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return undefined
  const map = hostAgentCaches.get(realConn)
  if (map === undefined) return undefined
  const entry = map.get(scopeKey)
  if (entry === undefined) return undefined
  map.delete(scopeKey)
  map.set(scopeKey, entry)
  return entry
}

export function writeCachedHostAgent(
  connection: UiConnection | null,
  scopeKey: string,
  snapshot: Omit<CachedHostAgentSnapshot, 'updatedAt'>,
): void {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return
  if (snapshot.summary === null && snapshot.entries.length === 0) return
  touchLru(
    mapFor(hostAgentCaches, realConn),
    scopeKey,
    { ...snapshot, updatedAt: Date.now() },
    MAX_HOST_AGENT_CACHE,
  )
}

export function deleteCachedHostAgent(connection: UiConnection | null, scopeKey: string): void {
  const realConn = unwrapUiConnection(connection)
  if (realConn === null) return
  hostAgentCaches.get(realConn)?.delete(scopeKey)
}
