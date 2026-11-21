import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'

import {
  FEATURE_HEADER,
  MAX_AGENT_BLOB_CHUNK_BYTES,
  decodeTerminalFrame,
  encodeTerminalFrame,
  enrollRequestSchema,
  enrollResponseSchema,
  formatFeatureHeader,
  negotiateFeatures,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  type BrokerEvtOp,
  type BrokerEventFrame,
  type BrokerFrame,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerRequestFrame,
  type BrokerResBody,
  type EnrollRequest,
  type ErrorCode,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'
import { WebSocket, WebSocketServer } from 'ws'

import { waitFor } from './test-helpers.js'

export type HelloOutcome =
  | { ok: true; response: BrokerResBody<'hello'> }
  | { ok: false; error: ProtocolError }

export interface FakeTlsOptions {
  /** PEM，服务器私钥。 */
  key: string | Buffer
  /** PEM，服务器证书（SAN 需覆盖 127.0.0.1）。 */
  cert: string | Buffer
}

export interface FakeGatewayOptions {
  token?: string
  deviceId?: string
  deviceSecret?: string
  /** 提供时以 https + wss 监听（自签测试证书）。 */
  tls?: FakeTlsOptions
  /** 自定义 hello 应答（默认用 helloConfig 与递增 connGen）。 */
  helloHandler?: (hello: BrokerReqBody<'hello'>, attempt: number) => HelloOutcome
  ackHeartbeats?: boolean
  /** 新 gateway：在 101 响应头回这些特性（与 broker 请求求交集由测试自行给定）。 */
  features?: string[]
}

/** 测试用 broker 制品三件套。 */
export interface FakeArtifact {
  tgz: Buffer
  manifest: Buffer
  sig: string
}

export interface FakeArtifactRequest {
  path: string
  /** `?platform=` 的取值；旧 broker 不带参数时为 null。 */
  platform: string | null
  authorized: boolean
}

interface FakePendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

function rawToBuffer(data: unknown): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[])
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.from(data as Buffer)
}

function pendingKey(id: FrameId): string {
  return `${typeof id}:${String(id)}`
}

/**
 * 单个 broker 连接的网关侧视图：自动应答 hello/heartbeat，记录 req/evt/终端输出，
 * 并能主动向 broker 发 req 或二进制帧。
 */
export class FakeConnection {
  readonly messages: BrokerFrame[] = []
  readonly requests: BrokerRequestFrame[] = []
  readonly events: BrokerEventFrame[] = []
  readonly helloBodies: BrokerReqBody<'hello'>[] = []
  readonly heartbeatBodies: BrokerReqBody<'heartbeat'>[] = []
  readonly heartbeatTimes: number[] = []
  readonly parseErrors: ProtocolError[] = []
  readonly terminalData = new Map<number, Buffer[]>()

  private readonly pending = new Map<string, FakePendingRequest>()
  private nextRequestId = 0
  private readonly closePromise: Promise<void>
  private resolveClose!: () => void
  private closed = false

  constructor(
    readonly ws: WebSocket,
    private readonly gateway: FakeGateway,
    readonly helloAttempt: number,
  ) {
    this.closePromise = new Promise<void>(resolve => {
      this.resolveClose = resolve
    })
    ws.on('message', (data, isBinary) => {
      this.onMessage(rawToBuffer(data), isBinary)
    })
    ws.on('close', () => {
      if (this.closed) return
      this.closed = true
      this.rejectPending('fake gateway connection closed')
      this.resolveClose()
    })
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN
  }

  terminalOutput(channel: number): string {
    const chunks = this.terminalData.get(channel) ?? []
    return Buffer.concat(chunks).toString('utf8')
  }

  sendBinary(channel: number, payload: Uint8Array): void {
    if (!this.isOpen) throw new Error('fake gateway connection is not open')
    this.ws.send(encodeTerminalFrame(channel, payload))
  }

  sendText(frame: unknown): void {
    if (!this.isOpen) throw new Error('fake gateway connection is not open')
    this.ws.send(JSON.stringify(frame))
  }

