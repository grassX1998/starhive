import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import type { BlobRef } from '@starhive/protocol'

import { atomicWriteFileSync } from '../shared/atomicFs.js'
import { sha256Hex } from './canonical.js'

const SHA256_RE = /^[0-9a-f]{64}$/
const DEFAULT_MAX_MEM_ENTRIES = 256
const DEFAULT_MAX_MEM_BYTES = 64 * 1024 * 1024
const DEFAULT_MAX_BLOB_BYTES = 16 * 1024 * 1024

export interface WorkspaceBlobStoreOptions {
  maxMemEntries?: number
  maxMemBytes?: number
  maxBlobBytes?: number
}

/**
 * 内容寻址 Blob 存储（支持内存 LRU 缓存与磁盘原子持久化）：
 * - 写入自动计算 sha256；
 * - 外部传入期望 sha256 时严格校验，不匹配或超大小配额直接拒绝；
 * - 内存缓存受条数与总字节配额双重 LRU 淘汰，防止内存耗尽 DoS。
 */
export class WorkspaceBlobStore {
  private readonly dir: string | null
  private readonly mem = new Map<string, Buffer>()
  private readonly maxMemEntries: number
  private readonly maxMemBytes: number
  private readonly maxBlobBytes: number
  private memBytes = 0

  constructor(dir?: string, options?: WorkspaceBlobStoreOptions) {
    this.dir = dir ?? null
    this.maxMemEntries = Math.max(1, Math.trunc(options?.maxMemEntries ?? DEFAULT_MAX_MEM_ENTRIES))
    this.maxMemBytes = Math.max(1024, Math.trunc(options?.maxMemBytes ?? DEFAULT_MAX_MEM_BYTES))
    this.maxBlobBytes = Math.max(1024, Math.trunc(options?.maxBlobBytes ?? DEFAULT_MAX_BLOB_BYTES))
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
    if (bytes.byteLength > this.maxBlobBytes) {
      throw new Error(`blob exceeds max allowed size (${this.maxBlobBytes} bytes)`)
    }
    const sha256 = sha256Hex(bytes)
    this.persist(sha256, bytes)
    return { sha256, size: bytes.byteLength }
  }

  /** 校验外部拉取的 Blob 哈希是否严格等于 expectedSha256，匹配且不超配额才落盘。 */
  putVerified(expectedSha256: string, bytes: Buffer): boolean {
    if (!SHA256_RE.test(expectedSha256)) return false
    if (bytes.byteLength > this.maxBlobBytes) return false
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
    if (cached !== undefined) {
      // LRU refresh
      this.mem.delete(sha256)
      this.mem.set(sha256, cached)
      return Buffer.from(cached)
    }
    if (this.dir === null) return undefined
    const target = join(this.dir, sha256)
    if (!existsSync(target)) return undefined
    try {
      const stats = statSync(target)
      if (stats.size > this.maxBlobBytes) return undefined
      const bytes = readFileSync(target)
      if (sha256Hex(bytes) !== sha256) return undefined
      this.cachePut(sha256, bytes)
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

  memEntryCount(): number {
    return this.mem.size
  }

  memByteCount(): number {
    return this.memBytes
  }

  private cachePut(sha256: string, bytes: Buffer): void {
    const existing = this.mem.get(sha256)
    if (existing !== undefined) {
      this.memBytes -= existing.byteLength
      this.mem.delete(sha256)
    }
    if (bytes.byteLength > this.maxMemBytes) {
      // 单对象超过内存缓存配额时，仅磁盘模式跳过内存常驻；纯内存模式仍拒绝超配额。
      if (this.dir === null) return
      return
    }
    while (
      this.mem.size >= this.maxMemEntries ||
      this.memBytes + bytes.byteLength > this.maxMemBytes
    ) {
      const oldest = this.mem.entries().next().value as [string, Buffer] | undefined
      if (oldest === undefined) break
      this.mem.delete(oldest[0])
      this.memBytes -= oldest[1].byteLength
    }
    this.mem.set(sha256, bytes)
    this.memBytes += bytes.byteLength
  }

  private persist(sha256: string, bytes: Buffer): void {
    this.cachePut(sha256, Buffer.from(bytes))
    if (this.dir === null) return
    const target = join(this.dir, sha256)
    if (existsSync(target)) return
    atomicWriteFileSync(target, bytes, 0o600)
  }
}
