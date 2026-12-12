import { createHash } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Duplex } from 'node:stream'

import {
  FEATURE_QUERY,
  MAX_TEXT_FRAME_BYTES,
  PROTOCOL_VERSION,
  deviceLoginChallengeRequestSchema,
  deviceLoginChallengeResponseSchema,
  deviceLoginVerifyRequestSchema,
  gatewayInfoResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  loginTicketRequestSchema,
  logoutResponseSchema,
  parseFeatureHeader,
  parseUsageQueryParams,
  usageQueryResponseSchema,
  type AuthPrincipal,
  type ErrorCode,
} from '@starhive/protocol'
import { WebSocketServer } from 'ws'

import {
  ADMIN_COOKIE_NAME,
  DESKTOP_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
} from './auth/cookies.js'
import {
  WS_PER_MESSAGE_DEFLATE,
  WebHttpError,
  parsePayload,
  readJsonBody,
  rejectUpgrade,
  requireSameOrigin,
  safeParseRequestUrl,
  sameOrigin,
  sendJson,
  statusForCode,
} from './http/helpers.js'
import { MultiHostListener, type MultiHostListenResult } from './http/listen.js'
import { SlidingWindowRateLimiter, clientIpOf } from './http/rateLimit.js'
import { serveStaticAsset } from './http/static.js'
import { handleDesktopRoutes } from './routes/desktop.js'
import { handleDeviceRoutes } from './routes/devices.js'
import { handleTailnetRoutes } from './routes/tailnet.js'
import { handleZeroHubRoute } from './routes/workspace.js'
import type {
  ClientModeProvider,
  DesktopPairingController,
  OnTailnetPolicyPublished,
  PeerRouter,
  WebAuthProvider,
  WebLogger,
  WebTlsMaterial,
  WebTlsPublicInfo,
  WorkspaceRuntimeInfo,
  ZeroHubWebController,
} from './types.js'
import type { MeshUiHub } from './ui/hub.js'

export interface MeshWebServerDeps {
  webDir: string
  version: string
  startedAt: string
  auth: WebAuthProvider
  router: PeerRouter
  uiHub: MeshUiHub
  tls?: WebTlsMaterial
  getTlsInfo?: () => WebTlsPublicInfo | undefined
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
  getClientMode?: ClientModeProvider
  desktopPairing?: DesktopPairingController
  zeroHubControl?: ZeroHubWebController
  onTailnetPolicyPublished?: OnTailnetPolicyPublished
  logger: WebLogger
}

export interface MeshWebServer {
  listen(hosts: readonly string[], port: number): Promise<MultiHostListenResult>
  reloadTls(material: WebTlsMaterial): void
  disconnectDeviceSessions(deviceId: string, reason?: string): number
  close(): Promise<void>
}

interface AuthenticatedRequest {
  principal: AuthPrincipal
  sessionKey?: string
  resolvePrincipal: () => AuthPrincipal | undefined
  verifyAuth: () => boolean
}

function hashSessionKey(cookieValue: string): string {
  return createHash('sha256').update(cookieValue).digest('hex')
}

