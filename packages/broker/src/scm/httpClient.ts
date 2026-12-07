import http from 'node:http'
import https from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import type { ScmProxyMode } from '@starhive/protocol'

import {
  connectViaHttpProxy,
  isNoProxyMatch,
  normalizeHttpHeaders,
  readEnvValue,
} from '../shared/httpProxy.js'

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

const normalizeHeaders = normalizeHttpHeaders

const SENSITIVE_REDIRECT_HEADERS = new Set([
  'authorization',
  'private-token',
  'cookie',
  'proxy-authorization',
])

function stripHeadersCaseInsensitive(
  headers: Record<string, string>,
  names: ReadonlySet<string>,
): void {
  for (const key of Object.keys(headers)) {
    if (names.has(key.toLowerCase())) {
      delete headers[key]
    }
  }
}

function appendTailChunk(
  chunks: Buffer[],
  state: { totalBytes: number; truncated: boolean },
  chunk: Buffer,
  limit: number,
): void {
  if (chunk.length === 0) return
  if (chunk.length >= limit) {
    chunks.length = 0
    chunks.push(chunk.subarray(chunk.length - limit))
    state.totalBytes = limit
    state.truncated = true
    return
  }
  chunks.push(chunk)
  state.totalBytes += chunk.length
  if (state.totalBytes > limit) {
    state.truncated = true
    let overflow = state.totalBytes - limit
    while (overflow > 0 && chunks.length > 0) {
      const first = chunks[0]!
      if (first.length <= overflow) {
        chunks.shift()
        overflow -= first.length
        state.totalBytes -= first.length
      } else {
        chunks[0] = first.subarray(overflow)
        state.totalBytes -= overflow
        overflow = 0
      }
    }
  }
}

function wireHttpResponse(params: {
  request: http.ClientRequest
  res: http.IncomingMessage
  responseMode: 'full' | 'tail'
  maxResponseBytes: number
  isSettled: () => boolean
  succeed: (response: ScmHttpResponse) => void
  fail: (err: Error) => void
}): void {
  const { request, res, responseMode, maxResponseBytes, isSettled, succeed, fail } = params
  const chunks: Buffer[] = []
  const state = { totalBytes: 0, truncated: false }

  res.on('error', err => fail(err instanceof Error ? err : new Error(String(err))))
  res.on('close', () => {
    if (!isSettled() && !res.complete) {
      fail(new Error('HTTP response closed prematurely'))
    }
  })
  res.on('data', rawChunk => {
    if (isSettled()) return
    const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
    if (responseMode === 'tail') {
      appendTailChunk(chunks, state, buf, maxResponseBytes)
      return
    }
    if (state.totalBytes + buf.length > maxResponseBytes) {
      const err = new Error(`HTTP response exceeded ${maxResponseBytes} bytes limit`)
      request.destroy(err)
      res.destroy(err)
      fail(err)
      return
    }
    chunks.push(buf)
    state.totalBytes += buf.length
  })
  res.on('end', () => {
    if (isSettled()) return
    const text = Buffer.concat(chunks).toString('utf8')
    let json: unknown = null
    if (responseMode !== 'tail' && text.trim().length > 0) {
      try {
        json = JSON.parse(text)
      } catch {
        json = null
      }
    }
    succeed({
      status: res.statusCode ?? 0,
      headers: normalizeHeaders(res.headers),
      text,
      json,
      ...(state.truncated ? { truncated: true } : {}),
    })
  })
}

