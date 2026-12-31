import type { ChatEngine, ChatSummary } from '@starhive/protocol'

import {
  computeHostAgentLastSeq,
  sanitizeChatItems,
  sanitizeHostAgentEntries,
} from './sanitize'
import {
  ALL_CACHE_STORES,
  CACHE_DB_NAME,
  CACHE_SCHEMA_VERSION,
  CACHE_STORES,
  MAX_CHAT_SNAPSHOTS,
  MAX_HOST_AGENT_ENTRIES,
  MAX_HOST_AGENT_SNAPSHOTS,
  META_RECORD_KEY,
  type CacheMetaPatch,
  type CacheMetaRecord,
  type CacheStoreName,
  type ChatSnapshotInput,
  type HostAgentSnapshotInput,
  type PersistedChatSnapshot,
  type PersistedDeviceChatsIndex,
  type PersistedHostAgentSnapshot,
} from './types'

const DEFAULT_WRITE_DEBOUNCE_MS = 180

export interface PersistentCacheStoreOptions {
  dbName?: string
  schemaVersion?: number
  idbFactory?: IDBFactory | null
  now?: () => number
  maxHostAgentSnapshots?: number
  maxChatSnapshots?: number
  writeDebounceMs?: number
}

function requestToPromise<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed'))
  })
}

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'))
  })
}

function defaultIdbFactory(): IDBFactory | null {
  try {
    return typeof globalThis !== 'undefined' && globalThis.indexedDB !== undefined
      ? globalThis.indexedDB
      : null
  } catch {
    return null
  }
}

/**
 * 跨端通用（Android WebView / Electron Desktop / 浏览器）IndexedDB SWR 本地缓存引擎：
 * - 数据库 `starhive_cache_v1`，按 `workspaceId` 逻辑分区；
 * - 含 4 个 ObjectStore：`meta` / `hostAgentSnapshots` / `chatSnapshots` / `deviceChatsIndex`；
 * - Schema 版本变更时在 `onupgradeneeded` 中直接删旧建新（服务端为权威源，零迁移包袱）；
 * - 写入时自动执行 LRU 配额淘汰，登出/吊销/切换工作区时原子清空全库；
 * - 严禁任何密钥/令牌/凭据入库，所有 I/O 错误静默降级不阻塞主流程。
 */
export class PersistentCacheStore {
  private readonly dbName: string
  private readonly schemaVersion: number
  private readonly explicitFactory: IDBFactory | null | undefined
  private readonly now: () => number
  private readonly maxHostAgentSnapshots: number
  private readonly maxChatSnapshots: number
  private readonly writeDebounceMs: number

  private dbPromise: Promise<IDBDatabase | null> | null = null
  private activeWorkspaceId: string | null = null
  private clearListeners = new Set<() => void>()
  private pendingTasks = new Map<string, { timer: ReturnType<typeof setTimeout>; run: () => Promise<void> }>()
  private pendingMetaPatch: CacheMetaPatch | null = null

  constructor(options: PersistentCacheStoreOptions = {}) {
    this.dbName = options.dbName ?? CACHE_DB_NAME
    this.schemaVersion = options.schemaVersion ?? CACHE_SCHEMA_VERSION
    this.explicitFactory = options.idbFactory
    this.now = options.now ?? (() => Date.now())
    this.maxHostAgentSnapshots = options.maxHostAgentSnapshots ?? MAX_HOST_AGENT_SNAPSHOTS
    this.maxChatSnapshots = options.maxChatSnapshots ?? MAX_CHAT_SNAPSHOTS
    this.writeDebounceMs = options.writeDebounceMs ?? DEFAULT_WRITE_DEBOUNCE_MS
  }

  private getFactory(): IDBFactory | null {
    return this.explicitFactory !== undefined ? this.explicitFactory : defaultIdbFactory()
  }

  /** 是否存在可用的 IndexedDB 运行环境（如 jsdom 默认无 IDB 时同步返回 false 避免多余微任务）。 */
  isAvailable(): boolean {
    return this.getFactory() !== null
  }

