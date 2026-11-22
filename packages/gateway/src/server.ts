import { readFile } from 'node:fs/promises'
import {
  createServer as createNodeHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { extname, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'

import {
  agentConfigConflictResponseSchema,
  agentConfigGetResponseSchema,
  agentConfigImportApplyRequestSchema,
  agentConfigImportApplyResponseSchema,
  agentConfigImportScanRequestSchema,
  agentConfigImportScanResponseSchema,
  agentConfigModelTestRequestSchema,
  agentConfigModelTestResponseSchema,
  agentConfigPutRequestSchema,
  agentConfigPutResponseSchema,
  agentConfigSecretDeleteResponseSchema,
  agentConfigSecretPutRequestSchema,
  agentConfigSecretPutResponseSchema,
  agentConfigSkillFileUploadRequestSchema,
  agentConfigSkillFileUploadResponseSchema,
  artifactListResponseSchema,
  artifactUploadRequestSchema,
  artifactUploadResponseSchema,
  BROKER_FEATURES,
  configResponseSchema,
  configUpdateRequestSchema,
  createJoinTokenRequestSchema,
  createJoinTokenResponseSchema,
  createProjectResponseSchema,
  createSessionRequestSchema,
  createUpdateRequestSchema,
  DEFAULT_ARTIFACT_PLATFORM,
  deleteProjectResponseSchema,
  deviceEnginesResponseSchema,
  deviceListQuerySchema,
  deviceListResponseSchema,
  engineEnsureRequestSchema,
  engineEnsureResponseSchema,
  enginePolicyUpdateRequestSchema,
  enginePolicyUpdateResponseSchema,
  enrollRequestSchema,
  enrollResponseSchema,
  execRequestSchema,
  execResponseSchema,
  FEATURE_HEADER,
  FEATURE_QUERY,
  formatFeatureHeader,
  formatIssues,
  gatewayInfoResponseSchema,
  hasEnginesV2,
  isManagedEngine,
  isDevicePlatform,
  killExecResponseSchema,
  killSessionResponseSchema,
  listSessionsResponseSchema,
  loginRequestSchema,
  loginResponseSchema,
  logoutResponseSchema,
  MAX_AGENT_SKILL_FILE_BASE64_CHARS,
  MAX_TEXT_FRAME_BYTES,
  negotiateFeatures,
  parseFeatureHeader,
  preserveSystemEnginesOnLegacyPut,
  projectAgentConfigWithoutModels,
  projectAgentConfigWithoutSystemEngines,
  projectDeviceEnginesResponseWithoutSystemEngines,
  projectDeviceSummaryWithoutSystemEngines,
  projectLegacyDeviceSummary,
  projectSessionsWithoutSystemEngines,
  pruneSystemEngineDevices,
  PROTOCOL_VERSION,
  createSessionResponseSchema,
  projectListResponseSchema,
  projectRequestSchema,
  removeDeviceResponseSchema,
  updateListResponseSchema,
  updateResponseSchema,
  updatesQuerySchema,
  type DeviceSummary,
  type ErrorCode,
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
import type { BrokerHub } from './brokerHub.js'
import type { ConfigManager, TailnetConfig } from './config.js'
import type { EngineService } from './engineService.js'
import {
  buildInstallScript,
  installCommand,
  isSafeJoinToken,
  INSTALL_ARTIFACT_KINDS,
  INSTALL_SCRIPT_PLATFORMS,
  type InstallArtifactKind,
  type InstallArtifactPin,
} from './install-script.js'
import {
  ReleasesError,
  artifactInfo,
  hostArtifactPlatform,
  type HubArtifactKind,
  type ReleasesHub,
} from './releases.js'
import type { NetService } from './net.js'
import { normalizeProjectPath, projectDto, projectDtos } from './projects.js'
import type { Store } from './store.js'
import type { TlsInfo, TlsMaterial } from './tls.js'
import type { UiHub } from './uiHub.js'
import { asProtocolError, type Clock, type Logger } from './types.js'

const MAX_BODY_BYTES = 1024 * 1024
/** 制品上传：base64 后约 4/3，两进制制品上限 64 MiB。 */
const MAX_ARTIFACT_BODY_BYTES = 96 * 1024 * 1024
/**
 * Skill 附件上传的专属请求体预算：只放宽这一条路由，不改全站 1 MiB 默认上限。
 * 5 MiB 原始字节经 base64 约 6.99M 字符，再留出 JSON 字段开销。
 */
const MAX_AGENT_SKILL_FILE_BODY_BYTES = MAX_AGENT_SKILL_FILE_BASE64_CHARS + 256 * 1024

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

export interface HttpServerDeps {
  webDir: string
  store: Store
  auth: Auth
  config: ConfigManager
  brokerHub: BrokerHub
  uiHub: UiHub
  releases: ReleasesHub
  agentConfig: AgentConfigService
  engines: EngineService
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

class HttpError extends Error {
  readonly status: number
  readonly code: ErrorCode

  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('content-length', Buffer.byteLength(text))
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function sendError(res: ServerResponse, status: number, code: ErrorCode, message: string): void {
  sendJson(res, status, { error: { code, message } })
}

function ensureMethod(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) {
    throw new HttpError(405, 'BAD_REQUEST', `method ${method} not allowed`)
  }
}

function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin
  const host = req.headers.host
  if (!origin || !host) {
    throw new HttpError(403, 'UNAUTHORIZED', 'origin and host headers are required')
  }
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new HttpError(403, 'UNAUTHORIZED', 'invalid origin header')
  }
  if (parsed.host !== host) {
    throw new HttpError(403, 'UNAUTHORIZED', 'origin does not match host')
  }
}

function sameOrigin(req: IncomingMessage): boolean {
  try {
    requireSameOrigin(req)
    return true
  } catch {
    return false
  }
}

function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path parameter')
  }
}

