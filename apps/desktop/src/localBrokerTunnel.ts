import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server as HttpServer,
  type ServerResponse,
} from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

import {
  TUNNEL_HOP_BY_HOP_HEADERS,
  buildTunnelDownstreamHeaders,
  mergeTunnelUpstreamCookies,
  normalizeAllowedProxyTunnelUrl,
  stripStarhiveSetCookieFromRawHeader,
} from './proxyTunnelUtils.js'

const WS_TUNNEL_COOKIE_NAME = 'starhive_desktop_session'
const WS_UPGRADE_HEADER_MAX_BYTES = 16 * 1024
const WS_UPGRADE_TIMEOUT_MS = 12_000
const HEADER_END_MARKER = Buffer.from('\r\n\r\n', 'ascii')

export interface LocalBrokerUpstream {
  port: number
  origin: string
  backendProtocol: 'http:' | 'https:'
  cookieHeader: string
  serverPin?: string
}

type UpstreamUpgradeOutcome =
  | { kind: 'upgraded'; socket: Duplex; headerBuf: Buffer; remainderBuf: Buffer }
  | { kind: 'unauthorized'; headerBuf: Buffer; remainderBuf: Buffer }
  | { kind: 'http_error'; statusCode: number; headerBuf: Buffer; remainderBuf: Buffer }
  | { kind: 'connect_error' }

function isUpstreamProxyResponseHeader(headerBuf: Buffer): boolean {
  const text = headerBuf.toString('latin1')
  return (
    /\r\nx-starhive-proxy-upstream\s*:\s*1(?:\r\n|$)/i.test(text) ||
    /\r\nx-accel-buffering\s*:\s*no(?:\r\n|$)/i.test(text)
  )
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

async function connectLocalBrokerSocket(
  upstream: LocalBrokerUpstream,
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>,
): Promise<Duplex> {
  if (upstream.backendProtocol === 'https:') {
    return connectPinnedTls(upstream.port, upstream.serverPin ?? '', WS_UPGRADE_TIMEOUT_MS)
  }
  return new Promise<Duplex>((resSock, rejSock) => {
    const s = netConnect({ host: '127.0.0.1', port: upstream.port })
    s.setTimeout(WS_UPGRADE_TIMEOUT_MS)
    const cleanup = (): void => {
      s.setTimeout(0)
      s.off('connect', onConnect)
      s.off('timeout', onTimeout)
      s.off('error', onError)
    }
    const onConnect = (): void => {
      cleanup()
      resSock(s)
    }
    const onTimeout = (): void => {
      cleanup()
      s.destroy()
      rejSock(new Error('local broker TCP connect timed out'))
    }
    const onError = (err: Error): void => {
      cleanup()
      s.destroy()
      rejSock(err)
    }
    s.once('connect', onConnect)
    s.once('timeout', onTimeout)
    s.once('error', onError)
  })
}

async function dialAndUpgradeUpstream(
  req: IncomingMessage,
  requestPath: string,
  cookieHeader: string,
  upstream: LocalBrokerUpstream,
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>,
): Promise<UpstreamUpgradeOutcome> {
  let upstreamSocket: Duplex
  try {
    upstreamSocket = await connectLocalBrokerSocket(upstream, connectPinnedTls)
  } catch {
    return { kind: 'connect_error' }
  }

  const lines: string[] = [`GET ${requestPath} HTTP/1.1`]
  const skip = new Set(['host', 'origin', 'cookie'])
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || skip.has(k.toLowerCase())) continue
    lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
  }
  lines.push(`Host: 127.0.0.1:${upstream.port}`)
  lines.push(`Origin: ${upstream.origin}`)
  lines.push(`Cookie: ${cookieHeader}`)

  return new Promise<UpstreamUpgradeOutcome>(resolveOutcome => {
    let settled = false
    let buffered: Buffer = Buffer.alloc(0)
    const timer = setTimeout(() => {
      fail()
    }, WS_UPGRADE_TIMEOUT_MS)
    timer.unref()

    const detach = (): void => {
      clearTimeout(timer)
      upstreamSocket.off('data', onData)
      upstreamSocket.off('error', onError)
      upstreamSocket.off('close', onClose)
    }

    const fail = (): void => {
      if (settled) return
      settled = true
      detach()
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      resolveOutcome({ kind: 'connect_error' })
    }

    const onError = (): void => fail()
    const onClose = (): void => fail()

    const onData = (chunk: Buffer): void => {
      if (settled) return
      buffered = buffered.byteLength === 0 ? chunk : Buffer.concat([buffered, chunk])
      const headerEnd = buffered.indexOf(HEADER_END_MARKER)
      if (headerEnd === -1) {
        if (buffered.byteLength > WS_UPGRADE_HEADER_MAX_BYTES) fail()
        return
      }
      // 同步暂停上游流并移除握手监听器，避免 101 之后紧邻的 WS 帧在 microtask 切换前丢失。
      upstreamSocket.pause()
      settled = true
      detach()

      const splitAt = headerEnd + HEADER_END_MARKER.byteLength
      const headerBuf = buffered.subarray(0, splitAt)
      const remainderBuf = buffered.subarray(splitAt)
      const firstLineEnd = headerBuf.indexOf('\r\n')
      const statusLine = (
        firstLineEnd === -1 ? headerBuf : headerBuf.subarray(0, firstLineEnd)
      ).toString('latin1')
      const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/.exec(statusLine)
      const statusCode = match !== null ? Number(match[1]) : 0

      if (statusCode === 101) {
        resolveOutcome({ kind: 'upgraded', socket: upstreamSocket, headerBuf, remainderBuf })
        return
      }
      if (!upstreamSocket.destroyed) upstreamSocket.destroy()
      if (statusCode === 401 && !isUpstreamProxyResponseHeader(headerBuf)) {
        resolveOutcome({ kind: 'unauthorized', headerBuf, remainderBuf })
        return
      }
      if (statusCode > 0) {
        resolveOutcome({ kind: 'http_error', statusCode, headerBuf, remainderBuf })
        return
      }
      resolveOutcome({ kind: 'connect_error' })
    }

    upstreamSocket.on('data', onData)
    upstreamSocket.once('error', onError)
    upstreamSocket.once('close', onClose)

    try {
      upstreamSocket.write(`${lines.join('\r\n')}\r\n\r\n`)
    } catch {
      fail()
    }
  })
}

