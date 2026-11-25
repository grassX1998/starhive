import http from 'node:http'
import https from 'node:https'
import { connect as tlsConnect } from 'node:tls'
import type { Duplex } from 'node:stream'

export interface ReleaseHttpRequest {
  url: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  /** 显式 HTTP/HTTPS 代理地址；省略时回退进程 env 的 https_proxy / http_proxy（遵循 no_proxy）。 */
  proxyUrl?: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
}

export interface ReleaseHttpResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
}

export type ReleaseHttpFetcher = (req: ReleaseHttpRequest) => Promise<ReleaseHttpResponse>

const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 128 * 1024 * 1024

function readEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  ...names: string[]
): string | undefined {
  if (env === undefined) return undefined
  for (const name of names) {
    const val = env[name]?.trim()
    if (val !== undefined && val.length > 0) return val
  }
  return undefined
}

function isNoProxyMatch(hostname: string, noProxyRaw: string | undefined): boolean {
  if (noProxyRaw === undefined || noProxyRaw.trim() === '') return false
  const host = hostname.toLowerCase()
  for (const rawEntry of noProxyRaw.split(',')) {
    const entry = rawEntry.trim().toLowerCase()
    if (entry.length === 0) continue
    if (entry === '*') return true
    const entryHost = (entry.split(':')[0] ?? entry).replace(/^\*\./, '.')
    if (entryHost.startsWith('.')) {
      if (host === entryHost.slice(1) || host.endsWith(entryHost)) return true
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true
    }
  }
  return false
}

export function resolveReleaseProxy(
  targetUrl: string,
  explicitProxyUrl: string | undefined,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined = process.env,
): string | undefined {
  const parsed = new URL(targetUrl)
  if (explicitProxyUrl !== undefined && explicitProxyUrl.trim() !== '') {
    const candidate = explicitProxyUrl.trim()
    const parsedProxy = new URL(candidate)
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      throw new Error(`unsupported proxy protocol: ${parsedProxy.protocol}`)
    }
    return candidate
  }
  const noProxy = readEnv(proxyEnv, 'no_proxy', 'NO_PROXY')
  if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  const envUrl =
    parsed.protocol === 'https:'
      ? readEnv(proxyEnv, 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY')
      : readEnv(proxyEnv, 'http_proxy', 'HTTP_PROXY')
  if (envUrl === undefined) return undefined
  try {
    const parsedProxy = new URL(envUrl)
    if (parsedProxy.protocol === 'http:' || parsedProxy.protocol === 'https:') return envUrl
  } catch {
    // 忽略不支持的代理格式（如 socks5）。
  }
  return undefined
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v
    else if (Array.isArray(v)) out[k.toLowerCase()] = v.join(', ')
  }
  return out
}

function connectViaHttpProxy(
  proxyUrl: string,
  targetHost: string,
  targetPort: number,
  timeoutMs: number,
): Promise<Duplex> {
  const proxy = new URL(proxyUrl)
  const mod = proxy.protocol === 'https:' ? https : http
  const port = proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
  return new Promise((resolvePromise, rejectPromise) => {
    const headers: Record<string, string> = {
      Host: `${targetHost}:${targetPort}`,
    }
    if (proxy.username !== '' || proxy.password !== '') {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      headers['Proxy-Authorization'] = `Basic ${auth}`
    }
    const req = mod.request({
      hostname: proxy.hostname,
      port,
      method: 'CONNECT',
      path: `${targetHost}:${targetPort}`,
      headers,
      timeout: timeoutMs,
    })
    req.on('timeout', () => {
      req.destroy(new Error(`proxy CONNECT timeout after ${timeoutMs}ms`))
    })
    req.on('error', rejectPromise)
    req.on('connect', (res, socket) => {
      if (res.statusCode !== undefined && res.statusCode >= 200 && res.statusCode < 300) {
        resolvePromise(socket)
        return
      }
      socket.destroy()
      rejectPromise(new Error(`proxy CONNECT failed with status ${res.statusCode ?? 'unknown'}`))
    })
    req.end()
  })
}