async function performSingleHttpRequest(req: ScmHttpRequest): Promise<ScmHttpResponse> {
  const parsed = new URL(req.url)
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
  const proxyUrl = resolveProxyUrl(req.url, proxyMode, req.proxyEnv)
  if (proxyMode === 'proxy' && proxyUrl === undefined) {
    throw new Error('代理模式已设置为强制走代理，但设备上未配置 http_proxy / https_proxy')
  }

  const headers: Record<string, string> = { ...(req.headers ?? {}) }
  let payload: string | undefined
  if (req.body !== undefined) {
    payload = JSON.stringify(req.body)
    if (headers['Content-Type'] === undefined && headers['content-type'] === undefined) {
      headers['Content-Type'] = 'application/json'
    }
    headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'))
  }

  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80

  // 通过 HTTP CONNECT 隧道承载 HTTPS 请求（不改动进程全局 env 或 agent）。
  if (proxyUrl !== undefined && isHttps) {
    const rawSocket = await connectViaHttpProxy(proxyUrl, parsed.hostname, targetPort, timeoutMs)
    const tlsSocket = tlsConnect({
      socket: rawSocket,
      servername: parsed.hostname,
    })
    return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      const cleanup = (): void => {
        if (!tlsSocket.destroyed) tlsSocket.destroy()
        if (!rawSocket.destroyed) rawSocket.destroy()
      }
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(err)
      }
      const succeed = (response: ScmHttpResponse): void => {
        if (settled) return
        settled = true
        cleanup()
        resolvePromise(response)
      }
      rawSocket.on('error', fail)
      tlsSocket.on('error', fail)
      const request = https.request(
        {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: req.method,
          headers,
          timeout: timeoutMs,
          agent: false,
          createConnection: () => tlsSocket,
        },
        res =>
          wireHttpResponse({
            request,
            res,
            responseMode,
            maxResponseBytes,
            isSettled: () => settled,
            succeed,
            fail,
          }),
      )
      request.on('timeout', () => {
        request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`))
      })
      request.on('error', fail)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  // HTTP 目标经 HTTP proxy 或直连 HTTP/HTTPS
  if (proxyUrl !== undefined && !isHttps) {
    const proxy = new URL(proxyUrl)
    const mod = proxy.protocol === 'https:' ? https : http
    const proxyPort =
      proxy.port !== '' ? Number(proxy.port) : proxy.protocol === 'https:' ? 443 : 80
    const proxyHeaders: Record<string, string> = { ...headers, Host: parsed.host }
    if (proxy.username !== '' || proxy.password !== '') {
      const auth = Buffer.from(
        `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`,
      ).toString('base64')
      proxyHeaders['Proxy-Authorization'] = `Basic ${auth}`
    }
    return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
      let settled = false
      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        rejectPromise(err)
      }
      const succeed = (response: ScmHttpResponse): void => {
        if (settled) return
        settled = true
        resolvePromise(response)
      }
      const request = mod.request(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          method: req.method,
          path: req.url,
          headers: proxyHeaders,
          timeout: timeoutMs,
        },
        res =>
          wireHttpResponse({
            request,
            res,
            responseMode,
            maxResponseBytes,
            isSettled: () => settled,
            succeed,
            fail,
          }),
      )
      request.on('timeout', () =>
        request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)),
      )
      request.on('error', fail)
      if (payload !== undefined) request.write(payload)
      request.end()
    })
  }

  const mod = isHttps ? https : http
  return new Promise<ScmHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      rejectPromise(err)
    }
    const succeed = (response: ScmHttpResponse): void => {
      if (settled) return
      settled = true
      resolvePromise(response)
    }
    const request = mod.request(
      req.url,
      {
        method: req.method,
        headers,
        timeout: timeoutMs,
      },
      res =>
        wireHttpResponse({
          request,
          res,
          responseMode,
          maxResponseBytes,
          isSettled: () => settled,
          succeed,
          fail,
        }),
    )
    request.on('timeout', () =>
      request.destroy(new Error(`HTTP request timed out after ${timeoutMs}ms`)),
    )
    request.on('error', fail)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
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
  const nextHeaders = { ...(req.headers ?? {}) }
  const originChanged = nextUrl.origin !== prevUrl.origin
  const protocolDowngraded = prevUrl.protocol === 'https:' && nextUrl.protocol !== 'https:'
  if (originChanged || protocolDowngraded) {
    stripHeadersCaseInsensitive(nextHeaders, SENSITIVE_REDIRECT_HEADERS)
  }
  if (status === 303) {
    stripHeadersCaseInsensitive(nextHeaders, new Set(['content-length', 'content-type']))
  }
  return {
    ...req,
    method: status === 303 ? 'GET' : req.method,
    url: nextUrl.toString(),
    headers: nextHeaders,
    ...(status === 303 ? { body: undefined } : {}),
  }
}

export async function scmHttpRequest(initialReq: ScmHttpRequest): Promise<ScmHttpResponse> {
  let req = initialReq
  for (let redirects = 0; redirects < 4; redirects += 1) {
    const res = await performSingleHttpRequest(req)
    const loc = res.headers.location
    if (
      (res.status === 301 ||
        res.status === 302 ||
        res.status === 303 ||
        res.status === 307 ||
        res.status === 308) &&
      loc !== undefined &&
      loc.length > 0 &&
      redirects < 3
    ) {
      req = buildRedirectRequest(req, res.status, loc)
      continue
    }
    return res
  }
  return performSingleHttpRequest(req)
}
