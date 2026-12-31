import os from 'node:os'

import {
  effectiveProxyTargetAuth,
  proxyIssueUpstreamAuthResponseSchema,
  type WebProxyTargetInput,
} from '@starhive/protocol'

import type { PeerRouter, WebLogger } from '../types.js'

export const DEFAULT_AUTH_REFRESH_AHEAD_MS = 60_000
export const DEFAULT_AUTH_RPC_TIMEOUT_MS = 5_000

export interface ProxyAuthCacheOptions {
  router: PeerRouter
  logger: WebLogger
  nowMs?: () => number
  refreshAheadMs?: number
  requestTimeoutMs?: number
  /** 测试可注入本机网卡地址列表（默认来自 `os.networkInterfaces()`）。 */
  localAddresses?: readonly string[]
}

export interface ProxyAuthTargetLike {
  config: WebProxyTargetInput
  upstream: URL
}

interface CachedCookieEntry {
  cookiePair: string
  expiresAtMs: number
}

function normalizeHostLiteral(raw: string): string {
  let host = raw.trim().toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
  }
  const zoneIdx = host.indexOf('%')
  if (zoneIdx !== -1) {
    host = host.slice(0, zoneIdx)
  }
  if (host.startsWith('::ffff:')) {
    const tail = host.slice('::ffff:'.length)
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) {
      return tail
    }
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail)
    if (hexMatch !== null) {
      const hi = Number.parseInt(hexMatch[1]!, 16)
      const lo = Number.parseInt(hexMatch[2]!, 16)
      return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
    }
  }
  if (host === '0:0:0:0:0:0:0:1') return '::1'
  return host
}

function isLoopbackHost(normalizedHost: string): boolean {
  if (normalizedHost === 'localhost' || normalizedHost === '::1') return true
  const parts = normalizedHost.split('.')
  if (parts.length !== 4 || parts[0] !== '127') return false
  return parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)
}

function collectLocalNetworkAddresses(): string[] {
  const ifaces = os.networkInterfaces()
  const result: string[] = []
  for (const entries of Object.values(ifaces)) {
    if (entries === undefined) continue
    for (const entry of entries) {
      if (typeof entry.address === 'string' && entry.address.length > 0) {
        result.push(entry.address)
      }
    }
  }
  return result
}

/** 按 `@deepseek-ai/dsh` `BrowserAuth` 规范推导上游请求的 `authority`（HTTP 为 `host`，HTTPS 为 `origin`）。 */
export function computeDshAuthority(upstream: URL): string {
  return upstream.protocol === 'https:' ? upstream.origin : upstream.host
}

/**
 * 解析 `dsh-broker` 自动授权的目标节点 `deviceId`：
 * - 显式指定 `auth.deviceId` 时直接使用；
 * - 省略时按 `targetUrl` 的 host 自动匹配本机回环/本机网卡 IP（0 跳 `LocalPeerSession`）
 *   或在线集群 Peer 的 `tailnetIp`（1 跳 mTLS `MtlsPeerPool`）。
 */
export function resolveProxyAuthDeviceId(
  target: ProxyAuthTargetLike,
  router: PeerRouter,
  localAddresses?: readonly string[],
): string | undefined {
  const auth = effectiveProxyTargetAuth(target.config)
  if (auth.type !== 'dsh-broker') return undefined
  if (auth.deviceId !== undefined) return auth.deviceId
  if (target.config.deviceEndpoint?.deviceId !== undefined) {
    return target.config.deviceEndpoint.deviceId
  }

  const targetHost = normalizeHostLiteral(target.upstream.hostname)
  const localSet = new Set(
    (localAddresses ?? collectLocalNetworkAddresses()).map(normalizeHostLiteral),
  )

  if (isLoopbackHost(targetHost) || localSet.has(targetHost)) {
    if (router.selfDeviceId !== undefined) return router.selfDeviceId
    const localSummary = router.listSummaries().find(s => s.status === 'online' && s.linkMode === 'local')
    if (localSummary !== undefined) return localSummary.deviceId
  }

  for (const summary of router.listSummaries()) {
    if (summary.status !== 'online') continue
    if (summary.tailnet?.ip !== undefined && normalizeHostLiteral(summary.tailnet.ip) === targetHost) {
      return summary.deviceId
    }
  }

  return undefined
}

