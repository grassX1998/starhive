import {
  FEATURE_HEADER,
  MAX_WS_PAYLOAD_BYTES,
  decodeTerminalFrame,
  formatFeatureHeader,
  frameIdSchema,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerFrame,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerRequestFrame,
  type BrokerResBody,
  type ErrorCode,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

import type { Credentials } from '../enroll.js'
import type { Logger } from '../log.js'
import { brokerUrl } from '../url.js'
import {
  serializeBoundedRequestFrame,
  serializeBoundedResponseFrame,
} from '../shared/wsFrame.js'
import { pendingKey, rawToBuffer, type PendingRequest } from './clientTypes.js'
import { BrokerRequestError } from './router.js'

export interface BrokerWsTransportOptions {
  credentials: Credentials
  gatewayUrl: string
  ca: string | null
  logger: Logger
  random: () => number
  reconnectMinMs: number
  reconnectMaxMs: number
  handshakeFatalBackoffMs: number
  requestTimeoutMs: number
  isStopping: () => boolean
  requestedFeatures: () => BrokerFeature[]
  onOpen: (ws: WebSocket) => void
  onClose: () => void
  onRequest: (frame: BrokerRequestFrame) => void
  onEvent?: (frame: Extract<BrokerFrame, { t: 'evt' }>) => void
  onBinaryTerminal: (channelId: number, payload: Uint8Array) => void
}

/**
 * Broker 出站 WebSocket 传输层：维护连接建立、特性头协商、指数退避重连、
 * 出站 RPC pending 表以及文本/二进制帧编解码。
 */
export class BrokerWsTransport {
  private readonly options: BrokerWsTransportOptions
  private ws: WebSocket | null = null
  private isOpen = false
  private negotiated: BrokerFeature[] = []
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDelay: number
  private fatalHandshakeCode: ErrorCode | null = null
  private readonly pending = new Map<string, PendingRequest>()
  private nextRequestId = 0

  constructor(options: BrokerWsTransportOptions) {
    this.options = options
    this.reconnectDelay = options.reconnectMinMs
  }

  get connected(): boolean {
    return this.isOpen
  }

  get negotiatedFeatures(): readonly BrokerFeature[] {
    return this.negotiated
  }

  get bufferedAmount(): number {
    return this.ws?.bufferedAmount ?? 0
  }

  isCurrentSocket(ws: WebSocket): boolean {
    return this.ws === ws
  }

  hasFeature(feature: BrokerFeature): boolean {
    return this.negotiated.includes(feature)
  }

  resetReconnectDelay(): void {
    this.reconnectDelay = this.options.reconnectMinMs
    this.fatalHandshakeCode = null
  }

  markFatalHandshake(code: ErrorCode): void {
    this.fatalHandshakeCode = code
  }

  closeSocket(code: number, reason: string): void {
    const ws = this.ws
    if (ws === null) return
    try {
      ws.close(code, reason)
    } catch {
      // close 失败时等待底层 socket 自行断开。
    }
  }

  clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  rejectPending(code: ErrorCode, message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new BrokerRequestError(code, message))
    }
    this.pending.clear()
  }

  connect(): void {
    if (this.options.isStopping()) return

    const requested = this.options.requestedFeatures()
    this.negotiated = []
    let ws: WebSocket
    let url: string
    try {
      url = brokerUrl(this.options.gatewayUrl)
      ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.options.credentials.deviceId}.${this.options.credentials.deviceSecret}`,
          ...(requested.length > 0 ? { [FEATURE_HEADER]: formatFeatureHeader(requested) } : {}),
        },
        perMessageDeflate: {
          threshold: 1024,
          clientNoContextTakeover: true,
          serverNoContextTakeover: true,
        },
        maxPayload: MAX_WS_PAYLOAD_BYTES,
        ...(url.startsWith('wss:')
          ? {
              rejectUnauthorized: true,
              ...(this.options.ca !== null ? { ca: this.options.ca } : {}),
            }
          : {}),
      })
    } catch (error) {
      this.options.logger.error(`failed to create websocket: ${(error as Error).message}`)
      this.scheduleReconnect(this.nextReconnectDelay())
      return
    }

    this.ws = ws
    this.isOpen = false

    // 101 响应头里带回双方交集；协商结果绑定当前连接，不支持该头即为空（旧 gateway）。
    ws.on('upgrade', (response: import('node:http').IncomingMessage) => {
      if (this.ws !== ws) return
      const raw = response.headers[FEATURE_HEADER]
      const value = Array.isArray(raw) ? raw.join(',') : raw
      this.negotiated = parseFeatureHeader(value ?? null)
      if (this.negotiated.length > 0) {
        this.options.logger.debug(`feature negotiation: ${this.negotiated.join(',')}`)
      }
    })

    ws.on('open', () => {
      if (this.ws !== ws) return
      this.isOpen = true
      this.options.logger.debug('websocket open')
      this.options.onOpen(ws)
    })

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws) return
      this.handleMessage(data, isBinary)
    })

    ws.on('error', (error: Error) => {
      if (this.ws !== ws) return
      this.options.logger.warn(`websocket error: ${error.message}`)
    })

    ws.on('close', (code: number, reason: Buffer) => {
      if (this.ws !== ws) return
      this.ws = null
      this.onConnectionClosed(code, reason.toString())
    })
  }

  async closeGracefully(): Promise<void> {
    const ws = this.ws
    if (ws === null) return

    await new Promise<void>(resolve => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      ws.once('close', finish)
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'broker stopping')
        } else {
          finish()
        }
      } catch {
        finish()
      }
      const timer = setTimeout(() => {
        try {
          ws.terminate()
        } catch {
          // 已经断开。
        }
        finish()
      }, 1_000)
      timer.unref()
    })
  }

  request<K extends BrokerReqOp>(
    op: K,
    body: BrokerReqBody<K>,
    timeoutMs = this.options.requestTimeoutMs,
  ): Promise<BrokerResBody<K>> {
    return new Promise<BrokerResBody<K>>((resolve, reject) => {
      if (!this.isOpen || this.ws === null) {
        reject(new BrokerRequestError('BROKER_DISCONNECTED', 'not connected'))
        return
      }
      const id = `b${++this.nextRequestId}`
      let serialized: string
      try {
        serialized = serializeBoundedRequestFrame(id, op, body)
      } catch (error) {
        reject(error)
        return
      }
      const key = pendingKey(id)
      const timer = setTimeout(() => {
        if (this.pending.delete(key)) {
          reject(new BrokerRequestError('TIMEOUT', `${op} timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      this.pending.set(key, {
        op,
        resolve: resolve as (responseBody: unknown) => void,
        reject,
        timer,
      })
      try {
        this.ws.send(serialized)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(new BrokerRequestError('BROKER_DISCONNECTED', (error as Error).message))
      }
    })
  }

  sendResponse(
    id: FrameId,
    result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    if (!this.isOpen || this.ws === null) return
    const serialized = serializeBoundedResponseFrame(id, result, this.options.logger, 'broker-ws')
    try {
      this.ws.send(serialized)
    } catch (error) {
      this.options.logger.warn(`failed to send response: ${(error as Error).message}`)
    }
  }

  sendEvent<K extends BrokerEvtOp>(op: K, body: BrokerEvtBody<K>): boolean {
    if (!this.isOpen || this.ws === null) return false
    try {
      this.ws.send(JSON.stringify({ t: 'evt', op, body }))
      return true
    } catch (error) {
      this.options.logger.warn(`failed to send ${op}: ${(error as Error).message}`)
      return false
    }
  }

  sendBinary(frame: Uint8Array): void {
    if (!this.isOpen || this.ws === null) return
    try {
      this.ws.send(frame)
    } catch (error) {
      this.options.logger.warn(`failed to send terminal frame: ${(error as Error).message}`)
    }
  }

  private onConnectionClosed(code: number, reason: string): void {
    this.isOpen = false
    this.negotiated = []
    this.rejectPending(
      'BROKER_DISCONNECTED',
      `connection closed (${code}${reason.length > 0 ? `: ${reason}` : ''})`,
    )
    this.options.onClose()

    if (this.options.isStopping()) return

    const fatal = this.fatalHandshakeCode
    this.fatalHandshakeCode = null

    if (fatal !== null) {
      const base = this.reconnectDelay
      this.reconnectDelay = Math.min(
        this.options.reconnectMaxMs,
        Math.max(base * 2, this.options.handshakeFatalBackoffMs),
      )
      // 协议/鉴权被拒属于不可自愈错误：使用独立的更长退避，不被普通重连上限压回。
      const delay = Math.max(this.options.handshakeFatalBackoffMs, base)
      this.options.logger.warn(`reconnect after ${fatal} in ${delay}ms`)
      this.scheduleReconnect(delay)
      return
    }

    this.scheduleReconnect(this.nextReconnectDelay())
  }

  private nextReconnectDelay(): number {
    const base = Math.max(this.options.reconnectMinMs, this.reconnectDelay)
    const jitter = 0.8 + this.options.random() * 0.4
    const delay = Math.min(
      this.options.reconnectMaxMs,
      Math.max(this.options.reconnectMinMs, Math.round(base * jitter)),
    )
    this.reconnectDelay = Math.min(this.options.reconnectMaxMs, base * 2)
    return delay
  }

  private scheduleReconnect(delay: number): void {
    if (this.options.isStopping()) return
    this.clearReconnectTimer()
    this.options.logger.info(`reconnecting in ${delay}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private handleMessage(data: RawData, isBinary: boolean): void {
    if (isBinary) {
      const decoded = decodeTerminalFrame(rawToBuffer(data))
      if (!decoded.ok) {
        this.options.logger.warn(`invalid terminal frame: ${decoded.error.message}`)
        return
      }
      this.options.onBinaryTerminal(decoded.channelId, decoded.payload)
      return
    }

    const text = rawToBuffer(data).toString('utf8')
    const parsed = parseBrokerFrame(text)
    if (!parsed.ok) {
      this.replyBadRequest(text, parsed.error)
      return
    }

    const frame = parsed.frame
    if (frame.t === 'res') {
      this.handleResponse(text, frame)
      return
    }
    if (frame.t === 'req') {
      this.options.onRequest(frame)
      return
    }
    if (frame.t === 'evt' && this.options.onEvent !== undefined) {
      this.options.onEvent(frame)
      return
    }
    this.options.logger.debug(`unexpected evt from gateway: ${frame.op}`)
  }

  private handleResponse(text: string, frame: BrokerFrame): void {
    if (frame.t !== 'res') return
    const key = pendingKey(frame.id)
    const pending = this.pending.get(key)
    if (pending === undefined) {
      this.options.logger.debug(`response for unknown request id: ${String(frame.id)}`)
      return
    }
    this.pending.delete(key)
    clearTimeout(pending.timer)

    const validated = parseBrokerResponse(pending.op, text)
    if (!validated.ok) {
      pending.reject(new BrokerRequestError('BAD_REQUEST', validated.error.message))
      return
    }
    if (!validated.frame.ok) {
      pending.reject(
        new BrokerRequestError(validated.frame.error.code, validated.frame.error.message),
      )
      return
    }
    pending.resolve(validated.frame.body)
  }

  private replyBadRequest(text: string, error: ProtocolError): void {
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      this.options.logger.warn(`invalid frame (not JSON): ${error.message}`)
      return
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      this.options.logger.warn(`invalid frame: ${error.message}`)
      return
    }
    const record = raw as Record<string, unknown>
    if (record.t !== 'req') {
      this.options.logger.warn(`invalid frame: ${error.message}`)
      return
    }
    const id = frameIdSchema.safeParse(record.id)
    if (!id.success) {
      this.options.logger.warn(`invalid request frame without usable id: ${error.message}`)
      return
    }
    this.sendResponse(id.data, { ok: false, error: protocolError('BAD_REQUEST', error.message) })
  }
}
