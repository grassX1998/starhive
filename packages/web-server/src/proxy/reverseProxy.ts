import type http from 'node:http'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import {
  WEB_PROXY_TARGET_ID_PATTERN,
  effectiveProxyTargetAuth,
  isAllowedProxyTargetUrl,
  webProxyTargetSchema,
  type WebProxyConfigTarget,
  type WebProxyPublicTarget,
  type WebProxyTargetSource,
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
import {
  PROXY_BATCH_HEALTH_CONCURRENCY,
  PROXY_HEALTH_TIMEOUT_MS,
  joinUpstreamPath,
  probeAllProxyTargetsHealth,
  probeProxyTargetHealth,
  transportFor,
  type ActiveResolvedProxyTarget,
  type ProxyTargetEntryInput,
  type ResolvedProxyTarget,
} from './proxyHealth.js'

export {
  PROXY_BATCH_HEALTH_CONCURRENCY,
  PROXY_HEALTH_TIMEOUT_MS,
  filterUpstreamCookies,
  mergeUpstreamCookies,
  probeAllProxyTargetsHealth,
  probeProxyTargetHealth,
  rewriteCspFrameAncestors,
  rewriteLocationHeader,
  rewriteSetCookieHeader,
  rewriteSetCookieHeaders,
  type ProxyTargetEntryInput,
  type ResolvedProxyTarget,
}

export const PROXY_WS_UPGRADE_TIMEOUT_MS = 10_000
const PROXY_HTTP_TIMEOUT_MS = 0 // 禁用全局空闲超时以支持长连接 SSE / 流式输出

export interface ParsedProxyPath {
  id: string
  subpath: string
  needsTrailingSlash: boolean
}

export function resolveProxyTargets(
  targets: readonly ProxyTargetEntryInput[] | undefined,
): Map<string, ResolvedProxyTarget> {
  const map = new Map<string, ResolvedProxyTarget>()
  if (targets === undefined || targets.length === 0) return map
  for (const raw of targets) {
    const meta = raw as Partial<WebProxyConfigTarget>
    const source: WebProxyTargetSource = meta.source === 'cluster' ? 'cluster' : 'local'
    const {
      source: _source,
      resolved: preResolved,
      resolvedTargetUrl,
      unresolvedReason,
      ...configPart
    } = meta
    const parsed = webProxyTargetSchema.safeParse(configPart)
    if (!parsed.success) continue
    const cfg = parsed.data
    if (map.has(cfg.id)) continue

    let upstream: URL | undefined
    let reason = unresolvedReason
    if (preResolved !== false) {
      const candidate = resolvedTargetUrl ?? cfg.targetUrl
      if (candidate !== undefined && isAllowedProxyTargetUrl(candidate)) {
        upstream = new URL(candidate)
      } else if (cfg.deviceEndpoint !== undefined) {
        reason ??= `target device "${cfg.deviceEndpoint.deviceId}" endpoint is currently unresolved`
      } else {
        continue
      }
    } else {
      reason ??= `proxy target "${cfg.id}" endpoint is currently unresolved (device offline)`
    }

    map.set(cfg.id, {
      config: cfg,
      upstream,
      mountPath: `/proxy/${cfg.id}/`,
      source,
      resolved: upstream !== undefined,
      ...(upstream === undefined && reason !== undefined ? { unresolvedReason: reason } : {}),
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
    ...(target.config.group !== undefined ? { group: target.config.group } : {}),
    order: target.config.order,
    ...(target.config.icon !== undefined ? { icon: target.config.icon } : {}),
    ...(target.config.description !== undefined ? { description: target.config.description } : {}),
    embedMode: target.config.embedMode,
    ...(target.config.directUrl !== undefined ? { directUrl: target.config.directUrl } : {}),
    ...(target.config.queryAuth !== undefined ? { queryAuth: target.config.queryAuth } : {}),
    source: target.source,
    resolved: target.resolved,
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
  if (upstream === undefined) {
    sendJson(req, res, 503, {
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message:
          target.unresolvedReason ??
          `proxy target "${target.config.id}" endpoint is currently unresolved (device offline)`,
      },
    })
    return
  }
  const activeTarget: ActiveResolvedProxyTarget = { ...target, upstream }
  const method = req.method ?? 'GET'
  const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
  const transport = transportFor(upstream)
  const isIdempotent = method === 'GET' || method === 'HEAD'
  const hasManualTokenQuery = search !== '' && new URLSearchParams(search).has('token')
  const autoAuthEnabled =
    !hasManualTokenQuery &&
    authCache !== undefined &&
    effectiveProxyTargetAuth(target.config).type !== 'none'

  const initialCookie = autoAuthEnabled ? await authCache.getCookie(activeTarget) : undefined
  if (req.destroyed || res.destroyed || res.writableEnded) return

  const forwardOnce = (injectedCookie: string | undefined, allowRetryOn401: boolean): Promise<void> =>
    new Promise(resolveProxy => {
      const headers = buildUpstreamRequestHeaders(req, activeTarget, false, injectedCookie)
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
        const outHeaders = buildDownstreamResponseHeaders(upstreamRes.headers, activeTarget, isTls)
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
                .getCookie(activeTarget, { forceRefresh: true })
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
  if (upstream === undefined) {
    if (!clientSocket.destroyed) {
      clientSocket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
    }
    return
  }
  const activeTarget: ActiveResolvedProxyTarget = { ...target, upstream }
  const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
  const transport = transportFor(upstream)
  const autoAuthEnabled =
    authCache !== undefined && effectiveProxyTargetAuth(target.config).type !== 'none'

  const ignoreClientError = (): void => {
    // 防止在等待 authCache 期间客户端断开引发未捕获 socket error。
  }
  clientSocket.on('error', ignoreClientError)

  const initialCookie = autoAuthEnabled ? await authCache.getCookie(activeTarget) : undefined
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
    const headers = buildUpstreamRequestHeaders(req, activeTarget, true, injectedCookie)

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
          .getCookie(activeTarget, { forceRefresh: true })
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
