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
])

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

  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
    this.name = 'WebHttpError'
    this.status = status
    this.code = code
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
  const allowCompress =
    raw.byteLength >= COMPRESS_MIN_BYTES &&
    !NO_COMPRESS_PATHS.has(pathname) &&
    !pathname.startsWith('/api/agent-config/secrets/')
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
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(new WebHttpError(413, 'BAD_REQUEST', 'request body too large'))
        return
      }
      if (size === 0) {
        resolveBody(undefined)
        return
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        rejectBody(new WebHttpError(400, 'BAD_REQUEST', 'request body is not valid JSON'))
      }
    })
    req.on('error', rejectBody)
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
