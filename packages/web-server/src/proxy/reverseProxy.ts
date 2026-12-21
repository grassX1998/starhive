import http, { type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http'
import https from 'node:https'
import type { Duplex } from 'node:stream'

import {
  WEB_PROXY_TARGET_ID_PATTERN,
  isAllowedProxyTargetUrl,
  webProxyHealthResponseSchema,
  webProxyTargetSchema,
  type WebProxyHealthResponse,
  type WebProxyPublicTarget,
  type WebProxyTarget,
  type WebProxyTargetKind,
} from '@starhive/protocol'

import { ADMIN_COOKIE_NAME, DESKTOP_COOKIE_NAME } from '../auth/cookies.js'
import { sendJson } from '../http/helpers.js'
import type { WebLogger } from '../types.js'

export const PROXY_HEALTH_TIMEOUT_MS = 2_000
const PROXY_HTTP_TIMEOUT_MS = 0 // 禁用全局空闲超时以支持长连接 SSE / 流式输出

const STRIPPED_STARHIVE_COOKIES = new Set([
  ADMIN_COOKIE_NAME.toLowerCase(),
  DESKTOP_COOKIE_NAME.toLowerCase(),
])

const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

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
  return {
    id: target.config.id,
    label: target.config.label,
    kind: target.config.kind,
    mountPath: target.mountPath,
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

/**
 * 过滤发往上游的 Cookie 头：
 * - 强制剥离 Starhive 自身会话凭据（`starhive_session`、`starhive_desktop_session`）；
 * - 当目标类型为 `dsh` 时，仅放行 `dsh-auth-*` Cookie，确保多实例与宿主彻底隔离。
 */
export function filterUpstreamCookies(
  cookieHeader: string | undefined,
  kind: WebProxyTargetKind,
): string | undefined {
  if (cookieHeader === undefined || cookieHeader.trim() === '') return undefined
  const kept: string[] = []
  for (const segment of cookieHeader.split(';')) {
    const trimmed = segment.trim()
    if (trimmed === '') continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const name = trimmed.slice(0, eqIdx).trim()
    const lower = name.toLowerCase()
    if (STRIPPED_STARHIVE_COOKIES.has(lower) || lower.startsWith('starhive_')) continue
    if (kind === 'dsh' && !name.startsWith('dsh-auth-')) continue
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

/**
 * 重写上游响应的 `Set-Cookie`：
 * - 将 `Path` 隔离限定为 `/proxy/<id>/`；
 * - 移除 `Domain` 属性使其绑定当前宿主；
 * - TLS 下自动补齐 `Secure`，保留 `HttpOnly` / `SameSite` 等原有安全属性。
 */
export function rewriteSetCookieHeader(
  rawCookie: string,
  mountPath: string,
  isTls: boolean,
): string {
  const parts = rawCookie
    .split(';')
    .map(p => p.trim())
    .filter(p => p.length > 0)
  if (parts.length === 0) return rawCookie
  const nameValue = parts[0]!
  const attrs: string[] = []
  let hasPath = false
  let hasSecure = false
  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i]!
    const lower = attr.toLowerCase()
    if (lower.startsWith('path=')) {
      attrs.push(`Path=${mountPath}`)
      hasPath = true
      continue
    }
    if (lower.startsWith('domain=')) {
      continue
    }
    if (lower === 'secure') {
      hasSecure = true
      attrs.push('Secure')
      continue
    }
    attrs.push(attr)
  }
  if (!hasPath) attrs.push(`Path=${mountPath}`)
  if (isTls && !hasSecure) attrs.push('Secure')
  return [nameValue, ...attrs].join('; ')
}

export function rewriteSetCookieHeaders(
  raw: string | string[] | undefined,
  mountPath: string,
  isTls: boolean,
): string[] | undefined {
  if (raw === undefined) return undefined
  const list = Array.isArray(raw) ? raw : [raw]
  return list.map(item => rewriteSetCookieHeader(item, mountPath, isTls))
}

/**
 * 仅在 `/proxy/<id>/*` 响应中将 CSP 的 `frame-ancestors 'none'` 放宽为 `frame-ancestors 'self'`，
 * 以便 Starhive 同源受控 iframe 正常展示 `dsh` 401 授权页，同时仍阻止任何第三方站点嵌套。
 */
export function rewriteCspFrameAncestors(csp: string): string {
  return csp
    .split(';')
    .map(directive => {
      const trimmed = directive.trim()
      if (/^frame-ancestors\b/i.test(trimmed)) {
        return trimmed.replace(/'none'/gi, "'self'")
      }
      return directive
    })
    .join(';')
}

export function rewriteLocationHeader(
  location: string,
  upstream: URL,
  mountPath: string,
): string {
  const trimmed = location.trim()
  if (trimmed === '' || trimmed.startsWith('./') || trimmed.startsWith('?') || trimmed.startsWith('#')) {
    return location
  }
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//')) return location
    if (trimmed.startsWith(mountPath)) return trimmed
    return `${mountPath}${trimmed.slice(1)}`
  }
  try {
    const parsed = new URL(trimmed)
    if (parsed.host === upstream.host && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      const rel = parsed.pathname.startsWith('/') ? parsed.pathname.slice(1) : parsed.pathname
      return `${mountPath}${rel}${parsed.search}${parsed.hash}`
    }
  } catch {
    // non-URL relative location, keep as-is
  }
  return location
}

function joinUpstreamPath(upstreamBasePath: string, subpath: string, search: string): string {
  const base = upstreamBasePath.endsWith('/') ? upstreamBasePath.slice(0, -1) : upstreamBasePath
  const normalizedSub = subpath.startsWith('/') ? subpath : `/${subpath}`
  return `${base}${normalizedSub}${search}`
}

function buildUpstreamRequestHeaders(
  req: IncomingMessage,
  target: ResolvedProxyTarget,
  isUpgrade: boolean,
): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {}
  const connectionTokens = new Set<string>()
  const rawConn = req.headers.connection
  if (typeof rawConn === 'string') {
    for (const token of rawConn.split(',')) {
      const t = token.trim().toLowerCase()
      if (t !== '') connectionTokens.add(t)
    }
  }

  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (
      lower === 'host' ||
      lower === 'cookie' ||
      lower === 'authorization' ||
      lower === 'proxy-authorization' ||
      lower === 'origin' ||
      lower === 'referer' ||
      lower === 'sec-fetch-site' ||
      lower === 'accept-encoding'
    ) {
      continue
    }
    if (!isUpgrade && (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || connectionTokens.has(lower))) {
      continue
    }
    headers[lower] = value
  }

  headers.host = target.upstream.host
  if (req.headers.origin !== undefined) {
    headers.origin = target.upstream.origin
  }
  headers['sec-fetch-site'] = 'same-origin'
  if (!isUpgrade) {
    // 禁用上游压缩，确保 SSE / 流式响应零缓冲透传
    headers['accept-encoding'] = 'identity'
  } else {
    headers.connection = 'Upgrade'
    if (req.headers.upgrade !== undefined) {
      headers.upgrade = req.headers.upgrade
    }
  }

  const filteredCookie = filterUpstreamCookies(req.headers.cookie, target.config.kind)
  if (filteredCookie !== undefined) {
    headers.cookie = filteredCookie
  }

  return headers
}

function buildDownstreamResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  target: ResolvedProxyTarget,
  isTls: boolean,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {}
  const connectionTokens = new Set<string>()
  const rawConn = upstreamHeaders.connection
  if (typeof rawConn === 'string') {
    for (const token of rawConn.split(',')) {
      const t = token.trim().toLowerCase()
      if (t !== '') connectionTokens.add(t)
    }
  }

  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    if (lower === 'set-cookie') {
      const rewritten = rewriteSetCookieHeaders(value, target.mountPath, isTls)
      if (rewritten !== undefined) out['set-cookie'] = rewritten
      continue
    }
    if (lower === 'location' && typeof value === 'string') {
      out.location = rewriteLocationHeader(value, target.upstream, target.mountPath)
      continue
    }
    if (lower === 'x-frame-options') {
      out['x-frame-options'] = 'SAMEORIGIN'
      continue
    }
    if (lower === 'content-security-policy') {
      out['content-security-policy'] = Array.isArray(value)
        ? value.map(rewriteCspFrameAncestors).join(', ')
        : rewriteCspFrameAncestors(value)
      continue
    }
    out[lower] = value
  }

  // 禁止中间层缓冲（对 SSE / 流式分块响应至关重要）
  out['x-accel-buffering'] = 'no'
  return out
}

