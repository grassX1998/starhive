import type { Stats } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'

import {
  COMPRESS_MIN_BYTES,
  compressBuffer,
  isCompressibleExtension,
  selectEncoding,
  type HttpCompressionEncoding,
} from './compression.js'
import { HttpError } from './helpers.js'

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
const compressionCache = new Map<string, CachedCompressedAsset>()
let compressionCacheBytes = 0

function getCachedCompressed(key: string, etag: string): Buffer | undefined {
  const entry = compressionCache.get(key)
  if (entry === undefined) return undefined
  if (entry.etag !== etag) {
    compressionCache.delete(key)
    compressionCacheBytes -= entry.body.byteLength
    return undefined
  }
  // 刷新 LRU 顺序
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
<head><meta charset="utf-8"><title>starhive gateway</title></head>
<body style="font-family:system-ui,sans-serif;margin:3rem">
<h1>starhive gateway</h1>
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

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

function buildEtag(info: Stats): string {
  return `"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`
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

export async function serveStatic(
  req: IncomingMessage,
  res: ServerResponse,
  webDir: string,
  pathname: string,
): Promise<void> {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    throw new HttpError(405, 'BAD_REQUEST', `method ${req.method ?? ''} not allowed`)
  }
  let decoded: string
  try {
    decoded = decodeURIComponent(pathname)
  } catch {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path encoding')
  }
  if (decoded.includes('\0')) {
    throw new HttpError(400, 'BAD_REQUEST', 'invalid path')
  }

  const relative = decoded.replace(/^\/+/, '')
  const requested =
    relative === '' || relative.endsWith('/') ? join(relative, 'index.html') : relative
  const target = resolve(webDir, requested)
  if (!isInside(webDir, target)) {
    throw new HttpError(400, 'BAD_REQUEST', 'path traversal is not allowed')
  }

  let resolvedPath = target
  let info = await statIfFile(resolvedPath)
  if (info === undefined && extname(decoded) === '' && !decoded.endsWith('/')) {
    // SPA fallback：无扩展名的前端路由回落到 index.html。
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
      throw new HttpError(404, 'NOT_FOUND', `asset not found: /${relative}`)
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
  const etag = buildEtag(info)
  const compressible = isCompressibleExtension(ext) && info.size >= COMPRESS_MIN_BYTES

  res.setHeader('etag', etag)
  res.setHeader('cache-control', cacheControl)
  res.setHeader('x-content-type-options', 'nosniff')
  if (compressible) {
    res.setHeader('vary', 'Accept-Encoding')
  }

  if (etagMatches(req.headers['if-none-match'], etag)) {
    res.statusCode = 304
    res.end()
    return
  }

  const encoding = compressible ? selectEncoding(req.headers['accept-encoding']) : null
  let payload: Buffer | undefined
  let appliedEncoding: HttpCompressionEncoding | undefined

  if (encoding !== null) {
    // 1. 优先命中构建期生成的 .br / .gz 预压缩产物（零运行时 CPU）。
    const sidecarExt = encoding === 'br' ? 'br' : 'gz'
    const sidecarPath = `${resolvedPath}.${sidecarExt}`
    const sidecar = await readIfExists(sidecarPath)
    if (sidecar !== undefined && sidecar.byteLength > 0 && sidecar.byteLength < info.size) {
      payload = sidecar
      appliedEncoding = encoding
    } else {
      // 2. 命中进程内有界 LRU 压缩缓存。
      const cacheKey = `${resolvedPath}:${encoding}`
      const cached = getCachedCompressed(cacheKey, etag)
      if (cached !== undefined) {
        payload = cached
        appliedEncoding = encoding
      } else {
        const raw = await readFile(resolvedPath)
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
    payload = await readFile(resolvedPath)
  }

  res.statusCode = 200
  res.setHeader('content-type', contentTypeFor(resolvedPath))
  if (appliedEncoding !== undefined) {
    res.setHeader('content-encoding', appliedEncoding)
  }
  res.setHeader('content-length', payload.byteLength)
  res.end(req.method === 'HEAD' ? undefined : payload)
}