  request<K extends BrokerReqOp>(
    op: K,
    body: BrokerReqBody<K>,
    timeoutMs = 3_000,
  ): Promise<BrokerResBody<K>> {
    if (!this.isOpen) return Promise.reject(new Error('fake gateway connection is not open'))
    const id = `g${++this.nextRequestId}`
    const key = pendingKey(id)
    return new Promise<BrokerResBody<K>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key)
        reject(new Error(`fake gateway timed out waiting for ${op} response`))
      }, timeoutMs)
      this.pending.set(key, {
        op,
        resolve: resolve as (responseBody: unknown) => void,
        reject,
        timer,
      })
      this.sendText({ t: 'req', id, op, body })
    })
  }

  waitForHello(timeoutMs = 3_000): Promise<BrokerReqBody<'hello'>> {
    return waitFor(
      () => (this.helloBodies.length > 0 ? this.helloBodies[0] : undefined),
      timeoutMs,
      'broker hello',
    )
  }

  waitForRequest(op: BrokerReqOp, timeoutMs = 3_000): Promise<BrokerRequestFrame> {
    return waitFor(
      () => this.requests.find(frame => frame.op === op),
      timeoutMs,
      `broker request ${op}`,
    )
  }

  waitForEvent(
    op: BrokerEvtOp,
    predicate: (frame: BrokerEventFrame) => boolean = () => true,
    timeoutMs = 3_000,
  ): Promise<BrokerEventFrame> {
    return waitFor(
      () => this.events.find(frame => frame.op === op && predicate(frame)),
      timeoutMs,
      `broker event ${op}`,
    )
  }

  waitForHeartbeats(count: number, timeoutMs = 3_000): Promise<number> {
    return waitFor(
      () => (this.heartbeatBodies.length >= count ? this.heartbeatBodies.length : undefined),
      timeoutMs,
      `${count} heartbeats`,
    )
  }

  waitForTerminalOutput(
    channel: number,
    predicate: (output: string) => boolean,
    timeoutMs = 5_000,
  ): Promise<string> {
    return waitFor(
      () => {
        const output = this.terminalOutput(channel)
        return predicate(output) ? output : undefined
      },
      timeoutMs,
      `terminal output on channel ${channel}`,
    )
  }

  waitForClose(timeoutMs = 3_000): Promise<void> {
    return Promise.race([
      this.closePromise,
      new Promise<void>((_resolve, reject) => {
        setTimeout(() => reject(new Error('timed out waiting for fake connection close')), timeoutMs)
      }),
    ])
  }

  close(code = 1000, reason = 'fake gateway closing'): void {
    if (!this.closed) this.ws.close(code, reason)
  }

  terminate(): void {
    if (!this.closed) this.ws.terminate()
  }

  private onMessage(buffer: Buffer, isBinary: boolean): void {
    if (isBinary) {
      const decoded = decodeTerminalFrame(buffer)
      if (!decoded.ok) {
        this.parseErrors.push(decoded.error)
        return
      }
      const chunks = this.terminalData.get(decoded.channelId) ?? []
      chunks.push(Buffer.from(decoded.payload))
      this.terminalData.set(decoded.channelId, chunks)
      return
    }

    const text = buffer.toString('utf8')
    const parsed = parseBrokerFrame(text)
    if (!parsed.ok) {
      this.parseErrors.push(parsed.error)
      return
    }
    const frame = parsed.frame
    this.messages.push(frame)

    if (frame.t === 'res') {
      this.handleResponse(text, frame.id)
      return
    }
    if (frame.t === 'req') {
      this.requests.push(frame)
      this.handleBrokerRequest(frame)
      return
    }
    this.events.push(frame)
  }

  private handleResponse(text: string, id: FrameId): void {
    const key = pendingKey(id)
    const pending = this.pending.get(key)
    if (pending === undefined) return
    this.pending.delete(key)
    clearTimeout(pending.timer)

    const validated = parseBrokerResponse(pending.op, text)
    if (!validated.ok) {
      pending.reject(new Error(validated.error.message))
      return
    }
    if (!validated.frame.ok) {
      pending.reject(
        new Error(`${validated.frame.error.code}: ${validated.frame.error.message}`),
      )
      return
    }
    pending.resolve(validated.frame.body)
  }

  private handleBrokerRequest(frame: BrokerRequestFrame): void {
    if (frame.op === 'hello') {
      this.helloBodies.push(frame.body)
      const outcome = this.gateway.buildHello(frame.body, this.helloAttempt)
      if (outcome.ok) this.sendResponse(frame.id, { ok: true, body: outcome.response })
      else this.sendResponse(frame.id, { ok: false, error: outcome.error })
      return
    }
    if (frame.op === 'heartbeat') {
      this.heartbeatBodies.push(frame.body)
      this.heartbeatTimes.push(Date.now())
      if (this.gateway.ackHeartbeats) this.sendResponse(frame.id, { ok: true, body: {} })
      return
    }
    if (frame.op === 'agentConfig.blobGet') {
      const { sha256, offset, length } = frame.body
      const content = this.gateway.blobs.get(sha256)
      if (content === undefined) {
        this.sendResponse(frame.id, {
          ok: false,
          error: { code: 'NOT_FOUND', message: `blob not found: ${sha256}` },
        })
        return
      }
      const start = Math.min(offset, content.byteLength)
      const end = Math.min(
        start + Math.min(length, MAX_AGENT_BLOB_CHUNK_BYTES),
        content.byteLength,
      )
      this.sendResponse(frame.id, {
        ok: true,
        body: {
          data: content.subarray(start, end).toString('base64'),
          eof: end >= content.byteLength,
          totalSize: content.byteLength,
        },
      })
      return
    }
    this.sendResponse(frame.id, {
      ok: false,
      error: { code: 'BAD_REQUEST', message: `unexpected broker-initiated req: ${frame.op}` },
    })
  }

  private sendResponse(
    id: FrameId,
    result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    if (!this.isOpen) return
    const frame = result.ok
      ? { t: 'res', id, ok: true, body: result.body }
      : { t: 'res', id, ok: false, error: result.error }
    this.sendText(frame)
  }

  private rejectPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(message))
    }
    this.pending.clear()
  }
}

