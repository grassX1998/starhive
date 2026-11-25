import './ensure-build.js'

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { RawData } from 'ws'
import { WebSocket } from 'ws'

import { FEATURE_HEADER, formatFeatureHeader } from '@starhive/protocol'

import { createGateway, type CreateGatewayOptions, type GatewayInstance } from './index.js'
import { silentLogger, type Logger } from './types.js'

export const ADMIN_TOKEN = 'test-admin-token'
export const TEST_HOSTNAME = 'broker-test'

export interface StartGatewayOptions {
  root?: string
  webDir?: string
  clock?: CreateGatewayOptions['clock']
  config?: CreateGatewayOptions['config']
  timeouts?: CreateGatewayOptions['timeouts']
  updateTimeouts?: CreateGatewayOptions['updateTimeouts']
  releaseSyncFetcher?: CreateGatewayOptions['releaseSyncFetcher']
  port?: number
  host?: string
  logger?: Logger
}

export interface TestGateway {
  root: string
  gateway: GatewayInstance
  cleanup(): Promise<void>
}

export async function startGateway(options: StartGatewayOptions = {}): Promise<TestGateway> {
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'starhive-gateway-'))
  const gateway = await createGateway({
    root,
    host: options.host ?? '127.0.0.1',
    port: options.port ?? 0,
    adminToken: ADMIN_TOKEN,
    logger: options.logger ?? silentLogger,
    clock: options.clock,
    webDir: options.webDir,
    timeouts: {
      requestTimeoutMs: 800,
      heartbeatCheckIntervalMs: 20,
      ...options.timeouts,
    },
    config: {
      heartbeatIntervalMs: 5000,
      onlineTimeoutMs: 5000,
      maxWsBufferedBytes: 4 * 1024 * 1024,
      ...options.config,
    },
    ...(options.updateTimeouts !== undefined ? { updateTimeouts: options.updateTimeouts } : {}),
    ...(options.releaseSyncFetcher !== undefined
      ? { releaseSyncFetcher: options.releaseSyncFetcher }
      : {}),
  })
  return {
    root,
    gateway,
    async cleanup() {
      await gateway.close()
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function wsUrl(gateway: GatewayInstance, path: string): string {
  return `${gateway.url.replace(/^http/, 'ws')}${path}`
}

export async function login(
  gateway: GatewayInstance,
  token = ADMIN_TOKEN,
  origin = gateway.url,
): Promise<{ response: Response; cookie: string }> {
  const response = await fetch(`${gateway.url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ token }),
  })
  const setCookies = response.headers.getSetCookie()
  const session = setCookies.find(value => value.startsWith('starhive_session='))
  const cookie = session === undefined ? '' : (session.split(';')[0] as string)
  return { response, cookie }
}

export async function loginCookie(gateway: GatewayInstance): Promise<string> {
  const { response, cookie } = await login(gateway)
  if (response.status !== 200 || cookie === '') {
    throw new Error(`login failed: ${response.status}`)
  }
  return cookie
}

export interface ApiOptions {
  method?: string
  body?: unknown
  cookie?: string
  origin?: string
  headers?: Record<string, string>
}

export async function api(
  gateway: GatewayInstance,
  path: string,
  options: ApiOptions = {},
): Promise<Response> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (options.cookie !== undefined && options.cookie !== '') headers.cookie = options.cookie
  // 默认同源（模拟浏览器）；安全用例可显式传 origin 覆盖。
  headers.origin = options.origin ?? gateway.url
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  return fetch(`${gateway.url}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  })
}

export interface DeviceCredentials {
  deviceId: string
  deviceSecret: string
}

export async function createJoinToken(gateway: GatewayInstance, cookie: string, ttlMs?: number) {
  const response = await api(gateway, '/api/join-tokens', {
    method: 'POST',
    cookie,
    body: ttlMs === undefined ? {} : { ttlMs },
  })
  if (response.status !== 200) throw new Error(`join-token failed: ${response.status}`)
  return (await response.json()) as { token: string; expiresAt: string }
}

export async function enrollDevice(
  gateway: GatewayInstance,
  cookie: string,
  overrides: Record<string, unknown> = {},
): Promise<DeviceCredentials> {
  const { token } = await createJoinToken(gateway, cookie)
  const response = await api(gateway, '/api/enroll', {
    method: 'POST',
    body: {
      token,
      hostname: TEST_HOSTNAME,
      os: 'linux',
      arch: 'x64',
      version: '0.1.0',
      protocol: 1,
      ...overrides,
    },
  })
  if (response.status !== 200) {
    throw new Error(`enroll failed: ${response.status} ${await response.text()}`)
  }
  return (await response.json()) as DeviceCredentials
}

export async function waitFor<T>(
  probe: () => Promise<T | undefined> | T | undefined,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 3000
  const intervalMs = options.intervalMs ?? 20
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value !== undefined) return value
    if (Date.now() > deadline) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms: ${options.label ?? 'condition'}`)
    }
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
}

export function prepareWebDir(root: string): string {
  const webDir = join(root, 'web')
  mkdirSync(join(webDir, 'assets'), { recursive: true })
  writeFileSync(join(webDir, 'index.html'), '<!doctype html><title>test-spa</title><div id="app"></div>')
  writeFileSync(join(webDir, 'assets', 'app.js'), 'console.log("test")')
  return webDir
}

interface TextWaiter {
  kind: 'text'
  predicate: (message: any) => boolean
  resolve: (message: any) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

interface BinaryWaiter {
  kind: 'binary'
  predicate: (message: TerminalBinary) => boolean
  resolve: (message: TerminalBinary) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface TerminalBinary {
  channel: number
  payload: Uint8Array
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

export function encodeTerminal(channel: number, payload: Uint8Array): Uint8Array {
  const frame = new Uint8Array(4 + payload.byteLength)
  new DataView(frame.buffer).setUint32(0, channel, false)
  frame.set(payload, 4)
  return frame
}

function decodeTerminal(frame: Uint8Array): TerminalBinary {
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength)
  return { channel: view.getUint32(0, false), payload: frame.subarray(4) }
}

/** 测试用 ws 客户端：缓存文本/二进制帧，按谓词取用。 */
export class WsClient {
  readonly ws: WebSocket
  readonly textQueue: any[] = []
  readonly binaryQueue: TerminalBinary[] = []
  /** WS 升级响应头（broker 能力协商结果等）。 */
  upgradeHeaders: Record<string, string | string[] | undefined> = {}
  private readonly waiters: (TextWaiter | BinaryWaiter)[] = []
  closed = false
  closeCode: number | undefined
  private closeWaiters: ((code: number) => void)[] = []

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        this.deliverBinary(decodeTerminal(rawDataToBytes(data)))
        return
      }
      const text = data.toString()
      let message: unknown
      try {
        message = JSON.parse(text) as unknown
      } catch {
        message = { raw: text }
      }
      this.deliverText(message)
    })
    ws.on('close', code => {
      this.closed = true
      this.closeCode = code
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer)
        waiter.reject(new Error(`ws closed (${code}) while waiting`))
      }
      for (const resolve of this.closeWaiters.splice(0)) resolve(code)
    })
    ws.on('error', () => {
      // 由 close / nextText 超时反映；避免未处理的 error 事件。
    })
  }

  private deliverText(message: any): void {
    const index = this.waiters.findIndex(waiter => waiter.kind === 'text' && waiter.predicate(message))
    if (index === -1) {
      this.textQueue.push(message)
      return
    }
    const waiter = this.waiters.splice(index, 1)[0] as TextWaiter
    clearTimeout(waiter.timer)
    waiter.resolve(message)
  }

  private deliverBinary(message: TerminalBinary): void {
    const index = this.waiters.findIndex(
      waiter => waiter.kind === 'binary' && waiter.predicate(message),
    )
    if (index === -1) {
      this.binaryQueue.push(message)
      return
    }
    const waiter = this.waiters.splice(index, 1)[0] as BinaryWaiter
    clearTimeout(waiter.timer)
    waiter.resolve(message)
  }

  static connect(url: string, headers: Record<string, string> = {}): Promise<WsClient> {
    return new Promise((resolveConnect, rejectConnect) => {
      const ws = new WebSocket(url, { headers })
      const client = new WsClient(ws)
      ws.on('upgrade', response => {
        client.upgradeHeaders = response.headers
      })
      ws.once('open', () => resolveConnect(client))
      ws.once('unexpected-response', (_request, response) => {
        rejectConnect(new Error(`unexpected ws response ${response.statusCode}`))
      })
      ws.once('error', error => rejectConnect(error))
    })
  }

  sendJson(frame: unknown): void {
    this.ws.send(JSON.stringify(frame))
  }

  sendRequest(id: string | number, op: string, body: unknown): void {
    this.sendJson({ t: 'req', id, op, body })
  }

  sendResponse(id: string | number, body: unknown): void {
    this.sendJson({ t: 'res', id, ok: true, body })
  }

  sendErrorResponse(id: string | number, code: string, message: string): void {
    this.sendJson({ t: 'res', id, ok: false, error: { code, message } })
  }

  sendEvent(op: string, body: unknown): void {
    this.sendJson({ t: 'evt', op, body })
  }

  sendTerminal(channel: number, payload: Uint8Array | string): void {
    const bytes = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload
    this.ws.send(encodeTerminal(channel, bytes))
  }

  nextText(predicate: (message: any) => boolean, timeoutMs = 2000): Promise<any> {
    const queuedIndex = this.textQueue.findIndex(predicate)
    if (queuedIndex !== -1) {
      const [message] = this.textQueue.splice(queuedIndex, 1)
      return Promise.resolve(message)
    }
    if (this.closed) {
      return Promise.reject(new Error(`ws already closed (${String(this.closeCode)})`))
    }
    return new Promise((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index !== -1) this.waiters.splice(index, 1)
        rejectMessage(new Error('timed out waiting for ws message'))
      }, timeoutMs)
      const waiter: TextWaiter = {
        kind: 'text',
        predicate,
        resolve: resolveMessage,
        reject: rejectMessage,
        timer,
      }
      this.waiters.push(waiter)
    })
  }

  nextRequest(op: string, timeoutMs = 2000): Promise<any> {
    return this.nextText(message => message?.t === 'req' && message?.op === op, timeoutMs)
  }

  nextResponse(id: string | number, timeoutMs = 2000): Promise<any> {
    return this.nextText(message => message?.t === 'res' && message?.id === id, timeoutMs)
  }

  nextEvent(op: string, timeoutMs = 2000): Promise<any> {
    return this.nextText(message => message?.t === 'evt' && message?.op === op, timeoutMs)
  }

  nextBinary(
    predicate: (message: TerminalBinary) => boolean = () => true,
    timeoutMs = 2000,
  ): Promise<TerminalBinary> {
    const queuedIndex = this.binaryQueue.findIndex(predicate)
    if (queuedIndex !== -1) {
      const [message] = this.binaryQueue.splice(queuedIndex, 1)
      return Promise.resolve(message as TerminalBinary)
    }
    return new Promise((resolveMessage, rejectMessage) => {
      const timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter)
        if (index !== -1) this.waiters.splice(index, 1)
        rejectMessage(new Error('timed out waiting for binary ws frame'))
      }, timeoutMs)
      const waiter: BinaryWaiter = {
        kind: 'binary',
        predicate,
        resolve: resolveMessage,
        reject: rejectMessage,
        timer,
      }
      this.waiters.push(waiter)
    })
  }

  waitClose(timeoutMs = 2000): Promise<number> {
    if (this.closed) return Promise.resolve(this.closeCode ?? 1006)
    return new Promise((resolveClose, rejectClose) => {
      const timer = setTimeout(() => rejectClose(new Error('timed out waiting for ws close')), timeoutMs)
      this.closeWaiters.push(code => {
        clearTimeout(timer)
        resolveClose(code)
      })
    })
  }

  /** 暂停底层 socket 读取，用于制造服务端 bufferedAmount 背压。 */
  pause(): void {
    const socket = (this.ws as unknown as { _socket?: { pause(): void } })._socket
    socket?.pause()
  }

  resume(): void {
    const socket = (this.ws as unknown as { _socket?: { resume(): void } })._socket
    socket?.resume()
  }

  close(): void {
    if (!this.closed) this.ws.close()
  }
}

export async function connectBroker(
  gateway: GatewayInstance,
  credentials: DeviceCredentials,
  features: readonly string[] = [],
): Promise<WsClient> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${credentials.deviceId}.${credentials.deviceSecret}`,
  }
  // 与真实 broker 一致：升级请求头声明候选 feature，101 响应头回交集。
  if (features.length > 0) headers[FEATURE_HEADER] = formatFeatureHeader(features)
  return WsClient.connect(wsUrl(gateway, '/ws/broker'), headers)
}

