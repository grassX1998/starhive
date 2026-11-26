import { createHash } from 'node:crypto'

/**
 * 确定性规范 JSON 序列化（RFC 8785 风格子集）：
 * - 对象属性按 key 字典序排列，跳过值为 undefined 的属性；
 * - 数组保持元素顺序；
 * - 拒绝 NaN / Infinity，避免跨平台/跨版本签名哈希漂移。
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const t = typeof value
  if (t === 'boolean' || t === 'string') return JSON.stringify(value)
  if (t === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`canonicalJson does not allow non-finite number: ${String(value)}`)
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',')}]`
  }
  if (t === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    const parts: string[] = []
    for (const key of keys) {
      const v = obj[key]
      if (v === undefined) continue
      parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`)
    }
    return `{${parts.join(',')}}`
  }
  throw new Error(`canonicalJson unsupported value type: ${t}`)
}

export function sha256Hex(input: string | Buffer | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function computeStateDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}
