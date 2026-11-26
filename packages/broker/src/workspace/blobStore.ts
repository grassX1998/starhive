import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

import type { BlobRef } from '@starhive/protocol'

import { sha256Hex } from './canonical.js'

const SHA256_RE = /^[0-9a-f]{64}$/

/**
 * 内容寻址 Blob 存储（支持内存模式与磁盘原子持久化）：
 * - 写入自动计算 sha256；
 * - 外部传入期望 sha256 时严格校验，不匹配直接拒绝。
 */
export class WorkspaceBlobStore {
  private readonly dir: string | null
  private readonly mem = new Map<string, Buffer>()

  constructor(dir?: string) {
    this.dir = dir ?? null
    if (this.dir !== null) {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    }
  }

  put(content: string | Buffer | Uint8Array): BlobRef {
    const bytes =
      typeof content === 'string'
        ? Buffer.from(content, 'utf8')
        : Buffer.isBuffer(content)
          ? content
          : Buffer.from(content)
    const sha256 = sha256Hex(bytes)
    this.persist(sha256, bytes)
    return { sha256, size: bytes.byteLength }
  }

  /** 校验外部拉取的 Blob 哈希是否严格等于 expectedSha256，匹配才落盘。 */
  putVerified(expectedSha256: string, bytes: Buffer): boolean {
    if (!SHA256_RE.test(expectedSha256)) return false
    if (sha256Hex(bytes) !== expectedSha256) return false
    this.persist(expectedSha256, bytes)
    return true
  }

  has(sha256: string): boolean {
    if (!SHA256_RE.test(sha256)) return false
    if (this.mem.has(sha256)) return true
    if (this.dir !== null) {
      return existsSync(join(this.dir, sha256))
    }
    return false
  }

  get(sha256: string): Buffer | undefined {
    if (!SHA256_RE.test(sha256)) return undefined
    const cached = this.mem.get(sha256)
    if (cached !== undefined) return Buffer.from(cached)
    if (this.dir === null) return undefined
    const target = join(this.dir, sha256)
    if (!existsSync(target)) return undefined
    try {
      const bytes = readFileSync(target)
      if (sha256Hex(bytes) !== sha256) return undefined
      this.mem.set(sha256, bytes)
      return Buffer.from(bytes)
    } catch {
      return undefined
    }
  }

  sizeOf(sha256: string): number | undefined {
    if (!SHA256_RE.test(sha256)) return undefined
    const cached = this.mem.get(sha256)
    if (cached !== undefined) return cached.byteLength
    if (this.dir === null) return undefined
    try {
      return statSync(join(this.dir, sha256)).size
    } catch {
      return undefined
    }
  }

  private persist(sha256: string, bytes: Buffer): void {
    this.mem.set(sha256, Buffer.from(bytes))
    if (this.dir === null) return
    const target = join(this.dir, sha256)
    if (existsSync(target)) return
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    writeFileSync(tmp, bytes, { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, target)
  }
}