/** 读取单值请求头；重复头按逗号合并（feature 头本身是逗号分隔语义）。 */
function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

/** REST 请求头 x-starhive-features 是否声明 engines.v2（且同时声明 engines.v1，A4）。 */
function restHasEnginesV2(req: IncomingMessage): boolean {
  return hasEnginesV2(parseFeatureHeader(headerValue(req, FEATURE_HEADER)))
}

/** broker 升级请求声明的 feature 与 gateway 支持集的交集。 */
function negotiateBrokerFeatures(req: IncomingMessage): string[] {
  return negotiateFeatures(parseFeatureHeader(headerValue(req, FEATURE_HEADER)), BROKER_FEATURES)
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
        // 继续读完并丢弃，避免直接 destroy 导致客户端只看到连接重置而不是 413。
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(new HttpError(413, 'BAD_REQUEST', 'request body too large'))
        return
      }
      if (size === 0) {
        resolveBody(undefined)
        return
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        rejectBody(new HttpError(400, 'BAD_REQUEST', 'request body is not valid JSON'))
      }
    })
    req.on('error', rejectBody)
  })
}

function assertDto(schema: { safeParse: (value: unknown) => { success: boolean } }, value: unknown): void {
  if (!schema.safeParse(value).success) {
    throw new HttpError(500, 'INTERNAL', 'response DTO validation failed')
  }
}

function requireAdmin(req: IncomingMessage, auth: Auth): void {
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie === undefined || !auth.verifySession(cookie)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
  }
}

/** 设备 Bearer 鉴权；也允许已登录管理员从浏览器下载。 */
function requireDeviceOrAdmin(req: IncomingMessage, auth: Auth): void {
  const credentials = parseDeviceAuthorization(req.headers.authorization)
  if (credentials !== undefined && auth.verifyDevice(credentials.deviceId, credentials.secret) !== undefined) {
    return
  }
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie !== undefined && auth.verifySession(cookie)) return
  throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
}

function parseJoinAuthorization(header: string | undefined): string | undefined {
  if (!header) return undefined
  const match = /^Join\s+(\S+)$/i.exec(header.trim())
  return match?.[1]
}