/**
 * 测试用最小 gateway：HTTP /api/enroll + /ws/broker（Bearer 校验、hello/heartbeat 自动应答）。
 * 只实现测试需要的协议子集，不模拟 gateway 业务。
 */
export class FakeGateway {
  readonly token: string
  readonly deviceId: string
  readonly deviceSecret: string
  readonly connections: FakeConnection[] = []
  readonly enrollRequests: EnrollRequest[] = []
  readonly artifacts = new Map<string, FakeArtifact>()
  readonly artifactRequests: FakeArtifactRequest[] = []
  /** agentConfig.blobGet 提供的 blob（sha256 → 内容）。 */
  readonly blobs = new Map<string, Buffer>()
  features: string[] = []
  /** 记录 broker 请求头里的特性（未带为 null）。 */
  featureRequests: (string | null)[] = []
  helloConfig: BrokerResBody<'hello'>['config'] = {
    rev: 1,
    params: { heartbeatIntervalMs: 60_000 },
  }
  ackHeartbeats = true
  helloHandler?: (hello: BrokerReqBody<'hello'>, attempt: number) => HelloOutcome

  private server: Server | HttpsServer | null = null
  private wss: WebSocketServer | null = null
  private urlValue = ''
  private readonly tlsOptions: FakeTlsOptions | undefined

  constructor(options: FakeGatewayOptions = {}) {
    this.token = options.token ?? 'join-token-for-tests'
    this.deviceId = options.deviceId ?? 'device-test-1'
    this.deviceSecret = options.deviceSecret ?? 'secret-test-1'
    this.ackHeartbeats = options.ackHeartbeats ?? true
    this.tlsOptions = options.tls
    this.features = [...(options.features ?? [])]
    if (options.helloHandler !== undefined) this.helloHandler = options.helloHandler
  }

