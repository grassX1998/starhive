import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'

import {
  BROKER_FEATURES,
  DEFAULT_ARTIFACT_PLATFORM,
  FEATURE_HEADER,
  hasAgentConfigV3,
  hasAgentConfigV4,
  hasAgentConfigV5,
  hasEnginesV2,
  isDevicePlatform,
  negotiateFeatures,
  parseFeatureHeader,
  type ErrorCode,
} from '@starhive/protocol'

import {
  ADMIN_COOKIE_NAME,
  parseCookie,
  parseDeviceAuthorization,
  type Auth,
} from '../auth.js'
import { COMPRESS_MIN_BYTES, compressBufferSync, selectEncoding } from './compression.js'

export const MAX_BODY_BYTES = 1024 * 1024
/** 制品上传：base64 后约 4/3，二进制制品上限 64 MiB。 */
export const MAX_ARTIFACT_BODY_BYTES = 96 * 1024 * 1024

export class HttpError extends Error {
  readonly status: number
  readonly code: ErrorCode

  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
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

const BREACH_SENSITIVE_PATHS = new Set([
  '/api/login',
  '/api/enroll',
  '/api/join-tokens',
  '/api/certs/bootstrap',
  '/api/certs/renew',
])

export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  options?: { compress?: boolean },
): void {
  const raw = Buffer.from(JSON.stringify(body), 'utf8')
  const req = (res as ServerResponse & { req?: IncomingMessage }).req
  const reqPath = req?.url?.split('?')[0] ?? ''
  const allowCompress =
    options?.compress !== false &&
    req !== undefined &&
    raw.byteLength >= COMPRESS_MIN_BYTES &&
    !BREACH_SENSITIVE_PATHS.has(reqPath)

  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')

  const encoding = allowCompress ? selectEncoding(req.headers['accept-encoding']) : null
  if (encoding !== null) {
    res.setHeader('vary', 'Accept-Encoding')
    const compressed = compressBufferSync(raw, encoding)
    if (compressed.byteLength < raw.byteLength) {
      res.setHeader('content-encoding', encoding)
      res.setHeader('content-length', compressed.byteLength)
      res.end(req.method === 'HEAD' ? undefined : compressed)
      return
    }
  }

  res.setHeader('content-length', raw.byteLength)
  res.end(req?.method === 'HEAD' ? undefined : raw)
}

export function sendError(
  res: ServerResponse,
  status: number,
  code: ErrorCode,
  message: string,
): void {
  sendJson(res, status, { error: { code, message } })
}

export function ensureMethod(method: string, allowed: readonly string[]): void {
  if (!allowed.includes(method)) {
    throw new HttpError(405, 'BAD_REQUEST', `method ${method} not allowed`)
  }
}

export function requireSameOrigin(req: IncomingMessage): void {
  const origin = req.headers.origin
  const host = req.headers.host
  if (!origin || !host) {
    throw new HttpError(403, 'UNAUTHORIZED', 'origin and host headers are required')
  }
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new HttpError(403, 'UNAUTHORIZED', 'invalid origin header')
  }
  if (parsed.host !== host) {
    throw new HttpError(403, 'UNAUTHORIZED', 'origin does not match host')
  }
}

export function sameOrigin(req: IncomingMessage): boolean {
  try {
    requireSameOrigin(req)
    return true
  } catch {
    return false
  }
}

export function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path parameter')
  }
}

/** 读取单值请求头；重复头按逗号合并（feature 头本身是逗号分隔语义）。 */
export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const raw = req.headers[name]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : raw
}

/** REST 请求头 x-starhive-features 是否声明 engines.v2（且同时声明 engines.v1，A4）。 */
export function restHasEnginesV2(req: IncomingMessage): boolean {
  return hasEnginesV2(parseFeatureHeader(headerValue(req, FEATURE_HEADER)))
}

/** REST 请求头 x-starhive-features 是否声明 agentConfig.v3。 */
export function restHasAgentConfigV3(req: IncomingMessage): boolean {
  return hasAgentConfigV3(parseFeatureHeader(headerValue(req, FEATURE_HEADER)))
}

/** REST 请求头 x-starhive-features 是否声明 agentConfig.v4。 */
export function restHasAgentConfigV4(req: IncomingMessage): boolean {
  return hasAgentConfigV4(parseFeatureHeader(headerValue(req, FEATURE_HEADER)))
}

/** REST 请求头 x-starhive-features 是否声明 agentConfig.v5。 */
export function restHasAgentConfigV5(req: IncomingMessage): boolean {
  return hasAgentConfigV5(parseFeatureHeader(headerValue(req, FEATURE_HEADER)))
}

/** broker 升级请求声明的 feature 与 gateway 支持集的交集。 */
export function negotiateBrokerFeatures(req: IncomingMessage): string[] {
  return negotiateFeatures(parseFeatureHeader(headerValue(req, FEATURE_HEADER)), BROKER_FEATURES)
}

