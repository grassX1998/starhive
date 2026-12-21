import { createHash, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { connect as netConnect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

import { startPinnedWsTunnel, type LocalBrokerUpstream } from './localBrokerTunnel.js'
import type { DesktopBackendTarget } from './types.js'

const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const WS_TUNNEL_COOKIE_NAME = 'starhive_desktop_session'
const SPKI_PIN_PATTERN = /^sha256\/\/[A-Za-z0-9+/]+=*$/

/** 计算 X.509 DER 证书的 SPKI SHA-256 指纹（`sha256//<base64>`）。 */
export function computeCertSpkiPin(certDer: Buffer): string {
  const cert = new X509Certificate(certDer)
  const spki = cert.publicKey.export({ type: 'spki', format: 'der' })
  return `sha256//${createHash('sha256').update(spki).digest('base64')}`
}

/** 建立严格 SPKI 公钥钉扎的 TLS 连接（仅在握手确认指纹一致后返回可用 TLSSocket）。 */
export function connectPinnedLoopbackTls(
  port: number,
  serverPin: string,
  timeoutMs = 5_000,
): Promise<TLSSocket> {
  return new Promise((resolveSocket, rejectSocket) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const socket = tlsConnect({
      host: '127.0.0.1',
      port,
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
    })
    socket.setTimeout(timeoutMs)
    socket.once('secureConnect', () => {
      const peer = socket.getPeerCertificate(true)
      if (!peer || !Buffer.isBuffer(peer.raw) || peer.raw.byteLength === 0) {
        socket.destroy()
        finish(() => rejectSocket(new Error('missing local broker TLS certificate')))
        return
      }
      let actualPin: string
      try {
        actualPin = computeCertSpkiPin(peer.raw)
      } catch {
        socket.destroy()
        finish(() => rejectSocket(new Error('failed to parse local broker TLS certificate')))
        return
      }
      if (actualPin !== serverPin) {
        socket.destroy()
        finish(() =>
          rejectSocket(new Error(`local broker serverPin mismatch: expected ${serverPin}, got ${actualPin}`)),
        )
        return
      }
      socket.setTimeout(0)
      finish(() => resolveSocket(socket))
    })
    socket.once('timeout', () => {
      socket.destroy()
      finish(() => rejectSocket(new Error('local broker TLS handshake timed out')))
    })
    socket.once('error', err => {
      socket.destroy()
      finish(() => rejectSocket(err))
    })
    socket.once('close', () => {
      finish(() => rejectSocket(new Error('local broker TLS closed before handshake')))
    })
  })
}

/** 计算与 `@starhive/broker` 一致的控制通道地址（POSIX Unix Socket / Windows Named Pipe）。 */
export function resolveBrokerControlEndpoint(
  brokerRoot: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedRoot = resolve(brokerRoot)
  if (platform === 'win32') {
    const hash = createHash('sha256').update(normalizedRoot.toLowerCase()).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\starhive-control-${hash}`
  }
  return join(normalizedRoot, 'state', 'control.sock')
}

export interface WindowsControlEndpointInfo {
  endpoint: string
  token: string
}

/**
 * 读取 Windows 下本机 broker 写入的 `<brokerRoot>/state/control.endpoint.json`
 * （格式 `{ endpoint: string, token: string }`）；文件不存在或格式非法时返回 `null`。
 */
export function readWindowsControlEndpoint(brokerRoot: string): WindowsControlEndpointInfo | null {
  const endpointFile = join(resolve(brokerRoot), 'state', 'control.endpoint.json')
  if (!existsSync(endpointFile)) return null
  try {
    const parsed = JSON.parse(readFileSync(endpointFile, 'utf8')) as {
      endpoint?: unknown
      token?: unknown
    }
    if (
      typeof parsed?.endpoint === 'string' &&
      parsed.endpoint.trim().length > 0 &&
      typeof parsed?.token === 'string' &&
      parsed.token.trim().length > 0
    ) {
      return {
        endpoint: parsed.endpoint.trim(),
        token: parsed.token.trim(),
      }
    }
    return null
  } catch {
    return null
  }
}

export function resolveBrokerControlConnection(
  brokerRoot: string,
  platform: NodeJS.Platform = process.platform,
): { endpoint: string; authToken?: string } {
  if (platform === 'win32') {
    const winInfo = readWindowsControlEndpoint(brokerRoot)
    if (winInfo !== null) {
      return { endpoint: winInfo.endpoint, authToken: winInfo.token }
    }
  }
  return { endpoint: resolveBrokerControlEndpoint(brokerRoot, platform) }
}

/** 推导当前平台默认本机常驻 broker 根目录。 */
export function defaultLocalBrokerRoot(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): string {
  if (platform === 'win32') {
    const localAppData = env['LOCALAPPDATA']?.trim()
    if (localAppData && localAppData.length > 0) {
      return join(localAppData, 'starhive-broker2')
    }
    return join(home, 'AppData', 'Local', 'starhive-broker2')
  }
  return join(home, '.local', 'share', 'starhive-broker2')
}

/** 对齐 `packages/broker/src/mesh/controlSocket.ts` 的 NDJSON 协议响应信封。 */
export interface LocalBrokerControlResponse {
  id: string
  ok: boolean
  body?: unknown
  error?: string
}

/** 通过 NDJSON 控制通道（Unix Socket 或 Windows Named Pipe）向本机 broker 发送标准 `{ id, action, params?, auth? }` 请求。 */
export function sendLocalBrokerControlCommand(
  endpoint: string,
  action: string,
  params?: Record<string, unknown>,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  authToken?: string,
): Promise<LocalBrokerControlResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const id = randomBytes(8).toString('hex')
    const socket = netConnect(endpoint)
    socket.setTimeout(timeoutMs)
    let buf = ''

    socket.once('connect', () => {
      const payload: Record<string, unknown> = { id, action }
      if (params !== undefined) payload['params'] = params
      if (authToken !== undefined && authToken.length > 0) payload['auth'] = authToken
      socket.write(`${JSON.stringify(payload)}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      const line = buf.slice(0, nl).trim()
      socket.end()
      try {
        const parsed = JSON.parse(line) as LocalBrokerControlResponse
        finish(() => resolvePromise(parsed))
      } catch {
        finish(() => rejectPromise(new Error('invalid NDJSON response from local broker')))
      }
    })
    socket.once('timeout', () => {
      socket.destroy()
      finish(() => rejectPromise(new Error('local broker control probe timed out')))
    })
    socket.once('error', err => {
      socket.destroy()
      finish(() => rejectPromise(err))
    })
    socket.once('close', () => {
      finish(() => rejectPromise(new Error('local broker closed control connection without reply')))
    })
  })
}