  /** 注册供 broker 经 agentConfig.blobGet 拉取的内容。 */
  setBlob(sha256: string, content: Buffer | string): void {
    this.blobs.set(sha256, Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'))
  }

  get url(): string {
    return this.urlValue
  }

  buildHello(hello: BrokerReqBody<'hello'>, attempt: number): HelloOutcome {
    if (this.helloHandler !== undefined) return this.helloHandler(hello, attempt)
    return {
      ok: true,
      response: { connGen: attempt, config: this.helloConfig },
    }
  }

  rejectHello(code: ErrorCode = 'PROTOCOL_UNSUPPORTED', message = 'rejected'): void {
    this.helloHandler = () => ({ ok: false, error: { code, message } })
  }

  /** 注册 broker 制品：GET /api/artifacts/broker/<version>[.manifest.json|.manifest.sig]。 */
  setArtifact(version: string, artifact: FakeArtifact): void {
    this.artifacts.set(version, artifact)
  }

  async start(): Promise<string> {
    if (this.server !== null) return this.urlValue
    const handler = (request: IncomingMessage, response: ServerResponse): void => {
      void this.handleHttp(request, response)
    }
    const server =
      this.tlsOptions !== undefined
        ? createHttpsServer({ key: this.tlsOptions.key, cert: this.tlsOptions.cert }, handler)
        : createServer(handler)
    const wss = new WebSocketServer({ noServer: true })
    wss.on('headers', (headers, request) => {
      if (this.features.length === 0) return
      const header = request.headers[FEATURE_HEADER]
      const requested = parseFeatureHeader(Array.isArray(header) ? header.join(',') : (header ?? null))
      const negotiated = negotiateFeatures(requested, this.features)
      headers.push(`${FEATURE_HEADER}: ${formatFeatureHeader(negotiated)}`)
    })

    server.on('upgrade', (request, socket, head) => {
      const featureHeader = request.headers[FEATURE_HEADER]
      this.featureRequests.push(
        Array.isArray(featureHeader) ? featureHeader.join(',') : (featureHeader ?? null),
      )
      let pathname = '/'
      try {
        pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
      } catch {
        pathname = '/'
      }
      if (pathname !== '/ws/broker') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      const expected = `Bearer ${this.deviceId}.${this.deviceSecret}`
      if (request.headers.authorization !== expected) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(request, socket, head, ws => {
        wss.emit('connection', ws, request)
      })
    })

    wss.on('connection', ws => {
      const attempt = this.connections.length + 1
      this.connections.push(new FakeConnection(ws, this, attempt))
    })

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address() as AddressInfo
    this.server = server
    this.wss = wss
    const scheme = this.tlsOptions !== undefined ? 'https' : 'http'
    this.urlValue = `${scheme}://127.0.0.1:${address.port}`
    return this.urlValue
  }

  waitForConnection(index = 0, timeoutMs = 3_000): Promise<FakeConnection> {
    return waitFor(
      () => this.connections[index],
      timeoutMs,
      `fake gateway connection #${index + 1}`,
    )
  }

  async stop(): Promise<void> {
    for (const connection of this.connections) connection.terminate()
    const wss = this.wss
    this.wss = null
    if (wss !== null) {
      await new Promise<void>(resolve => wss.close(() => resolve()))
    }
    const server = this.server
    this.server = null
    if (server !== null) {
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1')
    if (request.method === 'GET' && url.pathname.startsWith('/api/artifacts/broker/')) {
      this.handleArtifact(request, response, url.pathname, url.searchParams.get('platform'))
      return
    }
    if (request.method !== 'POST' || url.pathname !== '/api/enroll') {
      this.sendJson(response, 404, { error: 'not found' })
      return
    }

    let raw = ''
    request.setEncoding('utf8')
    request.on('data', (chunk: string) => {
      raw += chunk
      if (raw.length > 1024 * 1024) request.destroy()
    })
    request.on('end', () => {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw) as unknown
      } catch {
        this.sendJson(response, 400, { error: 'bad json' })
        return
      }
      const body = enrollRequestSchema.safeParse(parsed)
      if (!body.success) {
        this.sendJson(response, 400, { error: 'bad request' })
        return
      }
      this.enrollRequests.push(body.data)
      if (body.data.token !== this.token) {
        this.sendJson(response, 401, { error: 'invalid token' })
        return
      }
      const enrollResponse = enrollResponseSchema.parse({
        deviceId: this.deviceId,
        deviceSecret: this.deviceSecret,
      })
      this.sendJson(response, 200, enrollResponse)
    })
  }

  private handleArtifact(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    platform: string | null,
  ): void {
    const expected = `Bearer ${this.deviceId}.${this.deviceSecret}`
    const authorized = request.headers.authorization === expected
    this.artifactRequests.push({ path: pathname, platform, authorized })
    if (!authorized) {
      this.sendJson(response, 401, { error: 'unauthorized' })
      return
    }

    let rest = decodeURIComponent(pathname.slice('/api/artifacts/broker/'.length))
    let kind: 'tgz' | 'manifest' | 'sig' = 'tgz'
    if (rest.endsWith('/manifest')) {
      kind = 'manifest'
      rest = rest.slice(0, -'/manifest'.length)
    } else if (rest.endsWith('/signature')) {
      kind = 'sig'
      rest = rest.slice(0, -'/signature'.length)
    }

    const artifact = this.artifacts.get(rest)
    if (artifact === undefined) {
      this.sendJson(response, 404, { error: 'artifact not found' })
      return
    }
    if (kind === 'sig') {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end(artifact.sig)
      return
    }
    const body = kind === 'manifest' ? artifact.manifest : artifact.tgz
    response.writeHead(200, {
      'content-type': kind === 'manifest' ? 'application/json' : 'application/octet-stream',
      'content-length': String(body.byteLength),
    })
    response.end(body)
  }

  private sendJson(response: ServerResponse, status: number, body: unknown): void {
    if (response.writableEnded) return
    response.writeHead(status, { 'content-type': 'application/json' })
    response.end(JSON.stringify(body))
  }
}