export async function readJsonBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  return new Promise((resolveBody, rejectBody) => {
    const chunks: Buffer[] = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk: Buffer) => {
      if (tooLarge) return
      size += chunk.length
      if (size > maxBytes) {
        // 继续读完并丢弃，避免直接 destroy 导致客户端只看到连接重置而不是 413。
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (tooLarge) {
        rejectBody(new HttpError(413, 'BAD_REQUEST', 'request body too large'))
        return
      }
      if (size === 0) {
        resolveBody(undefined)
        return
      }
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown)
      } catch {
        rejectBody(new HttpError(400, 'BAD_REQUEST', 'request body is not valid JSON'))
      }
    })
    req.on('error', rejectBody)
  })
}

export function assertDto(
  schema: { safeParse: (value: unknown) => { success: boolean } },
  value: unknown,
): void {
  if (!schema.safeParse(value).success) {
    throw new HttpError(500, 'INTERNAL', 'response DTO validation failed')
  }
}

export function requireAdmin(req: IncomingMessage, auth: Auth): void {
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie === undefined || !auth.verifySession(cookie)) {
    throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
  }
}

/** 设备 Bearer 鉴权；也允许已登录管理员从浏览器下载。 */
export function requireDeviceOrAdmin(req: IncomingMessage, auth: Auth): void {
  const credentials = parseDeviceAuthorization(req.headers.authorization)
  if (
    credentials !== undefined &&
    auth.verifyDevice(credentials.deviceId, credentials.secret) !== undefined
  ) {
    return
  }
  const cookie = parseCookie(req.headers.cookie, ADMIN_COOKIE_NAME)
  if (cookie !== undefined && auth.verifySession(cookie)) return
  throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
}

function parseJoinAuthorization(header: string | undefined): string | undefined {
  if (!header) return undefined
  const match = /^Join\s+(\S+)$/i.exec(header.trim())
  return match?.[1]
}

/** 安装制品下载：设备 Bearer 或有效 join token（不消耗令牌）。 */
export function requireDeviceOrJoin(req: IncomingMessage, auth: Auth): void {
  const credentials = parseDeviceAuthorization(req.headers.authorization)
  if (
    credentials !== undefined &&
    auth.verifyDevice(credentials.deviceId, credentials.secret) !== undefined
  ) {
    return
  }
  const token = parseJoinAuthorization(req.headers.authorization)
  if (token !== undefined && auth.isJoinTokenUsable(token)) return
  throw new HttpError(401, 'UNAUTHORIZED', 'not authenticated')
}

/** 安装/热更新下载的可选平台参数；缺省 linux-x64，兼容旧 install.sh 与旧 broker。 */
export function parsePlatformQuery(url: URL): string {
  const values = url.searchParams.getAll('platform')
  if (values.length > 1) throw new HttpError(400, 'BAD_REQUEST', 'duplicate platform parameter')
  const value = values[0]
  if (value === undefined || value === '') return DEFAULT_ARTIFACT_PLATFORM
  if (!isDevicePlatform(value)) {
    throw new HttpError(400, 'BAD_REQUEST', `unsupported platform: ${value}`)
  }
  return value
}

export function decodeBase64Field(value: string, field: string): Buffer {
  const compact = value.trim()
  if (compact.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) {
    throw new HttpError(400, 'BAD_REQUEST', `${field} must be standard base64`)
  }
  const buffer = Buffer.from(compact, 'base64')
  if (buffer.byteLength === 0) {
    throw new HttpError(400, 'BAD_REQUEST', `${field} must not be empty`)
  }
  return buffer
}

export async function sendFile(
  res: ServerResponse,
  file: string,
  contentType: string,
): Promise<void> {
  let body: Buffer
  try {
    body = await readFile(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new HttpError(404, 'NOT_FOUND', 'artifact file not found')
    }
    throw error
  }
  res.statusCode = 200
  res.setHeader('content-type', contentType)
  res.setHeader('content-length', body.byteLength)
  res.setHeader('cache-control', 'no-store')
  res.end(body)
}

export function sendPem(req: IncomingMessage, res: ServerResponse, pem: string): void {
  const body = Buffer.from(pem, 'utf8')
  res.statusCode = 200
  res.setHeader('content-type', 'application/x-pem-file; charset=utf-8')
  res.setHeader('content-length', body.byteLength)
  res.setHeader('cache-control', 'no-store')
  res.end(req.method === 'HEAD' ? undefined : body)
}

export function parsePayload<T>(
  schema: {
    safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown }
  },
  value: unknown,
): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    const error = parsed.error as { issues?: unknown }
    throw new HttpError(
      400,
      'BAD_REQUEST',
      `invalid request: ${JSON.stringify(error.issues ?? error)}`,
    )
  }
  return parsed.data
}
