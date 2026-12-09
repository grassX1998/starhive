import type { ChatEngine } from '@starhive/protocol'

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
/** Host Agent 作用域 SWR 内存 LRU 上限。 */
const MAX_HOST_AGENT_CACHE = 16

/**
 * 以 UiConnection 实例为作用域的 WeakMap 缓存池：
 * - 生产环境中单标签页整个生命周期复用同一个 UiConnection（WS 断线重连不换实例），
 *   跨重连与跨视图切换（工作区 ↔ 设备总控预览 ↔ Subtask ↔ 子会话 ↔ Host Agent）均可 0ms SWR 命中；
 * - 登出或释放连接后自动 GC，同时天然保证多组单测 mock 连接之间的完全隔离。
 */
const standardCaches = new WeakMap<UiConnection, Map<string, CachedStandardChatSnapshot>>()
const childCaches = new WeakMap<UiConnection, Map<string, CachedChildSessionSnapshot>>()
const hostAgentCaches = new WeakMap<UiConnection, Map<string, CachedHostAgentSnapshot>>()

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
  if (connection === null) return undefined
  const map = standardCaches.get(connection)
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
  if (connection === null) return
  if (state.lastSeq <= 0 && state.items.length === 0) return
  const key = standardChatCacheKey(state.deviceId, state.chatId)
  touchLru(
    mapFor(standardCaches, connection),
    key,
    { engine: state.engine, state, updatedAt: Date.now() },
    MAX_STANDARD_CACHE,
  )
}

export function readCachedChildChat(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
  childRef: string,
): readonly ChatItem[] | undefined {
  if (connection === null) return undefined
  const map = childCaches.get(connection)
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
  if (connection === null || items.length === 0) return
  const key = childChatCacheKey(deviceId, chatId, childRef)
  touchLru(
    mapFor(childCaches, connection),
    key,
    { items, updatedAt: Date.now() },
    MAX_CHILD_CACHE,
  )
}

export function readCachedHostAgent(
  connection: UiConnection | null,
  scopeKey: string,
): CachedHostAgentSnapshot | undefined {
  if (connection === null) return undefined
  const map = hostAgentCaches.get(connection)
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
  if (connection === null) return
  if (snapshot.summary === null && snapshot.entries.length === 0) return
  touchLru(
    mapFor(hostAgentCaches, connection),
    scopeKey,
    { ...snapshot, updatedAt: Date.now() },
    MAX_HOST_AGENT_CACHE,
  )
}
