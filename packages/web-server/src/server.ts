import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import type { Duplex } from 'node:stream'

import {
  FEATURE_QUERY,
  MAX_TEXT_FRAME_BYTES,
  PROTOCOL_VERSION,
  gatewayInfoResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  loginTicketRequestSchema,
  logoutResponseSchema,
  parseFeatureHeader,
  parseUsageQueryParams,
  usageQueryResponseSchema,
  type ErrorCode,
} from '@starhive/protocol'
import { WebSocketServer } from 'ws'

import {
  ADMIN_COOKIE_NAME,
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
  sameOrigin,
  sendJson,
  statusForCode,
} from './http/helpers.js'
import { MultiHostListener, type MultiHostListenResult } from './http/listen.js'
import { serveStaticAsset } from './http/static.js'
import { handleDeviceRoutes } from './routes/devices.js'
import { handleTailnetRoutes } from './routes/tailnet.js'
import { handleZeroHubRoute } from './routes/workspace.js'
import type {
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
  zeroHubControl?: ZeroHubWebController
  onTailnetPolicyPublished?: OnTailnetPolicyPublished
  logger: WebLogger
}

export interface MeshWebServer {
  listen(hosts: readonly string[], port: number): Promise<MultiHostListenResult>
  reloadTls(material: WebTlsMaterial): void
  close(): Promise<void>
}

function requireSessionCookie(req: IncomingMessage, auth: WebAuthProvider): string {
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie === undefined || !auth.verifySession(cookie)) {
    throw new WebHttpError(401, 'UNAUTHORIZED', 'not authenticated')
  }
  return cookie
}

/**
 * 分布式节点本地 Web BFF 服务（可独立热启停）：
 * - 托管 Web SPA 静态产物（含预压缩 sidecar 与 LRU 缓存）；
 * - 设备级操作经 `PeerRouter` 直连（本机 0 跳、远端 mTLS 1 跳）；
 * - 工作区、AgentConfig 与直连更新路由由 `ZeroHubWebController` 本地承载。
 */
export function createMeshWebServer(deps: MeshWebServerDeps): MeshWebServer {
  const webDir = resolve(deps.webDir)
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
    const url = new URL(req.url ?? '/', 'http://localhost')
    if (url.pathname !== '/ws/ui') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    if (!sameOrigin(req)) {
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
    if (cookie === undefined || !deps.auth.verifySession(cookie)) {
      rejectUpgrade(socket, 401, 'Unauthorized')
      return
    }
    const features = parseFeatureHeader(url.searchParams.get(FEATURE_QUERY))
    wssUi.handleUpgrade(req, socket, head, ws => deps.uiHub.attach(ws, features))
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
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
      if (method !== 'GET' && method !== 'HEAD') requireSameOrigin(req)
      await handleApi(req, res, url, pathname, method)
      return
    }

    await serveStaticAsset(req, res, webDir, pathname)
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<void> {
    if (pathname === '/api/login') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const body = parsePayload(loginRequestSchema, await readJsonBody(req))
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
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const body = parsePayload(loginTicketRequestSchema, await readJsonBody(req))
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

    if (pathname === '/api/logout') {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
      if (cookie !== undefined) deps.auth.logout(cookie)
      res.setHeader('set-cookie', clearSessionCookie())
      sendJson(req, res, 200, logoutResponseSchema.parse({ ok: true }))
      return
    }

    requireSessionCookie(req, deps.auth)

    if (pathname === '/api/gateway') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const tlsInfo = deps.getTlsInfo?.()
      const workspaceInfo = deps.getWorkspaceInfo?.()
      const payload = gatewayInfoResponseSchema.parse({
        version: deps.version,
        protocol: PROTOCOL_VERSION,
        startedAt: deps.startedAt,
        ...(tlsInfo !== undefined ? { tls: tlsInfo } : {}),
        ...(workspaceInfo !== undefined ? { workspace: workspaceInfo } : {}),
      })
      sendJson(req, res, 200, payload)
      return
    }

    if (
      await handleDeviceRoutes({
        req,
        res,
        url,
        pathname,
        method,
        router: deps.router,
        uiHub: deps.uiHub,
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
        router: deps.router,
        workspaceInfo: deps.getWorkspaceInfo?.(),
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
        controller: deps.zeroHubControl,
        router: deps.router,
        uiHub: deps.uiHub,
        workspaceInfo: deps.getWorkspaceInfo?.(),
      })
      if (handled) return
    }

    throw new WebHttpError(404, 'NOT_FOUND', `unknown API route: ${method} ${pathname}`)
  }

  return {
    listen: (hosts, port) => listener.listen(hosts, port),
    reloadTls: material => listener.reloadTls(material),
    async close(): Promise<void> {
      for (const client of [...wssUi.clients]) client.terminate()
      wssUi.close()
      await listener.close()
    },
  }
}
