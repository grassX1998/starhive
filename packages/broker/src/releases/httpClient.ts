import { ProxyTransportError } from '../shared/httpProxy.js'
import {
  OutboundHttpError,
  sendOutboundHttp,
  stripSensitiveRedirectHeaders,
} from '../shared/outboundHttp.js'
import {
  abortErrorOf,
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

async function performSingleGet(
  req: BrokerReleaseHttpRequest,
  route: ResolvedProxyRoute,
  connectTimeoutOverrideMs?: number,
): Promise<BrokerReleaseHttpResponse> {
  if (req.signal?.aborted) throw abortErrorOf(req.signal)
  const totalTimeoutMs = Math.max(1, req.timeoutMs ?? DEFAULT_TIMEOUT_MS)
  const idleTimeoutMs = Math.max(1, Math.min(req.idleTimeoutMs ?? totalTimeoutMs, totalTimeoutMs))
  try {
    const res = await sendOutboundHttp({
      method: 'GET',
      url: req.url,
      ...(req.headers !== undefined ? { headers: req.headers } : {}),
      ...(route.proxyUrl !== undefined ? { proxyUrl: route.proxyUrl } : {}),
      timeoutMs: totalTimeoutMs,
      idleTimeoutMs,
      ...(connectTimeoutOverrideMs !== undefined ? { connectTimeoutMs: connectTimeoutOverrideMs } : {}),
      maxBytes: req.maxBytes ?? DEFAULT_MAX_BYTES,
      responseMode: 'full',
      redirect: 'manual',
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    })
    return {
      status: res.status,
      headers: res.headers,
      body: res.body,
      route,
    }
  } catch (err) {
    if (req.signal?.aborted) throw abortErrorOf(req.signal)
    if (err instanceof ProxyTransportError || err instanceof BrokerReleaseHttpError) {
      throw err
    }
    if (err instanceof OutboundHttpError) {
      throw new BrokerReleaseHttpError(err.message, {
        route,
        timedOut: err.timedOut,
        ...(err.timeoutMs !== undefined ? { timeoutMs: err.timeoutMs } : {}),
        ...(err.code !== undefined ? { code: err.code } : {}),
        cause: err,
      })
    }
    const base = err instanceof Error ? err : new Error(String(err))
    const code = (base as NodeJS.ErrnoException).code
    throw new BrokerReleaseHttpError(base.message, {
      route,
      timedOut: false,
      ...(typeof code === 'string' ? { code } : {}),
      cause: base,
    })
  }
}

export function stripAuthHeaders(headers: Record<string, string>): Record<string, string> {
  return stripSensitiveRedirectHeaders(headers)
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
      const prevUrl = new URL(currentUrl)
      const nextUrl = new URL(location, currentUrl)
      if (prevUrl.protocol === 'https:' && nextUrl.protocol === 'http:') {
        throw new Error('refused HTTPS to HTTP redirect downgrade')
      }
      if (nextUrl.origin !== prevUrl.origin) {
        currentHeaders = stripAuthHeaders(currentHeaders)
      }
      currentUrl = nextUrl.toString()
      continue
    }
    return response
  }
  throw new Error(`redirect loop while fetching ${req.url}`)
}

/**
 * 执行 GET 请求，支持 HTTP/HTTPS/SOCKS5 代理、系统代理回退、显式代理不通时降级直连、
 * 可选短退避重试以及最多 5 次重定向；跨 origin 重定向自动剥离敏感头。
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