export async function connectUi(
  gateway: GatewayInstance,
  cookie: string,
  origin = gateway.url,
  features: readonly string[] = [],
): Promise<WsClient> {
  const path =
    features.length === 0
      ? '/ws/ui'
      : `/ws/ui?features=${encodeURIComponent(features.join(','))}`
  return WsClient.connect(wsUrl(gateway, path), { cookie, origin })
}

export async function brokerHello(
  client: WsClient,
  overrides: Record<string, unknown> = {},
): Promise<any> {
  client.sendRequest('hello-1', 'hello', {
    protocol: 1,
    version: '0.1.0',
    hostname: TEST_HOSTNAME,
    os: 'linux',
    arch: 'x64',
    ...overrides,
  })
  return client.nextResponse('hello-1')
}

export async function fetchDevices(gateway: GatewayInstance, cookie: string): Promise<any[]> {
  const response = await api(gateway, '/api/devices', { cookie })
  if (response.status !== 200) throw new Error(`devices failed: ${response.status}`)
  const body = (await response.json()) as { devices: any[] }
  return body.devices
}

export async function waitDeviceStatus(
  gateway: GatewayInstance,
  cookie: string,
  deviceId: string,
  status: string,
): Promise<any> {
  return waitFor(
    async () => {
      const devices = await fetchDevices(gateway, cookie)
      return devices.find(device => device.deviceId === deviceId && device.status === status)
    },
    { label: `device ${deviceId} ${status}` },
  )
}
