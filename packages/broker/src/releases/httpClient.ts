import http from 'node:http'
import https from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import {
  ProxyTransportError,
  connectViaHttpProxy,
  isNoProxyMatch,
  normalizeHttpHeaders,
  readEnvValue,
} from '../shared/httpProxy.js'

export interface BrokerReleaseHttpRequest {
  url: string
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
  /** 显式 HTTP/HTTPS 代理地址；省略时回退进程 env 的 https_proxy / http_proxy（遵循 no_proxy）。 */
  proxyUrl?: string
  proxyEnv?: Readonly<Record<string, string | undefined>>
  /**
   * 显式 proxyUrl 建连失败（例如集群共享出口代理仅放行部分节点 ACL）时，
   * 是否自动降级回退到本机环境代理或直连（默认 true）。
   */
  fallbackOnProxyError?: boolean
}

export interface BrokerReleaseHttpResponse {
  status: number
  headers: Record<string, string>
  body: Buffer
}

const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024

export function redactSecretText(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      out = out.split(secret).join('***')
    }
  }
  return out
}

export function redactProxyPassword(proxyUrl: string | undefined): string | undefined {
  if (proxyUrl === undefined || proxyUrl.trim() === '') return undefined
  try {
    const parsed = new URL(proxyUrl)
    return parsed.password !== '' ? parsed.password : undefined
  } catch {
    return undefined
  }
}

export function resolveBrokerReleaseProxy(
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
  const noProxy = readEnvValue(proxyEnv, 'no_proxy', 'NO_PROXY')
  if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  const envUrl =
    parsed.protocol === 'https:'
      ? readEnvValue(proxyEnv, 'https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY')
      : readEnvValue(proxyEnv, 'http_proxy', 'HTTP_PROXY')
  if (envUrl === undefined) return undefined
  try {
    const parsedProxy = new URL(envUrl)
    if (parsedProxy.protocol === 'http:' || parsedProxy.protocol === 'https:') return envUrl
  } catch {
    // 忽略不支持的代理协议（如 socks5）。
  }
  return undefined
}

const normalizeHeaders = normalizeHttpHeaders

