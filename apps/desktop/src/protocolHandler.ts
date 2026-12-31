import { existsSync, realpathSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { extname, normalize, resolve, sep } from 'node:path'

import { connectPinnedLoopbackTls } from './localBrokerProbe.js'
import { extractNonStarhiveCookies } from './proxyTunnelUtils.js'
import type { DesktopBackendTarget } from './types.js'

export const DESKTOP_APP_SCHEME = 'starhive-app'
export const DESKTOP_APP_HOST = 'app'
export const DESKTOP_APP_ORIGIN = `${DESKTOP_APP_SCHEME}://${DESKTOP_APP_HOST}`
export const DESKTOP_SPLASH_PATH = '/__desktop/splash'
export const DESKTOP_SESSION_COOKIE = 'starhive_desktop_session'

/** 桌面应用内置协议安全策略（兼容内联样式/脚本、Bot 沙箱页 data: 模块与样式、Mermaid SVG/data URI、回环 WS 与受控反代 iframe）。 */
export const DESKTOP_APP_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' blob: data:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "connect-src 'self' ws://127.0.0.1:*",
  "frame-src 'self' http://127.0.0.1:*",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
].join('; ')

const STATIC_SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy': DESKTOP_APP_CSP,
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
}

const MIME_MAP: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
}

const PROXY_EMBED_CLIPBOARD_PERMISSIONS = new Set([
  'clipboard-sanitized-write',
  'clipboard-write',
  'clipboard-read',
])

const ALLOWED_DESKTOP_PERMISSIONS = new Set([
  ...PROXY_EMBED_CLIPBOARD_PERMISSIONS,
  'local-network-access',
  'loopback-network',
])

