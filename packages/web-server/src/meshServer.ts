import { randomUUID } from 'node:crypto'
import {
  createServer as createNodeHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { resolve } from 'node:path'
import type { Duplex } from 'node:stream'

import {
  FEATURE_HEADER,
  FEATURE_QUERY,
  MAX_TEXT_FRAME_BYTES,
  PROTOCOL_VERSION,
  createProjectResponseSchema,
  createSessionRequestSchema,
  createSessionResponseSchema,
  deleteProjectResponseSchema,
  deviceEngineLoginCancelResponseSchema,
  deviceEngineLoginPollResponseSchema,
  deviceEngineLoginStartRequestSchema,
  deviceEngineLoginStartResponseSchema,
  deviceEngineLoginSubmitRequestSchema,
  deviceEngineLoginSubmitResponseSchema,
  deviceEnginesProbeAuthResponseSchema,
  deviceListResponseSchema,
  ENGINE_NAMES,
  execRequestSchema,
  execResponseSchema,
  gatewayInfoResponseSchema,
  hasAgentConfigV3,
  hasEnginesV2,
  hasMeshV1,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  loginTicketRequestSchema,
  logoutResponseSchema,
  nodeWebConfigResponseSchema,
  nodeWebConfigSetBodySchema,
  parseFeatureHeader,
  parseUsageQueryParams,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  projectLegacyDeviceSummary,
  projectListResponseSchema,
  projectRequestSchema,
  projectSessionsWithoutSystemEngines,
  tailnetPolicyPublishRequestSchema,
  tailnetPolicyPublishResponseSchema,
  tailnetPolicyRollbackRequestSchema,
  tailnetPolicySimulateRequestSchema,
  tailnetPolicySimulateResponseSchema,
  tailnetPolicyStateResponseSchema,
  tailnetPolicyValidateRequestSchema,
  tailnetPolicyValidateResponseSchema,
  usageQueryResponseSchema,
  type DeviceSummary,
  type EngineName,
  type ErrorCode,
} from '@starhive/protocol'
import { WebSocketServer } from 'ws'

import { COMPRESS_MIN_BYTES, compressBufferSync, selectEncoding } from './compression.js'
import {
  ADMIN_COOKIE_NAME,
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
} from './localAuth.js'
import type { MeshUiHub } from './meshUiHub.js'
import { WebHttpError, serveStaticAsset } from './static.js'
import type {
  AuthorityBridge,
  OnTailnetPolicyPublished,
  PeerRouter,
  WebAuthProvider,
  WebLogger,
  WebTlsMaterial,
  WebTlsPublicInfo,
  WorkspaceRuntimeInfo,
  ZeroHubWebController,
} from './types.js'
import { handleZeroHubRoute } from './workspaceRoutes.js'

export interface MeshWebServerDeps {
  webDir: string
  version: string
  startedAt: string
  auth: WebAuthProvider
  router: PeerRouter
  uiHub: MeshUiHub
  authorityBridge?: AuthorityBridge
  tls?: WebTlsMaterial
  getTlsInfo?: () => WebTlsPublicInfo | undefined
  /** Zero-Hub Workspace 当前节点角色与写权限（非管理角色禁止写网络策略）。 */
  getWorkspaceInfo?: () => WorkspaceRuntimeInfo | undefined
  /** Zero-Hub 工作区本地权威控制器（Workspace 成员/角色、AgentConfig、直连 GitHub Release 更新）。 */
  zeroHubControl?: ZeroHubWebController
  /** 管理节点经 P2P 发布网络策略成功后同步回写 Workspace NS2。 */
  onTailnetPolicyPublished?: OnTailnetPolicyPublished
  logger: WebLogger
}

export interface MeshWebServer {
  listen(hosts: readonly string[], port: number): Promise<{ port: number; bound: string[] }>
  reloadTls(material: WebTlsMaterial): void
  close(): Promise<void>
}

const MAX_BODY_BYTES = 1024 * 1024
const NO_COMPRESS_PATHS = new Set(['/api/login', '/api/login/ticket'])
const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
} as const

