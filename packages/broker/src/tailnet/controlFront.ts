import { createServer as createHttpServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createConnection } from 'node:net'
import { createReadStream, lstatSync, realpathSync } from 'node:fs'
import { extname, resolve, sep } from 'node:path'

import type { Logger } from '../log.js'

/**
 * 控制面前门（architecture.md §8）。
 *
 * 独立进程：只做 TLS 终结与路径白名单，不 import hub 运行态/DB。
 * - `GET /key`、`GET /health`、`HEAD /machine/ping-response`、`GET /bootstrap/<file>`
 * - `POST /ts2021`（Upgrade: tailscale-control-protocol）做 TCP 透传
 * - 其余路径一律 404（包括 `/api/...` 与 `/`）
 */

export interface ControlFrontOptions {
  certPem: string
  keyPem: string
  listen: { host: string; port: number }
  upstream: { host: string; port: number }
  /** join.sh 等静态文件目录；不存在时 /bootstrap/* 一律 404。 */
  bootstrapDir?: string
  logger: Logger
  /** 上游普通请求超时，默认 10s。 */
  requestTimeoutMs?: number
  /** 上游普通响应体上限，默认 4 MiB。 */
  maxResponseBytes?: number
  /** 单个 bootstrap 文件上限，默认 128 MiB（tailscale 静态包约 40 MiB）。 */
  maxBootstrapBytes?: number
}

export interface ControlFront {
  server: HttpsServer
  listen(): Promise<{ host: string; port: number }>
  close(): Promise<void>
}

const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const DEFAULT_MAX_BOOTSTRAP_BYTES = 128 * 1024 * 1024
const MAX_UPGRADE_HEADER_BYTES = 16 * 1024
const TAILSCALE_UPGRADE = 'tailscale-control-protocol'
const STRIPPED_PROXY_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'upgrade',
  'content-length',
  'transfer-encoding',
])
const HEADER_END_MARKER = Buffer.from('\r\n\r\n', 'ascii')

const BOOTSTRAP_TYPES: Record<string, string> = {
  '.sh': 'text/x-shellscript; charset=utf-8',
  '.pem': 'application/x-pem-file; charset=utf-8',
  '.crt': 'application/x-pem-file; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.tgz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
}

/** 普通请求白名单：只有这些 method+path 会被代理到上游。 */
export function isAllowedRequest(method: string, pathname: string): boolean {
  if (method === 'GET' && pathname === '/key') return true
  if (method === 'GET' && pathname === '/health') return true
  if (method === 'HEAD' && pathname === '/machine/ping-response') return true
  return false
}

/** Upgrade 白名单：只有 POST /ts2021 且带 tailscale 控制协议头才透传。 */
export function isAllowedUpgrade(req: IncomingMessage, pathname: string): boolean {
  if (req.method !== 'POST' || pathname !== '/ts2021') return false
  const upgrade = req.headers.upgrade
  return typeof upgrade === 'string' && upgrade.toLowerCase() === TAILSCALE_UPGRADE
}

export function safeParseRequestUrl(rawUrl: string | undefined): URL | undefined {
  if (rawUrl === undefined || !rawUrl.startsWith('/') || rawUrl.includes('..')) {
    return undefined
  }
  try {
    const parsed = new URL(rawUrl, 'http://localhost')
    if (parsed.origin !== 'http://localhost') return undefined
    return parsed
  } catch {
    return undefined
  }
}

function safeParseUrl(rawUrl: string | undefined): URL | undefined {
  return safeParseRequestUrl(rawUrl)
}

function sanitizeProxyHeaders(
  headers: IncomingMessage['headers'],
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue
    if (STRIPPED_PROXY_HEADERS.has(key.toLowerCase())) continue
    out[key] = value
  }
  return out
}

function reject(socket: NodeJS.WritableStream & { destroy(): void }, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}

function sendText(res: ServerResponse, status: number, text: string): void {
  res.statusCode = status
  res.setHeader('content-type', 'text/plain; charset=utf-8')
  res.setHeader('content-length', Buffer.byteLength(text))
  res.setHeader('cache-control', 'no-store')
  res.end(text)
}

function isInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

function bootstrapType(pathname: string): string {
  return BOOTSTRAP_TYPES[extname(pathname).toLowerCase()] ?? 'application/octet-stream'
}