function transportFor(upstream: URL): typeof http | typeof https {
  return upstream.protocol === 'https:' ? https : http
}

export function proxyHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: ResolvedProxyTarget,
  subpath: string,
  search: string,
  isTls: boolean,
  logger: WebLogger,
): Promise<void> {
  return new Promise(resolveProxy => {
    const upstream = target.upstream
    const method = req.method ?? 'GET'
    const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
    const headers = buildUpstreamRequestHeaders(req, target, false)
    const transport = transportFor(upstream)

    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolveProxy()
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
        const outHeaders = buildDownstreamResponseHeaders(upstreamRes.headers, target, isTls)
        res.writeHead(upstreamRes.statusCode ?? 502, outHeaders)
        res.flushHeaders()
        upstreamRes.pipe(res)
        upstreamRes.on('end', finish)
        upstreamRes.on('error', err => {
          logger.warn(`proxy upstream response error (${target.config.id}): ${err.message}`)
          if (!res.writableEnded) res.destroy()
          finish()
        })
      },
    )

    upstreamReq.on('error', err => {
      logger.warn(`proxy upstream request error (${target.config.id}): ${err.message}`)
      if (!res.headersSent) {
        sendJson(req, res, 502, {
          error: { code: 'SERVICE_UNAVAILABLE', message: `upstream proxy target "${target.config.id}" unreachable` },
        })
      } else if (!res.writableEnded) {
        res.destroy()
      }
      finish()
    })

    const abortUpstream = (): void => {
      if (!upstreamReq.destroyed) upstreamReq.destroy()
      finish()
    }

    req.on('aborted', abortUpstream)
    res.on('close', () => {
      if (!res.writableEnded) abortUpstream()
    })

    if (method === 'GET' || method === 'HEAD') {
      upstreamReq.end()
    } else {
      req.pipe(upstreamReq)
    }
  })
}

export function proxyWebSocketUpgrade(
  req: IncomingMessage,
  clientSocket: Duplex,
  head: Buffer,
  target: ResolvedProxyTarget,
  subpath: string,
  search: string,
  isTls: boolean,
  logger: WebLogger,
): void {
  const upstream = target.upstream
  const upstreamPath = joinUpstreamPath(upstream.pathname, subpath, search)
  const headers = buildUpstreamRequestHeaders(req, target, true)
  const transport = transportFor(upstream)

  const upstreamReq = transport.request({
    protocol: upstream.protocol,
    hostname: upstream.hostname,
    port: upstream.port !== '' ? Number(upstream.port) : upstream.protocol === 'https:' ? 443 : 80,
    method: 'GET',
    path: upstreamPath,
    headers,
  })

  upstreamReq.on('upgrade', (upstreamRes, upstreamSocket, upstreamHead) => {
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
    const status = upstreamRes.statusCode ?? 502
    const reason = upstreamRes.statusMessage || 'Bad Gateway'
    upstreamRes.resume()
    if (!clientSocket.destroyed) {
      clientSocket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`)
      clientSocket.destroy()
    }
  })

  upstreamReq.on('error', err => {
    logger.warn(`proxy websocket upgrade failed (${target.config.id}): ${err.message}`)
    if (!clientSocket.destroyed) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
    }
  })

  clientSocket.on('error', () => {
    if (!upstreamReq.destroyed) upstreamReq.destroy()
  })

  upstreamReq.end()
}

export function probeProxyTargetHealth(
  target: ResolvedProxyTarget,
  timeoutMs = PROXY_HEALTH_TIMEOUT_MS,
  cookieHeader?: string,
): Promise<WebProxyHealthResponse> {
  const startedAt = Date.now()
  const upstream = target.upstream
  const transport = transportFor(upstream)
  const path = joinUpstreamPath(upstream.pathname, target.config.healthPath, '')
  const filteredCookie = filterUpstreamCookies(cookieHeader, target.config.kind)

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
          ...(filteredCookie !== undefined ? { cookie: filteredCookie } : {}),
        },
        timeout: timeoutMs,
      },
      res => {
        const statusCode = res.statusCode ?? 500
        res.resume()
        res.destroy()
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
