import { createHash } from 'node:crypto'
import type { Stats } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'

import {
  COMPRESS_MIN_BYTES,
  compressBuffer,
  isCompressibleExtension,
  selectEncoding,
  type HttpCompressionEncoding,
} from './compression.js'
import { WebHttpError } from './helpers.js'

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

interface CachedCompressedAsset {
  etag: string
  encoding: HttpCompressionEncoding
  body: Buffer
}

const MAX_CACHE_ENTRIES = 64
const MAX_CACHE_BYTES = 16 * 1024 * 1024
const MAX_ETAG_CACHE_ENTRIES = 256
const compressionCache = new Map<string, CachedCompressedAsset>()
const immutableEtagCache = new Map<string, string>()
let compressionCacheBytes = 0

function getCachedCompressed(key: string, etag: string): Buffer | undefined {
  const entry = compressionCache.get(key)
  if (entry === undefined) return undefined
  if (entry.etag !== etag) {
    compressionCache.delete(key)
    compressionCacheBytes -= entry.body.byteLength
    return undefined
  }
  compressionCache.delete(key)
  compressionCache.set(key, entry)
  return entry.body
}

function putCachedCompressed(
  key: string,
  etag: string,
  encoding: HttpCompressionEncoding,
  body: Buffer,
): void {
  if (body.byteLength > MAX_CACHE_BYTES / 4) return
  const existing = compressionCache.get(key)
  if (existing !== undefined) {
    compressionCache.delete(key)
    compressionCacheBytes -= existing.body.byteLength
  }
  while (
    compressionCache.size >= MAX_CACHE_ENTRIES ||
    compressionCacheBytes + body.byteLength > MAX_CACHE_BYTES
  ) {
    const oldestKey = compressionCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = compressionCache.get(oldestKey)
    compressionCache.delete(oldestKey)
    if (oldest !== undefined) compressionCacheBytes -= oldest.body.byteLength
  }
  compressionCache.set(key, { etag, encoding, body })
  compressionCacheBytes += body.byteLength
}

function placeholderHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>starhive</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem">
<h1>starhive</h1>
<p>Web UI 尚未安装：<code>&lt;root&gt;/current/web</code> 不存在。</p>
</body>
</html>
`
}

function contentTypeFor(pathname: string): string {
  return CONTENT_TYPES[extname(pathname).toLowerCase()] ?? 'application/octet-stream'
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

async function readIfExistsInside(realWebDir: string, path: string): Promise<Buffer | undefined> {
  let realPath: string
  try {
    realPath = await realpath(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
  if (!isInside(realWebDir, realPath)) return undefined
  try {
    return await readFile(realPath)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

function hashEtag(content: Buffer): string {
  return `"${createHash('sha256').update(content).digest('hex').slice(0, 32)}"`
}

function immutableEtagKey(resolvedPath: string, info: Stats): string {
  return `${resolvedPath}\0${info.dev}\0${info.ino}\0${info.size}\0${Math.trunc(info.mtimeMs)}\0${Math.trunc(info.ctimeMs)}`
}

function getCachedImmutableEtag(key: string): string | undefined {
  const etag = immutableEtagCache.get(key)
  if (etag === undefined) return undefined
  immutableEtagCache.delete(key)
  immutableEtagCache.set(key, etag)
  return etag
}

function putCachedImmutableEtag(key: string, etag: string): void {
  if (immutableEtagCache.has(key)) immutableEtagCache.delete(key)
  while (immutableEtagCache.size >= MAX_ETAG_CACHE_ENTRIES) {
    const oldest = immutableEtagCache.keys().next().value
    if (oldest === undefined) break
    immutableEtagCache.delete(oldest)
  }
  immutableEtagCache.set(key, etag)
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

  const resolvedWebDir = resolve(webDir)
  const relative = decoded.replace(/^\/+/, '')
  const requested =
    relative === '' || relative.endsWith('/') ? join(relative, 'index.html') : relative
  const target = resolve(resolvedWebDir, requested)
  if (!isInside(resolvedWebDir, target)) {
    throw new WebHttpError(400, 'BAD_REQUEST', 'path traversal is not allowed')
  }

  let resolvedPath = target
  let info = await statIfFile(resolvedPath)
  if (info === undefined && extname(decoded) === '' && !decoded.endsWith('/')) {
    const fallback = resolve(resolvedWebDir, 'index.html')
    if (isInside(resolvedWebDir, fallback)) {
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

  let realWebDir: string
  let realTarget: string
  try {
    ;[realWebDir, realTarget] = await Promise.all([
      realpath(resolvedWebDir),
      realpath(resolvedPath),
    ])
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new WebHttpError(404, 'NOT_FOUND', `asset not found: /${relative}`)
    }
    throw error
  }
  if (!isInside(realWebDir, realTarget)) {
    throw new WebHttpError(400, 'BAD_REQUEST', 'path traversal is not allowed')
  }

  const ext = extname(resolvedPath).toLowerCase()
  const isImmutableAsset = decoded.startsWith('/assets/') && resolvedPath === target
  const cacheControl = isImmutableAsset ? 'public, max-age=31536000, immutable' : 'no-cache'
  let rawBuffer: Buffer | undefined
  let etag: string
  if (isImmutableAsset) {
    const cacheKey = immutableEtagKey(realTarget, info)
    const cached = getCachedImmutableEtag(cacheKey)
    if (cached !== undefined) {
      etag = cached
    } else {
      rawBuffer = await readFile(realTarget)
      etag = hashEtag(rawBuffer)
      putCachedImmutableEtag(cacheKey, etag)
    }
  } else {
    rawBuffer = await readFile(realTarget)
    etag = hashEtag(rawBuffer)
  }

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
  let payload: Buffer
  let appliedEncoding: HttpCompressionEncoding | undefined

  if (encoding !== null) {
    const sidecarPath = `${resolvedPath}.${encoding === 'br' ? 'br' : 'gz'}`
    const sidecar = await readIfExistsInside(realWebDir, sidecarPath)
    if (sidecar !== undefined && sidecar.byteLength > 0 && sidecar.byteLength < info.size) {
      payload = sidecar
      appliedEncoding = encoding
    } else {
      const cacheKey = `${realTarget}:${encoding}`
      const cached = getCachedCompressed(cacheKey, etag)
      if (cached !== undefined) {
        payload = cached
        appliedEncoding = encoding
      } else {
        const raw = rawBuffer ?? (await readFile(realTarget))
        const compressed = await compressBuffer(raw, encoding)
        if (compressed.byteLength < raw.byteLength) {
          putCachedCompressed(cacheKey, etag, encoding, compressed)
          payload = compressed
          appliedEncoding = encoding
        } else {
          payload = raw
        }
      }
    }
  } else {
    payload = rawBuffer ?? (await readFile(realTarget))
  }

  res.statusCode = 200
  res.setHeader('content-type', contentTypeFor(resolvedPath))
  if (appliedEncoding !== undefined) res.setHeader('content-encoding', appliedEncoding)
  res.setHeader('content-length', payload.byteLength)
  res.end(req.method === 'HEAD' ? undefined : payload)
}