export function createControlFront(options: ControlFrontOptions): ControlFront {
  const logger = options.logger
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const maxBootstrapBytes = options.maxBootstrapBytes ?? DEFAULT_MAX_BOOTSTRAP_BYTES
  const bootstrapDir = options.bootstrapDir === undefined ? undefined : resolve(options.bootstrapDir)
  /** 已升级的客户端连接；server.close() 不等待它们，需要显式销毁。 */
  const upgraded = new Set<NodeJS.ReadWriteStream & { destroy(): void }>()

  const proxyRequest = (req: IncomingMessage, res: ServerResponse, parsedUrl: URL): void => {
    const upstream = httpRequest(
      {
        host: options.upstream.host,
        port: options.upstream.port,
        method: req.method,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: sanitizeProxyHeaders(req.headers),
      },
      upstreamRes => {
        const chunks: Buffer[] = []
        let size = 0
        upstreamRes.on('data', (chunk: Buffer) => {
          size += chunk.length
          if (size > maxResponseBytes) {
            upstreamRes.destroy()
            if (!res.headersSent) sendText(res, 502, 'upstream response too large')
            else res.destroy()
            return
          }
          chunks.push(chunk)
        })
        upstreamRes.on('end', () => {
          if (res.headersSent) return
          const payload = Buffer.concat(chunks)
          const cleanHeaders: Record<string, string | string[]> = {}
          for (const [k, v] of Object.entries(upstreamRes.headers)) {
            if (v === undefined) continue
            const lower = k.toLowerCase()
            if (lower === 'connection' || lower === 'keep-alive' || lower === 'transfer-encoding') {
              continue
            }
            cleanHeaders[k] = v
          }
          if (req.method !== 'HEAD') {
            cleanHeaders['content-length'] = String(payload.byteLength)
          }
          res.writeHead(upstreamRes.statusCode ?? 502, cleanHeaders)
          if (req.method === 'HEAD') res.end()
          else res.end(payload)
        })
        upstreamRes.on('error', error => {
          logger.warn(`control front: upstream response error: ${error.message}`)
          if (!res.headersSent) sendText(res, 502, 'bad gateway')
          else res.destroy()
        })
      },
    )
    const timer = setTimeout(() => {
      upstream.destroy(new Error('upstream timeout'))
    }, requestTimeoutMs)
    timer.unref()
    upstream.on('close', () => clearTimeout(timer))
    upstream.on('error', error => {
      clearTimeout(timer)
      logger.warn(`control front: upstream request failed: ${error.message}`)
      if (!res.headersSent) sendText(res, 502, 'bad gateway')
      else res.destroy()
    })
    req.on('aborted', () => upstream.destroy())
    // 白名单内仅放行 GET/HEAD，绝不转发未受限请求体到上游，直接排空并结束上游请求。
    req.resume()
    upstream.end()
  }

  const serveBootstrap = (req: IncomingMessage, res: ServerResponse, pathname: string): void => {
    if (bootstrapDir === undefined) {
      sendText(res, 404, 'not found')
      return
    }
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      sendText(res, 404, 'not found')
      return
    }
    if (decoded.includes('\0')) {
      sendText(res, 404, 'not found')
      return
    }
    const relative = decoded.slice('/bootstrap/'.length)
    if (relative === '' || relative.split('/').some(part => part === '..' || part === '')) {
      sendText(res, 404, 'not found')
      return
    }
    const target = resolve(bootstrapDir, relative)
    let realBase: string
    let realTarget: string
    try {
      realBase = realpathSync(bootstrapDir)
      realTarget = realpathSync(target)
    } catch {
      sendText(res, 404, 'not found')
      return
    }
    // realpath 之后再校验，避免符号链接逃逸；最终必须是普通文件。
    if (!isInside(realBase, realTarget)) {
      sendText(res, 404, 'not found')
      return
    }
    let stat
    try {
      stat = lstatSync(realTarget)
    } catch {
      sendText(res, 404, 'not found')
      return
    }
    if (!stat.isFile() || stat.size > maxBootstrapBytes) {
      sendText(res, 404, 'not found')
      return
    }
    res.statusCode = 200
    res.setHeader('content-type', bootstrapType(realTarget))
    res.setHeader('content-length', stat.size)
    res.setHeader('cache-control', 'no-store')
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    // 大文件流式发送，不整块读进内存；读失败时直接断开，客户端按截断处理（join.sh 另有 sha256 校验）。
    const stream = createReadStream(realTarget)
    stream.on('error', () => res.destroy())
    res.on('close', () => stream.destroy())
    stream.pipe(res)
  }

  const handleUpgrade = (
    req: IncomingMessage,
    socket: NodeJS.ReadWriteStream & { destroy(): void; pause(): void; resume(): void },
    head: Buffer,
  ): void => {
    const parsedUrl = safeParseUrl(req.url)
    if (parsedUrl === undefined) {
      reject(socket, 400, 'Bad Request')
      return
    }
    if (!isAllowedUpgrade(req, parsedUrl.pathname)) {
      reject(socket, 404, 'Not Found')
      return
    }
    upgraded.add(socket)
    // 在确认上游返回 HTTP/1.1 101 之前暂停读取客户端数据，阻断 HTTP/1.1 流水线走私绕过白名单。
    socket.pause()

    const upstream = createConnection({
      host: options.upstream.host,
      port: options.upstream.port,
    })
    let handshakeDone = false
    let closed = false
    const closeBoth = (): void => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      upstream.destroy()
      socket.destroy()
    }
    const failHandshake = (status: number, reason: string): void => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      upstream.destroy()
      reject(socket, status, reason)
    }

    const timer = setTimeout(() => {
      if (!handshakeDone) {
        logger.warn('control front: ts2021 upgrade handshake timeout')
        failHandshake(502, 'Bad Gateway')
      }
    }, requestTimeoutMs)
    timer.unref()

    const headerChunks: Buffer[] = []
    let headerBytes = 0

    const onHandshakeData = (chunk: Buffer): void => {
      if (closed || handshakeDone) return
      headerBytes += chunk.byteLength
      headerChunks.push(chunk)
      const combined = Buffer.concat(headerChunks)
      const markerIdx = combined.indexOf(HEADER_END_MARKER)
      if (markerIdx === -1) {
        if (headerBytes > MAX_UPGRADE_HEADER_BYTES) {
          logger.warn('control front: ts2021 upstream response headers exceeded 16 KiB')
          failHandshake(502, 'Bad Gateway')
        }
        return
      }
      if (markerIdx > MAX_UPGRADE_HEADER_BYTES) {
        logger.warn('control front: ts2021 upstream response headers exceeded 16 KiB')
        failHandshake(502, 'Bad Gateway')
        return
      }
      const headerText = combined.subarray(0, markerIdx).toString('latin1')
      const statusLine = headerText.split('\r\n', 1)[0] ?? ''
      const statusMatch = /^HTTP\/1\.1\s+(\d{3})(?:\s|$)/i.exec(statusLine)
      const statusCode = statusMatch !== null ? Number(statusMatch[1]) : 0
      if (statusCode !== 101) {
        logger.warn(`control front: ts2021 upstream refused upgrade (${statusLine || 'malformed'})`)
        failHandshake(statusCode >= 400 && statusCode <= 599 ? statusCode : 502, 'Upgrade Rejected')
        return
      }

      // 确认 HTTP/1.1 101 Switching Protocols 后才转发 101 响应、head 并建立双向裸 TCP 隧道。
      handshakeDone = true
      clearTimeout(timer)
      upstream.off('data', onHandshakeData)
      socket.write(combined)
      if (head.length > 0) upstream.write(head)
      socket.resume()
      upstream.pipe(socket)
      socket.pipe(upstream)
    }

    upstream.on('data', onHandshakeData)

    upstream.once('connect', () => {
      if (closed) return
      // 标准化目标路径为 /ts2021，剥离 keep-alive / content-length / transfer-encoding 等走私头。
      const lines: string[] = ['POST /ts2021 HTTP/1.1']
      for (let index = 0; index < req.rawHeaders.length; index += 2) {
        const name = req.rawHeaders[index] ?? ''
        const value = req.rawHeaders[index + 1] ?? ''
        if (/[\r\n]/.test(name) || /[\r\n]/.test(value)) continue
        if (STRIPPED_PROXY_HEADERS.has(name.toLowerCase())) continue
        lines.push(`${name}: ${value}`)
      }
      lines.push('Connection: Upgrade')
      lines.push(`Upgrade: ${TAILSCALE_UPGRADE}`)
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
    })

    upstream.on('end', () => {
      if (!handshakeDone) failHandshake(502, 'Bad Gateway')
    })
    upstream.on('error', error => {
      if (!handshakeDone) {
        logger.warn(`control front: ts2021 upstream failed: ${error.message}`)
        failHandshake(502, 'Bad Gateway')
        return
      }
      closeBoth()
    })
    upstream.on('close', closeBoth)
    socket.on('close', () => {
      upgraded.delete(socket)
      closeBoth()
    })
    socket.on('error', closeBoth)
  }

  const server = createHttpsServer(
    {
      key: options.keyPem,
      cert: options.certPem,
      minVersion: 'TLSv1.2',
      honorCipherOrder: true,
    },
    (req, res) => {
      const parsedUrl = safeParseUrl(req.url)
      if (parsedUrl === undefined) {
        sendText(res, 400, 'bad request')
        return
      }
      const pathname = parsedUrl.pathname
      const method = req.method ?? 'GET'
      if (pathname.startsWith('/bootstrap/')) {
        if (method !== 'GET') {
          sendText(res, 404, 'not found')
          return
        }
        serveBootstrap(req, res, pathname)
        return
      }
      if (!isAllowedRequest(method, pathname)) {
        sendText(res, 404, 'not found')
        return
      }
      proxyRequest(req, res, parsedUrl)
    },
  )
  server.keepAliveTimeout = 65_000
  server.headersTimeout = 66_000

  server.on('upgrade', (req, socket, head) => {
    handleUpgrade(req, socket, head)
  })

  return {
    server,
    listen() {
      return new Promise((resolveListen, rejectListen) => {
        const onError = (error: Error): void => {
          server.off('listening', onListening)
          rejectListen(error)
        }
        const onListening = (): void => {
          server.off('error', onError)
          const address = server.address()
          if (address === null || typeof address === 'string') {
            rejectListen(new Error('control front did not bind a TCP address'))
            return
          }
          resolveListen({ host: options.listen.host, port: address.port })
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(options.listen.port, options.listen.host)
      })
    },
    close() {
      for (const socket of upgraded) socket.destroy()
      upgraded.clear()
      return new Promise(resolveClose => {
        server.close(() => resolveClose())
        server.closeAllConnections()
      })
    },
  }
}
