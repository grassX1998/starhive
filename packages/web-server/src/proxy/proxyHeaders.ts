import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeaders } from 'node:http'

import type { WebProxyTarget, WebProxyTargetKind } from '@starhive/protocol'

import { ADMIN_COOKIE_NAME, DESKTOP_COOKIE_NAME } from '../auth/cookies.js'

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

export interface ProxyHeaderTarget {
  config: WebProxyTarget
  upstream: URL
  mountPath: string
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
 * 合并浏览器过滤后的 Cookie 与服务端内存托管注入的上游 Cookie：
 * - 若存在同名 Cookie，服务端托管 Cookie 优先覆盖（防止浏览器残留过期 Cookie 阻断自愈）；
 * - 注入 Cookie 仅用于出站发往上游，绝不通过 Set-Cookie 下发给浏览器。
 */
export function mergeUpstreamCookies(
  cookieHeader: string | undefined,
  injectedCookiePair: string | undefined,
  kind: WebProxyTargetKind,
): string | undefined {
  const filtered = filterUpstreamCookies(cookieHeader, kind)
  if (injectedCookiePair === undefined || injectedCookiePair.trim() === '') return filtered
  const eqIdx = injectedCookiePair.indexOf('=')
  const injectedName = eqIdx > 0 ? injectedCookiePair.slice(0, eqIdx).trim() : ''
  if (filtered === undefined) return injectedCookiePair
  const kept: string[] = []
  for (const segment of filtered.split(';')) {
    const trimmed = segment.trim()
    if (trimmed === '') continue
    const idx = trimmed.indexOf('=')
    const name = idx > 0 ? trimmed.slice(0, idx).trim() : ''
    if (injectedName !== '' && name === injectedName) continue
    kept.push(trimmed)
  }
  kept.push(injectedCookiePair)
  return kept.join('; ')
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
 * 仅在 `/proxy/<id>/*` 响应中将任意 CSP `frame-ancestors` 指令规范化为 `frame-ancestors 'self'`，
 * 以便 Starhive 同源受控 iframe 正常展示上游页面（含 401 授权页），同时仍阻止任何第三方站点嵌套。
 */
export function rewriteCspFrameAncestors(csp: string): string {
  return csp
    .split(',')
    .map(policy =>
      policy
        .split(';')
        .map(directive => {
          const trimmed = directive.trim()
          if (/^frame-ancestors(?:\s|$)/i.test(trimmed)) {
            return "frame-ancestors 'self'"
          }
          return directive
        })
        .join(';'),
    )
    .join(',')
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

export function buildUpstreamRequestHeaders(
  req: IncomingMessage,
  target: ProxyHeaderTarget,
  isUpgrade: boolean,
  injectedCookiePair?: string,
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

  const allowUpstreamAuth = target.config.allowUpstreamAuthorization === true
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    const lower = key.toLowerCase()
    if (
      lower === 'host' ||
      lower === 'cookie' ||
      (!allowUpstreamAuth && lower === 'authorization') ||
      lower === 'proxy-authorization' ||
      lower === 'x-forwarded-prefix' ||
      lower === 'origin' ||
      lower === 'referer' ||
      lower === 'sec-fetch-site' ||
      (isUpgrade && lower === 'accept-encoding')
    ) {
      continue
    }
    if (!isUpgrade && (HOP_BY_HOP_REQUEST_HEADERS.has(lower) || connectionTokens.has(lower))) {
      continue
    }
    headers[lower] = value
  }

  headers.host = target.upstream.host
  headers['x-forwarded-prefix'] = `/proxy/${target.config.id}`
  if (req.headers.origin !== undefined) {
    headers.origin = target.upstream.origin
  }
  headers['sec-fetch-site'] = 'same-origin'
  if (!isUpgrade) {
    const acceptHeader = req.headers.accept
    const isSseRequest =
      typeof acceptHeader === 'string' && acceptHeader.toLowerCase().includes('text/event-stream')
    if (isSseRequest) {
      // 仅对 SSE 流式请求禁用上游压缩，确保事件流零缓冲实时推送；普通资源/API 透传压缩协商头。
      headers['accept-encoding'] = 'identity'
    }
  } else {
    headers.connection = 'Upgrade'
    if (req.headers.upgrade !== undefined) {
      headers.upgrade = req.headers.upgrade
    }
  }

  const mergedCookie = mergeUpstreamCookies(req.headers.cookie, injectedCookiePair, target.config.kind)
  if (mergedCookie !== undefined) {
    headers.cookie = mergedCookie
  }

  return headers
}

export function buildDownstreamResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  target: ProxyHeaderTarget,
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

  // 禁止中间层缓冲（对 SSE / 流式分块响应至关重要）并透传挂载前缀
  out['x-accel-buffering'] = 'no'
  out['x-forwarded-prefix'] = `/proxy/${target.config.id}`
  return out
}
