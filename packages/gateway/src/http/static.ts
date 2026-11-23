import { readFile } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { extname, join, resolve, sep } from 'node:path'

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
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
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

async function readIfExists(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    if ((error as NodeJS.ErrnoException).code === 'EISDIR') return undefined
    throw error
  }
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

  let body = await readIfExists(target)
  if (body === undefined && extname(decoded) === '' && !decoded.endsWith('/')) {
    // SPA fallback：无扩展名的前端路由回落到 index.html。
    const fallback = resolve(webDir, 'index.html')
    if (isInside(webDir, fallback)) body = await readIfExists(fallback)
  }

  if (body === undefined) {
    if (extname(decoded) !== '') {
      throw new HttpError(404, 'NOT_FOUND', `asset not found: /${relative}`)
    }
    body = Buffer.from(placeholderHtml())
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('content-length', body.byteLength)
    res.setHeader('cache-control', 'no-store')
    res.end(req.method === 'HEAD' ? undefined : body)
    return
  }

  res.statusCode = 200
  res.setHeader('content-type', contentTypeFor(target))
  res.setHeader('content-length', body.byteLength)
  res.setHeader(
    'cache-control',
    decoded.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
  )
  res.end(req.method === 'HEAD' ? undefined : body)
}
