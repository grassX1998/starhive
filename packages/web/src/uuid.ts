/**
 * UUIDv4 helper that works outside a secure context.
 *
 * `crypto.randomUUID()` is only exposed in secure contexts, so a plain-http
 * deployment (or a LAN hostname) loses the whole new-conversation flow. The
 * fallback builds a compliant v4 UUID from `crypto.getRandomValues`, which is
 * available in insecure contexts too. No timestamp or `Math.random` fallback:
 * if secure randomness is unavailable we fail loudly instead of minting a
 * predictable id.
 *
 * @module @starhive/web/uuid
 */

export function randomUuid(): string {
  const cryptoApi = globalThis.crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  if (typeof cryptoApi?.getRandomValues !== 'function') {
    throw new Error('当前浏览器环境无法生成安全随机数，暂时不能新建会话')
  }

  const bytes = new Uint8Array(16)
  cryptoApi.getRandomValues(bytes)
  // RFC 4122 §4.4: version 4 and variant 10xx.
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}
