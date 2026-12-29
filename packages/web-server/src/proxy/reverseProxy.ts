import http, { type IncomingMessage, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'

import {
  WEB_PROXY_TARGET_ID_PATTERN,
  effectiveProxyTargetAuth,
  isAllowedProxyTargetUrl,
  webProxyHealthResponseSchema,
  webProxyTargetSchema,
  type WebProxyHealthResponse,
  type WebProxyPublicTarget,
  type WebProxyTarget,
} from '@starhive/protocol'

import { sendJson } from '../http/helpers.js'
import type { WebLogger } from '../types.js'
import type { ProxyAuthCache } from './proxyAuthCache.js'
import {
  buildDownstreamResponseHeaders,
  buildUpstreamRequestHeaders,
  filterUpstreamCookies,
  mergeUpstreamCookies,
  rewriteCspFrameAncestors,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  rewriteSetCookieHeaders,
} from './proxyHeaders.js'

export {
  filterUpstreamCookies,
  mergeUpstreamCookies,
  rewriteCspFrameAncestors,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  rewriteSetCookieHeaders,
}

export const PROXY_HEALTH_TIMEOUT_MS = 2_000
export const PROXY_WS_UPGRADE_TIMEOUT_MS = 10_000
const PROXY_HTTP_TIMEOUT_MS = 0 // 禁用全局空闲超时以支持长连接 SSE / 流式输出

export interface ResolvedProxyTarget {
  config: WebProxyTarget
  upstream: URL
  mountPath: string
}

export interface ParsedProxyPath {
  id: string
  subpath: string
  needsTrailingSlash: boolean
}

export function resolveProxyTargets(
  targets: readonly WebProxyTarget[] | undefined,
): Map<string, ResolvedProxyTarget> {
  const map = new Map<string, ResolvedProxyTarget>()
  if (targets === undefined || targets.length === 0) return map
  for (const raw of targets) {
    const parsed = webProxyTargetSchema.safeParse(raw)
    if (!parsed.success) continue
    const cfg = parsed.data
    if (!isAllowedProxyTargetUrl(cfg.targetUrl)) continue
    if (map.has(cfg.id)) continue
    const upstream = new URL(cfg.targetUrl)
    map.set(cfg.id, {
      config: cfg,
      upstream,
      mountPath: `/proxy/${cfg.id}/`,
    })
  }
  return map
}

export function toPublicProxyTarget(target: ResolvedProxyTarget): WebProxyPublicTarget {
  const autoAuth = effectiveProxyTargetAuth(target.config).type !== 'none'
  return {
    id: target.config.id,
    label: target.config.label,
    kind: target.config.kind,
    mountPath: target.mountPath,
    ...(autoAuth ? { autoAuth: true } : {}),
  }
}

export function parseProxyPath(pathname: string): ParsedProxyPath | null {
  if (!pathname.startsWith('/proxy/')) return null
  const rest = pathname.slice('/proxy/'.length)
  if (rest.length === 0) return null
  const slashIdx = rest.indexOf('/')
  if (slashIdx === -1) {
    if (!WEB_PROXY_TARGET_ID_PATTERN.test(rest)) return null
    return { id: rest, subpath: '/', needsTrailingSlash: true }
  }
  const id = rest.slice(0, slashIdx)
  if (!WEB_PROXY_TARGET_ID_PATTERN.test(id)) return null
  const subpath = rest.slice(slashIdx) || '/'
  return { id, subpath, needsTrailingSlash: false }
}

function joinUpstreamPath(upstreamBasePath: string, subpath: string, search: string): string {
  const base = upstreamBasePath.endsWith('/') ? upstreamBasePath.slice(0, -1) : upstreamBasePath
  const normalizedSub = subpath.startsWith('/') ? subpath : `/${subpath}`
  return `${base}${normalizedSub}${search}`
}

function transportFor(upstream: URL): typeof http | typeof https {
  return upstream.protocol === 'https:' ? https : http
}

export async function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: ResolvedProxyTarget,
  subpath: string,
  search: string,
  isTls: boolean,
  logger: WebLogger,
  authCache?: ProxyAuthCache,
): Promise<void> {
  const upstream = target.upstream
  const method = req.method ?? 'GET'
  const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
  const transport = transportFor(upstream)
  const isIdempotent = method === 'GET' || method === 'HEAD'
  const hasManualTokenQuery = search !== '' && new URLSearchParams(search).has('token')
  const autoAuthEnabled =
    !hasManualTokenQuery &&
    authCache !== undefined &&
    effectiveProxyTargetAuth(target.config).type !== 'none'

  const initialCookie = autoAuthEnabled ? await authCache.getCookie(target) : undefined
  if (req.destroyed || res.destroyed || res.writableEnded) return

  const forwardOnce = (injectedCookie: string | undefined, allowRetryOn401: boolean): Promise<void> =>
    new Promise(resolveProxy => {
      const headers = buildUpstreamRequestHeaders(req, target, false, injectedCookie)
      let settled = false
      let currentUpstreamReq: http.ClientRequest | undefined
      let currentUpstreamRes: IncomingMessage | undefined

      const finish = (): void => {
        if (settled) return
        settled = true
        req.off('aborted', abortUpstream)
        res.off('close', onResClose)
        resolveProxy()
      }

      const abortUpstream = (): void => {
        finish()
        if (currentUpstreamRes !== undefined && !currentUpstreamRes.destroyed) {
          currentUpstreamRes.destroy()
        }
        if (currentUpstreamReq !== undefined && !currentUpstreamReq.destroyed) {
          currentUpstreamReq.destroy()
        }
      }

      const onResClose = (): void => {
        if (!res.writableEnded) abortUpstream()
      }

      req.on('aborted', abortUpstream)
      res.on('close', onResClose)

      const pipeUpstreamResponse = (
        upstreamRes: IncomingMessage,
        onPrePipeError: (err: Error) => void,
        prePipeError: Error | undefined,
      ): void => {
        if (
          prePipeError !== undefined ||
          ((upstreamRes.destroyed || upstreamRes.aborted) && !upstreamRes.complete)
        ) {
          logger.warn(
            `proxy upstream response error (${target.config.id}): ${prePipeError?.message ?? 'upstream response aborted before piping'}`,
          )
          if (!res.writableEnded) res.destroy()
          finish()
          return
        }
        const outHeaders = buildDownstreamResponseHeaders(upstreamRes.headers, target, isTls)
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        res.flushHeaders()
        upstreamRes.on('error', err => {
          logger.warn(`proxy upstream response error (${target.config.id}): ${err.message}`)
          if (!res.writableEnded) res.destroy()
          finish()
        })
        upstreamRes.off('error', onPrePipeError)
        upstreamRes.pipe(res)
        upstreamRes.on('end', finish)
        upstreamRes.on('close', () => {
          if (!upstreamRes.complete && !res.writableEnded) {
            res.destroy()
          }
          finish()
        })
      }

      const upstreamReq = transport.request(
        {
          protocol: upstream.protocol,
          hostname: upstream.hostname,
          port: upstream.port !== '' ? Number(upstream.port) : upstream.protocol === 'https:' ? 443 : 80,
          method,
          path: upstreamPath,
          headers,
          timeout: PROXY_HTTP_TIMEOUT_MS,
        },
        upstreamRes => {
          let upstreamResError: Error | undefined
          const onPrePipeUpstreamResError = (err: Error): void => {
            upstreamResError = err
          }
          upstreamRes.on('error', onPrePipeUpstreamResError)
          currentUpstreamRes = upstreamRes

          if (upstreamRes.statusCode === 401 && autoAuthEnabled && authCache !== undefined) {
            authCache.invalidate(target.config.id)
            if (allowRetryOn401) {
              upstreamRes.pause()
              void authCache
                .getCookie(target, { forceRefresh: true })
                .then(refreshed => {
                  if (settled || req.destroyed || res.destroyed || res.writableEnded) {
                    if (!upstreamRes.destroyed) upstreamRes.destroy()
                    finish()
                    return
                  }
                  if (refreshed !== undefined) {
                    settled = true
                    currentUpstreamRes = undefined
                    req.off('aborted', abortUpstream)
                    res.off('close', onResClose)
                    if (!upstreamRes.destroyed) upstreamRes.destroy()
                    void forwardOnce(refreshed, false).then(resolveProxy)
                    return
                  }
                  pipeUpstreamResponse(upstreamRes, onPrePipeUpstreamResError, upstreamResError)
                  if (!upstreamRes.destroyed) upstreamRes.resume()
                })
                .catch(() => {
                  if (settled || req.destroyed || res.destroyed || res.writableEnded) {
                    if (!upstreamRes.destroyed) upstreamRes.destroy()
                    finish()
                    return
                  }
                  pipeUpstreamResponse(upstreamRes, onPrePipeUpstreamResError, upstreamResError)
                  if (!upstreamRes.destroyed) upstreamRes.resume()
                })
              return
            }
          }
          pipeUpstreamResponse(upstreamRes, onPrePipeUpstreamResError, upstreamResError)
        },
      )
      currentUpstreamReq = upstreamReq

      upstreamReq.on('error', err => {
        if (settled) return
        logger.warn(`proxy upstream request error (${target.config.id}): ${err.message}`)
        if (!res.headersSent) {
          sendJson(req, res, 502, {
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: `upstream proxy target "${target.config.id}" unreachable`,
            },
          })
        } else if (!res.writableEnded) {
          res.destroy()
        }
        finish()
      })

      if (isIdempotent) {
        upstreamReq.end()
      } else {
        req.pipe(upstreamReq)
      }
    })

  await forwardOnce(initialCookie, isIdempotent && autoAuthEnabled)
}