export interface LocalBrokerProbeResult {
  available: boolean
  brokerRoot: string
  endpoint: string
  deviceId?: string
  webEnabled?: boolean
}

/** 探测本机是否存在正在运行的常驻 starhive-broker（兼容 `peer.status` 与 `web.status`）。 */
export async function probeLocalBroker(options: {
  brokerRoot?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
} = {}): Promise<LocalBrokerProbeResult> {
  const platform = options.platform ?? process.platform
  const brokerRoot = options.brokerRoot ?? defaultLocalBrokerRoot(platform)
  const { endpoint, authToken } = resolveBrokerControlConnection(brokerRoot, platform)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  if (platform !== 'win32' && !existsSync(endpoint)) {
    return { available: false, brokerRoot, endpoint }
  }
  try {
    const [peerRes, webRes] = await Promise.all([
      sendLocalBrokerControlCommand(endpoint, 'peer.status', undefined, timeoutMs, authToken).catch(
        () => null,
      ),
      sendLocalBrokerControlCommand(endpoint, 'web.status', undefined, timeoutMs, authToken),
    ])
    if (!webRes.ok) return { available: false, brokerRoot, endpoint }
    const peerBody = (peerRes?.ok ? peerRes.body : undefined) as { deviceId?: string } | undefined
    const webBody = webRes.body as { config?: { enabled?: boolean } } | undefined
    return {
      available: true,
      brokerRoot,
      endpoint,
      ...(typeof peerBody?.deviceId === 'string' ? { deviceId: peerBody.deviceId } : {}),
      ...(typeof webBody?.config?.enabled === 'boolean' ? { webEnabled: webBody.config.enabled } : {}),
    }
  } catch {
    return { available: false, brokerRoot, endpoint }
  }
}