/** 严格导航白名单：仅允许停留在 `starhive-app://app`，彻底禁止 `file://` 等本地文件导航。 */
export function isAllowedNavigationUrl(rawUrl: string): boolean {
  try {
    // 非特殊 scheme（starhive-app:）的 URL.origin 按 WHATWG 规范为 'null'，须显式比对 protocol/hostname/port。
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === `${DESKTOP_APP_SCHEME}:` &&
      parsed.hostname === DESKTOP_APP_HOST &&
      parsed.port === '' &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

function isExactLoopbackProxyOriginUrl(rawUrl: string, proxyOrigin: string | null | undefined): boolean {
  if (!proxyOrigin) return false
  try {
    const allowed = new URL(proxyOrigin)
    if (
      allowed.protocol !== 'http:' ||
      allowed.hostname !== '127.0.0.1' ||
      allowed.port === '' ||
      allowed.username !== '' ||
      allowed.password !== ''
    ) {
      return false
    }
    const parsed = new URL(rawUrl)
    return (
      parsed.protocol === 'http:' &&
      parsed.hostname === '127.0.0.1' &&
      parsed.port === allowed.port &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

/**
 * Electron 权限白名单：
 * - 对主应用 `starhive-app://app` 放行剪贴板与回环网络权限；
 * - 对运行时动态绑定的本地回环代理隧道源（`proxyOrigin`）仅放行剪贴板权限，严禁放宽通配端口或其他敏感权限；
 * - 摄像头、麦克风、地理位置、通知等其余敏感权限及任何外部来源一律拒绝。
 */
export function isAllowedDesktopPermission(
  permission: string,
  requestingUrl: string,
  options?: { proxyOrigin?: string | null },
): boolean {
  if (ALLOWED_DESKTOP_PERMISSIONS.has(permission) && isAllowedNavigationUrl(requestingUrl)) {
    return true
  }
  return (
    PROXY_EMBED_CLIPBOARD_PERMISSIONS.has(permission) &&
    isExactLoopbackProxyOriginUrl(requestingUrl, options?.proxyOrigin)
  )
}

/** 安全解析 `starhive-app://app/...` 静态文件路径，严格防御目录穿越与符号链接越界。 */
export function resolveSafeStaticPath(webDir: string, pathname: string): string | null {
  if (!existsSync(webDir)) return null
  const realRoot = realpathSync(resolve(webDir))
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    return null
  }
  if (decoded.includes('\0')) return null
  const stripped = decoded.replace(/^\/+/, '')
  const candidate = resolve(realRoot, normalize(stripped || 'index.html'))
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${sep}`)) {
    return null
  }
  const verifyWithinRoot = (target: string): string | null => {
    if (!existsSync(target) || !statSync(target).isFile()) return null
    const realTarget = realpathSync(target)
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${sep}`)) {
      return null
    }
    return realTarget
  }

  const direct = verifyWithinRoot(candidate)
  if (direct !== null) return direct
  // SPA 路由回退（仅非文件后缀路径回退到 index.html）
  if (!extname(stripped)) {
    return verifyWithinRoot(resolve(realRoot, 'index.html'))
  }
  return null
}

/**
 * 桌面端 `/api/*` 写请求同源校验：
 * - 显式拒绝任何非 `starhive-app://app` 的 `Origin`、`Sec-Fetch-Site` 或 `Referer`（防跨源 CSRF 与沙箱 iframe）；
 * - 在 Electron 自定义协议 `protocol.handle` 下，Chromium 不会为非 HTTP(S) scheme 附带 `Sec-Fetch-Site`，
 *   且同源 `fetch()` 可能省略 `Origin`，因此在确认无跨源头的前提下，除 `Origin === starhive-app://app` 与
 *   `Sec-Fetch-Site === same-origin` 外，亦认可指向 `starhive-app://app` 的 `Referer` 或必须经同源/CORS
 *   预检才能携带的自定义请求头（`x-starhive-features` / `x-requested-with`）。
 */
export function isAllowedDesktopApiWriteRequest(request: Request): boolean {
  const rawOrigin = request.headers.get('origin')
  const reqOrigin = rawOrigin !== null ? rawOrigin.trim().toLowerCase() : null
  if (reqOrigin !== null && reqOrigin !== '' && reqOrigin !== DESKTOP_APP_ORIGIN) {
    return false
  }
  const rawSecFetchSite = request.headers.get('sec-fetch-site')
  const secFetchSite = rawSecFetchSite !== null ? rawSecFetchSite.trim().toLowerCase() : null
  if (secFetchSite !== null && secFetchSite !== '' && secFetchSite !== 'same-origin') {
    return false
  }
  const refererHeader = request.headers.get('referer')
  const rawReferrer =
    refererHeader !== null && refererHeader.trim() !== ''
      ? refererHeader.trim()
      : typeof request.referrer === 'string' &&
          request.referrer.trim() !== '' &&
          request.referrer !== 'about:client' &&
          request.referrer !== 'no-referrer'
        ? request.referrer.trim()
        : null
  if (rawReferrer !== null && !isAllowedNavigationUrl(rawReferrer)) {
    return false
  }

  if (reqOrigin === DESKTOP_APP_ORIGIN) return true
  if (secFetchSite === 'same-origin') return true
  if (rawReferrer !== null && isAllowedNavigationUrl(rawReferrer)) return true
  const featuresHeader = request.headers.get('x-starhive-features')
  const requestedWithHeader = request.headers.get('x-requested-with')
  return (
    (featuresHeader !== null && featuresHeader.trim() !== '') ||
    (requestedWithHeader !== null && requestedWithHeader.trim() !== '')
  )
}

/**
 * 处理 `starhive-app://app/*` 请求：
 * - `/__desktop/splash` 直接托管内置原生启动与崩溃恢复页（零 `file://` 导航）；
 * - `/api/*` 代理转发至当前后端（支持内置 HTTP `desktop-host` 及 SPKI 钉扎 HTTPS 本机 broker），
 *   由主进程内存注入认证 Cookie 并重写同源 `Host`/`Origin`，剥离响应 `set-cookie` 确保零凭据落入 Chromium Cookie Store；
 * - 其余 `GET`/`HEAD` 路径异步从打包 `webDir` 提供静态 SPA 资源。
 */
const PROXY_HEALTH_PATH_RE = /^\/api\/proxy\/targets\/([a-z0-9][a-z0-9-]{0,47})\/health$/

export interface SessionCookiesLike {
  get(filter: { url: string }): Promise<Array<{ name: string; value: string }>>
}

/** 从 Electron Chromium Cookie Store 读取指定 `/proxy/<id>/` 下的非 `starhive_*` 上游应用 Cookie，供健康探活透传。 */
export async function readDesktopProxyCookies(
  sessionCookies: SessionCookiesLike,
  target: DesktopBackendTarget,
  targetId: string,
): Promise<string | undefined> {
  if (!target.proxyOrigin) return undefined
  const url = `${target.proxyOrigin.replace(/\/$/, '')}/proxy/${encodeURIComponent(targetId)}/`
  try {
    const cookies = await sessionCookies.get({ url })
    const raw = cookies.map(c => `${c.name}=${c.value}`).join('; ')
    return extractNonStarhiveCookies(raw)
  } catch {
    return undefined
  }
}

export async function handleDesktopProtocolRequest(
  request: Request,
  options: {
    webDir?: string
    getWebDir?: () => string
    splashHtmlPath?: string
    getTarget: () => DesktopBackendTarget | null
    /** 可选：模式 A 挂载本机 broker 发生 401 或端口/证书变化时自动重新挂载刷新目标。 */
    refreshTarget?: (options?: { staleCookie?: string }) => Promise<DesktopBackendTarget | null>
    /** 可选：桌面端 `/api/proxy/targets/:id/health` 探活时读取对应回环隧道下的上游应用 Cookie。 */
    getProxyCookies?: (targetId: string, target: DesktopBackendTarget) => Promise<string | undefined>
  },
): Promise<Response> {
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return new Response('Bad Request', { status: 400 })
  }

  if (
    url.protocol !== `${DESKTOP_APP_SCHEME}:` ||
    url.hostname !== DESKTOP_APP_HOST ||
    url.port !== '' ||
    url.username !== '' ||
    url.password !== ''
  ) {
    return new Response('Forbidden', { status: 403 })
  }

  const method = request.method.toUpperCase()
  if (url.pathname === DESKTOP_SPLASH_PATH) {
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 })
    }
    if (!options.splashHtmlPath || !existsSync(options.splashHtmlPath)) {
      return new Response('Not Found', { status: 404 })
    }
    const html = await readFile(options.splashHtmlPath)
    return new Response(method === 'HEAD' ? null : html, {
      status: 200,
      headers: {
        ...STATIC_SECURITY_HEADERS,
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      },
    })
  }

  if (url.pathname.startsWith('/api/')) {
    if (method === 'OPTIONS' || (method !== 'GET' && method !== 'HEAD' && !isAllowedDesktopApiWriteRequest(request))) {
      return new Response(
        JSON.stringify({
          error: { code: 'FORBIDDEN', message: 'cross-origin API request rejected' },
        }),
        { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }
    const target = options.getTarget()
    if (target === null) {
      return new Response(
        JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'desktop host is starting' } }),
        { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } },
      )
    }
    let extraCookieHeader: string | undefined
    if (method === 'GET' && options.getProxyCookies !== undefined) {
      const healthMatch = PROXY_HEALTH_PATH_RE.exec(url.pathname)
      if (healthMatch !== null) {
        const rawExtra = await options.getProxyCookies(healthMatch[1]!, target).catch(() => undefined)
        extraCookieHeader = extractNonStarhiveCookies(rawExtra)
      }
    }
    return proxyApiRequestToBackend(request, url, target, options.refreshTarget, extraCookieHeader)
  }

  if (method !== 'GET' && method !== 'HEAD') {
    return new Response('Method Not Allowed', { status: 405 })
  }
  const activeWebDir = options.getWebDir?.() ?? options.webDir ?? ''
  const filePath = resolveSafeStaticPath(activeWebDir, url.pathname)
  if (filePath === null) {
    return new Response('Not Found', { status: 404 })
  }
  const data = await readFile(filePath)
  const mime = MIME_MAP[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
  return new Response(method === 'HEAD' ? null : data, {
    status: 200,
    headers: {
      ...STATIC_SECURITY_HEADERS,
      'content-type': mime,
      'cache-control': filePath.endsWith('index.html') ? 'no-cache' : 'public, max-age=3600',
    },
  })
}

