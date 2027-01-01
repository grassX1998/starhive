import http from 'node:http'
import https from 'node:https'

import {
  effectiveProxyTargetAuth,
  webProxyBatchHealthResponseSchema,
  webProxyHealthResponseSchema,
  type WebProxyBatchHealthResponse,
  type WebProxyConfigTarget,
  type WebProxyHealthResponse,
  type WebProxyTarget,
  type WebProxyTargetInput,
  type WebProxyTargetSource,
} from '@starhive/protocol'

import type { ProxyAuthCache } from './proxyAuthCache.js'
import { mergeUpstreamCookies } from './proxyHeaders.js'

export const PROXY_HEALTH_TIMEOUT_MS = 2_000
export const PROXY_BATCH_HEALTH_CONCURRENCY = 6

export type ProxyTargetEntryInput = WebProxyTargetInput | WebProxyConfigTarget

export interface ResolvedProxyTarget {
  config: WebProxyTarget
  upstream: URL | undefined
  mountPath: string
  source: WebProxyTargetSource
  resolved: boolean
  unresolvedReason?: string
}

export type ActiveResolvedProxyTarget = ResolvedProxyTarget & { upstream: URL }

export function joinUpstreamPath(upstreamBasePath: string, subpath: string, search: string): string {
  const base = upstreamBasePath.endsWith('/') ? upstreamBasePath.slice(0, -1) : upstreamBasePath
  const normalizedSub = subpath.startsWith('/') ? subpath : `/${subpath}`
  return `${base}${normalizedSub}${search}`
}

export function transportFor(upstream: URL): typeof http | typeof https {
  return upstream.protocol === 'https:' ? https : http
}

function probeProxyTargetHealthOnce(
  target: ActiveResolvedProxyTarget,
  timeoutMs: number,
  cookieHeader: string | undefined,
): Promise<WebProxyHealthResponse> {
  const startedAt = Date.now()
  const upstream = target.upstream
  const transport = transportFor(upstream)
  const path = joinUpstreamPath(upstream.pathname, target.config.healthPath, '')

  return new Promise(resolveProbe => {
    let settled = false
    const done = (result: WebProxyHealthResponse): void => {
      if (settled) return
      settled = true
      resolveProbe(webProxyHealthResponseSchema.parse(result))
    }

    const req = transport.request(
      {
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port: upstream.port !== '' ? Number(upstream.port) : upstream.protocol === 'https:' ? 443 : 80,
        method: 'GET',
        path,
        headers: {
          host: upstream.host,
          'accept-encoding': 'identity',
          'sec-fetch-site': 'same-origin',
          'x-forwarded-prefix': `/proxy/${target.config.id}`,
          ...(cookieHeader !== undefined ? { cookie: cookieHeader } : {}),
        },
        timeout: timeoutMs,
      },
      res => {
        res.on('error', () => {
          // 探活仅关心状态码，主动销毁响应流时吸收底层中断错误。
        })
        const statusCode = res.statusCode ?? 500
        if (!res.destroyed) res.destroy()
        const latencyMs = Math.max(0, Date.now() - startedAt)
        const online =
          target.config.kind === 'dsh'
            ? statusCode === 200 || statusCode === 303 || statusCode === 401
            : statusCode < 500
        const authRequired =
          target.config.kind === 'dsh'
            ? statusCode === 401
            : statusCode === 401 || statusCode === 403
        done({
          id: target.config.id,
          online,
          statusCode,
          authRequired,
          latencyMs,
          checkedAt: new Date().toISOString(),
        })
      },
    )

    req.on('timeout', () => {
      req.destroy()
      done({
        id: target.config.id,
        online: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        error: `health probe timed out after ${timeoutMs}ms`,
      })
    })

    req.on('error', err => {
      done({
        id: target.config.id,
        online: false,
        latencyMs: Math.max(0, Date.now() - startedAt),
        checkedAt: new Date().toISOString(),
        error: err.message.slice(0, 200),
      })
    })

    req.end()
  })
}

export async function probeProxyTargetHealth(
  target: ResolvedProxyTarget,
  timeoutMs = PROXY_HEALTH_TIMEOUT_MS,
  cookieHeader?: string,
  authCache?: ProxyAuthCache,
): Promise<WebProxyHealthResponse> {
  if (target.upstream === undefined) {
    return webProxyHealthResponseSchema.parse({
      id: target.config.id,
      online: false,
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: (
        target.unresolvedReason ??
        `proxy target "${target.config.id}" endpoint is currently unresolved (device offline)`
      ).slice(0, 256),
    })
  }
  const activeTarget: ActiveResolvedProxyTarget = { ...target, upstream: target.upstream }
  const autoAuthEnabled =
    authCache !== undefined && effectiveProxyTargetAuth(target.config).type !== 'none'
  const initialCookie = autoAuthEnabled ? await authCache.getCookie(activeTarget) : undefined
  const firstResult = await probeProxyTargetHealthOnce(
    activeTarget,
    timeoutMs,
    mergeUpstreamCookies(cookieHeader, initialCookie, target.config.kind),
  )

  if (firstResult.statusCode === 401 && autoAuthEnabled && authCache !== undefined) {
    authCache.invalidate(target.config.id)
    const refreshed = await authCache.getCookie(activeTarget, { forceRefresh: true })
    if (refreshed !== undefined) {
      return probeProxyTargetHealthOnce(
        activeTarget,
        timeoutMs,
        mergeUpstreamCookies(cookieHeader, refreshed, target.config.kind),
      )
    }
  }

  return firstResult
}

export async function probeAllProxyTargetsHealth(
  targets: readonly ResolvedProxyTarget[],
  options?: {
    timeoutMs?: number
    cookieHeader?: string
    authCache?: ProxyAuthCache
    concurrency?: number
  },
): Promise<WebProxyBatchHealthResponse> {
  const timeoutMs = options?.timeoutMs ?? PROXY_HEALTH_TIMEOUT_MS
  const concurrency = Math.max(1, Math.min(options?.concurrency ?? PROXY_BATCH_HEALTH_CONCURRENCY, 16))
  const results: WebProxyHealthResponse[] = new Array(targets.length)
  let nextIdx = 0

  const worker = async (): Promise<void> => {
    while (nextIdx < targets.length) {
      const idx = nextIdx++
      results[idx] = await probeProxyTargetHealth(
        targets[idx]!,
        timeoutMs,
        options?.cookieHeader,
        options?.authCache,
      )
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()))
  return webProxyBatchHealthResponseSchema.parse({ results, checkedAt: new Date().toISOString() })
}
