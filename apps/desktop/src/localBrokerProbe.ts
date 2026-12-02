import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createServer as createHttpServer, request as httpRequest, type Server as HttpServer } from 'node:http'
import { connect as netConnect } from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'

import type { DesktopBackendTarget } from './types.js'

const DEFAULT_PROBE_TIMEOUT_MS = 1_500
const WS_TUNNEL_COOKIE_NAME = 'starhive_desktop_session'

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

/** 通过 NDJSON 控制通道（Unix Socket 或 Windows Named Pipe）向本机 broker 发送标准 `{ id, action, params }` 请求。 */
export function sendLocalBrokerControlCommand(
  endpoint: string,
  action: string,
  params?: Record<string, unknown>,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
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
      const payload = params !== undefined ? { id, action, params } : { id, action }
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
  const endpoint = resolveBrokerControlEndpoint(brokerRoot, platform)
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS

  if (platform !== 'win32' && !existsSync(endpoint)) {
    return { available: false, brokerRoot, endpoint }
  }
  try {
    const [peerRes, webRes] = await Promise.all([
      sendLocalBrokerControlCommand(endpoint, 'peer.status', undefined, timeoutMs).catch(() => null),
      sendLocalBrokerControlCommand(endpoint, 'web.status', undefined, timeoutMs),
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

function parseCookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=')
    if (idx === -1) continue
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim()
  }
  return undefined
}

function secretMatches(provided: string | undefined, expected: string): boolean {
  if (provided === undefined || provided.length === 0) return false
  const a = createHash('sha256').update(provided).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * 为模式 A（本机常驻 broker 自签 HTTPS/WSS）创建本地回环 WS 隧道：
 * - 对渲染层暴露 `ws://127.0.0.1:<tunnelPort>/ws/ui`（受主进程内存 `wsSecret` 保护）；
 * - 内部以严格 SPKI `serverPin` TLS 升级到本机 broker 并注入内存 `starhive_session` Cookie，
 *   避免 Chromium 拒绝自签名 `wss://` 证书，且绝不泄露任何会话 Cookie 给渲染层。
 */
async function startPinnedWsTunnel(input: {
  upstreamPort: number
  upstreamProtocol: 'http:' | 'https:'
  upstreamOrigin: string
  upstreamCookie: string
  serverPin?: string
  wsSecret: string
}): Promise<{ port: number; close: () => Promise<void> }> {
  const server: HttpServer = createHttpServer((_req, res) => {
    res.statusCode = 426
    res.end('Upgrade Required')
  })

  server.on('upgrade', (req, clientSocket, head) => {
    const provided = parseCookieValue(req.headers.cookie, WS_TUNNEL_COOKIE_NAME)
    if (!secretMatches(provided, input.wsSecret) || !(req.url ?? '').startsWith('/ws/ui')) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
      return
    }

    const connectUpstream =
      input.upstreamProtocol === 'https:'
        ? connectPinnedLoopbackTls(input.upstreamPort, input.serverPin ?? '')
        : new Promise<ReturnType<typeof netConnect>>((resSock, rejSock) => {
            const s = netConnect({ host: '127.0.0.1', port: input.upstreamPort })
            s.once('connect', () => resSock(s))
            s.once('error', rejSock)
          })

    void connectUpstream
      .then(upstreamSocket => {
        const lines: string[] = [`GET ${req.url ?? '/ws/ui'} HTTP/1.1`]
        const skip = new Set(['host', 'origin', 'cookie'])
        for (const [k, v] of Object.entries(req.headers)) {
          if (v === undefined || skip.has(k.toLowerCase())) continue
          lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
        }
        lines.push(`Host: 127.0.0.1:${input.upstreamPort}`)
        lines.push(`Origin: ${input.upstreamOrigin}`)
        lines.push(`Cookie: ${input.upstreamCookie}`)
        upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`)
        if (head.byteLength > 0) upstreamSocket.write(head)

        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        const teardown = (): void => {
          if (!upstreamSocket.destroyed) upstreamSocket.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        upstreamSocket.once('error', teardown)
        upstreamSocket.once('close', teardown)
        clientSocket.once('error', teardown)
        clientSocket.once('close', teardown)
      })
      .catch(() => {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
      })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address() as { port: number }
  return {
    port: addr.port,
    close: () =>
      new Promise<void>(r => {
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}

export interface AttachedLocalBrokerHandle {
  target: DesktopBackendTarget
  close(): Promise<void>
}

/** 向本机常驻 broker 发起 `web.desktopAttach`，SPKI 钉扎换取内存 Session 并启动本地 WS 隧道。 */
export async function attachToLocalBroker(input: {
  brokerRoot?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
} = {}): Promise<AttachedLocalBrokerHandle> {
  const platform = input.platform ?? process.platform
  const brokerRoot = input.brokerRoot ?? defaultLocalBrokerRoot(platform)
  const endpoint = resolveBrokerControlEndpoint(brokerRoot, platform)
  const res = await sendLocalBrokerControlCommand(
    endpoint,
    'web.desktopAttach',
    undefined,
    input.timeoutMs ?? 5_000,
  )
  if (!res.ok) {
    throw new Error(res.error ?? 'local broker rejected web.desktopAttach')
  }
  const body = res.body as { url?: string; ticket?: string; serverPin?: string } | undefined
  if (typeof body?.url !== 'string' || typeof body?.ticket !== 'string') {
    throw new Error('local broker returned malformed web.desktopAttach response')
  }
  const parsed = new URL(body.url)
  const backendProtocol = parsed.protocol === 'https:' ? 'https:' : 'http:'
  const port = Number(parsed.port || (backendProtocol === 'https:' ? 443 : 80))
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error('local broker returned invalid desktopAttach port')
  }
  if (backendProtocol === 'https:' && typeof body.serverPin !== 'string') {
    throw new Error('local broker HTTPS attach missing serverPin')
  }

  const sessionCookie = await exchangeLocalBrokerTicket({
    port,
    protocol: backendProtocol,
    ...(body.serverPin !== undefined ? { serverPin: body.serverPin } : {}),
    ticket: body.ticket,
  })
  const wsSecret = randomBytes(32).toString('base64url')
  const origin = `${backendProtocol}//127.0.0.1:${port}`
  const tunnel = await startPinnedWsTunnel({
    upstreamPort: port,
    upstreamProtocol: backendProtocol,
    upstreamOrigin: origin,
    upstreamCookie: sessionCookie,
    ...(body.serverPin !== undefined ? { serverPin: body.serverPin } : {}),
    wsSecret,
  })

  return {
    target: {
      port,
      origin,
      wsOrigin: `ws://127.0.0.1:${tunnel.port}`,
      wsPort: tunnel.port,
      mode: 'attached',
      cookieHeader: sessionCookie,
      wsCookieHeader: `${WS_TUNNEL_COOKIE_NAME}=${wsSecret}`,
      backendProtocol,
      ...(body.serverPin !== undefined ? { serverPin: body.serverPin } : {}),
    },
    close: tunnel.close,
  }
}