async function forwardProxyHttpOnce(
  req: IncomingMessage,
  res: ServerResponse,
  normalizedPath: string,
  upstream: LocalBrokerUpstream,
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>,
  allowRetryOnStaleSession: boolean,
): Promise<'done' | 'stale_session' | 'connect_error'> {
  const method = (req.method ?? 'GET').toUpperCase()
  const forwardHeaders: OutgoingHttpHeaders = {}
  const connectionTokens = new Set<string>()
  const rawConn = req.headers.connection
  if (typeof rawConn === 'string') {
    for (const token of rawConn.split(',')) {
      const t = token.trim().toLowerCase()
      if (t !== '') connectionTokens.add(t)
    }
  }
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue
    const lower = k.toLowerCase()
    if (
      lower === 'host' ||
      lower === 'origin' ||
      lower === 'cookie' ||
      TUNNEL_HOP_BY_HOP_HEADERS.has(lower) ||
      connectionTokens.has(lower)
    ) {
      continue
    }
    forwardHeaders[lower] = v
  }
  forwardHeaders.host = `127.0.0.1:${upstream.port}`
  if (req.headers.origin !== undefined) {
    forwardHeaders.origin = upstream.origin
  }
  forwardHeaders.cookie = mergeTunnelUpstreamCookies(upstream.cookieHeader, req.headers.cookie)

  let verifiedSocket: TLSSocket | undefined
  if (upstream.backendProtocol === 'https:') {
    try {
      verifiedSocket = await connectPinnedTls(upstream.port, upstream.serverPin ?? '', WS_UPGRADE_TIMEOUT_MS)
      forwardHeaders.connection = 'close'
    } catch {
      return 'connect_error'
    }
    if (req.destroyed || res.destroyed || res.writableEnded) {
      if (!verifiedSocket.destroyed) verifiedSocket.destroy()
      return 'done'
    }
  }

  return new Promise<'done' | 'stale_session' | 'connect_error'>(resolveAttempt => {
    let settled = false
    let currentUpstreamReq: ReturnType<typeof httpRequest> | undefined

    const finish = (outcome: 'done' | 'stale_session' | 'connect_error'): void => {
      if (settled) return
      settled = true
      req.off('aborted', abortUpstream)
      res.off('close', onResClose)
      if (verifiedSocket !== undefined && !verifiedSocket.destroyed && outcome !== 'done') {
        verifiedSocket.destroy()
      }
      resolveAttempt(outcome)
    }

    const abortUpstream = (): void => {
      if (currentUpstreamReq !== undefined && !currentUpstreamReq.destroyed) {
        currentUpstreamReq.destroy()
      }
      if (verifiedSocket !== undefined && !verifiedSocket.destroyed) {
        verifiedSocket.destroy()
      }
      finish('done')
    }

    const onResClose = (): void => {
      if (!res.writableEnded) abortUpstream()
    }

    req.once('aborted', abortUpstream)
    res.once('close', onResClose)

    const upstreamReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: upstream.port,
        method,
        path: normalizedPath,
        ...(verifiedSocket !== undefined ? { createConnection: () => verifiedSocket } : {}),
        headers: forwardHeaders,
        timeout: 0,
      },
      upstreamRes => {
        const status = upstreamRes.statusCode ?? 502
        // 区分 web-server 宿主会话失效（401 且无 x-accel-buffering: no）与上游应用自身 401（如 dsh 未授权页）
        if (
          allowRetryOnStaleSession &&
          status === 401 &&
          upstreamRes.headers['x-accel-buffering'] !== 'no'
        ) {
          upstreamRes.resume()
          finish('stale_session')
          return
        }
        const outHeaders = buildTunnelDownstreamHeaders(upstreamRes.headers)
        res.writeHead(status, outHeaders)
        res.flushHeaders()
        upstreamRes.pipe(res)
        upstreamRes.on('end', () => finish('done'))
        upstreamRes.on('error', () => {
          if (!res.writableEnded) res.destroy()
          finish('done')
        })
        upstreamRes.on('close', () => {
          if (!upstreamRes.complete && !res.writableEnded) {
            res.destroy()
          }
          finish('done')
        })
      },
    )
    currentUpstreamReq = upstreamReq

    upstreamReq.on('error', () => {
      if (!res.headersSent && allowRetryOnStaleSession) {
        finish('connect_error')
        return
      }
      if (!res.headersSent) {
        res.statusCode = 502
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end('Bad Gateway')
      } else if (!res.writableEnded) {
        res.destroy()
      }
      finish('done')
    })

    if (method === 'GET' || method === 'HEAD') {
      upstreamReq.end()
    } else {
      req.pipe(upstreamReq)
    }
  })
}