function authenticateRequest(
  req: IncomingMessage,
  auth: WebAuthProvider,
): AuthenticatedRequest | undefined {
  const desktopCookie = parseCookie(req.headers.cookie, DESKTOP_COOKIE_NAME)
  if (desktopCookie !== undefined && auth.verifyDesktopSecret !== undefined) {
    const desktopPrincipal = auth.verifyDesktopSecret(desktopCookie)
    if (desktopPrincipal !== undefined) {
      return {
        principal: desktopPrincipal,
        resolvePrincipal: () => auth.verifyDesktopSecret?.(desktopCookie),
        verifyAuth: () => auth.verifyDesktopSecret?.(desktopCookie) !== undefined,
      }
    }
  }
  const sessionCookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (sessionCookie === undefined) return undefined
  if (auth.verifySessionPrincipal !== undefined) {
    const principal = auth.verifySessionPrincipal(sessionCookie)
    if (principal === undefined) return undefined
    return {
      principal,
      sessionKey: hashSessionKey(sessionCookie),
      resolvePrincipal: () => auth.verifySessionPrincipal?.(sessionCookie),
      verifyAuth: () => auth.verifySessionPrincipal?.(sessionCookie) !== undefined,
    }
  }
  if (!auth.verifySession(sessionCookie)) return undefined
  const fallbackPrincipal: AuthPrincipal = {
    kind: 'local-admin',
    id: 'local-admin',
    role: 'admin',
    authMethod: 'token',
  }
  return {
    principal: fallbackPrincipal,
    sessionKey: hashSessionKey(sessionCookie),
    resolvePrincipal: () => (auth.verifySession(sessionCookie) ? fallbackPrincipal : undefined),
    verifyAuth: () => auth.verifySession(sessionCookie),
  }
}

function requireAuthenticatedPrincipal(req: IncomingMessage, auth: WebAuthProvider): AuthPrincipal {
  const matched = authenticateRequest(req, auth)
  if (matched === undefined) {
    throw new WebHttpError(401, 'UNAUTHORIZED', 'not authenticated')
  }
  return matched.principal
}

const ROLE_RANK = { untrusted: 0, trusted: 1, root: 2 } as const

function effectiveWorkspaceInfoForPrincipal(
  workspaceInfo: WorkspaceRuntimeInfo | undefined,
  principal: AuthPrincipal,
): WorkspaceRuntimeInfo | undefined {
  if (workspaceInfo === undefined) return undefined
  if (principal.role === 'admin') return workspaceInfo
  // 统一按主体角色与本节点角色取下界（同时覆盖 device 与 desktop 主体），
  // 防止低权限主体借由高权限节点 Web BFF 越权执行管理写操作。
  const effectiveRole =
    ROLE_RANK[principal.role] < ROLE_RANK[workspaceInfo.role] ? principal.role : workspaceInfo.role
  return {
    ...workspaceInfo,
    role: effectiveRole,
    canWrite: workspaceInfo.canWrite && effectiveRole !== 'untrusted',
  }
}

/**
 * 分布式节点本地 Web BFF 服务（可独立热启停）：
 * - 托管 Web SPA 静态产物（含预压缩 sidecar 与 LRU 缓存）；
 * - 设备级操作经 `PeerRouter` 直连（本机 0 跳、远端 mTLS 1 跳）；
 * - 工作区、AgentConfig 与直连更新路由由 `ZeroHubWebController` 本地承载。
 */
