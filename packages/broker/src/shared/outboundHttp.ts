import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import type { Duplex } from 'node:stream'
import { connect as tlsConnect } from 'node:tls'

import {
  ProxyTransportError,
  connectViaProxy,
  formatProxyLabelForDisplay,
  isSocks5ProxyUrl,
  isSupportedProxyProtocol,
  normalizeHttpHeaders,
  proxyAuthorizationHeader,
} from './httpProxy.js'
import { redactUrlCredentials } from './redact.js'

const DEFAULT_MAX_REDIRECTS = 5
const DEFAULT_CONNECT_TIMEOUT_MS = 30_000
const DEFAULT_FULL_MAX_BYTES = 16 * 1024 * 1024
const DEFAULT_TAIL_MAX_BYTES = 64 * 1024
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308])
const BODY_HEADERS = new Set(['content-length', 'content-type'])

/** 跨 origin 重定向时强制剥离的敏感请求头（全小写）。 */
export const SENSITIVE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'private-token',
  'x-gitlab-token',
])

export type OutboundHttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
export type OutboundRedirectMode = 'error' | 'follow' | 'manual'
export type OutboundResponseMode = 'full' | 'tail'

export class OutboundHttpError extends Error {
  readonly timedOut: boolean
  readonly timeoutMs?: number
  readonly code?: string

  constructor(
    message: string,
    options: { timedOut?: boolean; timeoutMs?: number; code?: string; cause?: unknown } = {},
  ) {
    super(redactUrlCredentials(message), options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'OutboundHttpError'
    this.timedOut = options.timedOut === true
    if (options.timeoutMs !== undefined) this.timeoutMs = options.timeoutMs
    if (options.code !== undefined) this.code = options.code
  }
}

export interface OutboundHttpRequest {
  method?: OutboundHttpMethod
  url: string
  headers?: Record<string, string>
  body?: string | Buffer
  proxyUrl?: string
  resolveProxyForUrl?: (targetUrl: string) => string | undefined | Promise<string | undefined>
  timeoutMs?: number
  idleTimeoutMs?: number
  connectTimeoutMs?: number
  redirect?: OutboundRedirectMode
  maxRedirects?: number
  validateRedirectUrl?: (nextUrl: URL, prevUrl: URL, status: number) => void
  forceFreshConnection?: boolean
  /** 可选额外受信任 CA PEM（始终保持 rejectUnauthorized: true）。 */
  ca?: string | Buffer
  signal?: AbortSignal
}

export interface OutboundHttpStreamHandle {
  status: number
  headers: Record<string, string>
  finalUrl: string
  stream: http.IncomingMessage
  dispose: () => void
}

export interface OutboundHttpBufferedRequest extends OutboundHttpRequest {
  responseMode?: OutboundResponseMode
  maxBytes?: number
}

export interface OutboundHttpResponse {
  status: number
  headers: Record<string, string>
  finalUrl: string
  body: Buffer
  truncated?: boolean
}

export function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  return stripHeaders(headers, SENSITIVE_REDIRECT_HEADERS)
}

function stripHeaders(headers: Record<string, string>, names: ReadonlySet<string>): Record<string, string> {
  const next: Record<string, string> = {}
  for (const [k, v] of Object.entries(headers)) if (!names.has(k.toLowerCase())) next[k] = v
  return next
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some(k => k.toLowerCase() === lower)
}

function abortErr(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('HTTP request aborted'), { name: 'AbortError' })
}

function redactError(err: unknown): Error {
  if (err instanceof OutboundHttpError) return err
  if (err instanceof ProxyTransportError) {
    const clean = redactUrlCredentials(err.message)
    return clean === err.message ? err : new ProxyTransportError(clean)
  }
  const base = err instanceof Error ? err : new Error(String(err))
  const code = (base as NodeJS.ErrnoException).code
  return new OutboundHttpError(base.message, { ...(typeof code === 'string' ? { code } : {}), cause: base })
}

