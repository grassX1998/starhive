import type { ChatBlobRef } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import type { BlobLoader } from './ToolBlobOutput'

const MAX_CACHE_ENTRIES = 200
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const MAX_SINGLE_ENTRY_BYTES = 4 * 1024 * 1024

interface CacheEntry {
  text: string
  bytes: number
}

interface Subscriber {
  onProgress: (received: number, total: number) => void
  resolve: (text: string) => void
  reject: (error: Error) => void
  cleanup: () => void
}

interface InFlightEntry {
  controller: AbortController
  lastReceived: number
  lastTotal: number
  subscribers: Set<Subscriber>
}

function makeKey(deviceId: string, chatId: string, blobRef: ChatBlobRef): string {
  return `${deviceId}\0${chatId}\0${blobRef.blobId}`
}

function abortError(): Error {
  const err = new Error('aborted')
  err.name = 'AbortError'
  return err
}

/**
 * 前端对话 Blob LRU 缓存 + 并发去重器：
 * - 缓存 `reasoning.textRef`、`file_diff.patchRef`、`tool_call.inputRef`、`tool_call.outputRef` 文本；
 * - 折叠开关多次展开/收起或窗口切换命中缓存时直接返回，不再重复走 RPC；
 * - 同一 blob 并发加载共享同一个 `chat.blobGet` 请求，且只有全部订阅方都取消时才中断底层传输。
 */
export class ChatBlobCache {
  private readonly entries = new Map<string, CacheEntry>()
  private readonly inFlight = new Map<string, InFlightEntry>()
  private totalBytes = 0

  peek(deviceId: string, chatId: string, blobRef: ChatBlobRef): string | undefined {
    const key = makeKey(deviceId, chatId, blobRef)
    const hit = this.entries.get(key)
    if (hit === undefined) return undefined
    // 刷新 LRU 顺序。
    this.entries.delete(key)
    this.entries.set(key, hit)
    return hit.text
  }

  private set(key: string, text: string): void {
    const bytes = text.length * 2
    if (bytes > MAX_SINGLE_ENTRY_BYTES) return
    const existing = this.entries.get(key)
    if (existing !== undefined) {
      this.entries.delete(key)
      this.totalBytes -= existing.bytes
    }
    while (
      this.entries.size >= MAX_CACHE_ENTRIES ||
      (this.entries.size > 0 && this.totalBytes + bytes > MAX_CACHE_BYTES)
    ) {
      const oldest = this.entries.keys().next()
      if (oldest.done) break
      const dropped = this.entries.get(oldest.value)
      this.entries.delete(oldest.value)
      if (dropped !== undefined) this.totalBytes -= dropped.bytes
    }
    this.entries.set(key, { text, bytes })
    this.totalBytes += bytes
  }

  load(
    connection: UiConnection,
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    onProgress: (received: number, total: number) => void,
    signal: AbortSignal,
  ): Promise<string> {
    if (signal.aborted) return Promise.reject(abortError())
    const key = makeKey(deviceId, chatId, blobRef)
    const cached = this.peek(deviceId, chatId, blobRef)
    if (cached !== undefined) {
      const total = blobRef.bytes > 0 ? blobRef.bytes : cached.length
      onProgress(total, total)
      return Promise.resolve(cached)
    }

    let flight = this.inFlight.get(key)
    if (flight === undefined) {
      const controller = new AbortController()
      const created: InFlightEntry = {
        controller,
        lastReceived: 0,
        lastTotal: blobRef.bytes,
        subscribers: new Set(),
      }
      this.inFlight.set(key, created)
      flight = created

      void connection
        .fetchChatBlobText(deviceId, chatId, blobRef, {
          signal: controller.signal,
          onProgress: (received, total) => {
            created.lastReceived = received
            created.lastTotal = total
            for (const sub of created.subscribers) {
              sub.onProgress(received, total)
            }
          },
        })
        .then(
          text => {
            this.inFlight.delete(key)
            this.set(key, text)
            for (const sub of [...created.subscribers]) {
              sub.cleanup()
              sub.resolve(text)
            }
          },
          (error: unknown) => {
            this.inFlight.delete(key)
            const err = error instanceof Error ? error : new Error(String(error))
            for (const sub of [...created.subscribers]) {
              sub.cleanup()
              sub.reject(err)
            }
          },
        )
    } else if (flight.lastReceived > 0 || flight.lastTotal > 0) {
      onProgress(flight.lastReceived, flight.lastTotal)
    }

    const activeFlight = flight
    return new Promise<string>((resolve, reject) => {
      const onAbort = (): void => {
        activeFlight.subscribers.delete(subscriber)
        subscriber.cleanup()
        if (activeFlight.subscribers.size === 0) {
          this.inFlight.delete(key)
          activeFlight.controller.abort()
        }
        reject(abortError())
      }
      const subscriber: Subscriber = {
        onProgress,
        resolve,
        reject,
        cleanup: () => {
          signal.removeEventListener('abort', onAbort)
        },
      }
      activeFlight.subscribers.add(subscriber)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

const CACHE_BY_CONNECTION = new WeakMap<UiConnection, ChatBlobCache>()

export function getChatBlobCache(connection: UiConnection): ChatBlobCache {
  let cache = CACHE_BY_CONNECTION.get(connection)
  if (cache === undefined) {
    cache = new ChatBlobCache()
    CACHE_BY_CONNECTION.set(connection, cache)
  }
  return cache
}

export function createSessionBlobLoader(
  connection: UiConnection | null,
  deviceId: string,
  chatId: string,
): BlobLoader {
  const cache = connection === null ? undefined : getChatBlobCache(connection)
  const load: BlobLoader = (blobRef, onProgress, signal) => {
    if (connection === null || cache === undefined) {
      return Promise.reject(new Error('not connected'))
    }
    return cache.load(connection, deviceId, chatId, blobRef, onProgress, signal)
  }
  if (cache !== undefined) {
    load.peek = blobRef => cache.peek(deviceId, chatId, blobRef)
  }
  return load
}