export function createMeshWebServer(deps: MeshWebServerDeps): MeshWebServer {
  const webDir = resolve(deps.webDir)
  const loginLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 })
  const ticketLoginLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 20 })
  const deviceLoginLimiter = new SlidingWindowRateLimiter({ windowMs: 60_000, maxRequests: 30 })
  const wssUi = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_TEXT_FRAME_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  })

  const listener = new MultiHostListener({
    tls: deps.tls,
    logger: deps.logger,
    onRequest: (req, res) => {
      void handleRequest(req, res).catch(error => {
        if (res.headersSent) {
          res.destroy()
          return
        }
        if (error instanceof WebHttpError) {
          if (error.status === 413) res.setHeader('connection', 'close')
          if (error.headers !== undefined) {
            for (const [k, v] of Object.entries(error.headers)) {
              res.setHeader(k, v)
            }
          }
          sendJson(req, res, error.status, { error: { code: error.code, message: error.message } })
          return
        }
        const errObj = error as { code?: ErrorCode; message?: string }
        const code = errObj?.code ?? 'INTERNAL'
        const message = errObj?.message ?? String(error)
        deps.logger.error(`mesh web request failed: ${message}`)
        sendJson(req, res, statusForCode(code), { error: { code, message } })
      })
    },
    onUpgrade: (req, socket, head) => handleUpgrade(req, socket, head),
  })

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = safeParseRequestUrl(req.url)
    if (url === undefined) {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (url.pathname !== '/ws/ui') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (!sameOrigin(req, listener.tls !== undefined)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const authResult = authenticateRequest(req, deps.auth)
    if (authResult === undefined) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    const wsInfo = effectiveWorkspaceInfoForPrincipal(deps.getWorkspaceInfo?.(), authResult.principal)
    if (wsInfo?.role === 'untrusted') {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const features = parseFeatureHeader(url.searchParams.get(FEATURE_QUERY))
    wssUi.handleUpgrade(req, socket, head, ws =>
      deps.uiHub.attach(ws, features, {
        principal: authResult.principal,
        ...(authResult.sessionKey !== undefined ? { sessionKey: authResult.sessionKey } : {}),
        resolvePrincipal: authResult.resolvePrincipal,
        verifyAuth: authResult.verifyAuth,
        getWorkspaceInfo: () => {
          const latestPrincipal = authResult.resolvePrincipal() ?? authResult.principal
          return effectiveWorkspaceInfoForPrincipal(deps.getWorkspaceInfo?.(), latestPrincipal)
        },
      }),
    )
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = safeParseRequestUrl(req.url)
    if (url === undefined) {
      throw new WebHttpError(400, 'BAD_REQUEST', 'malformed request target')
    }
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (pathname === '/ca.crt') {
      if (method !== 'GET' && method !== 'HEAD') {
        throw new WebHttpError(405, 'BAD_REQUEST', `method ${method} not allowed`)
      }
      const caPem = listener.tls?.caPem ?? ''
      if (caPem.trim() === '') throw new WebHttpError(404, 'NOT_FOUND', 'CA certificate unavailable')
      const body = Buffer.from(caPem, 'utf8')
      res.statusCode = 200
      res.setHeader('content-type', 'application/x-pem-file; charset=utf-8')
      res.setHeader('content-length', body.byteLength)
      res.setHeader('cache-control', 'no-store')
      res.end(method === 'HEAD' ? undefined : body)
      return
    }

    if (pathname.startsWith('/api/')) {
      const isNativeDeviceLogin =
        pathname === '/api/login/device/challenge' || pathname === '/api/login/device/verify'
      if (method !== 'GET' && method !== 'HEAD') {
        // 原生设备挑战-响应登录不依赖 Cookie 且需支持 Android/原生代理无 Origin 调用；
        // 若请求携带了 Origin 头仍强校验同源。
        if (!isNativeDeviceLogin || req.headers.origin !== undefined) {
          requireSameOrigin(req, listener.tls !== undefined)
        }
      }
      await handleApi(req, res, url, pathname, method)
      return
    }

    await serveStaticAsset(req, res, webDir, pathname)
  }

  function assertManagementWebAllowed(wsInfo: WorkspaceRuntimeInfo | undefined): void {
    if (wsInfo?.role === 'untrusted') {
      throw new WebHttpError(
        403,
        'UNAUTHORIZED',
        'UNTRUSTED_WEB_FORBIDDEN: Web UI 与管理端仅对 Root / Trusted 设备与角色开放',
      )
    }
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<void> {
    if (pathname === '/api/login') {
      assertManagementWebAllowed(deps.getWorkspaceInfo?.())
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const rate = loginLimiter.consume(clientIpOf(req))
      if (!rate.allowed) {
        throw new WebHttpError(429, 'UNAUTHORIZED', 'too many login requests', {
          'retry-after': String(rate.retryAfterSec),
        })
      }
      const body = parsePayload(loginRequestSchema, await readJsonBody(req, 4 * 1024))
      const session = await deps.auth.login(body.token)
      if (session === undefined) throw new WebHttpError(401, 'UNAUTHORIZED', 'invalid admin token')
      res.setHeader(
        'set-cookie',
        buildSessionCookie(
          session.cookieValue,
          Math.floor(deps.auth.sessionTtlMs / 1000),
          listener.tls !== undefined,
        ),
      )
      sendJson(req, res, 200, loginResponseSchema.parse({ expiresAt: session.expiresAt }))
      return
    }

    if (pathname === '/api/login/ticket') {
      assertManagementWebAllowed(deps.getWorkspaceInfo?.())
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const rate = ticketLoginLimiter.consume(clientIpOf(req))
      if (!rate.allowed) {
        throw new WebHttpError(429, 'UNAUTHORIZED', 'too many login ticket requests', {
          'retry-after': String(rate.retryAfterSec),
        })
      }
      const body = parsePayload(loginTicketRequestSchema, await readJsonBody(req, 4 * 1024))
      const session = deps.auth.loginWithTicket?.(body.ticket)
      if (session === undefined) {
        throw new WebHttpError(401, 'UNAUTHORIZED', 'invalid or expired login ticket')
      }
      res.setHeader(
        'set-cookie',
        buildSessionCookie(
          session.cookieValue,
          Math.floor(deps.auth.sessionTtlMs / 1000),
          listener.tls !== undefined,
        ),
      )
      sendJson(req, res, 200, loginResponseSchema.parse({ expiresAt: session.expiresAt }))
      return
    }

    if (pathname === '/api/login/device/challenge') {
      assertManagementWebAllowed(deps.getWorkspaceInfo?.())
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const rate = deviceLoginLimiter.consume(clientIpOf(req))
      if (!rate.allowed) {
        throw new WebHttpError(429, 'UNAUTHORIZED', 'too many device login requests', {
          'retry-after': String(rate.retryAfterSec),
        })
      }
      const body = parsePayload(deviceLoginChallengeRequestSchema, await readJsonBody(req, 16 * 1024))
      const challenge = deps.auth.issueDeviceLoginChallenge?.(body.deviceId)
      if (challenge === undefined) {
        throw new WebHttpError(401, 'UNAUTHORIZED', 'device challenge unavailable or unauthorized')
      }
      sendJson(req, res, 200, deviceLoginChallengeResponseSchema.parse(challenge))
      return
    }

    if (pathname === '/api/login/device/verify') {
      assertManagementWebAllowed(deps.getWorkspaceInfo?.())
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const rate = deviceLoginLimiter.consume(clientIpOf(req))
      if (!rate.allowed) {
        throw new WebHttpError(429, 'UNAUTHORIZED', 'too many device login requests', {
          'retry-after': String(rate.retryAfterSec),
        })
      }
      const body = parsePayload(deviceLoginVerifyRequestSchema, await readJsonBody(req, 16 * 1024))
      const session = deps.auth.verifyDeviceLoginChallenge?.(body)
      if (session === undefined) {
        throw new WebHttpError(401, 'UNAUTHORIZED', 'invalid device login signature or challenge')
      }
      const verifiedPrincipal = deps.auth.verifySessionPrincipal?.(session.cookieValue)
      if (verifiedPrincipal?.role === 'untrusted') {
        deps.auth.logout(session.cookieValue)
        throw new WebHttpError(
          403,
          'UNAUTHORIZED',
          'UNTRUSTED_WEB_FORBIDDEN: untrusted 设备禁止登录管理端 Web UI',
        )
      }
      res.setHeader(
        'set-cookie',
        buildSessionCookie(
          session.cookieValue,
          Math.floor(deps.auth.sessionTtlMs / 1000),
          listener.tls !== undefined,
        ),
      )
      sendJson(req, res, 200, loginResponseSchema.parse({ expiresAt: session.expiresAt }))
      return
    }

    if (pathname === '/api/logout') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
      if (cookie !== undefined) {
        deps.auth.logout(cookie)
        deps.uiHub.disconnectBySessionKey(hashSessionKey(cookie), 'logged_out')
      }
      res.setHeader('set-cookie', clearSessionCookie())
      sendJson(req, res, 200, logoutResponseSchema.parse({ ok: true }))
      return
    }

    const principal = requireAuthenticatedPrincipal(req, deps.auth)
    const effectiveWorkspaceInfo = effectiveWorkspaceInfoForPrincipal(
      deps.getWorkspaceInfo?.(),
      principal,
    )
    const isDesktopPairingRoute =
      deps.desktopPairing !== undefined &&
      principal.authMethod === 'desktop-ipc' &&
      (pathname === '/api/gateway' || pathname.startsWith('/api/desktop/'))
    if (!isDesktopPairingRoute) {
      assertManagementWebAllowed(effectiveWorkspaceInfo)
    }

    if (pathname === '/api/gateway') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const tlsInfo = deps.getTlsInfo?.()
      const clientMode = deps.getClientMode?.()
      const payload = gatewayInfoResponseSchema.parse({
        version: deps.version,
        protocol: PROTOCOL_VERSION,
        startedAt: deps.startedAt,
        ...(tlsInfo !== undefined ? { tls: tlsInfo } : {}),
        ...(effectiveWorkspaceInfo !== undefined ? { workspace: effectiveWorkspaceInfo } : {}),
        principal,
        ...(clientMode !== undefined ? { clientMode } : {}),
      })
      sendJson(req, res, 200, payload)
      return
    }

    if (deps.desktopPairing !== undefined) {
      const handled = await handleDesktopRoutes({
        req,
        res,
        pathname,
        method,
        principal,
        controller: deps.desktopPairing,
      })
      if (handled) return
    }

    if (
      await handleDeviceRoutes({
        req,
        res,
        url,
        pathname,
        method,
        principal,
        router: deps.router,
        uiHub: deps.uiHub,
        ...(effectiveWorkspaceInfo !== undefined ? { workspaceInfo: effectiveWorkspaceInfo } : {}),
        requireWorkspaceWrite: deps.getWorkspaceInfo !== undefined || deps.zeroHubControl !== undefined,
        ...(deps.zeroHubControl !== undefined ? { controller: deps.zeroHubControl } : {}),
      })
    ) {
      return
    }

    if (pathname === '/api/usage') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const parsed = parseUsageQueryParams(url.searchParams)
      if (!parsed.ok) throw new WebHttpError(400, 'BAD_REQUEST', parsed.message)
      if (deps.router.queryUsage !== undefined) {
        const usage = await deps.router.queryUsage(url.searchParams)
        sendJson(req, res, 200, usageQueryResponseSchema.parse(usage))
        return
      }
    }

    if (
      await handleTailnetRoutes({
        req,
        res,
        pathname,
        method,
        principal,
        router: deps.router,
        workspaceInfo: effectiveWorkspaceInfo,
        onTailnetPolicyPublished: deps.onTailnetPolicyPublished,
      })
    ) {
      return
    }

    if (deps.zeroHubControl !== undefined) {
      const handled = await handleZeroHubRoute({
        req,
        res,
        url,
        pathname,
        method,
        principal,
        controller: deps.zeroHubControl,
        router: deps.router,
        uiHub: deps.uiHub,
        workspaceInfo: effectiveWorkspaceInfo,
      })
      if (handled) return
    }

    throw new WebHttpError(404, 'NOT_FOUND', `unknown API route: ${method} ${pathname}`)
  }

  return {
    listen: (hosts, port) => listener.listen(hosts, port),
    reloadTls: material => listener.reloadTls(material),
    disconnectDeviceSessions: (deviceId, reason) => deps.uiHub.disconnectByDeviceId(deviceId, reason),
    async close(): Promise<void> {
      for (const client of [...wssUi.clients]) client.terminate()
      wssUi.close()
      await listener.close()
    },
  }
}
