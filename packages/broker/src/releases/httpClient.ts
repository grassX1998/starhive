import http from 'node:http'
import https from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import {
  ProxyTransportError,
  connectViaProxy,
  isSocks5ProxyUrl,
  normalizeHttpHeaders,
} from '../shared/httpProxy.js'
import {
  abortErrorOf,
  bindAbortSignal,
  BrokerReleaseHttpError,
  buildCandidateProxyRoutes,
  redactProxyPassword,
  redactSecretText,
  resolveBrokerReleaseProxy,
  resolveBrokerReleaseProxyRoute,
  type BrokerReleaseHttpErrorOptions,
  type BrokerReleaseHttpRequest,
  type BrokerReleaseHttpResponse,
  type ProxyRouteSource,
  type ResolvedProxyRoute,
} from './httpClientTypes.js'

export {
  BrokerReleaseHttpError,
  redactProxyPassword,
  redactSecretText,
  resolveBrokerReleaseProxy,
  resolveBrokerReleaseProxyRoute,
  type BrokerReleaseHttpErrorOptions,
  type BrokerReleaseHttpRequest,
  type BrokerReleaseHttpResponse,
  type ProxyRouteSource,
  type ResolvedProxyRoute,
}

const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024
const DEFAULT_RETRY_DELAY_MS = 800
const RETRYABLE_STATUS_CODES = new Set([502, 503, 504])
const RETRYABLE_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
])

const normalizeHeaders = normalizeHttpHeaders

function collectResponse(
  res: http.IncomingMessage,
  maxBytes: number,
  route: ResolvedProxyRoute,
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
  res.on('close', () => {
    if (!res.complete) {
      onError(new Error('HTTP response stream closed prematurely'))
    }
  })
  res.on('end', () => {
    onDone({
      status: res.statusCode ?? 0,
      headers: normalizeHeaders(res.headers),
      body: Buffer.concat(chunks),
      route,
    })
  })
}

interface RequestTimers {
  armTotal(ms: number, onExpire: () => void): void
  resetIdle(ms: number, onExpire: () => void): void
  clear(): void
}

function createRequestTimers(): RequestTimers {
  let totalTimer: NodeJS.Timeout | null = null
  let idleTimer: NodeJS.Timeout | null = null
  return {
    armTotal(ms, onExpire) {
      if (totalTimer !== null) clearTimeout(totalTimer)
      totalTimer = setTimeout(onExpire, Math.max(1, ms))
      totalTimer.unref?.()
    },
    resetIdle(ms, onExpire) {
      if (idleTimer !== null) clearTimeout(idleTimer)
      idleTimer = setTimeout(onExpire, Math.max(1, ms))
      idleTimer.unref?.()
    },
    clear() {
      if (totalTimer !== null) {
        clearTimeout(totalTimer)
        totalTimer = null
      }
      if (idleTimer !== null) {
        clearTimeout(idleTimer)
        idleTimer = null
      }
    },
  }
}

