import type { X509Certificate } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  MAX_TEXT_FRAME_BYTES,
  PROTOCOL_VERSION,
  decodeTerminalFrame,
  formatFeatureHeader,
  negotiateFeatures,
  parseBrokerFrame,
  parseFeatureHeader,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type DeviceSummary,
  type FrameId,
  type ProtocolError,
  type WorkspacePairStatusResponse,
  type WorkspacePairSubmitResponse,
  type WorkspaceRole,
  type WorkspaceSyncMessage,
} from '@starhive/protocol'
import { WebSocket, WebSocketServer, type RawData } from 'ws'

import { silentLogger, type Logger } from '../log.js'
import { toProtocolError } from '../rpc/router.js'
import { extractDeviceIdFromCert, type DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import { rawToBuffer } from '../shared/wsFrame.js'
import { PairingHttpError } from '../workspace/pairing.js'
import type { EffectiveRole } from '../workspace/store.js'
import type { DeviceRuntime, PeerSession } from './peerSession.js'

export interface VerifiedPeerIdentity {
  deviceId: string
  role?: WorkspaceRole
}

/** `:8445` PeerServer 侧受限配对处理器（仅豁免 `/peer/pair/*` 的客户端证书检查）。 */
export interface PeerPairingHandler {
  /** 可选前置 IP 限流检查（在读取未认证请求体前执行，防止大流量 body DoS）。 */
  precheckSubmit?(remoteIp: string): void
  submit(rawBody: unknown, remoteIp: string): Promise<WorkspacePairSubmitResponse>
  getStatus(
    requestId: string,
    pollToken: string | undefined,
    remoteIp: string,
  ): Promise<WorkspacePairStatusResponse>
}

export interface PeerServerOptions {
  runtime: DeviceRuntime
  tls: DeviceTlsMaterial
  isRevoked: (deviceId: string) => boolean
  getSummary: () => DeviceSummary
  supportedFeatures?: () => readonly BrokerFeature[]
  /** Zero-Hub 模式：基于 Workspace NS1 公钥核验自签名对端证书，返回已认证 deviceId（及可选 role）。 */
  verifyPeerCert?: (cert: X509Certificate) => string | VerifiedPeerIdentity | undefined
  /** Zero-Hub 模式：实时解析已认证 Peer 的当前有效角色（用于 PeerSession RBAC 门控）。 */
  resolvePeerRole?: (deviceId: string) => EffectiveRole | undefined
  /** Zero-Hub 模式：新 Peer 建连后回调（用于立即触发 sync.hello 握手）。 */
  onPeerConnected?: (peerDeviceId: string) => void
  /** Zero-Hub 模式：收到对端 `workspace.sync` 帧时回调。 */
  onWorkspaceSync?: (peerDeviceId: string, message: WorkspaceSyncMessage) => void
  /** Zero-Hub 模式：受限未认证配对入域处理器（/peer/pair/*）。 */
  pairingHandler?: PeerPairingHandler
  logger?: Logger
}

export interface PeerListenResult {
  port: number
  bound: string[]
}

interface ActivePeerConn {
  ws: WebSocket
  peerDeviceId: string
  session: PeerSession
}

const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
} as const

function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

function safeParsePathname(rawUrl: string | undefined): string | undefined {
  try {
    return new URL(rawUrl ?? '/', 'https://localhost').pathname
  } catch {
    return undefined
  }
}

function readBoundedJson(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const declared = Number(req.headers['content-length'])
  if (Number.isFinite(declared) && declared > maxBytes) {
    req.resume()
    return Promise.reject(new PairingHttpError(413, 'BAD_REQUEST', 'pairing request body too large'))
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      size += chunk.byteLength
      if (size > maxBytes) {
        chunks.length = 0
        req.destroy()
        finish(() =>
          reject(new PairingHttpError(413, 'BAD_REQUEST', 'pairing request body too large')),
        )
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (text.length === 0) {
        finish(() => resolve({}))
        return
      }
      try {
        const parsed = JSON.parse(text) as unknown
        finish(() => resolve(parsed))
      } catch {
        finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'invalid JSON body')))
      }
    })
    req.on('aborted', () => {
      finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'request aborted')))
    })
    req.on('close', () => {
      if (!req.complete) {
        finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', 'request closed early')))
      }
    })
    req.on('error', err =>
      finish(() => reject(new PairingHttpError(400, 'BAD_REQUEST', err.message))),
    )
  })
}

