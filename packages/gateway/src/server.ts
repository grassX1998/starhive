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
  createJoinTokenRequestSchema,
  createJoinTokenResponseSchema,
  enrollRequestSchema,
  enrollResponseSchema,
  FEATURE_HEADER,
  FEATURE_QUERY,
  formatFeatureHeader,
  gatewayInfoResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  logoutResponseSchema,
  MAX_TEXT_FRAME_BYTES,
  parseFeatureHeader,
  PROTOCOL_VERSION,
} from '@starhive/protocol'
import { WebSocketServer } from 'ws'

import {
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
  parseDeviceAuthorization,
  sha256Hex,
  ADMIN_COOKIE_NAME,
  type Auth,
} from './auth.js'
import type { AgentConfigService } from './agentConfigService.js'
import type { AuthorityService } from './authority.js'
import type { BrokerHub } from './brokerHub.js'
import type { ConfigManager, TailnetConfig } from './config.js'
import type { EngineAutoUpdater } from './engineAutoUpdater.js'
import type { EngineService } from './engineService.js'
import {
  HttpError,
  assertDto,
  decodeParam,
  ensureMethod,
  negotiateBrokerFeatures,
  parsePayload,
  readJsonBody,
  requireAdmin,
  requireSameOrigin,
  sameOrigin,
  sendError,
  sendJson,
  sendPem,
  statusForCode,
} from './http/helpers.js'
import { handleAgentConfigRoutes } from './http/routes/agentConfig.js'
import { handleDeviceRoutes } from './http/routes/devices.js'
import { handleMeshRoutes } from './http/routes/mesh.js'
import { handleReleasesAndConfigRoutes } from './http/routes/releases.js'
import { handleTailnetRoutes } from './http/routes/tailnet.js'
import { handleUsageRoutes } from './http/routes/usage.js'
import { serveStatic } from './http/static.js'
import {
  buildInstallScript,
  installCommand,
  isSafeJoinToken,
  INSTALL_ARTIFACT_KINDS,
  INSTALL_SCRIPT_PLATFORMS,
  type InstallArtifactPin,
} from './install-script.js'
import {
  ReleasesError,
  hostArtifactPlatform,
  type HubArtifactKind,
  type ReleasesHub,
} from './releases.js'
import type { AutoUpdateOrchestrator } from './releases/autoUpdater.js'
import type { GitHubReleaseSyncService } from './releases/githubSync.js'
import type { NetService } from './net.js'
import type { Store } from './store.js'
import type { TailnetPolicyService } from './tailnetPolicy.js'
import type { TlsInfo, TlsMaterial } from './tls.js'
import type { UiHub } from './uiHub.js'
import type { UsageService } from './usageService.js'
import { asProtocolError, type Clock, type Logger } from './types.js'

export interface HttpServerDeps {
  webDir: string
  store: Store
  auth: Auth
  config: ConfigManager
  brokerHub: BrokerHub
  uiHub: UiHub
  releases: ReleasesHub
  githubSync?: GitHubReleaseSyncService
  autoUpdater?: AutoUpdateOrchestrator
  agentConfig: AgentConfigService
  engines: EngineService
  engineAutoUpdater?: EngineAutoUpdater
  usage?: UsageService
  authority?: AuthorityService
  isMaintenance: () => boolean
  /** 当前运行版本（launcher current 版本 / 构建注入 / 包版本）。 */
  getGatewayVersion: () => string
  /** gateway 进程启动时间（ISO 8601）。 */
  startedAt: string
  /** 启用 TLS 时的当前证书材料；同端口承载 HTTPS + WSS。 */
  tls?: TlsMaterial
  /** 当前 TLS 信息公开值（随 SIGHUP/续签变化）。 */
  getTlsInfo: () => TlsInfo | undefined
  /** 当前对外地址（CLI 优先，其次 state/config.json 的 publicUrl）。 */
  getPublicUrl: () => string | undefined
  /** 当前 tailnet 配置；未配置时返回 undefined。 */
  getTailnet: () => TailnetConfig | undefined
  /** 配置 tailnet 时的接入编排。 */
  net?: NetService
  /** 域内 Tailnet 网络策略与接口管理服务。 */
  tailnetPolicy?: TailnetPolicyService
  /** 当前 trust.json 中的发布公钥（安装脚本内嵌）。 */
  releasePublicKeys: () => string[]
  /** 安装脚本使用的 tmux socket。 */
  tmuxSocket: string
  /** 多地址监听失败（EADDRNOTAVAIL）时的后台重试基数，默认 1000ms；测试可注入短值。 */
  listenRetryBaseMs?: number
  logger: Logger
  clock: Clock
}