type ProxyAttemptResult =
  | { kind: 'ok'; response: Response }
  | { kind: 'unauthorized'; response: Response }
  | { kind: 'connect_error'; response: Response }

function isRetryablePreRequestError(err: unknown, method: string): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ECONNREFUSED' || code === 'EHOSTUNREACH') return true
  if ((method === 'GET' || method === 'HEAD') && (code === 'ECONNRESET' || code === 'EPIPE')) {
    return true
  }
  return false
}

const DEFAULT_API_PROXY_TIMEOUT_MS = 30_000
const SLOW_UPSTREAM_API_PROXY_TIMEOUT_MS = 60_000

/** 判断是否为依赖外部网络/上游同步的慢接口（放宽桌面代理转发超时至 60s，避免代理先于后端 502）。 */
export function resolveBackendProxyTimeoutMs(pathname: string): number {
  if (
    pathname === '/api/releases/sync' ||
    pathname === '/api/agent-config/model-test' ||
    /^\/api\/agent-config\/skill-sources\/[^/]+\/sync$/.test(pathname)
  ) {
    return SLOW_UPSTREAM_API_PROXY_TIMEOUT_MS
  }
  return DEFAULT_API_PROXY_TIMEOUT_MS
}

async function sendProxyApiRequestOnce(
  method: string,
  url: URL,
  baseHeaders: Record<string, string>,
  bodyBuf: Buffer | undefined,
  target: DesktopBackendTarget,
  extraCookieHeader?: string,
): Promise<ProxyAttemptResult> {
  const cookieHeader =
    extraCookieHeader !== undefined && extraCookieHeader.length > 0
      ? `${target.cookieHeader}; ${extraCookieHeader}`
      : target.cookieHeader
  const forwardHeaders: Record<string, string> = {
    ...baseHeaders,
    host: `127.0.0.1:${target.port}`,
    origin: target.origin,
    cookie: cookieHeader,
  }

  let verifiedSocket: Awaited<ReturnType<typeof connectPinnedLoopbackTls>> | undefined
  if (target.backendProtocol === 'https:') {
    try {
      verifiedSocket = await connectPinnedLoopbackTls(target.port, target.serverPin ?? '')
      forwardHeaders['connection'] = 'close'
    } catch (error) {
      return {
        kind: 'connect_error',
        response: new Response(
          JSON.stringify({
            error: { code: 'BAD_GATEWAY', message: error instanceof Error ? error.message : String(error) },
          }),
          { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } },
        ),
      }
    }
  }

  return new Promise<ProxyAttemptResult>(resolveRes => {
    let settled = false
    const finish = (result: ProxyAttemptResult): void => {
      if (settled) return
      settled = true
      if (verifiedSocket !== undefined && !verifiedSocket.destroyed) verifiedSocket.destroy()
      resolveRes(result)
    }

    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: target.port,
        method,
        path: `${url.pathname}${url.search}`,
        ...(verifiedSocket !== undefined ? { createConnection: () => verifiedSocket } : {}),
        headers: forwardHeaders,
        timeout: resolveBackendProxyTimeoutMs(url.pathname),
      },
      res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const status = res.statusCode ?? 502
          const outHeaders = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (v === undefined) continue
            const lower = k.toLowerCase()
            // 严禁把服务端会话 Cookie 写回 Chromium Cookie Store，防止渲染层/磁盘留痕。
            if (lower === 'set-cookie' || lower === 'transfer-encoding' || lower === 'connection') {
              continue
            }
            outHeaders.set(k, Array.isArray(v) ? v.join(', ') : v)
          }
          const nullBody = status === 204 || status === 304 || method === 'HEAD'
          const response = new Response(nullBody ? null : Buffer.concat(chunks), {
            status,
            headers: outHeaders,
          })
          finish({ kind: status === 401 ? 'unauthorized' : 'ok', response })
        })
        res.on('error', err => {
          finish({
            kind: 'ok',
            response: new Response(
              JSON.stringify({ error: { code: 'BAD_GATEWAY', message: err.message } }),
              { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } },
            ),
          })
        })
      },
    )
    req.on('timeout', () => req.destroy(new Error('backend proxy request timed out')))
    req.on('error', err => {
      finish({
        kind: isRetryablePreRequestError(err, method) ? 'connect_error' : 'ok',
        response: new Response(
          JSON.stringify({ error: { code: 'BAD_GATEWAY', message: err.message } }),
          { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } },
        ),
      })
    })
    if (bodyBuf !== undefined) req.write(bodyBuf)
    req.end()
  })
}