async function performSingleGet(
  req: BrokerReleaseHttpRequest,
  route: ResolvedProxyRoute,
  connectTimeoutOverrideMs?: number,
): Promise<BrokerReleaseHttpResponse> {
  if (req.signal?.aborted) throw abortErrorOf(req.signal)
  const parsed = new URL(req.url)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported URL protocol: ${parsed.protocol}`)
  }
  const totalTimeoutMs = Math.max(1, req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const idleTimeoutMs = Math.max(1, Math.min(req.idleTimeoutMs ?? totalTimeoutMs, totalTimeoutMs))
  const maxBytes = req.maxBytes ?? DEFAULT_MAX_BYTES
  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80
  const deadline = Date.now() + totalTimeoutMs
  const proxyUrl = route.proxyUrl

  // 1. HTTPS over HTTP(S) CONNECT 隧道，或任意 HTTP/HTTPS over SOCKS5(h) 隧道
  if (proxyUrl !== undefined && (isHttps || isSocks5ProxyUrl(proxyUrl))) {
    const connectBudget = Math.max(
      1,
      connectTimeoutOverrideMs !== undefined
        ? Math.min(connectTimeoutOverrideMs, deadline - Date.now())
        : Math.min(idleTimeoutMs, deadline - Date.now()),
    )
    const rawSocket = await connectViaProxy(proxyUrl, parsed.hostname, targetPort, connectBudget)
    if (req.signal?.aborted) {
      rawSocket.destroy()
      throw abortErrorOf(req.signal)
    }
    const remainingAfterConnect = deadline - Date.now()
    if (remainingAfterConnect <= 0) {
      rawSocket.destroy()
      throw new BrokerReleaseHttpError(`HTTP request timed out after ${totalTimeoutMs}ms`, {
        route,
        timedOut: true,
        timeoutMs: totalTimeoutMs,
      })
    }
    let transportSocket: ReturnType<typeof tlsConnect> | typeof rawSocket
    try {
      transportSocket = isHttps
        ? tlsConnect({ socket: rawSocket, servername: parsed.hostname })
        : rawSocket
    } catch (err) {
      if (!rawSocket.destroyed) rawSocket.destroy()
      throw err
    }
    const transportMod = isHttps ? https : http
    const tunnelAgent = new transportMod.Agent({ keepAlive: false, maxSockets: 1 })
    tunnelAgent.createConnection = () => transportSocket

    return new Promise<BrokerReleaseHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      let request: http.ClientRequest | null = null
      let unbindAbort = (): void => undefined
      const timers = createRequestTimers()

      const cleanupSockets = (): void => {
        tunnelAgent.destroy()
        if (!transportSocket.destroyed) transportSocket.destroy()
        if (!rawSocket.destroyed) rawSocket.destroy()
      }

      const fail = (err: Error, timedOut = false, reportedTimeoutMs = totalTimeoutMs): void => {
        if (settled) return
        settled = true
        unbindAbort()
        timers.clear()
        if (request !== null && !request.destroyed) request.destroy()
        cleanupSockets()
        if (err instanceof BrokerReleaseHttpError) {
          rejectPromise(err)
          return
        }
        const code = (err as NodeJS.ErrnoException).code
        rejectPromise(
          new BrokerReleaseHttpError(err.message, {
            route,
            timedOut,
            ...(timedOut ? { timeoutMs: reportedTimeoutMs } : {}),
            ...(typeof code === 'string' ? { code } : {}),
            cause: err,
          }),
        )
      }

      const succeed = (result: BrokerReleaseHttpResponse): void => {
        if (settled) return
        settled = true
        unbindAbort()
        timers.clear()
        cleanupSockets()
        resolvePromise(result)
      }

      const resetIdle = (): void => {
        if (!settled) {
          timers.resetIdle(idleTimeoutMs, () => {
            fail(
              new Error(`HTTP response stream idle timed out after ${idleTimeoutMs}ms`),
              true,
              idleTimeoutMs,
            )
          })
        }
      }

      timers.armTotal(deadline - Date.now(), () => {
        fail(new Error(`HTTP request timed out after ${totalTimeoutMs}ms`), true, totalTimeoutMs)
      })
      resetIdle()

      if (transportSocket !== rawSocket) {
        rawSocket.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
      }
      transportSocket.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
      const tunnelHeaders: Record<string, string> = { ...headers }
      if (!Object.keys(tunnelHeaders).some(k => k.toLowerCase() === 'connection')) {
        tunnelHeaders.connection = 'close'
      }
      try {
        request = transportMod.request(
          {
            hostname: parsed.hostname,
            port: targetPort,
            path: `${parsed.pathname}${parsed.search}`,
            method: 'GET',
            headers: tunnelHeaders,
            timeout: idleTimeoutMs,
            agent: tunnelAgent,
          },
          res => {
            resetIdle()
            collectResponse(res, maxBytes, route, succeed, err => fail(err), resetIdle)
          },
        )
        request.on('timeout', () =>
          fail(
            new Error(`HTTP response stream idle timed out after ${idleTimeoutMs}ms`),
            true,
            idleTimeoutMs,
          ),
        )
        request.on('error', err => fail(err))
        request.end()
        unbindAbort = bindAbortSignal(req.signal, err => fail(err))
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  // 2. 明文 HTTP over HTTP(S) 代理，或直连 HTTP/HTTPS
  return new Promise<BrokerReleaseHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    let receivedResponse = false
    let request: http.ClientRequest | null = null
    let unbindAbort = (): void => undefined
    const timers = createRequestTimers()

    const fail = (err: Error, timedOut = false, reportedTimeoutMs = totalTimeoutMs): void => {
      if (settled) return
      settled = true
      unbindAbort()
      timers.clear()
      if (request !== null && !request.destroyed) request.destroy()
      if (err instanceof ProxyTransportError || err instanceof BrokerReleaseHttpError) {
        rejectPromise(err)
        return
      }
      const code = (err as NodeJS.ErrnoException).code
      rejectPromise(
        new BrokerReleaseHttpError(err.message, {
          route,
          timedOut,
          ...(timedOut ? { timeoutMs: reportedTimeoutMs } : {}),
          ...(typeof code === 'string' ? { code } : {}),
          cause: err,
        }),
      )
    }

    const succeed = (result: BrokerReleaseHttpResponse): void => {
      if (settled) return
      settled = true
      unbindAbort()
      timers.clear()
      resolvePromise(result)
    }

    const usingExplicitHttpProxy = proxyUrl !== undefined && !isHttps
    const connectOrFirstByteTimeout =
      usingExplicitHttpProxy && connectTimeoutOverrideMs !== undefined
        ? Math.min(connectTimeoutOverrideMs, idleTimeoutMs)
        : idleTimeoutMs
    let requestOptions: http.RequestOptions & {
      autoSelectFamily?: boolean
      autoSelectFamilyAttemptTimeout?: number
    }
    let transport: typeof http | typeof https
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
        timeout: connectOrFirstByteTimeout,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 300,
      }
    } else {
      transport = isHttps ? https : http
      requestOptions = {
        hostname: parsed.hostname,
        port: targetPort,
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers,
        timeout: idleTimeoutMs,
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 300,
      }
    }

    const totalTimeoutError = (): Error =>
      usingExplicitHttpProxy && !receivedResponse
        ? new ProxyTransportError(`proxy HTTP request timed out after ${connectOrFirstByteTimeout}ms`)
        : new Error(`HTTP request timed out after ${totalTimeoutMs}ms`)

    const idleTimeoutError = (): Error =>
      usingExplicitHttpProxy && !receivedResponse
        ? new ProxyTransportError(`proxy HTTP request timed out after ${connectOrFirstByteTimeout}ms`)
        : new Error(`HTTP response stream idle timed out after ${idleTimeoutMs}ms`)

    const resetIdle = (): void => {
      if (!settled) {
        timers.resetIdle(idleTimeoutMs, () => fail(idleTimeoutError(), true, idleTimeoutMs))
      }
    }

    timers.armTotal(totalTimeoutMs, () => fail(totalTimeoutError(), true, totalTimeoutMs))
    timers.resetIdle(connectOrFirstByteTimeout, () =>
      fail(idleTimeoutError(), true, connectOrFirstByteTimeout),
    )

    request = transport.request(requestOptions, res => {
      receivedResponse = true
      resetIdle()
      collectResponse(res, maxBytes, route, succeed, err => fail(err), resetIdle)
    })
    request.on('timeout', () => fail(idleTimeoutError(), true, idleTimeoutMs))
    request.on('error', err => {
      fail(
        usingExplicitHttpProxy && !(err instanceof ProxyTransportError)
          ? new ProxyTransportError(`proxy HTTP error: ${err.message}`)
          : err,
      )
    })
    request.end()
    unbindAbort = bindAbortSignal(req.signal, err => fail(err))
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

function isRetryableError(error: unknown): boolean {
  if (error instanceof BrokerReleaseHttpError) {
    if (error.timedOut) return true
    if (error.code !== undefined && RETRYABLE_ERROR_CODES.has(error.code)) return true
    if (/closed prematurely|socket hang up/i.test(error.message)) return true
  }
  if (error instanceof ProxyTransportError) {
    return /timeout/i.test(error.message)
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  if (typeof code === 'string' && RETRYABLE_ERROR_CODES.has(code)) return true
  return false
}

function isProxyFallbackTrigger(error: unknown): boolean {
  if (error instanceof ProxyTransportError) return true
  if (error instanceof BrokerReleaseHttpError) {
    if (error.timedOut) return true
    if (error.code !== undefined && RETRYABLE_ERROR_CODES.has(error.code)) return true
    if (/closed prematurely|socket hang up|ECONNRESET|EPIPE|ETIMEDOUT/i.test(error.message)) {
      return true
    }
  }
  return false
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortErrorOf(signal))
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(abortErrorOf(signal!))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function fetchBrokerReleaseHttpOnce(
  req: BrokerReleaseHttpRequest,
): Promise<BrokerReleaseHttpResponse> {
  let currentUrl = req.url
  let currentHeaders = { ...(req.headers ?? {}) }
  const explicitProxy =
    req.proxyUrl !== undefined && req.proxyUrl.trim() !== '' ? req.proxyUrl.trim() : undefined
  const allowProxyFallback = req.fallbackOnProxyError !== false
  const timeoutMs = Math.max(1, req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const failedProxyUrls = new Set<string>()
  let firstFailedProxyUrl: string | undefined
  let firstProxyErrorMessage: string | undefined

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    if (req.signal?.aborted) throw abortErrorOf(req.signal)
    const allRoutes = await buildCandidateProxyRoutes(
      currentUrl,
      explicitProxy,
      req.fallbackProxyUrls,
      {
        ...(req.proxyEnv !== undefined ? { proxyEnv: req.proxyEnv } : {}),
        ...(req.useSystemProxy !== undefined ? { useSystemProxy: req.useSystemProxy } : {}),
        ...(failedProxyUrls.size > 0 ? { excludeProxyUrls: failedProxyUrls } : {}),
      },
    )
    const routes = allowProxyFallback ? allRoutes : allRoutes.slice(0, 1)

    let response: BrokerReleaseHttpResponse | undefined
    for (let i = 0; i < routes.length; i += 1) {
      if (req.signal?.aborted) throw abortErrorOf(req.signal)
      const route = routes[i]!
      const hasNextRoute = i < routes.length - 1
      const connectOverrideMs =
        allowProxyFallback && route.source === 'source_config' && hasNextRoute
          ? Math.min(timeoutMs, 10_000)
          : undefined

      try {
        const res = await performSingleGet(
          {
            ...req,
            url: currentUrl,
            headers: currentHeaders,
          },
          route,
          connectOverrideMs,
        )
        if (
          route.proxyUrl !== undefined &&
          allowProxyFallback &&
          hasNextRoute &&
          RETRYABLE_STATUS_CODES.has(res.status)
        ) {
          failedProxyUrls.add(route.proxyUrl)
          firstFailedProxyUrl ??= route.proxyUrl
          firstProxyErrorMessage ??= `proxy returned HTTP ${res.status}`
          continue
        }
        response = res
        break
      } catch (error) {
        if (req.signal?.aborted) throw abortErrorOf(req.signal)
        if (
          route.proxyUrl !== undefined &&
          allowProxyFallback &&
          hasNextRoute &&
          isProxyFallbackTrigger(error)
        ) {
          failedProxyUrls.add(route.proxyUrl)
          firstFailedProxyUrl ??= route.proxyUrl
          firstProxyErrorMessage ??= error instanceof Error ? error.message : String(error)
          continue
        }
        const attachFailedProxy =
          firstFailedProxyUrl !== undefined
            ? {
                proxyErrorMessage: firstProxyErrorMessage ?? '',
                failedProxyUrl: firstFailedProxyUrl,
              }
            : {}
        if (error instanceof BrokerReleaseHttpError) {
          if (firstFailedProxyUrl !== undefined) {
            throw new BrokerReleaseHttpError(error.message, {
              route: error.route,
              timedOut: error.timedOut,
              ...(error.timeoutMs !== undefined ? { timeoutMs: error.timeoutMs } : {}),
              ...(error.code !== undefined ? { code: error.code } : {}),
              ...attachFailedProxy,
              cause: error,
            })
          }
          throw error
        }
        if (error instanceof ProxyTransportError) {
          throw new BrokerReleaseHttpError(error.message, {
            route,
            timedOut: /timeout|timed out/i.test(error.message),
            timeoutMs,
            ...attachFailedProxy,
            cause: error,
          })
        }
        if (firstFailedProxyUrl !== undefined) {
          const msg = error instanceof Error ? error.message : String(error)
          throw new BrokerReleaseHttpError(msg, {
            route,
            timedOut: /timed out/i.test(msg),
            timeoutMs,
            ...attachFailedProxy,
            cause: error,
          })
        }
        throw error
      }
    }
    if (response === undefined) {
      throw new Error(`no available proxy route while fetching ${req.url}`)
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

/**
 * 执行 GET 请求，支持 HTTP/HTTPS/SOCKS5 代理、系统代理回退、显式代理不通时降级直连、
 * 可选短退避重试以及最多 5 次重定向；跨 origin 重定向自动剥离 Authorization 头。
 */
export async function fetchBrokerReleaseHttp(
  req: BrokerReleaseHttpRequest,
): Promise<BrokerReleaseHttpResponse> {
  const maxRetries = Math.max(0, Math.trunc(req.maxRetries ?? 0))
  const baseDelayMs = Math.max(10, Math.trunc(req.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS))
  let attempt = 0

  for (;;) {
    if (req.signal?.aborted) throw abortErrorOf(req.signal)
    try {
      const response = await fetchBrokerReleaseHttpOnce(req)
      if (!req.signal?.aborted && attempt < maxRetries && RETRYABLE_STATUS_CODES.has(response.status)) {
        attempt += 1
        await delay(baseDelayMs * 2 ** (attempt - 1), req.signal)
        continue
      }
      return response
    } catch (error) {
      if (req.signal?.aborted) throw abortErrorOf(req.signal)
      if (attempt < maxRetries && isRetryableError(error)) {
        attempt += 1
        await delay(baseDelayMs * 2 ** (attempt - 1), req.signal)
        continue
      }
      throw error
    }
  }
}