/** 安装制品下载：设备 Bearer 或有效 join token（不消耗令牌）。 */
function requireDeviceOrJoin(req: IncomingMessage, auth: Auth): void {
  const credentials = parseDeviceAuthorization(req.headers.authorization)
  if (
    credentials !== undefined &&
    auth.verifyDevice(credentials.deviceId, credentials.secret) !== undefined
  ) {
    return
  }
  const token = parseJoinAuthorization(req.headers.authorization)
  if (token !== undefined && auth.isJoinTokenUsable(token)) return
  throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
}

/** 安装/热更新下载的可选平台参数；缺省 linux-x64，兼容旧 install.sh 与旧 broker。 */
function parsePlatformQuery(url: URL): string {
  const values = url.searchParams.getAll('platform')
  if (values.length > 1) throw new HttpError(400, 'BAD_REQUEST', 'duplicate platform parameter')
  const value = values[0]
  if (value === undefined || value === '') return DEFAULT_ARTIFACT_PLATFORM
  if (!isDevicePlatform(value)) {
    throw new HttpError(400, 'BAD_REQUEST', `unsupported platform: ${value}`)
  }
  return value
}

function decodeBase64Field(value: string, field: string): Buffer {
  const compact = value.trim()
  if (compact.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new HttpError(400, 'BAD_REQUEST', `${field} must be standard base64`)
  }
  const buffer = Buffer.from(compact, 'base64')
  if (buffer.byteLength === 0) {
    throw new HttpError(400, 'BAD_REQUEST', `${field} must not be empty`)
  }
  return buffer
}

async function sendFile(res: ServerResponse, file: string, contentType: string): Promise<void> {
  let body: Buffer
  try {
    body = await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpError(404, 'NOT_FOUND', 'artifact file not found')
    }
    throw error
  }
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('content-length', body.byteLength)
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

function sendPem(req: IncomingMessage, res: ServerResponse, pem: string): void {
  const body = Buffer.from(pem, 'utf8')
  res.statusCode = 200
  res.setHeader('content-type', 'application/x-pem-file; charset=utf-8')
  res.setHeader('content-length', body.byteLength)
  res.setHeader('cache-control', 'no-store')
  res.end(req.method === 'HEAD' ? undefined : body)
}

function parsePayload<T>(
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown } },
  value: unknown,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const error = parsed.error as { issues?: unknown }
    throw new HttpError(400, 'BAD_REQUEST', `invalid request: ${JSON.stringify(error.issues ?? error)}`)
  }
  return parsed.data
}

function placeholderHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>starhive gateway</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem">
<h1>starhive gateway</h1>
<p>Web UI 尚未安装：<code>&lt;root&gt;/current/web</code> 不存在。</p>
</body>
</html>
`
}

function contentTypeFor(pathname: string): string {
  return CONTENT_TYPES[extname(pathname).toLowerCase()] ?? 'application/octet-stream'
}

function isInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') return undefined
    throw error
  }
}

async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  webDir: string,
  pathname: string,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'BAD_REQUEST', `method ${req.method ?? ''} not allowed`)
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path encoding')
  }
  if (decoded.includes('\0')) {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path')
  }

  const relative = decoded.replace(/^\/+/, '')
  const requested = relative === '' || relative.endsWith('/') ? join(relative, 'index.html') : relative
  const target = resolve(webDir, requested)
  if (!isInside(webDir, target)) {
    throw new HttpError(400, 'BAD_REQUEST', 'path traversal is not allowed')
  }

  let body = await readIfExists(target)
  if (body === undefined && extname(decoded) === '' && !decoded.endsWith('/')) {
    // SPA fallback：无扩展名的前端路由回落到 index.html。
    const fallback = resolve(webDir, 'index.html')
    if (isInside(webDir, fallback)) body = await readIfExists(fallback)
  }

  if (body === undefined) {
    if (extname(decoded) !== '') {
      throw new HttpError(404, 'NOT_FOUND', `asset not found: /${relative}`)
    }
    body = Buffer.from(placeholderHtml())
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('content-length', body.byteLength)
    res.setHeader('cache-control', 'no-store')
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }

  res.statusCode = 200
  res.setHeader('content-type', contentTypeFor(target))
  res.setHeader('content-length', body.byteLength)
  res.setHeader('cache-control', decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache')
  res.end(req.method === 'HEAD' ? undefined : body)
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

/** gateway 的 HTTP + WebSocket 入口。静态资源与 SPA fallback 同进程。 */
export function createHttpServer(deps: HttpServerDeps): GatewayHttpServer {
  const webDir = resolve(deps.webDir)
  const wssUi = new WebSocketServer({ noServer: true, maxPayload: MAX_TEXT_FRAME_BYTES })
  const wssBroker = new WebSocketServer({ noServer: true, maxPayload: MAX_TEXT_FRAME_BYTES })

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
    const https = deps.tls === undefined ? undefined : createHttpsServer(
      { key: deps.tls.keyPem, cert: deps.tls.certPem },
      requestListener,
    )
    const server: HttpServer = https ?? createNodeHttpServer(requestListener)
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
      ;(server as HttpsServer).setSecureContext?.({ key: material.keyPem, cert: material.certPem })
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
      // 浏览器写操作校验 Origin/Host；enroll 由设备凭 join token 调用，没有浏览器 Origin。
      if (method !== 'GET' && method !== 'HEAD' && pathname !== '/api/enroll') {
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
      assertDto(enrollResponseSchema, enrolled)
      sendJson(res, 200, enrolled)
      return
    }

    if (pathname === '/api/devices') {
      ensureMethod(method, ['GET'])
      requireAdmin(req, deps.auth)
      const query: Record<string, string> = {}
      for (const [key, value] of url.searchParams) {
        if (key in query) throw new HttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
        query[key] = value
      }
      const parsedQuery = deviceListQuerySchema.safeParse(query)
      if (!parsedQuery.success) {
        throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsedQuery.error))
      }
      let devices = deps.brokerHub.listSummaries()
      if (parsedQuery.data.status !== undefined) {
        devices = devices.filter(device => device.status === parsedQuery.data.status)
      }
      // B2：REST 新字段仅在请求头声明 engines.v1 时返回（旧 Web 不认识 engines）。
      const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
      if (!restFeatures.includes('engines.v1')) {
        devices = devices.map(projectLegacyDeviceSummary) as unknown as DeviceSummary[]
      } else if (!hasEnginesV2(restFeatures)) {
        // A4：未声明 engines.v2 的 Web 不认识系统引擎 agy。
        devices = devices.map(projectDeviceSummaryWithoutSystemEngines)
      }
      const payload = { devices }
      assertDto(deviceListResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/projects') {
      ensureMethod(method, ['GET', 'POST', 'DELETE'])
      requireAdmin(req, deps.auth)
      if (method === 'GET') {
        const payload = { projects: projectDtos(deps.store.listProjects()) }
        assertDto(projectListResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const body = parsePayload(projectRequestSchema, await readJsonBody(req))
      const path = normalizeProjectPath(body.path)
      if (method === 'POST') {
        if (deps.store.getDevice(body.deviceId) === undefined) {
          throw new HttpError(404, 'NOT_FOUND', `unknown device ${body.deviceId}`)
        }
        // 幂等：已存在时 addProject 返回原记录（addedAt 不变）。
        const project = projectDto(deps.store.addProject(body.deviceId, path, deps.clock()))
        deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
        const payload = { project }
        assertDto(createProjectResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      // 只解除项目归属，不碰会话/对话；不存在也返回 ok。
      deps.store.deleteProject(body.deviceId, path)
      deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
      const payload = { ok: true as const }
      assertDto(deleteProjectResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const deviceMatch = /^\/api\/devices\/([^/]+)$/.exec(pathname)
    if (deviceMatch !== null) {
      ensureMethod(method, ['DELETE'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(deviceMatch[1] as string)
      // 硬删除：设备行与凭据摘要一并移除（verifyDevice 立即失效）。
      // 不保留审计行的取舍：updates 仍保留该 deviceId 的历史记录；如需追责可从备份恢复。
      if (!deps.store.deleteDevice(deviceId)) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      deps.brokerHub.removeDevice(deviceId)
      deps.uiHub.deviceRemoved(deviceId)
      // deleteDevice 已级联删除该设备的项目；推送新的全量列表。
      deps.uiHub.projectsChanged(projectDtos(deps.store.listProjects()))
      // 同步删除 headscale 节点：失败只记日志，不阻塞设备移除。
      if (deps.net !== undefined) {
        void deps.net.removeDeviceNode(deviceId).catch(error => {
          deps.logger.warn(`tailnet node cleanup failed for device ${deviceId}: ${String(error)}`)
        })
      }
      const payload = { removed: true as const }
      assertDto(removeDeviceResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const execMatch = /^\/api\/devices\/([^/]+)\/exec$/.exec(pathname)
    if (execMatch !== null) {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(execMatch[1] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      const body = parsePayload(execRequestSchema, await readJsonBody(req))
      if (!deps.brokerHub.isOnline(deviceId)) {
        throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
      }
      const execId = randomUUID()
      await deps.brokerHub.startExec(deviceId, execId, { execId, ...body })
      const payload = { execId }
      assertDto(execResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const execKillMatch = /^\/api\/devices\/([^/]+)\/exec\/([^/]+)\/kill$/.exec(pathname)
    if (execKillMatch !== null) {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(execKillMatch[1] as string)
      const execId = decodeParam(execKillMatch[2] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      if (!deps.brokerHub.isOnline(deviceId)) {
        throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
      }
      if (!deps.brokerHub.hasActiveExec(deviceId, execId)) {
        throw new HttpError(404, 'NOT_FOUND', `exec ${execId} is not running on ${deviceId}`)
      }
      await deps.brokerHub.request(deviceId, 'exec.kill', { execId })
      const payload = { ok: true as const }
      assertDto(killExecResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/agent-config') {
      ensureMethod(method, ['GET', 'PUT'])
      requireAdmin(req, deps.auth)
      // agentConfig.v2 单独协商：未声明的旧页面对模型目录无感。
      const supportsModelCatalog = parseFeatureHeader(headerValue(req, FEATURE_HEADER)).includes(
        'agentConfig.v2',
      )
      // A3：systemEngines 按 engines.v2 协商，独立于 agentConfig.v2。
      const supportsSystemEngines = restHasEnginesV2(req)
      if (method === 'GET') {
        const full = deps.agentConfig.getResponse()
        let config = supportsModelCatalog ? full.config : projectAgentConfigWithoutModels(full.config)
        if (!supportsSystemEngines) config = projectAgentConfigWithoutSystemEngines(config)
        const payload = config === full.config ? full : { ...full, config }
        assertDto(agentConfigGetResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const body = parsePayload(agentConfigPutRequestSchema, await readJsonBody(req))
      // 旧页面保存时保留磁盘上已有的模型目录，避免把 models 删掉。
      if (!supportsModelCatalog) {
        const existing = deps.agentConfig.getConfig()
        if (existing.model.models !== undefined) {
          body.config = {
            ...body.config,
            model: { ...body.config.model, models: existing.model.models },
          }
        }
      }
      // A3：旧页面不认识 systemEngines，从磁盘保留；两种页面都删掉已不存在的设备键。
      const knownDeviceIds = deps.store.listDevices().map(row => row.id)
      if (!supportsSystemEngines) {
        body.config = preserveSystemEnginesOnLegacyPut(
          body.config,
          deps.agentConfig.getConfig(),
          knownDeviceIds,
        )
      } else if (body.config.systemEngines !== undefined) {
        body.config = {
          ...body.config,
          systemEngines: pruneSystemEngineDevices(body.config.systemEngines, knownDeviceIds),
        }
      }
      const result = deps.agentConfig.put(body)
      if (!result.ok) {
        const payload = { error: 'CONFLICT' as const, rev: result.rev }
        assertDto(agentConfigConflictResponseSchema, payload)
        sendJson(res, 409, payload)
        return
      }
      const payload = { rev: result.rev, updatedAt: result.updatedAt }
      assertDto(agentConfigPutResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const agentSecretMatch = /^\/api\/agent-config\/secrets\/([^/]+)$/.exec(pathname)
    if (agentSecretMatch !== null) {
      ensureMethod(method, ['PUT', 'DELETE'])
      requireAdmin(req, deps.auth)
      const secretId = decodeParam(agentSecretMatch[1] as string)
      if (method === 'PUT') {
        const body = parsePayload(agentConfigSecretPutRequestSchema, await readJsonBody(req))
        const payload = deps.agentConfig.setSecret(secretId, body.value)
        assertDto(agentConfigSecretPutResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const payload = deps.agentConfig.deleteSecret(secretId)
      assertDto(agentConfigSecretDeleteResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const skillFileMatch = /^\/api\/agent-config\/skills\/([^/]+)\/files$/.exec(pathname)
    if (skillFileMatch !== null) {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const skillId = decodeParam(skillFileMatch[1] as string)
      // 专属请求体预算：不提高全站 1 MiB 默认上限。
      const body = parsePayload(
        agentConfigSkillFileUploadRequestSchema,
        await readJsonBody(req, MAX_AGENT_SKILL_FILE_BODY_BYTES),
      )
      const payload = deps.agentConfig.uploadSkillFile(skillId, body)
      assertDto(agentConfigSkillFileUploadResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/agent-config/model-test') {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const raw = await readJsonBody(req)
      const body = parsePayload(agentConfigModelTestRequestSchema, raw ?? {})
      const payload = await deps.agentConfig.modelTest(body)
      assertDto(agentConfigModelTestResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/agent-config/import/scan') {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const body = parsePayload(agentConfigImportScanRequestSchema, await readJsonBody(req))
      const scan = await deps.agentConfig.importScan(body.deviceId)
      assertDto(agentConfigImportScanResponseSchema, scan)
      sendJson(res, 200, scan)
      return
    }

    if (pathname === '/api/agent-config/import/apply') {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const body = parsePayload(agentConfigImportApplyRequestSchema, await readJsonBody(req))
      const result = deps.agentConfig.importApply(body)
      if (!result.ok) {
        const payload = { error: 'CONFLICT' as const, rev: result.rev }
        assertDto(agentConfigConflictResponseSchema, payload)
        sendJson(res, 409, payload)
        return
      }
      const payload = { ok: true as const }
      assertDto(agentConfigImportApplyResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const enginePolicyMatch = /^\/api\/devices\/([^/]+)\/engines\/policy$/.exec(pathname)
    if (enginePolicyMatch !== null) {
      ensureMethod(method, ['PUT'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(enginePolicyMatch[1] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      const body = parsePayload(enginePolicyUpdateRequestSchema, await readJsonBody(req))
      const payload = deps.engines.setPolicy(deviceId, body.policy)
      assertDto(enginePolicyUpdateResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const engineEnsureMatch = /^\/api\/devices\/([^/]+)\/engines\/([^/]+)\/ensure$/.exec(pathname)
    if (engineEnsureMatch !== null) {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(engineEnsureMatch[1] as string)
      const engine = decodeParam(engineEnsureMatch[2] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      // 只有托管引擎可安装；系统引擎（agy）由设备自管（A1）。
      if (!isManagedEngine(engine)) {
        throw new HttpError(404, 'NOT_FOUND', `unknown engine ${engine}`)
      }
      parsePayload(engineEnsureRequestSchema, (await readJsonBody(req)) ?? {})
      const payload = await deps.engines.ensure(deviceId, engine)
      assertDto(engineEnsureResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const deviceEnginesMatch = /^\/api\/devices\/([^/]+)\/engines$/.exec(pathname)
    if (deviceEnginesMatch !== null) {
      ensureMethod(method, ['GET'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(deviceEnginesMatch[1] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      const full = deps.engines.getResponse(deviceId)
      // A4：未声明 engines.v2 的 Web 看不到系统引擎 agy。
      const payload = restHasEnginesV2(req) ? full : projectDeviceEnginesResponseWithoutSystemEngines(full)
      assertDto(deviceEnginesResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const sessionsMatch = /^\/api\/devices\/([^/]+)\/sessions$/.exec(pathname)
    if (sessionsMatch !== null) {
      ensureMethod(method, ['GET', 'POST'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(sessionsMatch[1] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      if (!deps.brokerHub.isOnline(deviceId)) {
        throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
      }
      if (method === 'GET') {
        const result = await deps.brokerHub.request(deviceId, 'session.list', {})
        const restFeatures = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
        const sessions = hasEnginesV2(restFeatures)
          ? result.sessions
          : projectSessionsWithoutSystemEngines(result.sessions)
        const payload = { sessions }
        assertDto(listSessionsResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const body = parsePayload(createSessionRequestSchema, await readJsonBody(req))
      if (
        body.kind === 'agy' &&
        !(
          deps.brokerHub.hasFeature(deviceId, 'engines.v1') &&
          deps.brokerHub.hasFeature(deviceId, 'engines.v2')
        )
      ) {
        throw new HttpError(
          501,
          'UNSUPPORTED_BY_DEVICE',
          'device does not support agy terminal sessions',
        )
      }
      const result = await deps.brokerHub.request(deviceId, 'session.create', body)
      const payload = { session: result.session }
      assertDto(createSessionResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const sessionMatch = /^\/api\/devices\/([^/]+)\/sessions\/([^/]+)$/.exec(pathname)
    if (sessionMatch !== null) {
      ensureMethod(method, ['DELETE'])
      requireAdmin(req, deps.auth)
      const deviceId = decodeParam(sessionMatch[1] as string)
      const name = decodeParam(sessionMatch[2] as string)
      if (deps.store.getDevice(deviceId) === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown device ${deviceId}`)
      }
      if (!deps.brokerHub.isOnline(deviceId)) {
        throw new HttpError(409, 'BROKER_DISCONNECTED', `device ${deviceId} is offline`)
      }
      await deps.brokerHub.request(deviceId, 'session.kill', { name })
      const payload = { ok: true as const }
      assertDto(killSessionResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/updates') {
      ensureMethod(method, ['GET', 'POST'])
      requireAdmin(req, deps.auth)
      if (method === 'POST') {
        const body = parsePayload(createUpdateRequestSchema, await readJsonBody(req))
        const update = await deps.releases.requestUpdate(body.target, body.version)
        const payload = { update }
        assertDto(updateResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const rawQuery: Record<string, string> = {}
      for (const [key, value] of url.searchParams) {
        if (key in rawQuery) throw new HttpError(400, 'BAD_REQUEST', `duplicate query parameter: ${key}`)
        rawQuery[key] = value
      }
      const query: Record<string, unknown> = { ...rawQuery }
      if (rawQuery.limit !== undefined) {
        const limit = Number(rawQuery.limit)
        if (!Number.isInteger(limit) || limit <= 0) {
          throw new HttpError(400, 'BAD_REQUEST', `invalid limit: ${rawQuery.limit}`)
        }
        query.limit = limit
      }
      const parsedQuery = updatesQuerySchema.safeParse(query)
      if (!parsedQuery.success) {
        throw new HttpError(400, 'BAD_REQUEST', formatIssues(parsedQuery.error))
      }
      const payload = { updates: deps.releases.listUpdates(parsedQuery.data) }
      assertDto(updateListResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const updateMatch = /^\/api\/updates\/([^/]+)$/.exec(pathname)
    if (updateMatch !== null) {
      ensureMethod(method, ['GET'])
      requireAdmin(req, deps.auth)
      const updateId = decodeParam(updateMatch[1] as string)
      const update = deps.releases.getUpdate(updateId)
      if (update === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `unknown update ${updateId}`)
      }
      const payload = { update }
      assertDto(updateResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/artifacts') {
      ensureMethod(method, ['GET', 'POST'])
      requireAdmin(req, deps.auth)
      if (method === 'GET') {
        const artifacts = deps.releases.listArtifacts().map(artifactInfo)
        const payload = { artifacts }
        assertDto(artifactListResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const body = parsePayload(
        artifactUploadRequestSchema,
        await readJsonBody(req, MAX_ARTIFACT_BODY_BYTES),
      )
      const artifact = await deps.releases.uploadArtifact({
        tgz: decodeBase64Field(body.tgzBase64, 'tgzBase64'),
        manifestBytes: decodeBase64Field(body.manifestBase64, 'manifestBase64'),
        signature: body.signature,
      })
      // 新制品可能改变每台设备的 updateAvailable；立即重算并推送。
      deps.brokerHub.refreshSummaries()
      const payload = { artifact: artifactInfo(artifact) }
      assertDto(artifactUploadResponseSchema, payload)
      sendJson(res, 200, payload)
      return
    }

    const installDownloadMatch = /^\/api\/install\/(runtime|launcher|broker)(?:\/(manifest|signature))?$/.exec(
      pathname,
    )
    if (installDownloadMatch !== null) {
      ensureMethod(method, ['GET'])
      requireDeviceOrJoin(req, deps.auth)
      const kind = installDownloadMatch[1] as InstallArtifactKind
      const platform = parsePlatformQuery(url)
      const artifact = deps.releases.latestArtifact(kind as HubArtifactKind, platform)
      if (artifact === undefined) {
        throw new HttpError(404, 'NOT_FOUND', `${kind} artifact is not available for ${platform}`)
      }
      const part = installDownloadMatch[2]
      if (part === 'manifest') {
        await sendFile(res, artifact.manifestPath, 'application/json; charset=utf-8')
        return
      }
      if (part === 'signature') {
        await sendFile(res, artifact.signaturePath, 'text/plain; charset=utf-8')
        return
      }
      await sendFile(res, artifact.tgzPath, 'application/gzip')
      return
    }

    const artifactDownloadMatch = /^\/api\/artifacts\/broker\/([^/]+)(?:\/(manifest|signature))?$/.exec(
      pathname,
    )
    if (artifactDownloadMatch !== null) {
      ensureMethod(method, ['GET'])
      requireDeviceOrAdmin(req, deps.auth)
      const version = decodeParam(artifactDownloadMatch[1] as string)
      const platform = parsePlatformQuery(url)
      const artifact = deps.releases.getArtifact('broker', version, platform)
      if (artifact === undefined) {
        throw new HttpError(
          404,
          'NOT_FOUND',
          `broker artifact ${version} is not available for ${platform}`,
        )
      }
      const part = artifactDownloadMatch[2]
      if (part === 'manifest') {
        await sendFile(res, artifact.manifestPath, 'application/json; charset=utf-8')
        return
      }
      if (part === 'signature') {
        await sendFile(res, artifact.signaturePath, 'text/plain; charset=utf-8')
        return
      }
      await sendFile(res, artifact.tgzPath, 'application/gzip')
      return
    }

    if (pathname === '/api/config') {
      ensureMethod(method, ['GET', 'PUT'])
      requireAdmin(req, deps.auth)
      if (method === 'GET') {
        const payload = deps.config.get()
        assertDto(configResponseSchema, payload)
        sendJson(res, 200, payload)
        return
      }
      const body = parsePayload(configUpdateRequestSchema, await readJsonBody(req))
      const payload = deps.config.update(body.params)
      assertDto(configResponseSchema, payload)
      deps.brokerHub.broadcastConfig()
      sendJson(res, 200, payload)
      return
    }

    if (pathname === '/api/config/reload') {
      ensureMethod(method, ['POST'])
      requireAdmin(req, deps.auth)
      const result = deps.config.reload()
      if (result.changed) deps.brokerHub.broadcastConfig()
      assertDto(configResponseSchema, result.config)
      sendJson(res, 200, result.config)
      return
    }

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
