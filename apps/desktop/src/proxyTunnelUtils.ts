import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'

const PROXY_TUNNEL_PATH_RE = /^\/proxy\/[a-z0-9][a-z0-9-]{0,47}(?:\/.*)?$/

export const TUNNEL_HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

/**
 * 校验并规范化回环隧道 `/proxy/<id>/*` 路径：
 * - 拒绝空路径、反斜杠、空字节及任何原始或百分号编码的 `..` 路径穿越段；
 * - 仅放行严格匹配 `/proxy/<id>` 或 `/proxy/<id>/*` 的受控反代路由，严禁越权代理其他后端路径。
 */
export function normalizeAllowedProxyTunnelUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl || !rawUrl.startsWith('/')) return null
  if (rawUrl.includes('\\') || rawUrl.includes('\0')) return null
  const qIdx = rawUrl.indexOf('?')
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
  const rawSearch = qIdx === -1 ? '' : rawUrl.slice(qIdx)
  if (/(?:^|\/)(?:\.{1,2}|%2e%2e|%2e\.)(?:\/|$)/i.test(rawPath)) return null
  let decodedPath: string
  try {
    decodedPath = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  if (decodedPath.includes('\\') || decodedPath.includes('\0')) return null
  if (/(?:^|\/)\.\.?(?:\/|$)/.test(decodedPath)) return null
  let parsed: URL
  try {
    parsed = new URL(`${rawPath}${rawSearch}`, 'http://127.0.0.1')
  } catch {
    return null
  }
  if (!PROXY_TUNNEL_PATH_RE.test(parsed.pathname)) return null
  return `${parsed.pathname}${parsed.search}`
}

/**
 * 过滤客户端发来的 Cookie，剥离全部 `starhive_*`（防伪造/覆盖宿主会话），
 * 仅保留上游应用 Cookie（如 `dsh-auth-*`）。
 */
export function extractNonStarhiveCookies(cookieHeader: string | undefined): string | undefined {
  if (!cookieHeader || cookieHeader.trim() === '') return undefined
  const kept: string[] = []
  for (const segment of cookieHeader.split(';')) {
    const trimmed = segment.trim()
    if (trimmed === '') continue
    const eqIdx = trimmed.indexOf('=')
    if (eqIdx <= 0) continue
    const name = trimmed.slice(0, eqIdx).trim().toLowerCase()
    if (name.startsWith('starhive_')) continue
    kept.push(trimmed)
  }
  return kept.length > 0 ? kept.join('; ') : undefined
}

/** 将主进程内存中的 Starhive 会话 Cookie 与浏览器发来的上游应用 Cookie 合并。 */
export function mergeTunnelUpstreamCookies(
  starhiveCookie: string,
  clientCookieHeader: string | undefined,
): string {
  const clientNonStarhive = extractNonStarhiveCookies(clientCookieHeader)
  return clientNonStarhive !== undefined
    ? `${starhiveCookie}; ${clientNonStarhive}`
    : starhiveCookie
}

function isStarhiveSetCookie(rawCookie: string): boolean {
  const first = rawCookie.split(';')[0]?.trim() ?? ''
  const eqIdx = first.indexOf('=')
  const name = (eqIdx === -1 ? first : first.slice(0, eqIdx)).trim().toLowerCase()
  return name.startsWith('starhive_')
}

/**
 * 桌面端 iframe（`starhive-app://app` 嵌入 `http://127.0.0.1:<tunnelPort>`）在 Chromium 中属于跨源嵌套：
 * - 严禁透传任何 `starhive_*` `Set-Cookie`；
 * - 对上游应用（如 `dsh-auth-*`）Cookie 将 `SameSite=Strict`/`SameSite=Lax` 改写为 `SameSite=None; Secure`，
 *   确保 Chromium 在跨源 iframe 内的导航、fetch 与 WebSocket 均可携带已授权 Cookie（127.0.0.1 属可信源）。
 */
export function filterAndRewriteTunnelSetCookies(
  raw: string | string[] | undefined,
): string[] | undefined {
  if (raw === undefined) return undefined
  const list = Array.isArray(raw) ? raw : [raw]
  const out: string[] = []
  for (const item of list) {
    if (isStarhiveSetCookie(item)) continue
    const parts = item
      .split(';')
      .map(p => p.trim())
      .filter(p => p.length > 0)
    if (parts.length === 0) continue
    const nameValue = parts[0]!
    const attrs: string[] = []
    let hasSameSite = false
    let hasSecure = false
    for (let i = 1; i < parts.length; i += 1) {
      const attr = parts[i]!
      const lower = attr.toLowerCase()
      if (lower.startsWith('samesite=')) {
        attrs.push('SameSite=None')
        hasSameSite = true
        continue
      }
      if (lower === 'secure') {
        hasSecure = true
        attrs.push('Secure')
        continue
      }
      attrs.push(attr)
    }
    if (!hasSameSite) attrs.push('SameSite=None')
    if (!hasSecure) attrs.push('Secure')
    out.push([nameValue, ...attrs].join('; '))
  }
  return out.length > 0 ? out : undefined
}

/**
 * 改写隧道出口的 CSP `frame-ancestors` 为 `'self' starhive-app://app`，
 * 仅放行 Starhive 桌面壳与回环隧道自身嵌套，同时保留其余全部 CSP 指令不变。
 */
export function rewriteTunnelCspFrameAncestors(csp: string): string {
  return csp
    .split(';')
    .map(directive => {
      const trimmed = directive.trim()
      if (/^frame-ancestors\b/i.test(trimmed)) {
        return "frame-ancestors 'self' starhive-app://app"
      }
      return directive
    })
    .join(';')
}

/** 构造回环隧道 HTTP 下行响应头（移除 `X-Frame-Options`、改写 CSP、过滤/改写 `Set-Cookie`）。 */
export function buildTunnelDownstreamHeaders(upstreamHeaders: IncomingHttpHeaders): OutgoingHttpHeaders {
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
    if (TUNNEL_HOP_BY_HOP_HEADERS.has(lower) || connectionTokens.has(lower)) continue
    if (lower === 'x-frame-options') continue
    if (lower === 'set-cookie') {
      const rewritten = filterAndRewriteTunnelSetCookies(value)
      if (rewritten !== undefined) out['set-cookie'] = rewritten
      continue
    }
    if (lower === 'content-security-policy') {
      out['content-security-policy'] = Array.isArray(value)
        ? value.map(rewriteTunnelCspFrameAncestors).join(', ')
        : rewriteTunnelCspFrameAncestors(value)
      continue
    }
    out[lower] = value
  }
  return out
}

/** 过滤原始 WS 升级响应头中的 `starhive_*` `Set-Cookie` 并改写上游 Cookie。 */
export function stripStarhiveSetCookieFromRawHeader(headerBuf: Buffer): Buffer {
  const text = headerBuf.toString('latin1')
  const lines = text.split('\r\n')
  const kept: string[] = []
  for (const line of lines) {
    if (/^set-cookie\s*:/i.test(line)) {
      const val = line.slice(line.indexOf(':') + 1).trim()
      const rewritten = filterAndRewriteTunnelSetCookies(val)
      if (rewritten !== undefined) {
        for (const c of rewritten) kept.push(`Set-Cookie: ${c}`)
      }
      continue
    }
    kept.push(line)
  }
  return Buffer.from(kept.join('\r\n'), 'latin1')
}
