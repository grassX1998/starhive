import { createHash, timingSafeEqual } from 'node:crypto'
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
} from 'node:http'
import { connect as netConnect } from 'node:net'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'

const WS_TUNNEL_COOKIE_NAME = 'starhive_desktop_session'
const WS_UPGRADE_HEADER_MAX_BYTES = 16 * 1024
const WS_UPGRADE_TIMEOUT_MS = 5_000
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
  | { kind: 'unauthorized' }
  | { kind: 'http_error'; statusCode: number; headerBuf: Buffer; remainderBuf: Buffer }
  | { kind: 'connect_error' }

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
  upstream: LocalBrokerUpstream,
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>,
): Promise<UpstreamUpgradeOutcome> {
  let upstreamSocket: Duplex
  try {
    upstreamSocket = await connectLocalBrokerSocket(upstream, connectPinnedTls)
  } catch {
    return { kind: 'connect_error' }
  }

  const lines: string[] = [`GET ${req.url ?? '/ws/ui'} HTTP/1.1`]
  const skip = new Set(['host', 'origin', 'cookie'])
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined || skip.has(k.toLowerCase())) continue
    lines.push(`${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
  }
  lines.push(`Host: 127.0.0.1:${upstream.port}`)
  lines.push(`Origin: ${upstream.origin}`)
  lines.push(`Cookie: ${upstream.cookieHeader}`)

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
      if (statusCode === 401) {
        resolveOutcome({ kind: 'unauthorized' })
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

/**
 * 为模式 A（本机常驻 broker 自签 HTTPS/WSS）创建本地回环 WS 隧道：
 * - 对渲染层暴露 `ws://127.0.0.1:<tunnelPort>/ws/ui`（受主进程内存 `wsSecret` 保护）；
 * - 内部以严格 SPKI `serverPin` TLS 升级到本机 broker 并注入内存 `starhive_session` Cookie；
 * - 若本机 broker 更新/重启导致旧会话返回 `401` 或端口/证书变化，自动通过控制通道重新
 *   `web.desktopAttach` 换取新会话并重试升级，避免渲染层永久卡在「重连中…」。
 */
export async function startPinnedWsTunnel(input: {
  getUpstream: () => LocalBrokerUpstream
  refreshUpstream: (options?: { staleCookie?: string }) => Promise<LocalBrokerUpstream>
  connectPinnedTls: (port: number, serverPin: string, timeoutMs?: number) => Promise<TLSSocket>
  wsSecret: string
}): Promise<{ port: number; close: () => Promise<void> }> {
  const activeUpstreams = new Set<Duplex>()
  const server: HttpServer = createHttpServer((_req, res) => {
    res.statusCode = 426
    res.end('Upgrade Required')
  })

  server.on('upgrade', (req, clientSocket, head) => {
    clientSocket.on('error', () => {
      // 忽略客户端在握手/重连期间提前断开引发的管道错误。
    })
    const provided = parseCookieValue(req.headers.cookie, WS_TUNNEL_COOKIE_NAME)
    if (!secretMatches(provided, input.wsSecret) || !(req.url ?? '').startsWith('/ws/ui')) {
      clientSocket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
      clientSocket.destroy()
      return
    }

    void (async () => {
      if (clientSocket.destroyed) return
      let upstream = input.getUpstream()
      const initialCookie = upstream.cookieHeader
      let outcome = await dialAndUpgradeUpstream(req, upstream, input.connectPinnedTls)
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
          outcome = await dialAndUpgradeUpstream(req, upstream, input.connectPinnedTls)
        } catch {
          // broker 仍在重启中，按 502 返回由前端 UiConnection 退避重试。
        }
      }

      if (clientSocket.destroyed) {
        if (outcome.kind === 'upgraded') outcome.socket.destroy()
        return
      }

      if (outcome.kind === 'upgraded') {
        const { socket: upstreamSocket, headerBuf, remainderBuf } = outcome
        activeUpstreams.add(upstreamSocket)
        clientSocket.write(headerBuf)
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

      if (outcome.kind === 'http_error') {
        clientSocket.write(outcome.headerBuf)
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