/**
 * 反代上游短效鉴权 Cookie 内存缓存（不落盘、不写日志、不通过 Set-Cookie 下发浏览器）：
 * - 按 target 维度缓存短效 Cookie，到期前 60s 静默后台刷新；
 * - 同一目标并发请求通过 `inFlight` Map 去重，避免重复 RPC；
 * - 任意签发失败或目标节点离线时返回 `undefined` 静默降级。
 */
export class ProxyAuthCache {
  private readonly router: PeerRouter
  private readonly logger: WebLogger
  private readonly nowMs: () => number
  private readonly refreshAheadMs: number
  private readonly requestTimeoutMs: number
  private readonly localAddresses?: readonly string[]
  private readonly entries = new Map<string, CachedCookieEntry>()
  private readonly inFlight = new Map<string, Promise<string | undefined>>()

  constructor(options: ProxyAuthCacheOptions) {
    this.router = options.router
    this.logger = options.logger
    this.nowMs = options.nowMs ?? Date.now
    this.refreshAheadMs = options.refreshAheadMs ?? DEFAULT_AUTH_REFRESH_AHEAD_MS
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_AUTH_RPC_TIMEOUT_MS
    this.localAddresses = options.localAddresses
  }

  private cacheKeyFor(target: ProxyAuthTargetLike): string | undefined {
    const auth = effectiveProxyTargetAuth(target.config)
    if (auth.type !== 'dsh-broker') return undefined
    return `${target.config.id}\0${target.upstream.href}\0${auth.deviceId ?? ''}\0${auth.dshHome ?? ''}`
  }

  async getCookie(
    target: ProxyAuthTargetLike,
    options?: { forceRefresh?: boolean },
  ): Promise<string | undefined> {
    const key = this.cacheKeyFor(target)
    if (key === undefined) return undefined

    const forceRefresh = options?.forceRefresh === true
    const now = this.nowMs()

    if (!forceRefresh) {
      const cached = this.entries.get(key)
      if (cached !== undefined && now < cached.expiresAtMs) {
        if (now >= cached.expiresAtMs - this.refreshAheadMs && !this.inFlight.has(key)) {
          // 提前静默刷新，不阻塞当前请求
          void this.fetchAndCache(key, target)
        }
        return cached.cookiePair
      }
    } else {
      this.entries.delete(key)
    }

    const pending = this.inFlight.get(key)
    if (pending !== undefined) return pending
    return this.fetchAndCache(key, target)
  }

  invalidate(targetId: string): void {
    const prefix = `${targetId}\0`
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) {
        this.entries.delete(key)
      }
    }
  }

  private fetchAndCache(key: string, target: ProxyAuthTargetLike): Promise<string | undefined> {
    const promise = this.issueFromBroker(target)
      .then(entry => {
        if (entry !== undefined) {
          this.entries.set(key, entry)
        }
        return entry?.cookiePair
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key)
        }
      })

    this.inFlight.set(key, promise)
    return promise
  }

  private async issueFromBroker(target: ProxyAuthTargetLike): Promise<CachedCookieEntry | undefined> {
    const auth = effectiveProxyTargetAuth(target.config)
    if (auth.type !== 'dsh-broker') return undefined

    const deviceId = resolveProxyAuthDeviceId(target, this.router, this.localAddresses)
    if (deviceId === undefined || !this.router.isOnline(deviceId)) {
      this.logger.debug?.(
        `proxy auto-auth skipped (${target.config.id}): target device unavailable`,
      )
      return undefined
    }

    const authority = computeDshAuthority(target.upstream)
    try {
      const raw = await this.router.request(
        deviceId,
        'proxy.issueUpstreamAuth',
        {
          kind: 'dsh',
          authority,
          ...(auth.dshHome !== undefined ? { dshHome: auth.dshHome } : {}),
        },
        this.requestTimeoutMs,
      )
      const parsed = proxyIssueUpstreamAuthResponseSchema.safeParse(raw)
      if (!parsed.success) {
        this.logger.debug?.(
          `proxy auto-auth response invalid (${target.config.id})`,
        )
        return undefined
      }
      const expiresAtMs = Date.parse(parsed.data.expiresAt)
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= this.nowMs()) {
        return undefined
      }
      return {
        cookiePair: `${parsed.data.cookieName}=${parsed.data.cookieValue}`,
        expiresAtMs,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.logger.debug?.(
        `proxy auto-auth fallback to manual (${target.config.id}): ${msg}`,
      )
      return undefined
    }
  }
}