function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'UNAUTHORIZED':
      return 401
    case 'NOT_FOUND':
      return 404
    case 'BAD_REQUEST':
    case 'PROTOCOL_UNSUPPORTED':
      return 400
    case 'CONFLICT':
    case 'BROKER_DISCONNECTED':
    case 'BROKER_UPDATING':
      return 409
    case 'TIMEOUT':
      return 504
    case 'SERVICE_UNAVAILABLE':
      return 503
    case 'UNSUPPORTED_BY_DEVICE':
      return 501
    default:
      return 500
  }
}

function sendJson(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): void {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const pathname = req.url?.split('?')[0] ?? ''
  const allowCompress = raw.byteLength >= COMPRESS_MIN_BYTES && !NO_COMPRESS_PATHS.has(pathname)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  const encoding = allowCompress ? selectEncoding(req.headers['accept-encoding']) : null
  if (encoding !== null) {
    const compressed = compressBufferSync(raw, encoding)
    if (compressed.byteLength < raw.byteLength) {
      res.setHeader('vary', 'Accept-Encoding')
      res.setHeader('content-encoding', encoding)
      res.setHeader('content-length', compressed.byteLength)
      res.end(req.method === 'HEAD' ? undefined : compressed)
      return
    }
  }
  res.setHeader('content-length', raw.byteLength)
  res.end(req.method === 'HEAD' ? undefined : raw)
}

function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin
  const host = req.headers.host
  if (!origin || !host) throw new WebHttpError(403, 'UNAUTHORIZED', 'origin and host headers are required')
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'invalid origin header')
  }
  if (parsed.host !== host) throw new WebHttpError(403, 'UNAUTHORIZED', 'origin does not match host')
}

function sameOrigin(req: IncomingMessage): boolean {
  try {
    requireSameOrigin(req)
    return true
  } catch {
    return false
  }
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(new WebHttpError(413, 'BAD_REQUEST', 'request body too large'))
        return
      }
      if (size === 0) {
        resolveBody(undefined)
        return
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        rejectBody(new WebHttpError(400, 'BAD_REQUEST', 'request body is not valid JSON'))
      }
    })
    req.on('error', rejectBody)
  })
}

function parsePayload<T>(
  schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: unknown } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) throw new WebHttpError(400, 'BAD_REQUEST', 'invalid request payload')
  return parsed.data
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

function requireSessionCookie(req: IncomingMessage, auth: WebAuthProvider): string {
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie === undefined || !auth.verifySession(cookie)) {
    throw new WebHttpError(401, 'UNAUTHORIZED', 'not authenticated')
  }
  return cookie
}

/** 查找集群中具备 `tailnet-admin` 能力的在线节点（优先本机 0 跳，其次任一在线 mTLS Peer）。 */
function findTailnetAdminPeer(router: PeerRouter): string | undefined {
  if (router.selfDeviceId !== undefined && router.hasCap(router.selfDeviceId, 'tailnet-admin')) {
    return router.selfDeviceId
  }
  for (const summary of router.listSummaries()) {
    if (
      summary.status === 'online' &&
      (router.hasCap(summary.deviceId, 'tailnet-admin') ||
        summary.caps?.includes('tailnet-admin') === true)
    ) {
      return summary.deviceId
    }
  }
  return undefined
}

/**
 * 分布式节点本地 Web BFF 服务（可独立热启停）：
 * - 托管 Web SPA 静态产物；
 * - 所有设备级操作（终端/文件/Git/Chat/Task/项目/用量）经 `PeerRouter` 直连（本机 0 跳、远端 mTLS 1 跳）；
 * - 全局控制面写操作（AgentConfig/入域/吊销/制品更新）经 `AuthorityBridge` 安全转发。
 */