function buildLocalBrokerRestartingResponse(): Response {
  return new Response(
    JSON.stringify({ error: { code: 'SERVICE_UNAVAILABLE', message: 'local broker is restarting' } }),
    { status: 503, headers: { 'content-type': 'application/json; charset=utf-8' } },
  )
}

async function proxyApiRequestToBackend(
  request: Request,
  url: URL,
  target: DesktopBackendTarget,
  refreshTarget?: (options?: { staleCookie?: string }) => Promise<DesktopBackendTarget | null>,
  extraCookieHeader?: string,
): Promise<Response> {
  const method = request.method.toUpperCase()
  const bodyBuf =
    method === 'GET' || method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer())

  const baseHeaders: Record<string, string> = {}
  for (const key of ['accept', 'content-type', 'x-requested-with', 'x-starhive-features']) {
    const val = request.headers.get(key)
    if (val !== null) baseHeaders[key] = val
  }
  if (bodyBuf !== undefined) {
    baseHeaders['content-length'] = String(bodyBuf.byteLength)
  }

  const first = await sendProxyApiRequestOnce(method, url, baseHeaders, bodyBuf, target, extraCookieHeader)
  if (first.kind === 'ok' || refreshTarget === undefined || target.mode !== 'attached') {
    return first.response
  }

  let refreshed: DesktopBackendTarget | null = null
  try {
    refreshed = await refreshTarget(
      first.kind === 'unauthorized' ? { staleCookie: target.cookieHeader } : undefined,
    )
  } catch {
    refreshed = null
  }
  if (refreshed === null) {
    // 模式 A 挂载本机 broker 正在重启时绝不透出 401 踢回登录页，返回 503 由前端平滑等待重连。
    if (first.kind === 'unauthorized') {
      return buildLocalBrokerRestartingResponse()
    }
    return first.response
  }

  const second = await sendProxyApiRequestOnce(method, url, baseHeaders, bodyBuf, refreshed, extraCookieHeader)
  if (second.kind !== 'unauthorized') {
    return second.response
  }

  // 二次重试仍返回 401 时，以 refreshed.cookieHeader 强制刷新一次（最多重试一次）；
  // 若仍失败或再次 401，一律返回 503，确保模式 A 永不向渲染层透出 401。
  let forcedRefreshed: DesktopBackendTarget | null = null
  try {
    forcedRefreshed = await refreshTarget({ staleCookie: refreshed.cookieHeader })
  } catch {
    forcedRefreshed = null
  }
  if (forcedRefreshed === null) {
    return buildLocalBrokerRestartingResponse()
  }
  const third = await sendProxyApiRequestOnce(method, url, baseHeaders, bodyBuf, forcedRefreshed, extraCookieHeader)
  if (third.kind === 'unauthorized') {
    return buildLocalBrokerRestartingResponse()
  }
  return third.response
}