  getActiveWorkspaceId(): string | null {
    return this.activeWorkspaceId
  }

  onCacheCleared(listener: () => void): () => void {
    this.clearListeners.add(listener)
    return () => {
      this.clearListeners.delete(listener)
    }
  }

  private notifyCleared(): void {
    for (const listener of [...this.clearListeners]) {
      try {
        listener()
      } catch {
        // ignore
      }
    }
  }

  private cancelAllPendingWrites(): void {
    for (const task of this.pendingTasks.values()) clearTimeout(task.timer)
    this.pendingTasks.clear()
    this.pendingMetaPatch = null
  }

  private async openDb(): Promise<IDBDatabase | null> {
    const factory = this.getFactory()
    if (factory === null) return null
    if (this.dbPromise !== null) return this.dbPromise
    this.dbPromise = new Promise<IDBDatabase | null>(resolve => {
      try {
        const req = factory.open(this.dbName, this.schemaVersion)
        req.onupgradeneeded = () => {
          const db = req.result
          const existingNames = Array.from(db.objectStoreNames)
          for (const name of existingNames) {
            db.deleteObjectStore(name)
          }
          for (const storeName of ALL_CACHE_STORES) {
            db.createObjectStore(storeName, { keyPath: 'key' })
          }
        }
        req.onsuccess = () => {
          const db = req.result
          db.onversionchange = () => {
            db.close()
            this.dbPromise = null
          }
          resolve(db)
        }
        req.onerror = () => {
          this.dbPromise = null
          resolve(null)
        }
        req.onblocked = () => {
          this.dbPromise = null
          resolve(null)
        }
      } catch {
        this.dbPromise = null
        resolve(null)
      }
    })
    return this.dbPromise
  }

  /** 关闭当前打开的数据库连接（用于测试切换 Schema 版本）。 */
  async close(): Promise<void> {
    this.cancelAllPendingWrites()
    if (this.dbPromise === null) return
    const db = await this.dbPromise
    this.dbPromise = null
    db?.close()
  }

  private hostAgentKey(workspaceId: string, scopeKey: string): string {
    return `${workspaceId}::${scopeKey}`
  }

  private chatKey(workspaceId: string, deviceId: string, chatId: string): string {
    return `${workspaceId}::${deviceId}::${chatId}`
  }

  private deviceChatsKey(workspaceId: string, deviceId: string): string {
    return `${workspaceId}::${deviceId}`
  }

  private async resolveWorkspaceId(): Promise<string | null> {
    if (this.activeWorkspaceId !== null && this.activeWorkspaceId !== '') {
      return this.activeWorkspaceId
    }
    const meta = await this.readMeta()
    if (meta !== null && meta.workspaceId.trim() !== '') {
      this.activeWorkspaceId = meta.workspaceId
      return meta.workspaceId
    }
    return null
  }

  /**
   * 绑定当前活跃 workspaceId：
   * - 若检测到与已持久化 workspaceId 不一致，原子清空全库四个 ObjectStore 再写入新工作区元信息，
   *   彻底杜绝跨工作区脏数据残留。
   */
  async setActiveWorkspaceId(workspaceId: string | null): Promise<{ cleared: boolean }> {
    const normalized = workspaceId?.trim() ?? ''
    if (normalized === '') {
      this.activeWorkspaceId = null
      return { cleared: false }
    }
    const existingMeta = await this.readMeta()
    const prevId = existingMeta?.workspaceId ?? this.activeWorkspaceId
    if (prevId !== null && prevId !== '' && prevId !== normalized) {
      await this.clearAll()
      this.activeWorkspaceId = normalized
      await this.writeMetaRecord({
        key: META_RECORD_KEY,
        schemaVersion: this.schemaVersion,
        workspaceId: normalized,
        lastBootAt: this.now(),
      })
      return { cleared: true }
    }
    this.activeWorkspaceId = normalized
    await this.writeMetaRecord({
      ...(existingMeta ?? {}),
      key: META_RECORD_KEY,
      schemaVersion: this.schemaVersion,
      workspaceId: normalized,
      lastBootAt: this.now(),
    })
    return { cleared: false }
  }

