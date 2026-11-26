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
} from '@starhive/protocol'
import { WebSocket, WebSocketServer, type RawData } from 'ws'

import { silentLogger, type Logger } from '../log.js'
import { rawToBuffer } from '../rpc/clientTypes.js'
import { toProtocolError } from '../rpc/router.js'
import { extractDeviceIdFromCert, type DeviceTlsMaterial } from './certManager.js'
import type { DeviceRuntime, PeerSession } from './peerSession.js'

export interface PeerServerOptions {
  runtime: DeviceRuntime
  tls: DeviceTlsMaterial
  isRevoked: (deviceId: string) => boolean
  getSummary: () => DeviceSummary
  supportedFeatures?: () => readonly BrokerFeature[]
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

function peerDeviceIdFromSocket(req: IncomingMessage): string | undefined {
  const tlsSocket = req.socket as TLSSocket
  if (typeof tlsSocket.getPeerX509Certificate !== 'function') return undefined
  const peerCert = tlsSocket.getPeerX509Certificate()
  if (peerCert === undefined) return undefined
  return extractDeviceIdFromCert(peerCert)
}

/**
 * 设备侧 mTLS Peer 直连服务端（默认监听 `:8445`）：
 * - 强制双向 TLS（`requestCert: true, rejectUnauthorized: true`），只信任私有 CA 签发的设备证书；
 * - 提取并校验客户端证书中的 `URI:spiffe://starhive/device/<deviceId>`，实时核对吊销清单；
 * - `GET /peer/info` 返回本机实时摘要与能力；
 * - `WS /ws/peer` 为每个来访 Peer 创建独立隔离的 `PeerSession`。
 */
export class PeerServer {
  private readonly runtime: DeviceRuntime
  private readonly isRevoked: (deviceId: string) => boolean
  private readonly getSummary: () => DeviceSummary
  private readonly supportedFeatures: () => readonly BrokerFeature[]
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

  /** 收到吊销列表更新时，立即踢除来自被吊销设备的全部入站连接。 */
  kickDevice(deviceId: string): number {
    let kicked = 0
    for (const conn of [...this.activeConns]) {
      if (conn.peerDeviceId !== deviceId) continue
      kicked += 1
      try {
        conn.ws.close(4002, 'device_revoked')
        conn.ws.terminate()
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
          ca: this.tls.caPem,
          requestCert: true,
          rejectUnauthorized: true,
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
    const peerDeviceId = peerDeviceIdFromSocket(req)
    if (peerDeviceId === undefined || this.isRevoked(peerDeviceId)) {
      res.statusCode = 403
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.end(JSON.stringify({ error: { code: 'UNAUTHORIZED', message: 'peer certificate rejected' } }))
      return
    }
    const pathname = new URL(req.url ?? '/', 'https://localhost').pathname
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

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = new URL(req.url ?? '/', 'https://localhost').pathname
    if (pathname !== '/ws/peer') {
      rejectUpgrade(socket, 404, 'Not Found')
      return
    }
    const peerDeviceId = peerDeviceIdFromSocket(req)
    if (peerDeviceId === undefined || this.isRevoked(peerDeviceId)) {
      this.logger.warn(`rejected /ws/peer upgrade from ${peerDeviceId ?? 'unknown cert'}`)
      rejectUpgrade(socket, 403, 'Forbidden')
      return
    }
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

    const conn: ActivePeerConn = { ws, peerDeviceId, session }
    this.activeConns.add(conn)
    this.logger.info(`peer connected: ${peerDeviceId} (session=${session.sessionId})`)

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