export function createMeshWebServer(deps: MeshWebServerDeps): MeshWebServer {
  const webDir = resolve(deps.webDir)
  const wssUi = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_TEXT_FRAME_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  })
  const servers = new Map<string, HttpServer>()
  let currentTls = deps.tls

  const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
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
  }

  const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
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
      const caPem = currentTls?.caPem ?? ''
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
          currentTls !== undefined,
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
          currentTls !== undefined,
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

    const sessionCookie = requireSessionCookie(req, deps.auth)

    if (pathname === '/api/gateway') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const tlsInfo = deps.getTlsInfo?.()
      const workspaceInfo = deps.getWorkspaceInfo?.()
      const authorityInfo = await deps.authorityBridge?.getGatewayInfo?.(sessionCookie)
      const payload = gatewayInfoResponseSchema.parse(
        authorityInfo !== undefined
          ? {
              ...authorityInfo,
              ...(tlsInfo !== undefined ? { tls: tlsInfo } : {}),
              ...(workspaceInfo !== undefined ? { workspace: workspaceInfo } : {}),
            }
          : {
              version: deps.version,
              protocol: PROTOCOL_VERSION,
              startedAt: deps.startedAt,
              ...(tlsInfo !== undefined ? { tls: tlsInfo } : {}),
              ...(workspaceInfo !== undefined ? { workspace: workspaceInfo } : {}),
            },
      )
      sendJson(req, res, 200, payload)
      return
    }

    if (pathname === '/api/devices') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      await deps.authorityBridge?.syncDeviceUpdates?.(sessionCookie)
      const statusFilter = url.searchParams.get('status')
      let devices = deps.router.listSummaries()
      if (statusFilter === 'online' || statusFilter === 'offline') {
        devices = devices.filter(d => d.status === statusFilter)
      }
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      if (!restFeatures.includes('engines.v1')) {
        devices = devices.map(projectLegacyDeviceSummary) as unknown as DeviceSummary[]
      } else {
        if (!hasEnginesV2(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutSystemEngines)
        if (!hasAgentConfigV3(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutEngineAuth)
        if (!hasMeshV1(restFeatures)) devices = devices.map(projectDeviceSummaryWithoutMesh)
      }
      sendJson(req, res, 200, deviceListResponseSchema.parse({ devices }))
      return
    }

    if (pathname === '/api/projects') {
      if (method === 'GET') {
        const projects = await deps.router.listProjects()
        sendJson(req, res, 200, projectListResponseSchema.parse({ projects }))
        return
      }
      if (method === 'POST') {
        const body = parsePayload(projectRequestSchema, await readJsonBody(req))
        const project = await deps.router.addProject(body.deviceId, body.path)
        const all = await deps.router.listProjects()
        deps.uiHub.projectsChanged(all)
        sendJson(req, res, 200, createProjectResponseSchema.parse({ project }))
        return
      }
      if (method === 'DELETE') {
        const body = parsePayload(projectRequestSchema, await readJsonBody(req))
        await deps.router.deleteProject(body.deviceId, body.path)
        const all = await deps.router.listProjects()
        deps.uiHub.projectsChanged(all)
        sendJson(req, res, 200, deleteProjectResponseSchema.parse({ ok: true }))
        return
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    // 设备级直连操作：sessions / exec / web-config
    const sessionsMatch = /^\/api\/devices\/([^/]+)\/sessions$/.exec(pathname)
    if (sessionsMatch !== null) {
      const deviceId = decodeURIComponent(sessionsMatch[1] as string)
      if (method === 'GET') {
        const result = await deps.router.request(deviceId, 'session.list', {})
        const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
        const sessions = hasEnginesV2(restFeatures)
          ? result.sessions
          : projectSessionsWithoutSystemEngines(result.sessions)
        sendJson(req, res, 200, listSessionsResponseSchema.parse({ sessions }))
        return
      }
      if (method === 'POST') {
        const body = parsePayload(createSessionRequestSchema, await readJsonBody(req))
        const created = await deps.router.request(deviceId, 'session.create', body)
        sendJson(req, res, 200, createSessionResponseSchema.parse(created))
        return
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    const sessionKillMatch = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)
    if (sessionKillMatch !== null) {
      if (method !== 'DELETE') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(sessionKillMatch[1] as string)
      const name = decodeURIComponent(sessionKillMatch[2] as string)
      await deps.router.request(deviceId, 'session.kill', { name })
      sendJson(req, res, 200, killSessionResponseSchema.parse({ ok: true }))
      return
    }

    const execMatch = /^\/api\/devices\/([^/]+)\/exec$/.exec(pathname)
    if (execMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(execMatch[1] as string)
      const body = parsePayload(execRequestSchema, await readJsonBody(req))
      const execId = randomUUID()
      await deps.router.startExec(deviceId, execId, { execId, ...body })
      sendJson(req, res, 200, execResponseSchema.parse({ execId }))
      return
    }

    const execKillMatch = /^\/api\/devices\/([^/]+)\/exec\/([^/]+)\/kill$/.exec(pathname)
    if (execKillMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(execKillMatch[1] as string)
      const execId = decodeURIComponent(execKillMatch[2] as string)
      if (!deps.router.hasActiveExec(deviceId, execId)) {
        throw new WebHttpError(404, 'NOT_FOUND', `exec ${execId} not found`)
      }
      await deps.router.request(deviceId, 'exec.kill', { execId })
      sendJson(req, res, 200, killExecResponseSchema.parse({ ok: true }))
      return
    }

    const webConfigMatch = /^\/api\/devices\/([^/]+)\/web-config$/.exec(pathname)
    if (webConfigMatch !== null) {
      const deviceId = decodeURIComponent(webConfigMatch[1] as string)
      if (method === 'GET') {
        const resBody = await deps.router.request(deviceId, 'node.webConfig.get', {})
        sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
        return
      }
      if (method === 'PUT') {
        const body = parsePayload(nodeWebConfigSetBodySchema, await readJsonBody(req))
        const resBody = await deps.router.request(deviceId, 'node.webConfig.set', body)
        sendJson(req, res, 200, nodeWebConfigResponseSchema.parse(resBody))
        return
      }
      throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
    }

    const engineProbeAuthMatch = /^\/api\/devices\/([^/]+)\/engines\/probe-auth$/.exec(pathname)
    if (engineProbeAuthMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(engineProbeAuthMatch[1] as string)
      const probed = await deps.router.request(deviceId, 'engines.probeAuth', {})
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      let engines = hasEnginesV2(restFeatures)
        ? probed.engines
        : projectEngineStatusMapWithoutSystemEngines(probed.engines)
      if (!hasAgentConfigV3(restFeatures)) {
        engines = projectEngineStatusMapWithoutAuth(engines)
      }
      sendJson(req, res, 200, deviceEnginesProbeAuthResponseSchema.parse({ engines }))
      return
    }

    const engineLoginStartMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/login\/start$/.exec(
      pathname,
    )
    if (engineLoginStartMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(engineLoginStartMatch[1] as string)
      const engine = decodeURIComponent(engineLoginStartMatch[2] as string)
      if (!(ENGINE_NAMES as readonly string[]).includes(engine)) {
        throw new WebHttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
      }
      const body = parsePayload(deviceEngineLoginStartRequestSchema, (await readJsonBody(req)) ?? {})
      const resBody = await deps.router.request(deviceId, 'engines.loginStart', {
        engine: engine as EngineName,
        ...(body.method !== undefined ? { method: body.method } : {}),
      })
      sendJson(req, res, 200, deviceEngineLoginStartResponseSchema.parse(resBody))
      return
    }

    const engineLoginSubmitMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/submit$/.exec(
      pathname,
    )
    if (engineLoginSubmitMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(engineLoginSubmitMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginSubmitMatch[2] as string)
      const body = parsePayload(deviceEngineLoginSubmitRequestSchema, (await readJsonBody(req)) ?? {})
      const resBody = await deps.router.request(deviceId, 'engines.loginSubmit', {
        sessionId,
        input: body.input,
      })
      sendJson(req, res, 200, deviceEngineLoginSubmitResponseSchema.parse(resBody))
      return
    }

    const engineLoginCancelMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)\/cancel$/.exec(
      pathname,
    )
    if (engineLoginCancelMatch !== null) {
      if (method !== 'POST') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(engineLoginCancelMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginCancelMatch[2] as string)
      await deps.router.request(deviceId, 'engines.loginCancel', { sessionId })
      sendJson(req, res, 200, deviceEngineLoginCancelResponseSchema.parse({ ok: true }))
      return
    }

    const engineLoginPollMatch = /^\/api\/devices\/([^/]+)\/engines\/login\/([^/]+)$/.exec(pathname)
    if (engineLoginPollMatch !== null) {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const deviceId = decodeURIComponent(engineLoginPollMatch[1] as string)
      const sessionId = decodeURIComponent(engineLoginPollMatch[2] as string)
      const polled = await deps.router.request(deviceId, 'engines.loginPoll', { sessionId })
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      let engines = polled.engines
      if (engines !== undefined) {
        if (!hasEnginesV2(restFeatures)) {
          engines = projectEngineStatusMapWithoutSystemEngines(engines)
        }
        if (!hasAgentConfigV3(restFeatures)) {
          engines = projectEngineStatusMapWithoutAuth(engines)
        }
      }
      sendJson(
        req,
        res,
        200,
        deviceEngineLoginPollResponseSchema.parse({
          session: polled.session,
          ...(engines !== undefined ? { engines } : {}),
        }),
      )
      return
    }

    if (pathname === '/api/usage') {
      if (method !== 'GET') throw new WebHttpError(405, 'BAD_REQUEST', 'method not allowed')
      const parsed = parseUsageQueryParams(url.searchParams)
      if (!parsed.ok) throw new WebHttpError(400, 'BAD_REQUEST', parsed.message)
      // 控制面在线且持有管理会话时优先查 Authority（含离线设备与完整历史账本）；
      // 控制面离线或经本机一次性票据登录时，优雅降级走本地 + mTLS 联邦聚合。
      const fromAuthority = await deps.authorityBridge?.getUsage?.(url.search, sessionCookie)
      if (fromAuthority !== undefined) {
        sendJson(req, res, 200, usageQueryResponseSchema.parse(fromAuthority))
        return
      }
      if (deps.router.queryUsage !== undefined) {
        const usage = await deps.router.queryUsage(url.searchParams)
        sendJson(req, res, 200, usageQueryResponseSchema.parse(usage))
        return
      }
    }

    if (pathname.startsWith('/api/tailnet/policy')) {
      const providerId = findTailnetAdminPeer(deps.router)
      if (providerId !== undefined) {
        const wsInfo = deps.getWorkspaceInfo?.()
        if (pathname === '/api/tailnet/policy' && method === 'GET') {
          const state = await deps.router.request(providerId, 'tailnet.policy.get', {})
          sendJson(req, res, 200, tailnetPolicyStateResponseSchema.parse(state))
          return
        }
        if (pathname === '/api/tailnet/policy/validate' && method === 'POST') {
          const body = parsePayload(tailnetPolicyValidateRequestSchema, await readJsonBody(req))
          const validated = await deps.router.request(providerId, 'tailnet.policy.validate', body)
          sendJson(req, res, 200, tailnetPolicyValidateResponseSchema.parse(validated))
          return
        }
        if (
          (pathname === '/api/tailnet/policy/publish' && method === 'POST') ||
          (pathname === '/api/tailnet/policy' && method === 'PUT')
        ) {
          if (wsInfo !== undefined && !wsInfo.canWrite) {
            throw new WebHttpError(
              403,
              'UNAUTHORIZED',
              '当前节点为非管理角色（untrusted），无权修改域内网络策略；请在 Root / Trusted 管理节点执行',
            )
          }
          const body = parsePayload(tailnetPolicyPublishRequestSchema, await readJsonBody(req))
          const published = await deps.router.request(providerId, 'tailnet.policy.publish', body)
          const parsed = tailnetPolicyPublishResponseSchema.parse(published)
          await deps.onTailnetPolicyPublished?.(parsed)
          sendJson(req, res, 200, parsed)
          return
        }
        if (pathname === '/api/tailnet/policy/rollback' && method === 'POST') {
          if (wsInfo !== undefined && !wsInfo.canWrite) {
            throw new WebHttpError(
              403,
              'UNAUTHORIZED',
              '当前节点为非管理角色（untrusted），无权回滚域内网络策略；请在 Root / Trusted 管理节点执行',
            )
          }
          const body = parsePayload(tailnetPolicyRollbackRequestSchema, await readJsonBody(req))
          const rolled = await deps.router.request(providerId, 'tailnet.policy.rollback', body)
          const parsed = tailnetPolicyPublishResponseSchema.parse(rolled)
          await deps.onTailnetPolicyPublished?.(parsed)
          sendJson(req, res, 200, parsed)
          return
        }
        if (pathname === '/api/tailnet/policy/simulate' && method === 'POST') {
          const body = parsePayload(tailnetPolicySimulateRequestSchema, await readJsonBody(req))
          const sim = await deps.router.request(providerId, 'tailnet.policy.simulate', body)
          sendJson(req, res, 200, tailnetPolicySimulateResponseSchema.parse(sim))
          return
        }
        throw new WebHttpError(405, 'BAD_REQUEST', `method ${method} not allowed`)
      }
    }

    if (deps.zeroHubControl !== undefined) {
      const handled = await handleZeroHubRoute({
        req,
        res,
        url,
        pathname,
        method,
        controller: deps.zeroHubControl,
        workspaceInfo: deps.getWorkspaceInfo?.(),
        hasAuthorityBridge: deps.authorityBridge !== undefined,
        readJsonBody,
        sendJson,
      })
      if (handled) return
    }

    // 全局控制面管理路由：经 AuthorityBridge 转发给 Authority（控制面离线时返回 503 优雅降级）。
    if (deps.authorityBridge !== undefined) {
      const handled = await deps.authorityBridge.proxyRequest(req, res, url, sessionCookie)
      if (handled) return
    }

    throw new WebHttpError(404, 'NOT_FOUND', `unknown API route: ${method} ${pathname}`)
  }

  return {
    async listen(hosts: readonly string[], port: number): Promise<{ port: number; bound: string[] }> {
      const unique = [...new Set(hosts.filter(h => h.trim().length > 0))]
      if (unique.length === 0) throw new Error('at least one listen host is required')
      const bound: string[] = []
      let actualPort = port
      let firstError: unknown
      for (const host of unique) {
        try {
          const assigned = await new Promise<number>((resolveListen, rejectListen) => {
            const server: HttpServer =
              currentTls !== undefined
                ? createHttpsServer(
                    {
                      key: currentTls.keyPem,
                      cert: currentTls.certPem,
                      minVersion: 'TLSv1.2',
                      honorCipherOrder: true,
                    },
                    requestListener,
                  )
                : createNodeHttpServer(requestListener)
            server.keepAliveTimeout = 65_000
            server.headersTimeout = 66_000
            server.on('upgrade', upgradeListener)
            const onError = (err: Error): void => {
              server.off('listening', onListening)
              try {
                server.close()
              } catch {
                // ignore
              }
              rejectListen(err)
            }
            const onListening = (): void => {
              server.off('error', onError)
              const addr = server.address()
              if (addr === null || typeof addr === 'string') {
                server.close()
                rejectListen(new Error('web server did not bind TCP address'))
                return
              }
              servers.set(host, server)
              resolveListen(addr.port)
            }
            server.once('error', onError)
            server.once('listening', onListening)
            server.listen(actualPort, host)
          })
          if (actualPort === 0) actualPort = assigned
          bound.push(host)
        } catch (error) {
          firstError ??= error
          deps.logger.warn(`mesh web failed to bind ${host}:${actualPort}: ${String(error)}`)
        }
      }
      if (bound.length === 0) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError))
      }
      return { port: actualPort, bound }
    },
    reloadTls(material: WebTlsMaterial): void {
      currentTls = material
      for (const server of servers.values()) {
        ;(server as HttpsServer).setSecureContext?.({
          key: material.keyPem,
          cert: material.certPem,
          minVersion: 'TLSv1.2',
        })
      }
    },
    async close(): Promise<void> {
      for (const client of [...wssUi.clients]) client.terminate()
      wssUi.close()
      const all = [...servers.values()]
      servers.clear()
      await Promise.all(
        all.map(
          server =>
            new Promise<void>(resolveClose => {
              server.close(() => resolveClose())
              server.closeAllConnections()
            }),
        ),
      )
    },
  }
}
