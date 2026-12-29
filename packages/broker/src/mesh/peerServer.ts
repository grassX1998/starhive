import type { X509Certificate } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { Duplex } from 'node:stream'

import {
  BROKER_FEATURES,
  FEATURE_HEADER,
  MAX_WS_PAYLOAD_BYTES,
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
  type WorkspaceSyncMessage,
} from '@starhive/protocol'
import { WebSocket, WebSocketServer, type RawData } from 'ws'

import { KeyedLogThrottler, normalizeLogThrottleReason, silentLogger, type Logger } from '../log.js'
import { toProtocolError } from '../rpc/router.js'
import type { DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import {
  attachWsHeartbeat,
  DEFAULT_PEER_PING_INTERVAL_MS,
  rawToBuffer,
  serializeBoundedResponseFrame,
} from '../shared/wsFrame.js'
import { PairingHttpError } from '../workspace/pairing.js'
import { REVOKE_PROOF_HEADER, type PeerCertClassification } from '../workspace/tls.js'
import {
  classifyPeerFromSocket,
  headerValue,
  readBoundedJson,
  rejectUpgrade,
  safeParsePathname,
} from './peerServerHttp.js'
import type { DeviceRuntime, PeerSession } from './peerSession.js'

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
  /** Zero-Hub 模式：基于 Workspace NS1 公钥核验自签名对端证书，返回已认证 deviceId。 */
  verifyPeerCert?: (cert: X509Certificate) => string | undefined
  /** Zero-Hub 模式：细粒度分类证书（区分已吊销附签名证明、未同步新成员 503 重试、非法证书）。 */
  classifyPeerCert?: (cert: X509Certificate) => PeerCertClassification
  /** Zero-Hub 模式：新 Peer 建连后回调（用于立即触发 sync.hello 握手）。 */
  onPeerConnected?: (peerDeviceId: string) => void
  /** Zero-Hub 模式：收到对端 `workspace.sync` 帧时回调。 */
  onWorkspaceSync?: (peerDeviceId: string, message: WorkspaceSyncMessage) => void
  /** Zero-Hub 模式：受限未认证配对入域处理器（/peer/pair/*）。 */
  pairingHandler?: PeerPairingHandler
  /** Peer WebSocket ping/pong 探活间隔（毫秒），默认 25_000；<=0 禁用。 */
  pingIntervalMs?: number
  logger?: Logger
}

export interface PeerListenResult {
  port: number
  bound: string[]
}

export interface PeerReconcileHostsResult {
  bound: string[]
  added: string[]
  removed: string[]
  failed: string[]
}

interface ActivePeerConn {
  ws: WebSocket
  peerDeviceId: string
  session: PeerSession
  stopHeartbeat: () => void
}