function peerIdentityFromSocket(
  req: IncomingMessage,
  verifyPeerCert: ((cert: X509Certificate) => string | VerifiedPeerIdentity | undefined) | undefined,
  allowLegacyCa: boolean,
): VerifiedPeerIdentity | undefined {
  const tlsSocket = req.socket as TLSSocket
  if (typeof tlsSocket.getPeerX509Certificate !== 'function') return undefined
  const peerCert = tlsSocket.getPeerX509Certificate()
  if (peerCert === undefined) return undefined
  if (verifyPeerCert !== undefined) {
    const verified = verifyPeerCert(peerCert)
    if (verified !== undefined) {
      return typeof verified === 'string' ? { deviceId: verified } : verified
    }
    // 仅在显式配置了独立私有 CA 时允许双模兜底；纯 Zero-Hub 严禁信任系统默认根 CA。
    if (!allowLegacyCa || !tlsSocket.authorized) return undefined
  }
  const deviceId = extractDeviceIdFromCert(peerCert)
  return deviceId !== undefined ? { deviceId } : undefined
}

/**
 * 设备侧 mTLS Peer 直连服务端（默认监听 `:8445`）：
 * - 强制双向 TLS（`requestCert: true`），支持 Zero-Hub NS1 公钥直验与传统私有 CA 证书双模认证；
 * - 提取并校验客户端证书身份，实时核对吊销清单；
 * - `GET /peer/info` 返回本机实时摘要与能力；
 * - `WS /ws/peer` 为每个来访 Peer 创建独立隔离的 `PeerSession` 并复用 `workspace.sync` 同步帧。
 */
export class PeerServer {
  private readonly runtime: DeviceRuntime
  private readonly isRevoked: (deviceId: string) => boolean
  private readonly getSummary: () => DeviceSummary
  private readonly supportedFeatures: () => readonly BrokerFeature[]
  private readonly verifyPeerCert?: (
    cert: X509Certificate,
  ) => string | VerifiedPeerIdentity | undefined
  private readonly resolvePeerRole?: (deviceId: string) => EffectiveRole | undefined
  private readonly onPeerConnected?: (peerDeviceId: string) => void
  private readonly onWorkspaceSync?: (peerDeviceId: string, message: WorkspaceSyncMessage) => void
  private readonly pairingHandler?: PeerPairingHandler
  private readonly logger: Logger
  private tls: DeviceTlsMaterial
  private readonly wss: WebSocketServer
  private readonly servers = new Map<string, HttpsServer>()
  private readonly activeConns = new Set<ActivePeerConn>()
  private boundPort = 0

