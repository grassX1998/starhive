import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

import type { ErrorCode } from '@starhive/protocol'

import { COMPRESS_MIN_BYTES, compressBufferSync, selectEncoding } from './compression.js'

export interface ValidationIssueLike {
  path: ReadonlyArray<PropertyKey>
  message: string
}

export interface ValidationErrorLike {
  issues: ReadonlyArray<ValidationIssueLike>
}

export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024

/** BREACH 敏感路径：含登录凭证与密钥写接口不启用响应压缩。 */
export const NO_COMPRESS_PATHS = new Set([
  '/api/login',
  '/api/login/ticket',
  '/api/login/device/challenge',
  '/api/login/device/verify',
  '/api/workspace/invites',
  '/api/desktop/pair/start',
  '/api/desktop/pair/import-bundle',
  '/api/onboarding/ssh-credential',
])

const ENGINE_LOGIN_SUBMIT_PATH_RE = /^\/api\/devices\/[^/]+\/engines\/login\/[^/]+\/submit$/

/** 判定路径是否命中 BREACH 压缩豁免（含静态路径、Secret 前缀及动态引擎登录提交路径）。 */
export function isNoCompressPath(pathname: string): boolean {
  return (
    NO_COMPRESS_PATHS.has(pathname) ||
    pathname.startsWith('/api/agent-config/secrets/') ||
    ENGINE_LOGIN_SUBMIT_PATH_RE.test(pathname)
  )
}

export const WS_PER_MESSAGE_DEFLATE = {
  threshold: 1024,
  clientNoContextTakeover: true,
  serverNoContextTakeover: true,
  serverMaxWindowBits: 12,
  concurrencyLimit: 10,
} as const

export class WebHttpError extends Error {
  readonly status: number
  readonly code: ErrorCode
  readonly headers: Record<string, string> | undefined

  constructor(
    status: number,
    code: ErrorCode,
    message: string,
    headers?: Record<string, string>,
  ) {
    super(message)
    this.name = 'WebHttpError'
    this.status = status
    this.code = code
    this.headers = headers
  }
}

export function statusForCode(code: ErrorCode): number {
  switch (code) {
    case 'UNAUTHORIZED':
      return 401
    case 'NOT_FOUND':
      return 404
    case 'BAD_REQUEST':
    case 'PROTOCOL_UNSUPPORTED':
      return 400
    case 'CONFLICT':
    case 'BROKER_DISCONNECTED':
    case 'BROKER_UPDATING':
      return 409
    case 'TIMEOUT':
      return 504
    case 'SERVICE_UNAVAILABLE':
      return 503
    case 'UNSUPPORTED_BY_DEVICE':
      return 501
    default:
      return 500
  }
}

export function formatZodIssues(error: ValidationErrorLike): string {
  return error.issues
    .map(issue => {
      const path = issue.path.map(String).join('.')
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message
    })
    .join('; ')
}

export function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
): void {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const pathname = req.url?.split('?')[0] ?? ''
  const allowCompress = raw.byteLength >= COMPRESS_MIN_BYTES && !isNoCompressPath(pathname)
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  const encoding = allowCompress ? selectEncoding(req.headers['accept-encoding']) : null
  if (encoding !== null) {
    const compressed = compressBufferSync(raw, encoding)
    if (compressed.byteLength < raw.byteLength) {
      res.setHeader('vary', 'Accept-Encoding')
      res.setHeader('content-encoding', encoding)
      res.setHeader('content-length', compressed.byteLength)
      res.end(req.method === 'HEAD' ? undefined : compressed)
      return
    }
  }
  res.setHeader('content-length', raw.byteLength)
  res.end(req.method === 'HEAD' ? undefined : raw)
}

export function safeParseRequestUrl(rawUrl: string | undefined): URL | undefined {
  const raw = rawUrl ?? '/'
  if (!raw.startsWith('/')) return undefined
  try {
    const parsed = new URL(raw, 'http://localhost')
    if (parsed.origin !== 'http://localhost') return undefined
    return parsed
  } catch {
    return undefined
  }
}

export function requireSameOrigin(req: IncomingMessage, isTls?: boolean): void {
  const origin = req.headers.origin
  const host = req.headers.host
  if (!origin || !host) {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'origin and host headers are required')
  }
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'invalid origin header')
  }
  if (isTls !== undefined) {
    const expectedProtocol = isTls ? 'https:' : 'http:'
    if (parsed.protocol !== expectedProtocol) {
      throw new WebHttpError(403, 'UNAUTHORIZED', 'origin protocol does not match server protocol')
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'invalid origin protocol')
  }
  if (parsed.host !== host) {
    throw new WebHttpError(403, 'UNAUTHORIZED', 'origin does not match host')
  }
}

export function sameOrigin(req: IncomingMessage, isTls?: boolean): boolean {
  try {
    requireSameOrigin(req, isTls)
    return true
  } catch {
    return false
  }
}

export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<unknown> {
  const rawContentLength = headerValue(req, 'content-length')
  if (rawContentLength !== undefined) {
    const declared = Number(rawContentLength)
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.pause()
      throw new WebHttpError(413, 'BAD_REQUEST', 'request body too large')
    }
  }

  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false

    const cleanup = (): void => {
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onError)
      req.off('aborted', onAborted)
      req.off('close', onClose)
    }

    const succeed = (value: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      resolveBody(value)
    }

    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      rejectBody(error)
    }

    const onData = (chunk: Buffer | string): void => {
      if (settled) return
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
      size += buf.byteLength
      if (size > maxBytes) {
        chunks.length = 0
        req.pause()
        fail(new WebHttpError(413, 'BAD_REQUEST', 'request body too large'))
        return
      }
      chunks.push(buf)
    }

    const onEnd = (): void => {
      if (size === 0) {
        succeed(undefined)
        return
      }
      try {
        succeed(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        fail(new WebHttpError(400, 'BAD_REQUEST', 'request body is not valid JSON'))
      }
    }

    const onError = (error: Error): void => {
      fail(error)
    }

    const onAborted = (): void => {
      chunks.length = 0
      fail(new WebHttpError(400, 'BAD_REQUEST', 'request aborted'))
    }

    const onClose = (): void => {
      if (settled) return
      chunks.length = 0
      fail(new WebHttpError(400, 'BAD_REQUEST', 'request closed early'))
    }

    req.on('data', onData)
    req.on('end', onEnd)
    req.on('error', onError)
    req.on('aborted', onAborted)
    req.on('close', onClose)
  })
}

export function parsePayload<T>(
  schema: {
    safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: ValidationErrorLike }
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const detail = formatZodIssues(parsed.error)
    throw new WebHttpError(400, 'BAD_REQUEST', detail || 'invalid request payload')
  }
  return parsed.data
}

export function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  socket.write(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\n\r\n`)
  socket.destroy()
}