const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
} as const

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
  private readonly verifyPeerCert?: (cert: X509Certificate) => string | undefined
  private readonly classifyPeerCert?: (cert: X509Certificate) => PeerCertClassification
  private readonly onPeerConnected?: (peerDeviceId: string) => void
  private readonly onWorkspaceSync?: (peerDeviceId: string, message: WorkspaceSyncMessage) => void
  private readonly pairingHandler?: PeerPairingHandler
  private readonly pingIntervalMs: number
  private readonly logger: Logger
  private tls: DeviceTlsMaterial
  private readonly wss: WebSocketServer
  private readonly servers = new Map<string, HttpsServer>()
  private readonly activeConns = new Set<ActivePeerConn>()
  private readonly logThrottler = new KeyedLogThrottler()
  private boundPort = 0

  constructor(options: PeerServerOptions) {
    this.runtime = options.runtime
    this.tls = options.tls
    this.isRevoked = options.isRevoked
    this.getSummary = options.getSummary
    this.supportedFeatures = options.supportedFeatures ?? (() => BROKER_FEATURES)
    this.verifyPeerCert = options.verifyPeerCert
    this.classifyPeerCert = options.classifyPeerCert
    this.onPeerConnected = options.onPeerConnected
    this.onWorkspaceSync = options.onWorkspaceSync
    this.pairingHandler = options.pairingHandler
    this.pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PEER_PING_INTERVAL_MS
    this.logger = options.logger ?? silentLogger

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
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

  get port(): number { return this.boundPort }
  get boundHosts(): string[] { return [...this.servers.keys()] }
  get activeConnectionCount(): number { return this.activeConns.size }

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
      this.logger.warn(`peer server failed to bind additional host ${trimmed}:${this.boundPort}: ${String(error)}`)
      return false
    }
  }

  /** 运行中动态对账监听地址：补绑新地址，并优雅摘除过期旧地址（仅 `server.close()` 不断活连接，至少保留 1 个监听）。 */
  async reconcileHosts(desiredHosts: readonly string[]): Promise<PeerReconcileHostsResult> {
    if (this.boundPort === 0) return { bound: [], added: [], removed: [], failed: [] }
    const unique = [...new Set(desiredHosts.map(h => h.trim()).filter(h => h.length > 0))]
    if (unique.length === 0) return { bound: this.boundHosts, added: [], removed: [], failed: [] }
    const desired = new Set(unique)
    const added: string[] = []
    const failed: string[] = []
    for (const host of unique) {
      if (this.servers.has(host)) continue
      if (await this.ensureHost(host)) added.push(host)
      else failed.push(host)
    }
    const removed: string[] = []
    for (const [host, server] of [...this.servers]) {
      if (desired.has(host)) continue
      if (this.servers.size <= 1) break
      this.servers.delete(host)
      removed.push(host)
      try { server.close() } catch { /* ignore */ }
      this.logger.info(`peer server stopped listening on stale host ${host}:${this.boundPort}`)
    }
    return { bound: this.boundHosts, added, removed, failed }
  }

  /** 证书续签后热重载（不断现有 Peer 连接）。 */
  reloadTls(material: DeviceTlsMaterial): void {
    this.tls = material
    const useCa = this.verifyPeerCert === undefined && this.classifyPeerCert === undefined
    for (const server of this.servers.values()) {
      server.setSecureContext({
        key: material.keyPem,
        cert: material.certPem,
        ...(useCa ? { ca: material.caPem } : {}),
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

  /** 返回指定入站 Peer 当前连接协商出的特性集合（用于跨版本 workspace.sync 兼容判断）。 */
  getPeerFeatures(peerDeviceId: string): ReadonlySet<BrokerFeature> | undefined {
    for (const conn of this.activeConns) {
      if (conn.peerDeviceId !== peerDeviceId || conn.ws.readyState !== WebSocket.OPEN) continue
      if (conn.session.negotiated.length > 0) return new Set(conn.session.negotiated)
    }
    return undefined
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
      conn.stopHeartbeat()
      try { conn.ws.close(1001, 'peer_shutdown') } catch { /* ignore */ }
      await conn.session.close()
    }
    this.activeConns.clear()
    this.logThrottler.clear()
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
          ...(this.verifyPeerCert === undefined && this.classifyPeerCert === undefined
            ? { ca: this.tls.caPem }
            : {}),
          requestCert: true,
          rejectUnauthorized: this.verifyPeerCert === undefined && this.classifyPeerCert === undefined,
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
        try { server.close() } catch { /* ignore */ }
        reject(error)
      }
      const onListening = (): void => {
        server.off('error', onError)
        let boundLabel = `${host}:${port}`
        server.on('error', err => {
          this.logger.warn(`peer server runtime error on ${boundLabel}: ${String(err)}`)
        })
        const addr = server.address()
        if (addr === null || typeof addr === 'string') {
          server.close()
          reject(new Error('peer server did not bind TCP address'))
          return
        }
        boundLabel = `${host}:${addr.port}`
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
    const auth = classifyPeerFromSocket(
      req,
      this.classifyPeerCert,
      this.verifyPeerCert,
      this.isRevoked,
    )
    if (auth.status !== 'ok') {
      res.statusCode = auth.status === 'unknown_member' ? 503 : 403
      if (auth.status === 'revoked' && auth.proofHeader !== undefined) {
        res.setHeader(REVOKE_PROOF_HEADER, auth.proofHeader)
      }
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          error: {
            code: auth.status === 'unknown_member' ? 'SERVICE_UNAVAILABLE' : 'UNAUTHORIZED',
            message:
              auth.status === 'unknown_member'
                ? 'peer membership not yet synced; retry later'
                : 'peer certificate rejected',
          },
        }),
      )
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
    const auth = classifyPeerFromSocket(
      req,
      this.classifyPeerCert,
      this.verifyPeerCert,
      this.isRevoked,
    )
    if (auth.status !== 'ok') {
      const label = auth.status === 'invalid' ? 'unknown cert' : `${auth.deviceId} (${auth.status})`
      this.logger.warn(`rejected /ws/peer upgrade from ${label}`)
      if (auth.status === 'unknown_member') {
        rejectUpgrade(socket, 503, 'Service Unavailable')
      } else {
        rejectUpgrade(
          socket,
          403,
          'Forbidden',
          auth.status === 'revoked' && auth.proofHeader !== undefined
            ? { [REVOKE_PROOF_HEADER]: auth.proofHeader }
            : undefined,
        )
      }
      return
    }
    const peerDeviceId = auth.deviceId
    const requested = parseFeatureHeader(headerValue(req, FEATURE_HEADER))
    const negotiated = negotiateFeatures(requested, this.supportedFeatures()) as BrokerFeature[]
    this.wss.handleUpgrade(req, socket, head, ws => {
      this.attachPeerSocket(ws, peerDeviceId, negotiated)
    })
  }

  private attachPeerSocket(
    ws: WebSocket,
    peerDeviceId: string,
    negotiated: readonly BrokerFeature[],
  ): void {
    const session = this.runtime.createSession({
      peerDeviceId,
      negotiated,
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

    let stopHeartbeat = (): void => undefined
    const conn: ActivePeerConn = {
      ws,
      peerDeviceId,
      session,
      stopHeartbeat: () => stopHeartbeat(),
    }
    this.activeConns.add(conn)
    const badKey = `bad-peer:${peerDeviceId}`
    this.logThrottler.infoWhenActive(this.logger, badKey, `conn:${peerDeviceId}`, `peer connected: ${peerDeviceId} (session=${session.sessionId})`)
    this.onPeerConnected?.(peerDeviceId)

    const cleanup = (): void => {
      stopHeartbeat()
      if (!this.activeConns.delete(conn)) return
      this.logThrottler.infoWhenActive(this.logger, badKey, `disc:${peerDeviceId}`, `peer disconnected: ${peerDeviceId} (session=${session.sessionId})`)
      void session.close()
    }
    const heartbeat = attachWsHeartbeat(ws, this.pingIntervalMs, () => {
      this.logger.warn(`terminating unresponsive peer ws (${peerDeviceId}, session=${session.sessionId})`)
      cleanup()
    })
    stopHeartbeat = heartbeat.stop

    const sendResponse = (
      id: FrameId,
      result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
    ): void => {
      if (ws.readyState !== WebSocket.OPEN) return
      const serialized = serializeBoundedResponseFrame(id, result, this.logger, `peer=${peerDeviceId}`)
      try {
        ws.send(serialized)
      } catch {
        // ignore
      }
    }

    let closingBadFrame = false
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (closingBadFrame) return
      heartbeat.markAlive()
      if (isBinary) {
        const decoded = decodeTerminalFrame(rawToBuffer(data))
        if (!decoded.ok) return
        session.writeTerminal(decoded.channelId, decoded.payload)
        return
      }
      const text = rawToBuffer(data).toString('utf8')
      const parsed = parseBrokerFrame(text)
      if (!parsed.ok) {
        if (parsed.unknownOp !== undefined) {
          if (parsed.unknownOp.t === 'req' && parsed.unknownOp.id !== undefined) {
            this.logger.warn(
              `peer ${peerDeviceId} sent unsupported req op ${parsed.unknownOp.op}; replying UNSUPPORTED_BY_DEVICE without closing ws`,
            )
            sendResponse(parsed.unknownOp.id, {
              ok: false,
              error: protocolError('UNSUPPORTED_BY_DEVICE', parsed.error.message),
            })
          } else {
            this.logger.warn(
              `ignoring unsupported evt op ${parsed.unknownOp.op} from peer ${peerDeviceId}`,
            )
          }
          return
        }
        closingBadFrame = true
        if (this.logThrottler.mark(badKey)) this.logThrottler.touch(`conn:${peerDeviceId}`)
        const key = `bad:${peerDeviceId}:${normalizeLogThrottleReason(parsed.error.message)}`
        this.logThrottler.warn(this.logger, key, `closing peer ${peerDeviceId} (1002 BAD_REQUEST): ${parsed.error.message}`)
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

    ws.on('close', cleanup)
    ws.on('error', error => {
      this.logger.warn(`peer ws error (${peerDeviceId}): ${String(error)}`)
    })
  }
}