  constructor(options: PeerServerOptions) {
    this.runtime = options.runtime
    this.tls = options.tls
    this.isRevoked = options.isRevoked
    this.getSummary = options.getSummary
    this.supportedFeatures = options.supportedFeatures ?? (() => BROKER_FEATURES)
    this.verifyPeerCert = options.verifyPeerCert
    this.resolvePeerRole = options.resolvePeerRole
    this.onPeerConnected = options.onPeerConnected
    this.onWorkspaceSync = options.onWorkspaceSync
    this.pairingHandler = options.pairingHandler
    this.logger = options.logger ?? silentLogger

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_TEXT_FRAME_BYTES,
      perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
    })
    this.wss.on('headers', (headers, request) => {
      const requested = parseFeatureHeader(headerValue(request, FEATURE_HEADER))
      const negotiated = negotiateFeatures(requested, this.supportedFeatures())
      if (negotiated.length > 0) {
        headers.push(`${FEATURE_HEADER}: ${formatFeatureHeader(negotiated)}`)
      }
    })
  }

  get port(): number {
    return this.boundPort
  }

  get activeConnectionCount(): number {
    return this.activeConns.size
  }

  async listen(hosts: readonly string[], port: number): Promise<PeerListenResult> {
    const unique = [...new Set(hosts.filter(h => h.trim().length > 0))]
    if (unique.length === 0) throw new Error('PeerServer requires at least one listen host')

    const bound: string[] = []
    let actualPort = port
    let firstError: unknown

    for (const host of unique) {
      try {
        const assigned = await this.listenOne(host, actualPort)
        if (actualPort === 0) actualPort = assigned
        bound.push(host)
      } catch (error) {
        firstError ??= error
        this.logger.warn(`peer server failed to bind ${host}:${actualPort}: ${String(error)}`)
      }
    }
    if (bound.length === 0) {
      throw firstError instanceof Error ? firstError : new Error(String(firstError))
    }
    this.boundPort = actualPort
    return { port: actualPort, bound }
  }

  /** 运行中动态补充监听新发现的地址（例如 tailscaled 稍晚就绪时的 Tailnet IP）。 */
  async ensureHost(host: string): Promise<boolean> {
    const trimmed = host.trim()
    if (trimmed.length === 0 || this.boundPort === 0 || this.servers.has(trimmed)) return false
    try {
      await this.listenOne(trimmed, this.boundPort)
      this.logger.info(`peer server bound additional host ${trimmed}:${this.boundPort} (mTLS)`)
      return true
    } catch (error) {
      this.logger.warn(
        `peer server failed to bind additional host ${trimmed}:${this.boundPort}: ${String(error)}`,
      )
      return false
    }
  }

  /** 证书续签后热重载（不断现有 Peer 连接）。 */
  reloadTls(material: DeviceTlsMaterial): void {
    this.tls = material
    for (const server of this.servers.values()) {
      server.setSecureContext({
        key: material.keyPem,
        cert: material.certPem,
        ca: material.caPem,
        minVersion: 'TLSv1.2',
      })
    }
  }

  /** 返回当前所有入站活跃 Peer deviceId 列表（去重）。 */
  listConnectedPeers(): string[] {
    const ids = new Set<string>()
    for (const conn of this.activeConns) {
      if (conn.ws.readyState === WebSocket.OPEN) ids.add(conn.peerDeviceId)
    }
    return [...ids]
  }

  /** 通过入站 Peer 连接发送一条 Zero-Hub `workspace.sync` 帧。 */
  sendWorkspaceSync(peerDeviceId: string, message: WorkspaceSyncMessage): boolean {
    for (const conn of this.activeConns) {
      if (conn.peerDeviceId !== peerDeviceId || conn.ws.readyState !== WebSocket.OPEN) continue
      try {
        conn.ws.send(JSON.stringify({ t: 'evt', op: 'workspace.sync', body: message }))
        return true
      } catch {
        // 尝试下一条同设备连接。
      }
    }
    return false
  }

  /** 收到吊销列表更新时，立即踢除来自被吊销设备的全部入站连接。 */
  kickDevice(deviceId: string): number {
    let kicked = 0
    for (const conn of [...this.activeConns]) {
      if (conn.peerDeviceId !== deviceId) continue
      kicked += 1
      try {
        // 先发送 4002 吊销关闭帧通知对端立即停止重连并切回未配对态，50ms 后兜底强断 TCP。
        conn.ws.close(4002, 'device_revoked')
        const timer = setTimeout(() => {
          try {
            if (conn.ws.readyState !== WebSocket.CLOSED) conn.ws.terminate()
          } catch {
            // ignore
          }
        }, 50)
        timer.unref()
      } catch {
        // 忽略关闭异常。
      }
    }
    return kicked
  }

  async close(): Promise<void> {
    for (const conn of [...this.activeConns]) {
      try {
        conn.ws.close(1001, 'peer_shutdown')
      } catch {
        // 忽略关闭异常。
      }
      await conn.session.close()
    }
    this.activeConns.clear()
    this.wss.close()
    const list = [...this.servers.values()]
    this.servers.clear()
    this.boundPort = 0
    await Promise.all(
      list.map(
        server =>
          new Promise<void>(resolve => {
            server.close(() => resolve())
            server.closeAllConnections()
          }),
      ),
    )
  }

  private listenOne(host: string, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = createHttpsServer(
        {
          key: this.tls.keyPem,
          cert: this.tls.certPem,
          ...(this.verifyPeerCert === undefined ? { ca: this.tls.caPem } : this.tls.caPem !== this.tls.certPem ? { ca: this.tls.caPem } : {}),
          requestCert: true,
          rejectUnauthorized: this.verifyPeerCert === undefined,
          minVersion: 'TLSv1.2',
          honorCipherOrder: true,
        },
        (req, res) => this.handleHttp(req, res),
      )
      server.keepAliveTimeout = 65_000
      server.headersTimeout = 66_000
      server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head))

      const onError = (error: Error): void => {
        server.off('listening', onListening)
        try {
          server.close()
        } catch {
          // ignore
        }
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          server.close()
          reject(new Error('peer server did not bind TCP address'))
          return
        }
        this.servers.set(host, server)
        resolve(addr.port)
      }
      server.once('error', onError)
      server.once('listening', onListening)
      server.listen(port, host)
    })
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const pathname = safeParsePathname(req.url)
    if (pathname === undefined) {
      res.statusCode = 400
      res.end('bad request')
      return
    }
    if (this.pairingHandler !== undefined && pathname.startsWith('/peer/pair/')) {
      void this.handlePairingHttp(req, res, pathname)
      return
    }
    const allowLegacyCa = this.tls.caPem !== this.tls.certPem
    const peerDeviceId = peerIdentityFromSocket(req, this.verifyPeerCert, allowLegacyCa)?.deviceId
    if (peerDeviceId === undefined || this.isRevoked(peerDeviceId)) {
      res.statusCode = 403
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'peer certificate rejected' } }))
      return
    }
    if (req.method === 'GET' && pathname === '/peer/info') {
      const body = JSON.stringify({
        protocol: PROTOCOL_VERSION,
        features: [...this.supportedFeatures()],
        device: this.getSummary(),
      })
      res.statusCode = 200
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('content-length', Buffer.byteLength(body))
      res.end(body)
      return
    }
    res.statusCode = 404
    res.end('not found')
  }

  private async handlePairingHttp(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<void> {
    const send = (status: number, payload: unknown): void => {
      if (res.headersSent) return
      const body = Buffer.from(JSON.stringify(payload), 'utf8')
      res.statusCode = status
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.setHeader('x-content-type-options', 'nosniff')
      res.setHeader('content-length', body.byteLength)
      res.end(body)
    }

    const remoteIp = req.socket?.remoteAddress ?? 'unknown'
    try {
      if (pathname === '/peer/pair/request') {
        if (req.method !== 'POST') {
          send(405, { error: { code: 'BAD_REQUEST', message: 'method not allowed' } })
          return
        }
        this.pairingHandler!.precheckSubmit?.(remoteIp)
        const rawBody = await readBoundedJson(req, 64 * 1024)
        const result = await this.pairingHandler!.submit(rawBody, remoteIp)
        send(200, result)
        return
      }

      const statusMatch = /^\/peer\/pair\/status\/([^/]+)$/.exec(pathname)
      if (statusMatch !== null) {
        if (req.method !== 'GET') {
          send(405, { error: { code: 'BAD_REQUEST', message: 'method not allowed' } })
          return
        }
        let requestId: string
        try {
          requestId = decodeURIComponent(statusMatch[1] as string)
        } catch {
          send(400, { error: { code: 'BAD_REQUEST', message: 'invalid requestId encoding' } })
          return
        }
        const authHeader = headerValue(req, 'authorization') ?? ''
        const bearerMatch = /^Bearer\s+([A-Za-z0-9._-]{1,512})$/i.exec(authHeader.trim())
        const pollToken = bearerMatch?.[1]
        const result = await this.pairingHandler!.getStatus(requestId, pollToken, remoteIp)
        send(200, result)
        return
      }

      send(404, { error: { code: 'NOT_FOUND', message: 'unknown pairing route' } })
    } catch (error) {
      if (error instanceof PairingHttpError) {
        send(error.status, { error: { code: error.code, message: error.message } })
        return
      }
      send(500, {
        error: { code: 'INTERNAL', message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = safeParsePathname(req.url)
    if (pathname === undefined) {
      rejectUpgrade(socket, 400, 'Bad Request')
      return
    }
    if (pathname !== '/ws/peer') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const allowLegacyCa = this.tls.caPem !== this.tls.certPem
    const peerIdentity = peerIdentityFromSocket(req, this.verifyPeerCert, allowLegacyCa)
    if (peerIdentity === undefined || this.isRevoked(peerIdentity.deviceId)) {
      this.logger.warn(`rejected /ws/peer upgrade from ${peerIdentity?.deviceId ?? 'unknown cert'}`)
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
    const requested = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
    const negotiated = negotiateFeatures(requested, this.supportedFeatures()) as BrokerFeature[]
    this.wss.handleUpgrade(req, socket, head, ws => {
      this.attachPeerSocket(ws, peerIdentity.deviceId, negotiated, peerIdentity.role)
    })
  }

  private attachPeerSocket(
    ws: WebSocket,
    peerDeviceId: string,
    negotiated: readonly BrokerFeature[],
    initialRole?: WorkspaceRole,
  ): void {
    const session = this.runtime.createSession({
      peerDeviceId,
      negotiated,
      resolveCallerRole: () =>
        this.resolvePeerRole?.(peerDeviceId) ??
        this.runtime.deps.workspace?.getRoleOf(peerDeviceId) ??
        initialRole,
      sink: {
        sendEvent: <Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): boolean => {
          if (ws.readyState !== WebSocket.OPEN) return false
          try {
            ws.send(JSON.stringify({ t: 'evt', op, body }))
            return true
          } catch {
            return false
          }
        },
        sendBinary: (frame: Uint8Array): void => {
          if (ws.readyState !== WebSocket.OPEN) return
          try {
            ws.send(frame)
          } catch {
            // ignore
          }
        },
        bufferedAmount: () => ws.bufferedAmount,
      },
    })

    const conn: ActivePeerConn = { ws, peerDeviceId, session }
    this.activeConns.add(conn)
    this.logger.info(`peer connected: ${peerDeviceId} (session=${session.sessionId})`)
    this.onPeerConnected?.(peerDeviceId)

    const sendResponse = (
      id: FrameId,
      result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
    ): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      const frame = result.ok
        ? { t: 'res', id, ok: true, body: result.body }
        : { t: 'res', id, ok: false, error: result.error }
      try {
        ws.send(JSON.stringify(frame))
      } catch {
        // ignore
      }
    }

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        const decoded = decodeTerminalFrame(rawToBuffer(data))
        if (!decoded.ok) return
        session.writeTerminal(decoded.channelId, decoded.payload)
        return
      }
      const text = rawToBuffer(data).toString('utf8')
      const parsed = parseBrokerFrame(text)
      if (!parsed.ok) {
        ws.close(1002, 'BAD_REQUEST')
        return
      }
      const frame = parsed.frame
      if (frame.t === 'evt' && frame.op === 'workspace.sync') {
        this.onWorkspaceSync?.(peerDeviceId, frame.body)
        return
      }
      if (frame.t !== 'req') return
      void session
        .dispatch(frame)
        .then(body => sendResponse(frame.id, { ok: true, body }))
        .catch((error: unknown) => {
          sendResponse(frame.id, { ok: false, error: toProtocolError(error) })
        })
    })

    const cleanup = (): void => {
      if (!this.activeConns.delete(conn)) return
      this.logger.info(`peer disconnected: ${peerDeviceId} (session=${session.sessionId})`)
      void session.close()
    }
    ws.on('close', cleanup)
    ws.on('error', error => {
      this.logger.warn(`peer ws error (${peerDeviceId}): ${String(error)}`)
    })
  }
}