function appendTailChunk(
  chunks: Buffer[],
  state: { totalBytes: number; truncated: boolean },
  chunk: Buffer,
  limit: number,
): void {
  if (chunk.byteLength === 0) return
  if (chunk.byteLength >= limit) {
    chunks.splice(0, chunks.length, chunk.subarray(chunk.byteLength - limit))
    state.totalBytes = limit; state.truncated = true; return
  }
  chunks.push(chunk); state.totalBytes += chunk.byteLength
  if (state.totalBytes <= limit) return
  state.truncated = true
  let overflow = state.totalBytes - limit
  while (overflow > 0 && chunks.length > 0) {
    const first = chunks[0]!
    if (first.byteLength <= overflow) { chunks.shift(); overflow -= first.byteLength; state.totalBytes -= first.byteLength }
    else { chunks[0] = first.subarray(overflow); state.totalBytes -= overflow; overflow = 0 }
  }
}

function assertDeadline(deadline: number | undefined, totalTimeoutMs: number | undefined, socket?: Duplex): void {
  if (deadline === undefined || deadline > Date.now()) return
  socket?.destroy()
  throw new OutboundHttpError(`HTTP request timed out after ${totalTimeoutMs ?? 0}ms`, {
    timedOut: true, ...(totalTimeoutMs !== undefined ? { timeoutMs: totalTimeoutMs } : {}),
  })
}