function collectResponse(
  res: http.IncomingMessage,
  maxBytes: number,
  onDone: (result: BrokerReleaseHttpResponse) => void,
  onError: (error: Error) => void,
  onActivity?: () => void,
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
    onActivity?.()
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

async function performSingleGet(
  req: BrokerReleaseHttpRequest,
  proxyUrl: string | undefined,
): Promise<BrokerReleaseHttpResponse> {
  const parsed = new URL(req.url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported URL protocol: ${parsed.protocol}`)
  }
  const timeoutMs = Math.max(1, req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES
  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80
  const deadline = Date.now() + timeoutMs

  if (proxyUrl !== undefined && isHttps) {
    const connectBudget = Math.max(1, deadline - Date.now())
    const rawSocket = await connectViaHttpProxy(proxyUrl, parsed.hostname, targetPort, connectBudget)
    const remainingAfterConnect = deadline - Date.now()
    if (remainingAfterConnect <= 0) {
      rawSocket.destroy()
      throw new Error(`HTTP request timed out after ${timeoutMs}ms`)
    }
    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: parsed.hostname,
    })
    return new Promise<BrokerReleaseHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      let request: http.ClientRequest | null = null
      let idleTimer: NodeJS.Timeout | null = null
      let totalTimer: NodeJS.Timeout | null = null

      const clearTimers = (): void => {
        if (totalTimer !== null) {
          clearTimeout(totalTimer)
          totalTimer = null
        }
        if (idleTimer !== null) {
          clearTimeout(idleTimer)
          idleTimer = null
        }
      }

      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        clearTimers()
        if (request !== null && !request.destroyed) request.destroy()
        if (!tlsSocket.destroyed) tlsSocket.destroy()
        if (!rawSocket.destroyed) rawSocket.destroy()
        rejectPromise(err)
      }

      const succeed = (result: BrokerReleaseHttpResponse): void => {
        if (settled) return
        settled = true
        clearTimers()
        resolvePromise(result)
      }

      const resetIdleTimer = (): void => {
        if (settled) return
        if (idleTimer !== null) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          fail(new Error(`HTTP response stream idle timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        idleTimer.unref?.()
      }

      totalTimer = setTimeout(() => {
        fail(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      }, Math.max(1, deadline - Date.now()))
      totalTimer.unref?.()

      tlsSocket.on('error', fail)
      request = https.request(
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
          resetIdleTimer()
          collectResponse(res, maxBytes, succeed, fail, resetIdleTimer)
        },
      )
      request.on('timeout', () => {
        fail(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      })
      request.on('error', fail)
      request.end()
    })
  }

  return new Promise<BrokerReleaseHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    let request: http.ClientRequest | null = null
    let idleTimer: NodeJS.Timeout | null = null
    let totalTimer: NodeJS.Timeout | null = null

    const clearTimers = (): void => {
      if (totalTimer !== null) {
        clearTimeout(totalTimer)
        totalTimer = null
      }
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    }

    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      clearTimers()
      if (request !== null && !request.destroyed) request.destroy()
      rejectPromise(err)
    }

    const succeed = (result: BrokerReleaseHttpResponse): void => {
      if (settled) return
      settled = true
      clearTimers()
      resolvePromise(result)
    }

    let requestOptions: http.RequestOptions
    let transport: typeof http | typeof https
    const usingExplicitHttpProxy = proxyUrl !== undefined && !isHttps
    if (usingExplicitHttpProxy) {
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

    const timeoutError = (): Error =>
      usingExplicitHttpProxy
        ? new ProxyTransportError(`proxy HTTP request timed out after ${timeoutMs}ms`)
        : new Error(`HTTP request timed out after ${timeoutMs}ms`)

    const resetIdleTimer = (): void => {
      if (settled) return
      if (idleTimer !== null) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => fail(timeoutError()), timeoutMs)
      idleTimer.unref?.()
    }

    totalTimer = setTimeout(() => fail(timeoutError()), timeoutMs)
    totalTimer.unref?.()

    request = transport.request(requestOptions, res => {
      resetIdleTimer()
      collectResponse(res, maxBytes, succeed, fail, resetIdleTimer)
    })
    request.on('timeout', () => {
      fail(timeoutError())
    })
    request.on('error', err => {
      fail(
        usingExplicitHttpProxy && !(err instanceof ProxyTransportError)
          ? new ProxyTransportError(`proxy HTTP error: ${err.message}`)
          : err,
      )
    })
    request.end()
  })
}

export function stripAuthHeaders(headers: Record<string, string>): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'authorization') continue
    next[k] = v
  }
  return next
}

/**
 * 执行 GET 请求，支持 HTTP/HTTPS 代理、代理不通时降级直连，以及最多 5 次重定向；
 * 跨 origin 重定向（如 GitHub Asset API → objects.githubusercontent.com）时自动剥离 Authorization 头。
 */
export async function fetchBrokerReleaseHttp(
  req: BrokerReleaseHttpRequest,
): Promise<BrokerReleaseHttpResponse> {
  let currentUrl = req.url
  let currentHeaders = { ...(req.headers ?? {}) }
  let explicitProxy = req.proxyUrl !== undefined && req.proxyUrl.trim() !== '' ? req.proxyUrl.trim() : undefined
  const allowProxyFallback = req.fallbackOnProxyError !== false

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    const resolvedProxy = resolveBrokerReleaseProxy(currentUrl, explicitProxy, req.proxyEnv)
    let response: BrokerReleaseHttpResponse
    try {
      response = await performSingleGet(
        {
          ...req,
          url: currentUrl,
          headers: currentHeaders,
        },
        resolvedProxy,
      )
    } catch (error) {
      if (allowProxyFallback && explicitProxy !== undefined && error instanceof ProxyTransportError) {
        // 集群共享 proxyUrl 可能仅对部分节点开放 ACL；建连失败时自动回退至本机环境代理或直连。
        explicitProxy = undefined
        const fallbackProxy = resolveBrokerReleaseProxy(currentUrl, undefined, req.proxyEnv)
        response = await performSingleGet(
          {
            ...req,
            url: currentUrl,
            headers: currentHeaders,
          },
          fallbackProxy,
        )
      } else {
        throw error
      }
    }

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
