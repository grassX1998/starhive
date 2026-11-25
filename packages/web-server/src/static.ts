import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'

import type { ErrorCode } from '@starhive/protocol'

import {
  COMPRESS_MIN_BYTES,
  compressBuffer,
  isCompressibleExtension,
  selectEncoding,
  type HttpCompressionEncoding,
} from './compression.js'

export class WebHttpError extends Error {
  readonly status: number
  readonly code: ErrorCode

  constructor(status: number, code: ErrorCode, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
}

function placeholderHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>starhive node</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem">
<h1>starhive node</h1>
<p>Web UI 静态资源尚未构建或安装：<code>&lt;root&gt;/current/web</code> 不存在。</p>
</body>
</html>
`
}

function isInside(base: string, target: string): boolean {
  return target === base || target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

async function statIfFile(filePath: string): Promise<Stats | undefined> {
  try {
    const info = await stat(filePath)
    return info.isFile() ? info : undefined
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

function hashEtag(content: Buffer): string {
  return `"${createHash('sha256').update(content).digest('hex').slice(0, 32)}"`
}

function etagMatches(header: string | string[] | undefined, etag: string): boolean {
  if (header === undefined) return false
  const raw = Array.isArray(header) ? header.join(',') : header
  const bareTarget = etag.startsWith('W/') ? etag.slice(2) : etag
  for (const part of raw.split(',')) {
    const token = part.trim()
    if (token === '*') return true
    const bareToken = token.startsWith('W/') ? token.slice(2) : token
    if (bareToken === bareTarget) return true
  }
  return false
}

export async function serveStaticAsset(
  req: IncomingMessage,
  res: ServerResponse,
  webDir: string,
  pathname: string,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new WebHttpError(405, 'BAD_REQUEST', `method ${req.method ?? ''} not allowed`)
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    throw new WebHttpError(400, 'BAD_REQUEST', 'invalid path encoding')
  }
  if (decoded.includes('\0')) {
    throw new WebHttpError(400, 'BAD_REQUEST', 'invalid path')
  }

  const relative = decoded.replace(/^\/+/, '')
  const requested =
    relative === '' || relative.endsWith('/') ? join(relative, 'index.html') : relative
  const target = resolve(webDir, requested)
  if (!isInside(webDir, target)) {
    throw new WebHttpError(400, 'BAD_REQUEST', 'path traversal is not allowed')
  }

  let resolvedPath = target
  let info = await statIfFile(resolvedPath)
  if (info === undefined && extname(decoded) === '' && !decoded.endsWith('/')) {
    const fallback = resolve(webDir, 'index.html')
    if (isInside(webDir, fallback)) {
      const fallbackInfo = await statIfFile(fallback)
      if (fallbackInfo !== undefined) {
        resolvedPath = fallback
        info = fallbackInfo
      }
    }
  }

  if (info === undefined) {
    if (extname(decoded) !== '') {
      throw new WebHttpError(404, 'NOT_FOUND', `asset not found: /${relative}`)
    }
    const body = Buffer.from(placeholderHtml())
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('content-length', body.byteLength)
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }

  const ext = extname(resolvedPath).toLowerCase()
  const isImmutableAsset = decoded.startsWith('/assets/') && resolvedPath === target
  const cacheControl = isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
  const rawBuffer = await readFile(resolvedPath)
  const etag = hashEtag(rawBuffer)
  const compressible = isCompressibleExtension(ext) && info.size >= COMPRESS_MIN_BYTES

  res.setHeader('etag', etag)
  res.setHeader('cache-control', cacheControl)
  res.setHeader('x-content-type-options', 'nosniff')
  if (compressible) res.setHeader('vary', 'Accept-Encoding')

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304
    res.end()
    return
  }

  const encoding = compressible ? selectEncoding(req.headers['accept-encoding']) : null
  let payload: Buffer = rawBuffer
  let appliedEncoding: HttpCompressionEncoding | undefined

  if (encoding !== null) {
    const sidecarExt = encoding === 'br' ? 'br' : 'gz'
    const sidecar = await readIfExists(`${resolvedPath}.${sidecarExt}`)
    if (sidecar !== undefined && sidecar.byteLength > 0 && sidecar.byteLength < info.size) {
      payload = sidecar
      appliedEncoding = encoding
    } else {
      const compressed = await compressBuffer(rawBuffer, encoding)
      if (compressed.byteLength < rawBuffer.byteLength) {
        payload = compressed
        appliedEncoding = encoding
      }
    }
  }

  res.statusCode = 200
  res.setHeader('content-type', CONTENT_TYPES[ext] ?? 'application/octet-stream')
  if (appliedEncoding !== undefined) res.setHeader('content-encoding', appliedEncoding)
  res.setHeader('content-length', payload.byteLength)
  res.end(req.method === 'HEAD' ? undefined : payload)
}