export interface ListenResult {
  /** 实际监听端口（port=0 时取第一个成功地址分配的端口）。 */
  port: number
  /** 已成功监听的地址。 */
  bound: string[]
  /** 暂不可用、正在后台重试的地址。 */
  pending: string[]
}

export interface GatewayHttpServer {
  server: HttpServer
  listen(hosts: readonly string[], port: number): Promise<ListenResult>
  /** SIGHUP / 自动续签后热加载证书（新连接生效，旧连接不断）。 */
  reloadTls(material: TlsMaterial): void
  close(): Promise<void>
}

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

function isAddressUnavailable(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'EADDRNOTAVAIL'
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatAddress(host: string, port: number): string {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`
}

/**
 * WebSocket 帧级压缩选项：
 * - >= 1 KiB 才压缩（小帧如按键回显/心跳直接原样发，零延迟）；
 * - 关闭滑窗上下文接管 + 12-bit 窗口：内存占用低且单帧 JSON 仍可达 70–90% 压缩率。
 */
const WS_PER_MESSAGE_DEFLATE = {
  zlibDeflateOptions: { chunkSize: 1024, memLevel: 7, level: 3 },
  zlibInflateOptions: { chunkSize: 10 * 1024 },
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  serverMaxWindowBits: 12,
  concurrencyLimit: 10,
  threshold: 1024,
} as const

/** gateway 的 HTTP + WebSocket 入口。静态资源与 SPA fallback 同进程。 */
export function createHttpServer(deps: HttpServerDeps): GatewayHttpServer {
  const webDir = resolve(deps.webDir)
  const wssUi = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_TEXT_FRAME_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  })
  const wssBroker = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_TEXT_FRAME_BYTES,
    perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
  })

  // B1：broker 在升级请求里带 x-starhive-features，101 响应头回双方交集。
  // 旧 broker 忽略未知响应头；旧 gateway 不回该头，新 broker 退化为旧行为。
  wssBroker.on('headers', (headers, request) => {
    const negotiated = negotiateBrokerFeatures(request)
    if (negotiated.length > 0) {
      headers.push(`${FEATURE_HEADER}: ${formatFeatureHeader(negotiated)}`)
    }
  })

  const requestListener = (req: IncomingMessage, res: ServerResponse): void => {
    void handleRequest(req, res).catch(error => {
      if (res.headersSent) {
        res.destroy()
        return
      }
      if (error instanceof HttpError) {
        sendError(res, error.status, error.code, error.message)
        return
      }
      const protocolError = asProtocolError(error)
      deps.logger.error(`request failed: ${protocolError.message}`)
      sendError(res, statusForCode(protocolError.code), protocolError.code, protocolError.message)
    })
  }

  // 同一端口承载 HTTPS + WSS；没有 state/tls 时才回落到明文 HTTP（仅 loopback）。
  const upgradeListener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname

    if (pathname === '/ws/ui') {
      if (!sameOrigin(req)) {
        rejectUpgrade(socket, 403, 'Forbidden')
        return
      }
      const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
      if (cookie === undefined || !deps.auth.verifySession(cookie)) {
        rejectUpgrade(socket, 401, 'Unauthorized')
        return
      }
      // B2：Web 用查询参数 opt-in；未协商的旧窗口保持旧形状投影。
      const features = parseFeatureHeader(url.searchParams.get(FEATURE_QUERY))
      wssUi.handleUpgrade(req, socket, head, ws => deps.uiHub.attach(ws, features))
      return
    }

    if (pathname === '/ws/broker') {
      const credentials = parseDeviceAuthorization(req.headers.authorization)
      const device =
        credentials === undefined
          ? undefined
          : deps.auth.verifyDevice(credentials.deviceId, credentials.secret)
      if (device === undefined) {
        rejectUpgrade(socket, 401, 'Unauthorized')
        return
      }
      // 协商结果绑定该连接（connGen）；未带头的旧 broker 得到空集合。
      const features = negotiateBrokerFeatures(req)
      wssBroker.handleUpgrade(req, socket, head, ws => deps.brokerHub.attach(ws, device.id, features))
      return
    }

    rejectUpgrade(socket, 404, 'Not Found')
  }

  const createServerInstance = (): { server: HttpServer; https: HttpsServer | undefined } => {
    const https =
      deps.tls === undefined
        ? undefined
        : createHttpsServer(
            {
              key: deps.tls.keyPem,
              cert: deps.tls.certPem,
              minVersion: 'TLSv1.2',
              honorCipherOrder: true,
            },
            requestListener,
          )
    const server: HttpServer = https ?? createNodeHttpServer(requestListener)
    server.keepAliveTimeout = 65_000
    server.headersTimeout = 66_000
    server.on('upgrade', upgradeListener)
    return { server, https }
  }

  const servers = new Map<string, HttpServer>()
  let primary: HttpServer | undefined
  const retryTimers = new Map<string, NodeJS.Timeout>()
  const retryAttempts = new Map<string, number>()
  let closing = false
  const retryBaseMs = Math.max(10, deps.listenRetryBaseMs ?? 1000)

  const reloadTls = (material: TlsMaterial): void => {
    for (const server of servers.values()) {
      ;(server as HttpsServer).setSecureContext?.({
        key: material.keyPem,
        cert: material.certPem,
        minVersion: 'TLSv1.2',
      })
    }
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname
    const method = req.method ?? 'GET'

    if (pathname === '/ca.crt') {
      ensureMethod(method, ['GET', 'HEAD'])
      const tlsInfo = deps.getTlsInfo()
      if (tlsInfo === undefined) {
        throw new HttpError(404, 'NOT_FOUND', 'TLS is not enabled')
      }
      sendPem(req, res, tlsInfo.caPem)
      return
    }

    const installScriptMatch = /^\/i\/([^/]+)$/.exec(pathname)
    if (installScriptMatch !== null) {
      ensureMethod(method, ['GET'])
      const notFound = (): never => {
        throw new HttpError(404, 'NOT_FOUND', 'install link is invalid or expired')
      }
      const tlsInfo = deps.getTlsInfo()
      const publicUrl = deps.getPublicUrl()
      if (tlsInfo === undefined || publicUrl === undefined) notFound()
      const token = decodeParam(installScriptMatch[1] as string)
      if (!isSafeJoinToken(token) || !deps.auth.isJoinTokenUsable(token)) notFound()
      const publicKeys = deps.releasePublicKeys()
      if (publicKeys.length === 0) notFound()
      // hub 代验数据：脚本按设备平台选择；生成时现场重验原始签名 manifest。
      const pins: InstallArtifactPin[] = []
      for (const platform of INSTALL_SCRIPT_PLATFORMS) {
        for (const kind of INSTALL_ARTIFACT_KINDS) {
          const pin = deps.releases.installPin(kind, platform)
          if (pin !== undefined) {
            pins.push({ platform, kind, version: pin.version, sha256: pin.sha256 })
          }
        }
      }
      let script = ''
      try {
        script = buildInstallScript({
          gatewayUrl: publicUrl as string,
          token,
          caPem: (tlsInfo as TlsInfo).caPem,
          releasePublicKeys: publicKeys,
          tmuxSocket: deps.tmuxSocket,
          pins,
        })
      } catch {
        notFound()
      }
      res.statusCode = 200
      res.setHeader('content-type', 'text/x-shellscript; charset=utf-8')
      res.setHeader('content-length', Buffer.byteLength(script))
      res.setHeader('cache-control', 'no-store')
      res.end(script)
      return
    }

    if (pathname.startsWith('/api/')) {
      // 浏览器写操作校验 Origin/Host；设备侧 enroll 与证书签发/续签没有浏览器 Origin。
      if (
        method !== 'GET' &&
        method !== 'HEAD' &&
        pathname !== '/api/enroll' &&
        pathname !== '/api/certs/bootstrap' &&
        pathname !== '/api/certs/renew'
      ) {
        requireSameOrigin(req)
      }
      // gateway 自升级维护态：停止一切写类 API（进程即将切链退出）。
      if (deps.isMaintenance() && method !== 'GET' && method !== 'HEAD') {
        throw new HttpError(503, 'SERVICE_UNAVAILABLE', 'gateway is updating; retry shortly')
      }
      await handleApi(req, res, url, pathname, method)
      return
    }

    await serveStatic(req, res, webDir, pathname)
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    pathname: string,
    method: string,
  ): Promise<void> {
    if (pathname === '/api/login') {
      ensureMethod(method, ['POST'])
      const body = parsePayload(loginRequestSchema, await readJsonBody(req))
      const session = deps.auth.login(body.token)
      if (session === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'invalid admin token')
      }
      res.setHeader(
        'set-cookie',
        buildSessionCookie(
          session.cookieValue,
          Math.floor(deps.auth.adminSessionTtlMs / 1000),
          deps.tls !== undefined,
        ),
      )
      const payload = { expiresAt: session.expiresAt }
      assertDto(loginResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/logout') {
      ensureMethod(method, ['POST'])
      const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
      if (cookie !== undefined) deps.auth.logout(cookie)
      res.setHeader('set-cookie', clearSessionCookie())
      const payload = { ok: true as const }
      assertDto(logoutResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/gateway') {
      ensureMethod(method, ['GET'])
      requireAdmin(req, deps.auth)
      const version = deps.getGatewayVersion()
      const updateAvailable = deps.releases.getUpdateAvailable(
        'gateway',
        version,
        hostArtifactPlatform(),
      )
      const tlsInfo = deps.getTlsInfo()
      const publicUrl = deps.getPublicUrl()
      const tailnet = deps.getTailnet()
      const payload = {
        version,
        protocol: PROTOCOL_VERSION,
        startedAt: deps.startedAt,
        ...(updateAvailable !== undefined ? { updateAvailable } : {}),
        ...(tlsInfo !== undefined
          ? {
              tls: {
                caFingerprint: tlsInfo.caFingerprint,
                serverPin: tlsInfo.serverPin,
                caUrl: publicUrl === undefined ? '/ca.crt' : `${publicUrl}/ca.crt`,
              },
            }
          : {}),
        ...(tailnet !== undefined && deps.net !== undefined
          ? {
              tailnet: {
                entries: tailnet.entries.map(entry => ({
                  name: entry.name,
                  label: entry.label,
                })),
              },
            }
          : {}),
      }
      assertDto(gatewayInfoResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/join-tokens') {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const raw = await readJsonBody(req)
      const body = parsePayload(createJoinTokenRequestSchema, raw ?? {})
      const tlsInfo = deps.getTlsInfo()
      const publicUrl = deps.getPublicUrl()
      const net = deps.net
      const tailnet = deps.getTailnet()

      if (net !== undefined && tailnet !== undefined) {
        if (body.netOnly === true) {
          // 只入网：签 admin 标签 key，不签 starhive join token。
          const issued = await net.issueNetOnly(body.entry)
          const payload = {
            expiresAt: issued.expiresAt,
            netCommand: issued.netCommand,
            accessCode: issued.accessCode,
          }
          assertDto(createJoinTokenResponseSchema, payload)
          sendJson(res, 200, payload)
          return
        }
        const token = deps.auth.createJoinToken(body.ttlMs)
        const issued = await net.issueForJoinToken({
          joinToken: token.token,
          joinTokenHash: sha256Hex(token.token),
          expiresAt: token.expiresAt,
          ...(body.entry !== undefined ? { entry: body.entry } : {}),
        })
        const payload = {
          ...token,
          ...(tlsInfo !== undefined && publicUrl !== undefined
            ? {
                installCommand: installCommand({
                  publicUrl,
                  serverPin: tlsInfo.serverPin,
                  token: token.token,
                }),
              }
            : {}),
          netCommand: issued.netCommand,
          accessCode: issued.accessCode,
        }
        assertDto(createJoinTokenResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }

      const token = deps.auth.createJoinToken(body.ttlMs)
      const payload =
        tlsInfo !== undefined && publicUrl !== undefined
          ? {
              ...token,
              installCommand: installCommand({
                publicUrl,
                serverPin: tlsInfo.serverPin,
                token: token.token,
              }),
            }
          : token
      assertDto(createJoinTokenResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/enroll') {
      ensureMethod(method, ['POST'])
      const body = parsePayload(enrollRequestSchema, await readJsonBody(req))
      const enrolled = deps.auth.enroll(body)
      if (enrolled === undefined) {
        throw new HttpError(401, 'UNAUTHORIZED', 'join token is invalid, expired, or already used')
      }
      // 设备已 enroll：后台按 pre-auth key 找到 headscale node 并绑定 node id。
      deps.net?.onEnrolled(sha256Hex(body.token))
      let responsePayload: Record<string, unknown> = enrolled
      if (body.csrPem !== undefined && deps.authority !== undefined) {
        try {
          const issued = deps.authority.issueDeviceCert({
            deviceId: enrolled.deviceId,
            csrPem: body.csrPem,
            ...(body.tailnetIp !== undefined ? { tailnetIp: body.tailnetIp } : {}),
            ...(body.tailnetName !== undefined ? { tailnetName: body.tailnetName } : {}),
            ...(body.peerPort !== undefined ? { peerPort: body.peerPort } : {}),
            ...(body.webEnabled !== undefined ? { webEnabled: body.webEnabled } : {}),
            ...(body.webBind !== undefined ? { webBind: body.webBind } : {}),
            ...(body.webPort !== undefined ? { webPort: body.webPort } : {}),
          })
          responsePayload = {
            ...enrolled,
            certPem: issued.certPem,
            caPem: issued.caPem,
            certSerial: issued.serial,
            certExpiresAt: issued.expiresAt,
            authorityPublicKeyPem: issued.authorityPublicKeyPem,
            directory: issued.directory,
          }
        } catch (error) {
          deps.logger.warn(
            `enroll cert issuance failed for ${enrolled.deviceId}: ${errorMessage(error)}`,
          )
        }
      } else {
        deps.authority?.onMeshStateChanged()
      }
      assertDto(enrollResponseSchema, responsePayload)
      sendJson(res, 200, responsePayload, { compress: false })
      return
    }

    if (await handleMeshRoutes(req, res, url, method, deps)) return
    if (await handleDeviceRoutes(req, res, url, method, deps)) return
    if (await handleAgentConfigRoutes(req, res, pathname, method, deps)) return
    if (await handleTailnetRoutes(req, res, pathname, method, deps)) return
    if (deps.usage !== undefined && handleUsageRoutes(req, res, url, method, { auth: deps.auth, usage: deps.usage })) return
    if (await handleReleasesAndConfigRoutes(req, res, url, method, deps)) return

    throw new HttpError(404, 'NOT_FOUND', `unknown API route: ${method} ${pathname}`)
  }

  const listenOn = (host: string, port: number): Promise<number> =>
    new Promise<number>((resolveListen, rejectListen) => {
      const { server } = createServerInstance()
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        try {
          server.close()
        } catch {
          // 未进入 listening 的 server 无需关闭。
        }
        rejectListen(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        const address = server.address()
        if (address === null || typeof address === 'string') {
          server.close()
          rejectListen(new Error('gateway server did not bind a TCP address'))
          return
        }
        servers.set(host, server)
        primary ??= server
        resolveListen(address.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })

  const scheduleRetry = (host: string, port: number): void => {
    if (closing) return
    const attempt = (retryAttempts.get(host) ?? 0) + 1
    retryAttempts.set(host, attempt)
    const delay = Math.min(30_000, retryBaseMs * 2 ** Math.min(attempt - 1, 10))
    const timer = setTimeout(() => {
      retryTimers.delete(host)
      if (closing) return
      void listenOn(host, port)
        .then(() => {
          retryAttempts.delete(host)
          deps.logger.info(`listen address ${formatAddress(host, port)} is now available`)
        })
        .catch(error => {
          deps.logger.warn(
            `listen address ${formatAddress(host, port)} still unavailable (${errorMessage(error)}); retrying`,
          )
          scheduleRetry(host, port)
        })
    }, delay)
    timer.unref()
    retryTimers.set(host, timer)
  }

  return {
    get server(): HttpServer {
      if (primary === undefined) throw new Error('gateway server is not listening')
      return primary
    },
    async listen(hosts: readonly string[], port: number): Promise<ListenResult> {
      const unique = [...new Set(hosts)]
      if (unique.length === 0) throw new Error('no listen address configured')

      const bound: string[] = []
      const pending: string[] = []
      let actualPort = port
      let firstError: unknown

      if (port === 0) {
        // 端口 0 时先让第一个可用地址分配端口，其余地址复用该端口。
        for (const host of unique) {
          try {
            actualPort = await listenOn(host, 0)
            bound.push(host)
            break
          } catch (error) {
            firstError ??= error
          }
        }
        if (bound.length === 0) {
          throw firstError instanceof Error ? firstError : new Error(String(firstError))
        }
      }

      for (const host of unique) {
        if (bound.includes(host)) continue
        try {
          await listenOn(host, actualPort)
          bound.push(host)
        } catch (error) {
          firstError ??= error
          if (isAddressUnavailable(error)) {
            pending.push(host)
            deps.logger.warn(
              `listen address ${formatAddress(host, actualPort)} is unavailable; will retry in background`,
            )
          } else {
            deps.logger.warn(
              `listen address ${formatAddress(host, actualPort)} failed: ${errorMessage(error)}`,
            )
          }
        }
      }

      if (bound.length === 0) {
        throw firstError instanceof Error ? firstError : new Error(String(firstError))
      }
      for (const host of pending) scheduleRetry(host, actualPort)
      return { port: actualPort, bound, pending }
    },
    reloadTls,
    async close(): Promise<void> {
      closing = true
      for (const timer of retryTimers.values()) clearTimeout(timer)
      retryTimers.clear()
      for (const client of [...wssUi.clients]) client.terminate()
      for (const client of [...wssBroker.clients]) client.terminate()
      wssUi.close()
      wssBroker.close()
      const all = [...servers.values()]
      servers.clear()
      primary = undefined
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