  /** 原子清空全部 4 个 ObjectStore（登出 / 设备吊销 / 切换工作区调用）。 */
  async clearAll(): Promise<void> {
    this.cancelAllPendingWrites()
    this.activeWorkspaceId = null
    this.notifyCleared()
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction([...ALL_CACHE_STORES], 'readwrite')
      for (const storeName of ALL_CACHE_STORES) {
        tx.objectStore(storeName).clear()
      }
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  async readMeta(): Promise<CacheMetaRecord | null> {
    const db = await this.openDb()
    if (db === null) return null
    try {
      const tx = db.transaction(CACHE_STORES.meta, 'readonly')
      const record = await requestToPromise<CacheMetaRecord | undefined>(
        tx.objectStore(CACHE_STORES.meta).get(META_RECORD_KEY),
      )
      if (record === undefined) return null
      if (this.activeWorkspaceId === null && record.workspaceId.trim() !== '') {
        this.activeWorkspaceId = record.workspaceId
      }
      return record
    } catch {
      return null
    }
  }

  private async writeMetaRecord(record: CacheMetaRecord): Promise<void> {
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction(CACHE_STORES.meta, 'readwrite')
      tx.objectStore(CACHE_STORES.meta).put(record)
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  async patchMeta(patch: CacheMetaPatch): Promise<void> {
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction(CACHE_STORES.meta, 'readwrite')
      const store = tx.objectStore(CACHE_STORES.meta)
      const existing = await requestToPromise<CacheMetaRecord | undefined>(store.get(META_RECORD_KEY))
      const next: CacheMetaRecord = {
        ...(existing ?? {
          key: META_RECORD_KEY,
          schemaVersion: this.schemaVersion,
          workspaceId,
          lastBootAt: this.now(),
        }),
        ...patch,
        key: META_RECORD_KEY,
        schemaVersion: this.schemaVersion,
        workspaceId,
      }
      store.put(next)
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  schedulePatchMeta(patch: CacheMetaPatch): void {
    if (!this.isAvailable()) return
    this.pendingMetaPatch = { ...(this.pendingMetaPatch ?? {}), ...patch }
    this.scheduleTask('meta', async () => {
      const merged = this.pendingMetaPatch
      this.pendingMetaPatch = null
      if (merged !== null) await this.patchMeta(merged)
    })
  }

  async readHostAgentSnapshot(scopeKey: string): Promise<PersistedHostAgentSnapshot | null> {
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return null
    const db = await this.openDb()
    if (db === null) return null
    const key = this.hostAgentKey(workspaceId, scopeKey)
    try {
      const tx = db.transaction(CACHE_STORES.hostAgentSnapshots, 'readonly')
      const record = await requestToPromise<PersistedHostAgentSnapshot | undefined>(
        tx.objectStore(CACHE_STORES.hostAgentSnapshots).get(key),
      )
      if (record === undefined || record.workspaceId !== workspaceId) return null
      void this.touchAccessedAt(CACHE_STORES.hostAgentSnapshots, key)
      return record
    } catch {
      return null
    }
  }

  async writeHostAgentSnapshot(scopeKey: string, input: HostAgentSnapshotInput): Promise<void> {
    this.cancelScheduledHostAgentWrite(scopeKey)
    if (input.summary === null && input.entries.length === 0) return
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return
    const db = await this.openDb()
    if (db === null) return
    const entries = sanitizeHostAgentEntries(input.entries)
    const lastSeq = computeHostAgentLastSeq(entries, input.summary?.lastSeq)
    const contextStartSeq = input.summary?.contextStartSeq ?? 0
    const ts = this.now()
    const record: PersistedHostAgentSnapshot = {
      key: this.hostAgentKey(workspaceId, scopeKey),
      workspaceId,
      scopeKey,
      ...(input.ownerBotId !== undefined && input.ownerBotId !== '' ? { ownerBotId: input.ownerBotId } : {}),
      summary: input.summary,
      board: input.board,
      ...(input.crons !== undefined ? { crons: [...input.crons] } : {}),
      ...(input.recentRuns !== undefined ? { recentRuns: [...input.recentRuns] } : {}),
      models: [...input.models],
      entries,
      lastSeq,
      contextStartSeq,
      hasMore: input.hasMore || input.entries.length > MAX_HOST_AGENT_ENTRIES,
      ...(input.queueSupported !== undefined ? { queueSupported: input.queueSupported } : {}),
      updatedAt: ts,
      accessedAt: ts,
    }
    await this.putWithLru(CACHE_STORES.hostAgentSnapshots, record, this.maxHostAgentSnapshots)
  }

  scheduleWriteHostAgentSnapshot(scopeKey: string, input: HostAgentSnapshotInput): void {
    if (!this.isAvailable()) return
    this.scheduleTask(`host:${scopeKey}`, () => this.writeHostAgentSnapshot(scopeKey, input))
  }

  cancelScheduledHostAgentWrite(scopeKey: string): void {
    const taskKey = `host:${scopeKey}`
    const existing = this.pendingTasks.get(taskKey)
    if (existing !== undefined) {
      clearTimeout(existing.timer)
      this.pendingTasks.delete(taskKey)
    }
  }

  async flushHostAgentWrite(scopeKey: string): Promise<void> {
    const taskKey = `host:${scopeKey}`
    const existing = this.pendingTasks.get(taskKey)
    if (existing === undefined) return
    clearTimeout(existing.timer)
    this.pendingTasks.delete(taskKey)
    await existing.run()
  }

  async flushAllPendingWrites(): Promise<void> {
    if (this.pendingTasks.size === 0) return
    const tasks = [...this.pendingTasks.values()]
    this.pendingTasks.clear()
    for (const task of tasks) clearTimeout(task.timer)
    await Promise.allSettled(tasks.map(task => task.run()))
  }

  async deleteHostAgentSnapshot(scopeKey: string): Promise<void> {
    this.cancelScheduledHostAgentWrite(scopeKey)
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction(CACHE_STORES.hostAgentSnapshots, 'readwrite')
      tx.objectStore(CACHE_STORES.hostAgentSnapshots).delete(this.hostAgentKey(workspaceId, scopeKey))
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  async readChatSnapshot(
    deviceId: string,
    chatId: string,
    engine?: ChatEngine,
  ): Promise<PersistedChatSnapshot | null> {
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return null
    const db = await this.openDb()
    if (db === null) return null
    const key = this.chatKey(workspaceId, deviceId, chatId)
    try {
      const tx = db.transaction(CACHE_STORES.chatSnapshots, 'readonly')
      const record = await requestToPromise<PersistedChatSnapshot | undefined>(
        tx.objectStore(CACHE_STORES.chatSnapshots).get(key),
      )
      if (record === undefined || record.workspaceId !== workspaceId) return null
      if (engine !== undefined && record.engine !== engine) return null
      void this.touchAccessedAt(CACHE_STORES.chatSnapshots, key)
      return record
    } catch {
      return null
    }
  }

  async writeChatSnapshot(input: ChatSnapshotInput): Promise<void> {
    if (input.lastSeq <= 0 && input.items.length === 0) return
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return
    const db = await this.openDb()
    if (db === null) return
    const ts = this.now()
    const record: PersistedChatSnapshot = {
      key: this.chatKey(workspaceId, input.deviceId, input.chatId),
      workspaceId,
      deviceId: input.deviceId,
      chatId: input.chatId,
      engine: input.engine,
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
      items: sanitizeChatItems(input.items),
      lastSeq: input.lastSeq,
      ...(input.historyBeforeSeq !== undefined ? { historyBeforeSeq: input.historyBeforeSeq } : {}),
      turnState: input.turnState,
      updatedAt: ts,
      accessedAt: ts,
    }
    await this.putWithLru(CACHE_STORES.chatSnapshots, record, this.maxChatSnapshots)
  }

  scheduleWriteChatSnapshot(input: ChatSnapshotInput): void {
    if (!this.isAvailable()) return
    this.scheduleTask(`chat:${input.deviceId}:${input.chatId}`, () => this.writeChatSnapshot(input))
  }

  async readDeviceChatsIndex(deviceId: string): Promise<PersistedDeviceChatsIndex | null> {
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return null
    const db = await this.openDb()
    if (db === null) return null
    const key = this.deviceChatsKey(workspaceId, deviceId)
    try {
      const tx = db.transaction(CACHE_STORES.deviceChatsIndex, 'readonly')
      const record = await requestToPromise<PersistedDeviceChatsIndex | undefined>(
        tx.objectStore(CACHE_STORES.deviceChatsIndex).get(key),
      )
      if (record === undefined || record.workspaceId !== workspaceId) return null
      return record
    } catch {
      return null
    }
  }

  async writeDeviceChatsIndex(deviceId: string, chats: readonly ChatSummary[]): Promise<void> {
    const workspaceId = await this.resolveWorkspaceId()
    if (workspaceId === null) return
    const db = await this.openDb()
    if (db === null) return
    const record: PersistedDeviceChatsIndex = {
      key: this.deviceChatsKey(workspaceId, deviceId),
      workspaceId,
      deviceId,
      chats: [...chats],
      syncedAt: this.now(),
    }
    try {
      const tx = db.transaction(CACHE_STORES.deviceChatsIndex, 'readwrite')
      tx.objectStore(CACHE_STORES.deviceChatsIndex).put(record)
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  scheduleWriteDeviceChatsIndex(deviceId: string, chats: readonly ChatSummary[]): void {
    if (!this.isAvailable()) return
    this.scheduleTask(`devChats:${deviceId}`, () => this.writeDeviceChatsIndex(deviceId, chats))
  }

  private async touchAccessedAt(storeName: CacheStoreName, key: string): Promise<void> {
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction(storeName, 'readwrite')
      const store = tx.objectStore(storeName)
      const existing = await requestToPromise<({ key: string; accessedAt?: number }) | undefined>(
        store.get(key),
      )
      if (existing === undefined) return
      store.put({ ...existing, accessedAt: this.now() })
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  private async putWithLru<T extends { key: string; accessedAt: number; updatedAt: number }>(
    storeName: CacheStoreName,
    record: T,
    limit: number,
  ): Promise<void> {
    const db = await this.openDb()
    if (db === null) return
    try {
      const tx = db.transaction(storeName, 'readwrite')
      const store = tx.objectStore(storeName)
      store.put(record)
      const all = await requestToPromise<T[]>(store.getAll())
      if (all.length > limit) {
        all.sort((a, b) => (a.accessedAt ?? a.updatedAt) - (b.accessedAt ?? b.updatedAt))
        const evictCount = all.length - limit
        for (let i = 0; i < evictCount; i += 1) {
          const victim = all[i]
          if (victim !== undefined && victim.key !== record.key) {
            store.delete(victim.key)
          }
        }
      }
      await txDone(tx)
    } catch {
      // 静默容错
    }
  }

  private scheduleTask(taskKey: string, fn: () => Promise<void>): void {
    const existing = this.pendingTasks.get(taskKey)
    if (existing !== undefined) clearTimeout(existing.timer)
    const run = async (): Promise<void> => {
      try {
        await fn()
      } catch {
        // 静默容错
      }
    }
    const timer = setTimeout(() => {
      this.pendingTasks.delete(taskKey)
      void run()
    }, this.writeDebounceMs)
    this.pendingTasks.set(taskKey, { timer, run })
  }
}

let activeStore = new PersistentCacheStore()

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      void activeStore.flushAllPendingWrites()
    }
  })
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    void activeStore.flushAllPendingWrites()
  })
}

export function getPersistentCache(): PersistentCacheStore {
  return activeStore
}

export function setPersistentCacheForTest(store: PersistentCacheStore | null): void {
  activeStore = store ?? new PersistentCacheStore()
}