export async function proxyWebSocketUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  target: ResolvedProxyTarget,
  subpath: string,
  search: string,
  isTls: boolean,
  logger: WebLogger,
  authCache?: ProxyAuthCache,
  upgradeTimeoutMs = PROXY_WS_UPGRADE_TIMEOUT_MS,
): Promise<void> {
  const upstream = target.upstream
  const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
  const transport = transportFor(upstream)
  const autoAuthEnabled =
    authCache !== undefined && effectiveProxyTargetAuth(target.config).type !== 'none'

  const ignoreClientError = (): void => {
    // 防止在等待 authCache 期间客户端断开引发未捕获 socket error。
  }
  clientSocket.on('error', ignoreClientError)

  const initialCookie = autoAuthEnabled ? await authCache.getCookie(target) : undefined
  if (clientSocket.destroyed) {
    clientSocket.off('error', ignoreClientError)
    return
  }

  const writeUpstreamReject = (status: number, reason: string): void => {
    if (clientSocket.destroyed) return
    clientSocket.write(
      `HTTP/1.1 ${status} ${reason}\r\nX-Starhive-Proxy-Upstream: 1\r\nConnection: close\r\n\r\n`,
    )
    clientSocket.destroy()
  }

  const attemptUpgrade = (injectedCookie: string | undefined, allowRetryOn401: boolean): void => {
    if (clientSocket.destroyed) {
      clientSocket.off('error', ignoreClientError)
      return
    }
    const headers = buildUpstreamRequestHeaders(req, target, true, injectedCookie)

    const upstreamReq = transport.request({
      protocol: upstream.protocol,
      hostname: upstream.hostname,
      port: upstream.port !== '' ? Number(upstream.port) : upstream.protocol === 'https:' ? 443 : 80,
      method: 'GET',
      path: upstreamPath,
      headers,
    })

    let settled = false
    const clearHandshakeTimer = (): void => {
      clearTimeout(handshakeTimer)
    }

    const onClientError = (): void => {
      clearHandshakeTimer()
      if (!upstreamReq.destroyed) upstreamReq.destroy()
    }
    clientSocket.on('error', onClientError)

    const handshakeTimer = setTimeout(() => {
      if (settled) return
      settled = true
      clientSocket.off('error', onClientError)
      clientSocket.off('error', ignoreClientError)
      logger.warn(`proxy websocket upgrade timed out (${target.config.id}) after ${upgradeTimeoutMs}ms`)
      if (!upstreamReq.destroyed) upstreamReq.destroy()
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
      }
    }, upgradeTimeoutMs)
    handshakeTimer.unref()

    upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
      if (settled) {
        upstreamSocket.destroy()
        return
      }
      settled = true
      clearHandshakeTimer()
      clientSocket.off('error', onClientError)
      clientSocket.off('error', ignoreClientError)
      const lines: string[] = [
        `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage || 'Switching Protocols'}`,
      ]
      for (const [key, value] of Object.entries(upstreamRes.headers)) {
        if (value === undefined) continue
        const lower = key.toLowerCase()
        if (lower === 'set-cookie') {
          const rewritten = rewriteSetCookieHeaders(value, target.mountPath, isTls) ?? []
          for (const cookie of rewritten) lines.push(`set-cookie: ${cookie}`)
          continue
        }
        if (Array.isArray(value)) {
          for (const item of value) lines.push(`${key}: ${item}`)
        } else {
          lines.push(`${key}: ${value}`)
        }
      }
      lines.push('', '')
      clientSocket.write(lines.join('\r\n'))

      if (upstreamHead.byteLength > 0) clientSocket.write(upstreamHead)
      if (head.byteLength > 0) upstreamSocket.write(head)

      clientSocket.pipe(upstreamSocket)
      upstreamSocket.pipe(clientSocket)

      const teardown = (): void => {
        if (!clientSocket.destroyed) clientSocket.destroy()
        if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      }
      clientSocket.on('error', teardown)
      clientSocket.on('close', teardown)
      upstreamSocket.on('error', teardown)
      upstreamSocket.on('close', teardown)
    })

    upstreamReq.on('response', upstreamRes => {
      upstreamRes.on('error', () => {
        // 丢弃非 101 响应流时吸收底层中断错误，避免未捕获异常。
      })
      if (settled) {
        if (!upstreamRes.destroyed) upstreamRes.destroy()
        return
      }
      settled = true
      clearHandshakeTimer()
      clientSocket.off('error', onClientError)
      const status = upstreamRes.statusCode ?? 502
      const reason = upstreamRes.statusMessage || 'Bad Gateway'
      if (!upstreamRes.destroyed) upstreamRes.destroy()

      if (status === 401 && allowRetryOn401 && authCache !== undefined && !clientSocket.destroyed) {
        authCache.invalidate(target.config.id)
        void authCache
          .getCookie(target, { forceRefresh: true })
          .then(refreshed => {
            if (clientSocket.destroyed) {
              clientSocket.off('error', ignoreClientError)
              return
            }
            if (refreshed !== undefined) {
              attemptUpgrade(refreshed, false)
              return
            }
            clientSocket.off('error', ignoreClientError)
            writeUpstreamReject(status, reason)
          })
          .catch(() => {
            clientSocket.off('error', ignoreClientError)
            writeUpstreamReject(status, reason)
          })
        return
      }

      clientSocket.off('error', ignoreClientError)
      writeUpstreamReject(status, reason)
    })

    upstreamReq.on('error', err => {
      if (settled) return
      settled = true
      clearHandshakeTimer()
      clientSocket.off('error', onClientError)
      clientSocket.off('error', ignoreClientError)
      logger.warn(`proxy websocket upgrade failed (${target.config.id}): ${err.message}`)
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
      }
    })

    upstreamReq.end()
  }

  attemptUpgrade(initialCookie, autoAuthEnabled)
}

function probeProxyTargetHealthOnce(
  target: ResolvedProxyTarget,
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
  const autoAuthEnabled =
    authCache !== undefined && effectiveProxyTargetAuth(target.config).type !== 'none'
  const initialCookie = autoAuthEnabled ? await authCache.getCookie(target) : undefined
  const firstResult = await probeProxyTargetHealthOnce(
    target,
    timeoutMs,
    mergeUpstreamCookies(cookieHeader, initialCookie, target.config.kind),
  )

  if (firstResult.statusCode === 401 && autoAuthEnabled && authCache !== undefined) {
    authCache.invalidate(target.config.id)
    const refreshed = await authCache.getCookie(target, { forceRefresh: true })
    if (refreshed !== undefined) {
      return probeProxyTargetHealthOnce(
        target,
        timeoutMs,
        mergeUpstreamCookies(cookieHeader, refreshed, target.config.kind),
      )
    }
  }

  return firstResult
}