/**
 * 本地回环 HTTP+WS 隧道（仅监听 `127.0.0.1`）：
 * - `/ws/ui`：受主进程内存 `wsSecret` 保护，供主窗口建立 UI WebSocket；
 * - `/proxy/<id>/*`：支持流式 HTTP（含 SSE）与 WebSocket Upgrade 转发至后端 `web-server`，
 *   自动拼接主进程内存 Starhive 会话 Cookie 与上游应用 Cookie，严禁透传 `starhive_*` Set-Cookie，
 *   并改写防嵌头以允许 `starhive-app://app` 受控 iframe 嵌入；
 * - 模式 A（attached）会话失效（401）或连接异常时自动通过 `refreshUpstream` 刷新并重试。
 */
export async function startPinnedWsTunnel(input: {
  getUpstream: () => LocalBrokerUpstream
  refreshUpstream: (options?: { staleCookie?: string }) => Promise<LocalBrokerUpstream>
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>
  wsSecret: string
}): Promise<{ port: number; close: () => Promise<void> }> {
  const activeUpstreams = new Set<Duplex>()
  let tunnelPort = 0

  const server: HttpServer = createHttpServer((req, res) => {
    const normalizedPath = normalizeAllowedProxyTunnelUrl(req.url)
    if (normalizedPath === null) {
      res.statusCode = 403
      res.setHeader('content-type', 'text/plain; charset=utf-8')
      res.end('Forbidden')
      return
    }

    void (async () => {
      const method = (req.method ?? 'GET').toUpperCase()
      const canRetry = method === 'GET' || method === 'HEAD'
      let upstream = input.getUpstream()
      const initialCookie = upstream.cookieHeader
      let outcome = await forwardProxyHttpOnce(
        req,
        res,
        normalizedPath,
        upstream,
        input.connectPinnedTls,
        canRetry,
      )
      if (outcome === 'done' || res.headersSent || res.writableEnded) return

      if (outcome === 'stale_session' || outcome === 'connect_error') {
        try {
          upstream = await input.refreshUpstream(
            outcome === 'stale_session' ? { staleCookie: initialCookie } : undefined,
          )
          outcome = await forwardProxyHttpOnce(
            req,
            res,
            normalizedPath,
            upstream,
            input.connectPinnedTls,
            false,
          )
        } catch {
          // broker 仍在重启中，按 502 返回。
        }
      }
      if (outcome !== 'done' && !res.headersSent) {
        res.statusCode = 502
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end('Bad Gateway')
      }
    })()
  })

  server.on('upgrade', (req, clientSocket, head) => {
    clientSocket.on('error', () => {
      // 忽略客户端在握手/重连期间提前断开引发的管道错误。
    })
    const rawUrl = req.url ?? ''
    const isUiWs = rawUrl === '/ws/ui' || rawUrl.startsWith('/ws/ui?')
    const proxyPath = isUiWs ? null : normalizeAllowedProxyTunnelUrl(rawUrl)

    if (isUiWs) {
      const provided = parseCookieValue(req.headers.cookie, WS_TUNNEL_COOKIE_NAME)
      if (!secretMatches(provided, input.wsSecret)) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
        return
      }
    } else if (proxyPath !== null) {
      const expectedOrigin = `http://127.0.0.1:${tunnelPort}`
      if ((req.headers.origin ?? '').trim() !== expectedOrigin) {
        clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        clientSocket.destroy()
        return
      }
    } else {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
      return
    }

    const requestPath = isUiWs ? rawUrl : proxyPath!

    void (async () => {
      if (clientSocket.destroyed) return
      let upstream = input.getUpstream()
      const initialCookie = upstream.cookieHeader
      const cookieFor = (u: LocalBrokerUpstream): string =>
        isUiWs ? u.cookieHeader : mergeTunnelUpstreamCookies(u.cookieHeader, req.headers.cookie)

      let outcome = await dialAndUpgradeUpstream(
        req,
        requestPath,
        cookieFor(upstream),
        upstream,
        input.connectPinnedTls,
      )
      if (clientSocket.destroyed) {
        if (outcome.kind === 'upgraded') outcome.socket.destroy()
        return
      }

      if (outcome.kind === 'unauthorized' || outcome.kind === 'connect_error') {
        try {
          upstream = await input.refreshUpstream(
            outcome.kind === 'unauthorized' ? { staleCookie: initialCookie } : undefined,
          )
          if (clientSocket.destroyed) return
          outcome = await dialAndUpgradeUpstream(
            req,
            requestPath,
            cookieFor(upstream),
            upstream,
            input.connectPinnedTls,
          )
        } catch {
          // broker 仍在重启中，按 502 返回由前端退避重试。
        }
      }

      if (clientSocket.destroyed) {
        if (outcome.kind === 'upgraded') outcome.socket.destroy()
        return
      }

      if (outcome.kind === 'upgraded') {
        const { socket: upstreamSocket, headerBuf, remainderBuf } = outcome
        activeUpstreams.add(upstreamSocket)
        const safeHeaderBuf = isUiWs ? headerBuf : stripStarhiveSetCookieFromRawHeader(headerBuf)
        clientSocket.write(safeHeaderBuf)
        if (remainderBuf.byteLength > 0) clientSocket.write(remainderBuf)
        if (head.byteLength > 0) upstreamSocket.write(head)

        upstreamSocket.pipe(clientSocket)
        clientSocket.pipe(upstreamSocket)
        const teardown = (): void => {
          activeUpstreams.delete(upstreamSocket)
          if (!upstreamSocket.destroyed) upstreamSocket.destroy()
          if (!clientSocket.destroyed) clientSocket.destroy()
        }
        upstreamSocket.once('error', teardown)
        upstreamSocket.once('close', teardown)
        clientSocket.once('error', teardown)
        clientSocket.once('close', teardown)
        return
      }

      if (outcome.kind === 'http_error' || outcome.kind === 'unauthorized') {
        const safeHeaderBuf = isUiWs
          ? outcome.headerBuf
          : stripStarhiveSetCookieFromRawHeader(outcome.headerBuf)
        clientSocket.write(safeHeaderBuf)
        if (outcome.remainderBuf.byteLength > 0) clientSocket.write(outcome.remainderBuf)
        clientSocket.end()
        return
      }

      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
    })()
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => resolveListen())
  })
  const addr = server.address() as { port: number }
  tunnelPort = addr.port
  return {
    port: addr.port,
    close: () =>
      new Promise<void>(r => {
        for (const sock of activeUpstreams) {
          if (!sock.destroyed) sock.destroy()
        }
        activeUpstreams.clear()
        server.closeAllConnections()
        server.close(() => r())
      }),
  }
}