async function exchangeLocalBrokerTicket(input: {
  port: number
  protocol: 'http:' | 'https:'
  serverPin?: string
  ticket: string
}): Promise<string> {
  const bodyBuf = Buffer.from(JSON.stringify({ ticket: input.ticket }), 'utf8')
  const origin = `${input.protocol}//127.0.0.1:${input.port}`
  const verifiedSocket =
    input.protocol === 'https:'
      ? await connectPinnedLoopbackTls(input.port, input.serverPin ?? '')
      : undefined

  return new Promise<string>((resolveCookie, rejectCookie) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      if (verifiedSocket !== undefined && !verifiedSocket.destroyed) verifiedSocket.destroy()
      fn()
    }
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port: input.port,
        method: 'POST',
        path: '/api/login/ticket',
        ...(verifiedSocket !== undefined ? { createConnection: () => verifiedSocket } : {}),
        headers: {
          host: `127.0.0.1:${input.port}`,
          origin,
          connection: 'close',
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(bodyBuf.byteLength),
        },
        timeout: 5_000,
      },
      res => {
        res.resume()
        res.on('end', () => {
          if (res.statusCode !== 200) {
            finish(() => rejectCookie(new Error(`ticket login failed with HTTP ${String(res.statusCode)}`)))
            return
          }
          const rawCookies = res.headers['set-cookie'] ?? []
          for (const raw of rawCookies) {
            const pair = raw.split(';')[0]?.trim() ?? ''
            if (pair.startsWith('starhive_session=')) {
              finish(() => resolveCookie(pair))
              return
            }
          }
          finish(() => rejectCookie(new Error('local broker ticket login returned no starhive_session cookie')))
        })
        res.on('error', err => finish(() => rejectCookie(err)))
      },
    )
    req.on('timeout', () => req.destroy(new Error('local broker ticket login timed out')))
    req.on('error', err => finish(() => rejectCookie(err)))
    req.write(bodyBuf)
    req.end()
  })
}

export interface AttachedLocalBrokerHandle {
  readonly target: DesktopBackendTarget
  /** 本机 broker 重启或会话失效后，通过控制通道单飞重新挂载并刷新目标凭据/端口/指纹。 */
  refresh?(options?: { staleCookie?: string }): Promise<DesktopBackendTarget>
  close(): Promise<void>
}

async function fetchAttachedLocalBrokerUpstream(
  brokerRoot: string,
  platform: NodeJS.Platform,
  timeoutMs: number,
  allowInsecureHttpForTest: boolean,
): Promise<LocalBrokerUpstream> {
  const { endpoint, authToken } = resolveBrokerControlConnection(brokerRoot, platform)
  const res = await sendLocalBrokerControlCommand(
    endpoint,
    'web.desktopAttach',
    undefined,
    timeoutMs,
    authToken,
  )
  if (!res.ok) {
    throw new Error(res.error ?? 'local broker rejected web.desktopAttach')
  }
  const body = res.body as { url?: string; ticket?: string; serverPin?: string } | undefined
  if (typeof body?.url !== 'string' || typeof body?.ticket !== 'string') {
    throw new Error('local broker returned malformed web.desktopAttach response')
  }
  const parsed = new URL(body.url)
  if (parsed.hostname !== '127.0.0.1' || parsed.username !== '' || parsed.password !== '') {
    throw new Error('local broker desktopAttach URL must target loopback 127.0.0.1')
  }
  if (parsed.protocol !== 'https:' && !(allowInsecureHttpForTest && parsed.protocol === 'http:')) {
    throw new Error('local broker desktopAttach requires HTTPS with SPKI pinning')
  }
  const backendProtocol: 'http:' | 'https:' = parsed.protocol === 'https:' ? 'https:' : 'http:'
  const port = Number(parsed.port || (backendProtocol === 'https:' ? 443 : 80))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('local broker returned invalid desktopAttach port')
  }
  const normalizedPin = typeof body.serverPin === 'string' ? body.serverPin.trim() : ''
  if (backendProtocol === 'https:' && !SPKI_PIN_PATTERN.test(normalizedPin)) {
    throw new Error('local broker HTTPS attach missing valid SPKI serverPin')
  }

  const sessionCookie = await exchangeLocalBrokerTicket({
    port,
    protocol: backendProtocol,
    ...(normalizedPin.length > 0 ? { serverPin: normalizedPin } : {}),
    ticket: body.ticket,
  })
  return {
    port,
    origin: `${backendProtocol}//127.0.0.1:${port}`,
    backendProtocol,
    cookieHeader: sessionCookie,
    ...(normalizedPin.length > 0 ? { serverPin: normalizedPin } : {}),
  }
}

