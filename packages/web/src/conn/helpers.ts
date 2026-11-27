import {
  BROKER_FEATURES,
  FEATURE_QUERY,
  formatFeatureHeader,
  type ErrorCode,
  type ProtocolError,
} from '@starhive/protocol'

import type { SocketLike, TabStatus } from './types'

/** UTF-8 文本与 base64 分块互转：先按字节编码/拼接，跨块的多字节字符不会被截断。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x4000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return merged
}

export function asError(error: unknown): ProtocolError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return error as ProtocolError
  }
  return { code: 'INTERNAL', message: 'connection request failed' }
}

export function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export function bytesOf(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) {
    const parts = data
      .map(part => bytesOf(part))
      .filter((part): part is Uint8Array => part !== undefined)
    if (parts.length === 0) return undefined
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
    const merged = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
      merged.set(part, offset)
      offset += part.byteLength
    }
    return merged
  }
  return undefined
}

export function statusForOpenError(code: ErrorCode): TabStatus {
  if (code === 'BROKER_DISCONNECTED' || code === 'BROKER_UPDATING') return 'offline'
  if (code === 'NOT_FOUND') return 'gone'
  if (code === 'TIMEOUT') return 'reconnecting'
  return 'error'
}

export function statusForFailedTerminal(error: ProtocolError): TabStatus {
  if (error.code === 'NOT_FOUND') return 'gone'
  if (error.code === 'BROKER_DISCONNECTED' || error.code === 'BROKER_UPDATING') return 'offline'
  if (error.code === 'TIMEOUT') return 'reconnecting'
  return 'error'
}

/** slow_consumer / 出错 / 会话已结束只等用户操作，不随连接重建自动重试。 */
export function isResumable(status: TabStatus): boolean {
  return status !== 'slow' && status !== 'error' && status !== 'gone'
}

/** browser→gateway 用查询参数 opt-in 新特性（浏览器 WebSocket 不能自定义头）。 */
export function withUiFeatures(url: string): string {
  const token = encodeURIComponent(formatFeatureHeader(BROKER_FEATURES))
  if (token === '') return url
  const queryStart = url.indexOf('?')
  if (queryStart !== -1 && new URLSearchParams(url.slice(queryStart + 1)).has(FEATURE_QUERY)) {
    return url
  }
  const separator = queryStart !== -1 ? '&' : '?'
  return `${url}${separator}${FEATURE_QUERY}=${token}`
}

export function newOpId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function defaultSocketFactory(url: string): SocketLike {
  const socket = new WebSocket(url)
  // 终端输出为高频二进制 ANSI 帧：使用 ArrayBuffer 同步交付，避免 Blob.arrayBuffer() 异步乱序。
  socket.binaryType = 'arraybuffer'
  return socket as unknown as SocketLike
}