export interface HeaderRewriteDetails {
  url: string
  webContentsId?: number
  requestHeaders: Record<string, string>
}

function findHeaderIgnoreCase(headers: Record<string, string>, targetLower: string): string | undefined {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === targetLower) return v
  }
  return undefined
}

/**
 * 为 Electron `session.webRequest.onBeforeSendHeaders` 构造严格边界的桌面免密头注入器：
 * - 仅放行 `ws://127.0.0.1:<wsPort>/ws/ui`；
 * - 强制同时校验 `details.webContentsId === mainWinId` 且原始请求头 `Origin === 'starhive-app://app'`，
 *   阻断跨源 `<iframe>`、DevTools 或子弹窗骗取凭据；
 * - 仅注入主进程内存 `wsCookieHeader` 与合法 `Origin`/`Host`。
 */
export function rewriteDesktopBackendHeaders(
  details: HeaderRewriteDetails,
  options: {
    getMainWebContentsId: () => number | null
    getTarget: () => DesktopBackendTarget | null
  },
): Record<string, string> {
  const mainId = options.getMainWebContentsId()
  const target = options.getTarget()
  if (mainId === null || target === null || details.webContentsId !== mainId) {
    return details.requestHeaders
  }
  const reqOrigin = findHeaderIgnoreCase(details.requestHeaders, 'origin')
  if (reqOrigin !== DESKTOP_APP_ORIGIN) {
    return details.requestHeaders
  }
  let parsed: URL
  try {
    parsed = new URL(details.url)
  } catch {
    return details.requestHeaders
  }
  if (
    (parsed.protocol !== 'ws:' && parsed.protocol !== 'http:') ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.port !== String(target.wsPort) ||
    parsed.pathname !== '/ws/ui'
  ) {
    return details.requestHeaders
  }

  const nextHeaders: Record<string, string> = {}
  for (const [k, v] of Object.entries(details.requestHeaders)) {
    const lower = k.toLowerCase()
    if (lower === 'cookie' || lower === 'origin' || lower === 'host') continue
    nextHeaders[k] = v
  }
  nextHeaders['Cookie'] = target.wsCookieHeader
  nextHeaders['Origin'] = `http://127.0.0.1:${target.wsPort}`
  nextHeaders['Host'] = `127.0.0.1:${target.wsPort}`
  return nextHeaders
}
