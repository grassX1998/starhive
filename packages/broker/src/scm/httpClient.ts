import type { ScmProxyMode } from '@starhive/protocol'

import { isNoProxyMatch, readEnvValue } from '../shared/httpProxy.js'
import { sendOutboundHttp, stripSensitiveRedirectHeaders } from '../shared/outboundHttp.js'

export { isNoProxyMatch }

export const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024
export const DEFAULT_TAIL_RESPONSE_BYTES = 64 * 1024

export interface ScmHttpRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  url: string
  headers?: Record<string, string>
  body?: unknown
  timeoutMs?: number
  proxyMode?: ScmProxyMode
  proxyEnv?: Readonly<Record<string, string | undefined>>
  maxResponseBytes?: number
  responseMode?: 'full' | 'tail'
  signal?: AbortSignal
}

export interface ScmHttpResponse {
  status: number
  headers: Record<string, string>
  text: string
  json: unknown
  truncated?: boolean
}

export type ScmHttpClient = (req: ScmHttpRequest) => Promise<ScmHttpResponse>

export function resolveProxyUrl(
  targetUrl: string,
  proxyMode: ScmProxyMode,
  proxyEnv: Readonly<Record<string, string | undefined>> | undefined,
): string | undefined {
  if (proxyMode === 'direct') return undefined
  const parsed = new URL(targetUrl)
  if (proxyMode === 'auto') {
    const noProxy = readEnvValue(proxyEnv, 'no_proxy', 'NO_PROXY')
    if (isNoProxyMatch(parsed.hostname, noProxy)) return undefined
  }
  if (parsed.protocol === 'https:') {
    return readEnvValue(
      proxyEnv,
      'https_proxy',
      'HTTPS_PROXY',
      'all_proxy',
      'ALL_PROXY',
      'http_proxy',
      'HTTP_PROXY',
    )
  }
  return readEnvValue(proxyEnv, 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY')
}

export function buildRedirectRequest(
  req: ScmHttpRequest,
  status: number,
  location: string,
): ScmHttpRequest {
  const prevUrl = new URL(req.url)
  const nextUrl = new URL(location, req.url)
  if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
    throw new Error(`Unsupported redirect protocol: ${nextUrl.protocol}`)
  }
  let nextHeaders = { ...(req.headers ?? {}) }
  const originChanged = nextUrl.origin !== prevUrl.origin
  const protocolDowngraded = prevUrl.protocol === 'https:' && nextUrl.protocol !== 'https:'
  if (originChanged || protocolDowngraded) {
    nextHeaders = stripSensitiveRedirectHeaders(nextHeaders)
  }
  if (status === 303) {
    const cleaned: Record<string, string> = {}
    for (const [k, v] of Object.entries(nextHeaders)) {
      const lower = k.toLowerCase()
      if (lower === 'content-length' || lower === 'content-type') continue
      cleaned[k] = v
    }
    nextHeaders = cleaned
  }
  return {
    ...req,
    method: status === 303 ? 'GET' : req.method,
    url: nextUrl.toString(),
    headers: nextHeaders,
    ...(status === 303 ? { body: undefined } : {}),
  }
}

export async function scmHttpRequest(req: ScmHttpRequest): Promise<ScmHttpResponse> {
  const timeoutMs = req.timeoutMs ?? 15_000
  const proxyMode = req.proxyMode ?? 'auto'
  const responseMode = req.responseMode ?? 'full'
  const maxResponseBytes = Math.max(
    1024,
    Math.trunc(
      req.maxResponseBytes ??
        (responseMode === 'tail' ? DEFAULT_TAIL_RESPONSE_BYTES : DEFAULT_MAX_RESPONSE_BYTES),
    ),
  )

  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  let payload: string | undefined
  if (req.body !== undefined) {
    payload = JSON.stringify(req.body)
    if (headers['Content-Type'] === undefined && headers['content-type'] === undefined) {
      headers['Content-Type'] = 'application/json'
    }
  }

  const res = await sendOutboundHttp({
    method: req.method,
    url: req.url,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
    resolveProxyForUrl: targetUrl => {
      const resolved = resolveProxyUrl(targetUrl, proxyMode, req.proxyEnv)
      if (proxyMode === 'proxy' && resolved === undefined) {
        throw new Error('代理模式已设置为强制走代理，但设备上未配置 http_proxy / https_proxy')
      }
      return resolved
    },
    timeoutMs,
    redirect: 'follow',
    maxRedirects: 3,
    responseMode,
    maxBytes: maxResponseBytes,
    ...(req.signal !== undefined ? { signal: req.signal } : {}),
  })

  const text = res.body.toString('utf8')
  let json: unknown = null
  if (responseMode !== 'tail' && text.trim().length > 0) {
    try {
      json = JSON.parse(text)
    } catch {
      json = null
    }
  }
  return {
    status: res.status,
    headers: res.headers,
    text,
    json,
    ...(res.truncated ? { truncated: true } : {}),
  }
}