function collectResponse(
  res: http.IncomingMessage,
  maxBytes: number,
  onDone: (result: ReleaseHttpResponse) => void,
  onError: (error: Error) => void,
): void {
  const declared = Number.parseInt(String(res.headers['content-length'] ?? ''), 10)
  if (Number.isSafeInteger(declared) && declared > maxBytes) {
    res.destroy()
    onError(new Error(`response too large: ${declared} bytes (limit ${maxBytes})`))
    return
  }
  const chunks: Buffer[] = []
  let total = 0
  res.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.byteLength
    if (total > maxBytes) {
      res.destroy()
      onError(new Error(`response exceeded limit of ${maxBytes} bytes`))
      return
    }
    chunks.push(buf)
  })
  res.on('error', err => onError(err instanceof Error ? err : new Error(String(err))))
  res.on('end', () => {
    onDone({
      status: res.statusCode ?? 0,
      headers: normalizeHeaders(res.headers),
      body: Buffer.concat(chunks),
    })
  })
}

async function performSingleGet(req: ReleaseHttpRequest): Promise<ReleaseHttpResponse> {
  const parsed = new URL(req.url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported URL protocol: ${parsed.protocol}`)
  }
  const timeoutMs = req.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES
  const proxyUrl = resolveReleaseProxy(req.url, req.proxyUrl, req.proxyEnv)
  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80

  if (proxyUrl !== undefined && isHttps) {
    const rawSocket = await connectViaHttpProxy(proxyUrl, parsed.hostname, targetPort, timeoutMs)
    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: parsed.hostname,
    })
    return new Promise<ReleaseHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        tlsSocket.destroy()
        rawSocket.destroy()
        rejectPromise(err)
      }
      tlsSocket.on('error', fail)
      const request = https.request(
        {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'GET',
          headers,
          timeout: timeoutMs,
          createConnection: () => tlsSocket,
        },
        res => {
          collectResponse(
            res,
            maxBytes,
            result => {
              if (settled) return
              settled = true
              resolvePromise(result)
            },
            fail,
          )
        },
      )
      request.on('timeout', () => {
        request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      })
      request.on('error', fail)
      request.end()
    })
  }

  return new Promise<ReleaseHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      rejectPromise(err)
    }

    let requestOptions: http.RequestOptions
    let transport: typeof http | typeof https
    if (proxyUrl !== undefined && !isHttps) {
      const proxy = new URL(proxyUrl)
      transport = proxy.protocol === 'https:' ? https : http
      const proxyPort =
        proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
      const proxyHeaders: Record<string, string> = { ...headers, Host: parsed.host }
      if (proxy.username !== '' || proxy.password !== '') {
        const auth = Buffer.from(
          `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
        ).toString('base64')
        proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`
      }
      requestOptions = {
        hostname: proxy.hostname,
        port: proxyPort,
        path: parsed.toString(),
        method: 'GET',
        headers: proxyHeaders,
        timeout: timeoutMs,
      }
    } else {
      transport = isHttps ? https : http
      requestOptions = {
        hostname: parsed.hostname,
        port: targetPort,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        timeout: timeoutMs,
      }
    }

    const request = transport.request(requestOptions, res => {
      collectResponse(
        res,
        maxBytes,
        result => {
          if (settled) return
          settled = true
          resolvePromise(result)
        },
        fail,
      )
    })
    request.on('timeout', () => {
      request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`))
    })
    request.on('error', fail)
    request.end()
  })
}

function stripAuthHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') continue
    next[k] = v
  }
  return next
}

/**
 * 执行 GET 请求，支持 HTTP/HTTPS 代理与最多 5 次重定向；
 * 跨 origin 重定向（如 GitHub API → objects.githubusercontent.com）时自动剥离 Authorization 头。
 */
export async function fetchReleaseHttp(req: ReleaseHttpRequest): Promise<ReleaseHttpResponse> {
  let currentUrl = req.url
  let currentHeaders = { ...(req.headers ?? {}) }
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const response = await performSingleGet({
      ...req,
      url: currentUrl,
      headers: currentHeaders,
    })
    const location = response.headers.location
    if (
      location !== undefined &&
      (response.status === 301 ||
        response.status === 302 ||
        response.status === 303 ||
        response.status === 307 ||
        response.status === 308)
    ) {
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`too many redirects while fetching ${req.url}`)
      }
      const prevOrigin = new URL(currentUrl).origin
      const nextUrl = new URL(location, currentUrl).toString()
      const nextOrigin = new URL(nextUrl).origin
      if (nextOrigin !== prevOrigin) {
        currentHeaders = stripAuthHeaders(currentHeaders)
      }
      currentUrl = nextUrl
      continue
    }
    return response
  }
  throw new Error(`redirect loop while fetching ${req.url}`)
}