async function openSingleHop(p: {
  method: OutboundHttpMethod; url: string; headers: Record<string, string>; body?: Buffer
  proxyUrl?: string; deadline?: number; totalTimeoutMs?: number; idleTimeoutMs?: number
  connectTimeoutMs?: number; forceFreshConnection: boolean; ca?: string | Buffer; signal?: AbortSignal
}): Promise<OutboundHttpStreamHandle> {
  if (p.signal?.aborted) throw abortErr(p.signal)
  let parsed: URL
  try { parsed = new URL(p.url) } catch { throw new OutboundHttpError(`invalid URL: ${p.url}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new OutboundHttpError(`unsupported URL protocol: ${parsed.protocol}`)

  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80
  const headers: Record<string, string> = { ...p.headers }
  if (p.body !== undefined && !hasHeader(headers, 'content-length')) headers['content-length'] = String(p.body.byteLength)
  if (p.forceFreshConnection && !hasHeader(headers, 'connection')) headers.connection = 'close'

  let rawSocket: Duplex | null = null
  let transportSocket: Duplex | null = null
  let tunnelAgent: http.Agent | https.Agent | null = null
  const useTunnel = p.proxyUrl !== undefined && (isHttps || isSocks5ProxyUrl(p.proxyUrl))
  const usingHttpForwardProxy = p.proxyUrl !== undefined && !useTunnel

  if (useTunnel) {
    assertDeadline(p.deadline, p.totalTimeoutMs)
    const remaining = p.deadline !== undefined ? p.deadline - Date.now() : undefined
    const budgets = [p.connectTimeoutMs, p.idleTimeoutMs, remaining].filter((n): n is number => n !== undefined)
    const connectBudget = Math.max(1, budgets.length > 0 ? Math.min(...budgets) : DEFAULT_CONNECT_TIMEOUT_MS)
    try { rawSocket = await connectViaProxy(p.proxyUrl!, parsed.hostname, targetPort, connectBudget, p.signal) }
    catch (err) { throw p.signal?.aborted ? abortErr(p.signal) : redactError(err) }
    if (p.signal?.aborted) { rawSocket.destroy(); throw abortErr(p.signal) }
    assertDeadline(p.deadline, p.totalTimeoutMs, rawSocket)
    try {
      transportSocket = isHttps
        ? tlsConnect({
            socket: rawSocket, rejectUnauthorized: true,
            ...(net.isIP(parsed.hostname) === 0 ? { servername: parsed.hostname } : {}),
            ...(p.ca !== undefined ? { ca: p.ca } : {}),
          })
        : rawSocket
    } catch (err) {
      if (!rawSocket.destroyed) rawSocket.destroy()
      throw redactError(err)
    }
    tunnelAgent = new (isHttps ? https : http).Agent({ keepAlive: false, maxSockets: 1 })
    tunnelAgent.createConnection = () => transportSocket!
    if (!hasHeader(headers, 'connection')) headers.connection = 'close'
  }

  let requestMod: typeof http | typeof https = isHttps ? https : http
  let requestOptions: https.RequestOptions
  if (usingHttpForwardProxy) {
    let proxy: URL
    try { proxy = new URL(p.proxyUrl!) } catch { throw new ProxyTransportError(`invalid HTTP proxy URL: ${formatProxyLabelForDisplay(p.proxyUrl!)}`) }
    if (!isSupportedProxyProtocol(proxy.protocol)) throw new ProxyTransportError(`unsupported proxy protocol (${formatProxyLabelForDisplay(p.proxyUrl!)})`)
    const proxyIsHttps = proxy.protocol === 'https:'
    const proxyAuth = proxyAuthorizationHeader(proxy)
    requestMod = proxyIsHttps ? https : http
    requestOptions = {
      hostname: proxy.hostname, port: proxy.port !== '' ? Number(proxy.port) : proxyIsHttps ? 443 : 80,
      path: parsed.toString(), method: p.method,
      headers: { ...headers, Host: parsed.host, ...(proxyAuth !== undefined ? { 'Proxy-Authorization': proxyAuth } : {}) },
      ...(proxyIsHttps && p.ca !== undefined ? { ca: p.ca, rejectUnauthorized: true } : {}),
      ...(p.forceFreshConnection ? { agent: false } : {}), autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 300,
    } as https.RequestOptions
  } else {
    requestOptions = {
      hostname: parsed.hostname, port: targetPort, path: `${parsed.pathname}${parsed.search}`, method: p.method,
      headers: useTunnel ? { ...headers, Host: parsed.host } : headers,
      ...(useTunnel
        ? { agent: tunnelAgent! }
        : { ...(isHttps && p.ca !== undefined ? { ca: p.ca, rejectUnauthorized: true } : {}), ...(p.forceFreshConnection ? { agent: false } : {}), autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 300 }),
    } as https.RequestOptions
  }

  return new Promise<OutboundHttpStreamHandle>((resolvePromise, rejectPromise) => {
    let settled = false
    let disposed = false
    let receivedResponse = false
    let activeRes: http.IncomingMessage | null = null
    let totalTimer: NodeJS.Timeout | null = null
    let idleTimer: NodeJS.Timeout | null = null
    let req: http.ClientRequest | null = null
    let boundSocket: Duplex | null = null
    const onSocketData = (): void => resetIdle()

    const dispose = (): void => {
      if (disposed) return
      disposed = true
      if (totalTimer !== null) clearTimeout(totalTimer)
      if (idleTimer !== null) clearTimeout(idleTimer)
      totalTimer = idleTimer = null
      p.signal?.removeEventListener('abort', onAbort)
      boundSocket?.off('data', onSocketData); boundSocket = null
      if (activeRes !== null && !activeRes.destroyed) activeRes.destroy()
      if (req !== null && !req.destroyed) req.destroy()
      tunnelAgent?.destroy()
      if (transportSocket !== null && !transportSocket.destroyed) transportSocket.destroy()
      if (rawSocket !== null && !rawSocket.destroyed) rawSocket.destroy()
    }
    const failOrAbortActive = (err: Error): void => {
      if (!settled) { settled = true; dispose(); rejectPromise(err); return }
      if (!disposed && activeRes !== null && !activeRes.destroyed) activeRes.destroy(err)
      dispose()
    }
    const onAbort = (): void => failOrAbortActive(abortErr(p.signal!))
    const makeTimeoutError = (kind: 'total' | 'idle', ms: number): Error =>
      usingHttpForwardProxy && !receivedResponse
        ? new ProxyTransportError(`proxy HTTP request timed out after ${ms}ms`)
        : new OutboundHttpError(kind === 'idle' ? `HTTP response stream idle timed out after ${ms}ms` : `HTTP request timed out after ${ms}ms`, { timedOut: true, timeoutMs: ms })
    const resetIdle = (overrideMs?: number): void => {
      const ms = overrideMs ?? p.idleTimeoutMs
      if (disposed || ms === undefined) return
      if (idleTimer !== null) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => failOrAbortActive(makeTimeoutError('idle', ms)), Math.max(1, ms))
      idleTimer.unref?.()
    }

    if (p.deadline !== undefined) {
      const remaining = Math.max(1, p.deadline - Date.now())
      totalTimer = setTimeout(() => failOrAbortActive(makeTimeoutError('total', p.totalTimeoutMs ?? remaining)), remaining)
      totalTimer.unref?.()
    }
    const firstByteBudget =
      usingHttpForwardProxy && p.connectTimeoutMs !== undefined
        ? p.idleTimeoutMs !== undefined ? Math.min(p.connectTimeoutMs, p.idleTimeoutMs) : p.connectTimeoutMs
        : p.idleTimeoutMs
    if (firstByteBudget !== undefined) resetIdle(firstByteBudget)
    p.signal?.addEventListener('abort', onAbort, { once: true })

    const onTransportError = (err: Error): void => {
      if (p.signal?.aborted) { onAbort(); return }
      if (usingHttpForwardProxy && !receivedResponse && !(err instanceof ProxyTransportError)) {
        failOrAbortActive(new ProxyTransportError(redactUrlCredentials(`proxy HTTP error: ${err.message}`))); return
      }
      failOrAbortActive(redactError(err))
    }
    transportSocket?.on('error', onTransportError)
    if (rawSocket !== null && rawSocket !== transportSocket) rawSocket.on('error', onTransportError)

    try {
      req = requestMod.request(requestOptions, res => {
        if (settled || disposed) { res.destroy(); return }
        receivedResponse = true; activeRes = res
        resetIdle()
        boundSocket = res.socket; boundSocket?.on('data', onSocketData)
        res.once('close', () => dispose())
        settled = true
        resolvePromise({ status: res.statusCode ?? 0, headers: normalizeHttpHeaders(res.headers), finalUrl: parsed.toString(), stream: res, dispose })
      })
      req.on('error', onTransportError)
      if (p.body !== undefined) req.end(p.body)
      else req.end()
    } catch (err) {
      onTransportError(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** 打开统一公网出站 HTTP/HTTPS 响应流（直连/HTTP代理/CONNECT/SOCKS5(h)/受控重定向/AbortSignal）。 */
export async function openOutboundHttpStream(req: OutboundHttpRequest): Promise<OutboundHttpStreamHandle> {
  const redirectMode: OutboundRedirectMode = req.redirect ?? 'follow'
  const maxRedirects = Math.max(0, Math.trunc(req.maxRedirects ?? DEFAULT_MAX_REDIRECTS))
  const totalTimeoutMs = req.timeoutMs !== undefined ? Math.max(1, req.timeoutMs) : undefined
  const idleTimeoutMs =
    req.idleTimeoutMs !== undefined
      ? totalTimeoutMs !== undefined ? Math.max(1, Math.min(req.idleTimeoutMs, totalTimeoutMs)) : Math.max(1, req.idleTimeoutMs)
      : undefined
  const deadline = totalTimeoutMs !== undefined ? Date.now() + totalTimeoutMs : undefined
  let currentMethod: OutboundHttpMethod = req.method ?? 'GET'
  let currentUrl = req.url
  let currentHeaders: Record<string, string> = { ...(req.headers ?? {}) }
  let currentBody = req.body !== undefined ? (Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body, 'utf8')) : undefined

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (req.signal?.aborted) throw abortErr(req.signal)
    const rawProxy = req.resolveProxyForUrl !== undefined ? await req.resolveProxyForUrl(currentUrl) : req.proxyUrl
    const proxyUrl = rawProxy !== undefined && rawProxy.trim() !== '' ? rawProxy.trim() : undefined

    const handle = await openSingleHop({
      method: currentMethod, url: currentUrl, headers: currentHeaders, forceFreshConnection: req.forceFreshConnection === true,
      ...(currentBody !== undefined ? { body: currentBody } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
      ...(deadline !== undefined ? { deadline } : {}),
      ...(totalTimeoutMs !== undefined ? { totalTimeoutMs } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(req.connectTimeoutMs !== undefined ? { connectTimeoutMs: req.connectTimeoutMs } : {}),
      ...(req.ca !== undefined ? { ca: req.ca } : {}),
      ...(req.signal !== undefined ? { signal: req.signal } : {}),
    })

    if (redirectMode === 'error' && handle.status >= 300 && handle.status < 400) {
      handle.dispose()
      throw new OutboundHttpError(`unexpected redirect status ${handle.status}`)
    }
    const location = handle.headers.location
    if (redirectMode !== 'follow' || !REDIRECT_STATUS_CODES.has(handle.status) || !location) return handle

    handle.dispose()
    if (redirects >= maxRedirects) throw new OutboundHttpError(`too many redirects (limit ${maxRedirects})`)
    const prevUrl = new URL(currentUrl)
    const nextUrl = new URL(location, currentUrl)
    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') throw new OutboundHttpError(`Unsupported redirect protocol: ${nextUrl.protocol}`)
    if (prevUrl.protocol === 'https:' && nextUrl.protocol === 'http:') throw new OutboundHttpError('refused HTTPS to HTTP redirect downgrade')
    req.validateRedirectUrl?.(nextUrl, prevUrl, handle.status)
    if (nextUrl.origin !== prevUrl.origin) currentHeaders = stripSensitiveRedirectHeaders(currentHeaders)
    if (handle.status === 303 || ((handle.status === 301 || handle.status === 302) && currentMethod === 'POST')) {
      currentMethod = 'GET'; currentBody = undefined; currentHeaders = stripHeaders(currentHeaders, BODY_HEADERS)
    }
    currentUrl = nextUrl.toString()
  }
  throw new OutboundHttpError('redirect loop exceeded limit')
}

/** 发起公网出站 HTTP/HTTPS 请求并按 full（超限即中止）或 tail（滑动保留尾部）有界读取响应体。 */
export async function sendOutboundHttp(req: OutboundHttpBufferedRequest): Promise<OutboundHttpResponse> {
  const responseMode: OutboundResponseMode = req.responseMode ?? 'full'
  const maxBytes = Math.max(1, Math.trunc(req.maxBytes ?? (responseMode === 'tail' ? DEFAULT_TAIL_MAX_BYTES : DEFAULT_FULL_MAX_BYTES)))
  const handle = await openOutboundHttpStream(req)
  return new Promise<OutboundHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    const chunks: Buffer[] = []
    const state = { totalBytes: 0, truncated: false }
    const finishError = (err: Error): void => {
      if (settled) return
      settled = true; handle.dispose()
      rejectPromise(req.signal?.aborted ? abortErr(req.signal) : redactError(err))
    }
    if (responseMode === 'full') {
      const declared = Number.parseInt(handle.headers['content-length'] ?? '', 10)
      if (Number.isSafeInteger(declared) && declared > maxBytes) {
        finishError(new OutboundHttpError(`HTTP response exceeded ${maxBytes} bytes limit (declared ${declared} bytes)`)); return
      }
    }
    if (handle.stream.errored != null) { finishError(handle.stream.errored); return }
    if (handle.stream.destroyed && !handle.stream.complete) { finishError(new OutboundHttpError('HTTP response stream closed prematurely')); return }
    handle.stream.on('data', rawChunk => {
      if (settled) return
      const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
      if (responseMode === 'tail') { appendTailChunk(chunks, state, buf, maxBytes); return }
      state.totalBytes += buf.byteLength
      if (state.totalBytes > maxBytes) { finishError(new OutboundHttpError(`HTTP response exceeded ${maxBytes} bytes limit`)); return }
      chunks.push(buf)
    })
    handle.stream.on('error', err => finishError(err instanceof Error ? err : new Error(String(err))))
    handle.stream.on('close', () => {
      if (!settled && !handle.stream.complete) finishError(new OutboundHttpError('HTTP response stream closed prematurely'))
    })
    handle.stream.on('end', () => {
      if (settled) return
      settled = true; handle.dispose()
      resolvePromise({ status: handle.status, headers: handle.headers, finalUrl: handle.finalUrl, body: Buffer.concat(chunks), ...(state.truncated ? { truncated: true } : {}) })
    })
  })
}