/** 向本机常驻 broker 发起 `web.desktopAttach`，SPKI 钉扎换取内存 Session 并启动本地 WS 隧道。 */
export async function attachToLocalBroker(input: {
  brokerRoot?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
  /** 仅单测显式允许回环明文 HTTP，生产路径默认强制 HTTPS + 合法 SPKI 指纹。 */
  allowInsecureHttpForTest?: boolean
} = {}): Promise<AttachedLocalBrokerHandle> {
  const platform = input.platform ?? process.platform
  const brokerRoot = input.brokerRoot ?? defaultLocalBrokerRoot(platform)
  const timeoutMs = input.timeoutMs ?? 5_000
  const allowInsecureHttp = input.allowInsecureHttpForTest === true

  let currentUpstream = await fetchAttachedLocalBrokerUpstream(
    brokerRoot,
    platform,
    timeoutMs,
    allowInsecureHttp,
  )
  let closed = false
  let inFlightRefresh: Promise<LocalBrokerUpstream> | null = null

  const refreshUpstream = (options?: { staleCookie?: string }): Promise<LocalBrokerUpstream> => {
    if (closed) {
      return Promise.reject(new Error('attached local broker handle closed'))
    }
    if (options?.staleCookie !== undefined && currentUpstream.cookieHeader !== options.staleCookie) {
      return Promise.resolve(currentUpstream)
    }
    if (inFlightRefresh !== null) {
      return inFlightRefresh
    }
    const task = fetchAttachedLocalBrokerUpstream(
      brokerRoot,
      platform,
      timeoutMs,
      allowInsecureHttp,
    )
      .then(next => {
        if (closed) throw new Error('attached local broker handle closed')
        currentUpstream = next
        return next
      })
      .finally(() => {
        if (inFlightRefresh === task) inFlightRefresh = null
      })
    inFlightRefresh = task
    return task
  }

  const wsSecret = randomBytes(32).toString('base64url')
  const tunnel = await startPinnedWsTunnel({
    getUpstream: () => currentUpstream,
    refreshUpstream,
    connectPinnedTls: connectPinnedLoopbackTls,
    wsSecret,
  })

  const buildTarget = (upstream: LocalBrokerUpstream): DesktopBackendTarget => ({
    port: upstream.port,
    origin: upstream.origin,
    wsOrigin: `ws://127.0.0.1:${tunnel.port}`,
    wsPort: tunnel.port,
    proxyOrigin: `http://127.0.0.1:${tunnel.port}`,
    mode: 'attached',
    cookieHeader: upstream.cookieHeader,
    wsCookieHeader: `${WS_TUNNEL_COOKIE_NAME}=${wsSecret}`,
    backendProtocol: upstream.backendProtocol,
    ...(upstream.serverPin !== undefined ? { serverPin: upstream.serverPin } : {}),
  })

  return {
    get target(): DesktopBackendTarget {
      return buildTarget(currentUpstream)
    },
    refresh: async options => buildTarget(await refreshUpstream(options)),
    close: async () => {
      closed = true
      await tunnel.close()
    },
  }
}
