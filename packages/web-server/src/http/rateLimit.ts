import type { IncomingMessage } from 'node:http'

export interface SlidingWindowRateLimiterOptions {
  windowMs: number
  maxRequests: number
  maxBuckets?: number
  clock?: () => number
}

/**
 * 内存级滑动窗口按源 IP 限流器（保护未认证设备登录端点防暴力探测与槽位耗尽 DoS）。
 */
export class SlidingWindowRateLimiter {
  private readonly windowMs: number
  private readonly maxRequests: number
  private readonly maxBuckets: number
  private readonly clock: () => number
  private readonly buckets = new Map<string, number[]>()

  constructor(options: SlidingWindowRateLimiterOptions) {
    this.windowMs = Math.max(1_000, options.windowMs)
    this.maxRequests = Math.max(1, options.maxRequests)
    this.maxBuckets = Math.max(16, options.maxBuckets ?? 1024)
    this.clock = options.clock ?? Date.now
  }

  consume(key: string): { allowed: boolean; retryAfterSec: number } {
    const now = this.clock()
    const cutoff = now - this.windowMs
    const existing = this.buckets.get(key)
    const fresh = existing !== undefined ? existing.filter(ts => ts > cutoff) : []
    if (fresh.length >= this.maxRequests) {
      this.buckets.set(key, fresh)
      const oldest = fresh[0] ?? now
      const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000))
      return { allowed: false, retryAfterSec }
    }
    fresh.push(now)
    this.buckets.delete(key)
    this.buckets.set(key, fresh)
    if (this.buckets.size > this.maxBuckets) {
      this.evict(cutoff)
    }
    return { allowed: true, retryAfterSec: 0 }
  }

  allow(key: string): boolean {
    return this.consume(key).allowed
  }

  private evict(cutoff: number): void {
    for (const [k, list] of this.buckets) {
      const fresh = list.filter(ts => ts > cutoff)
      if (fresh.length === 0) this.buckets.delete(k)
      else this.buckets.set(k, fresh)
    }
    while (this.buckets.size > this.maxBuckets) {
      const oldest = this.buckets.keys().next().value
      if (oldest === undefined) break
      this.buckets.delete(oldest)
    }
  }
}

export function clientIpOf(req: IncomingMessage): string {
  const addr = req.socket?.remoteAddress
  return typeof addr === 'string' && addr.length > 0 ? addr : 'unknown'
}
