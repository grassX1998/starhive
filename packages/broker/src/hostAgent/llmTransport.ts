import { request as httpRequest, type ClientRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { Readable } from 'node:stream'
import { connect as tlsConnect, type TLSSocket } from 'node:tls'
import type { Duplex } from 'node:stream'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { redact, sanitizeMessage } from '../agentConfig/modelTest.js'
import { connectViaProxy, isSocks5ProxyUrl } from '../shared/httpProxy.js'
import { resolveProviderProxyTarget } from '../shared/providerProxy.js'
import { extractUrlSecrets, redactUrlCredentials } from '../shared/redact.js'
import type { StreamAbortGuard } from './sseStream.js'
import type { LlmStreamRequest } from './types.js'

const MAX_ERROR_BODY_BYTES = 64 * 1024
const MAX_DIAGNOSTIC_HEADER_VALUE_CHARS = 128

const DIAGNOSTIC_HEADER_EXACT = new Set([
  'x-request-id',
  'request-id',
  'anthropic-request-id',
  'cf-ray',
  'via',
])

const DIAGNOSTIC_HEADER_PREFIXES: readonly string[] = [
  'x-upstream-',
  'x-provider-',
  'x-channel-',
  'x-gateway-',
]

/** 纵深防御：即使命中白名单前缀，只要头名包含敏感词片段也一律剔除。 */
const SENSITIVE_HEADER_NAME_PATTERN =
  /(?:auth|api[-_]?key|secret|token|cookie|credential|password|passwd|session)/i

export interface HostLlmHttpResponse {
  ok: boolean
  status: number
  body: ReadableStream<Uint8Array> | null
  diagnosticHeaders?: Readonly<Record<string, string>>
  text: () => Promise<string>
  dispose: () => void
}

export function redactHostLlmMessage(message: string, secrets: readonly string[]): string {
  return redactUrlCredentials(redact(sanitizeMessage(message), secrets))
}

function isAllowedDiagnosticHeader(name: string): boolean {
  if (SENSITIVE_HEADER_NAME_PATTERN.test(name)) return false
  if (DIAGNOSTIC_HEADER_EXACT.has(name)) return true
  return DIAGNOSTIC_HEADER_PREFIXES.some(prefix => name.startsWith(prefix))
}

function sanitizeDiagnosticHeaderValue(raw: string, secrets: readonly string[]): string | undefined {
  const cleaned = redactHostLlmMessage(raw, secrets)
  if (cleaned.length === 0) return undefined
  return cleaned.length > MAX_DIAGNOSTIC_HEADER_VALUE_CHARS
    ? cleaned.slice(0, MAX_DIAGNOSTIC_HEADER_VALUE_CHARS)
    : cleaned
}

/** 仅按严格白名单提取并脱敏非敏感上游诊断响应头，单值截断 <= 128 字符。 */
export function extractDiagnosticHeaders(
  rawHeaders: Headers | IncomingMessage['headers'] | undefined,
  secrets: readonly string[],
): Readonly<Record<string, string>> | undefined {
  if (rawHeaders === undefined) return undefined
  const out: Record<string, string> = {}
  const recordEntry = (rawKey: string, rawVal: string | string[] | undefined): void => {
    const key = rawKey.trim().toLowerCase()
    if (!isAllowedDiagnosticHeader(key)) return
    const joined = Array.isArray(rawVal) ? rawVal.join(', ') : (rawVal ?? '')
    const safe = sanitizeDiagnosticHeaderValue(joined, secrets)
    if (safe !== undefined) out[key] = safe
  }
  if (typeof (rawHeaders as Headers).forEach === 'function') {
    ;(rawHeaders as Headers).forEach((value, key) => recordEntry(key, value))
  } else {
    for (const [key, value] of Object.entries(rawHeaders as IncomingMessage['headers'])) {
      recordEntry(key, value)
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export async function openHostLlmStreamResponse(
  route: ResolvedHostLlmRoute,
  headers: Record<string, string>,
  body: string,
  req: LlmStreamRequest,
  fetchImpl: typeof fetch | undefined,
  guard: StreamAbortGuard,
  timeoutMs: number,
  secrets: readonly string[] = [],
): Promise<HostLlmHttpResponse> {
  const clientRequestId = req.clientRequestId?.trim()
  const requestHeaders: Record<string, string> = {
    ...headers,
    ...(clientRequestId !== undefined && clientRequestId.length > 0
      ? { 'x-client-request-id': clientRequestId }
      : {}),
  }
  if (fetchImpl !== undefined) {
    const res = await guard.race(
      fetchImpl(route.endpointUrl, {
        method: 'POST',
        headers: requestHeaders,
        body,
        redirect: 'error',
        signal: guard.signal,
      }),
    )
    const diagnosticHeaders = extractDiagnosticHeaders(res.headers, secrets)
    return {
      ok: res.ok,
      status: res.status,
      body: res.body,
      ...(diagnosticHeaders !== undefined ? { diagnosticHeaders } : {}),
      text: () => res.text(),
      dispose: () => undefined,
    }
  }
  return guard.race(
    postHostLlmStream({
      route,
      headers: requestHeaders,
      body,
      signal: guard.signal,
      timeoutMs,
      secrets,
      ...(req.forceFreshConnection === true ? { forceFreshConnection: true } : {}),
      ...(req.proxyEnv !== undefined ? { proxyEnv: req.proxyEnv } : {}),
    }),
  )
}

function buildProxyAuthHeader(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined
  const raw = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return `Basic ${Buffer.from(raw).toString('base64')}`
}

function readLimitedResponseText(res: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let total = 0
    let done = false
    const finish = (): void => {
      if (done) return
      done = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    }
    res.on('data', (chunk: Buffer) => {
      if (done) return
      const remain = maxBytes - total
      if (remain <= 0) return
      if (chunk.byteLength >= remain) {
        chunks.push(chunk.subarray(0, remain))
        total = maxBytes
        finish()
        res.destroy()
        return
      }
      chunks.push(chunk)
      total += chunk.byteLength
    })
    res.on('end', finish)
    res.on('error', finish)
    res.on('close', finish)
  })
}

function wrapIncomingResponse(
  res: IncomingMessage,
  signal: AbortSignal,
  cleanupSockets: () => void,
  secrets: readonly string[],
): HostLlmHttpResponse {
  const status = res.statusCode ?? 0
  const ok = status >= 200 && status < 300
  const diagnosticHeaders = extractDiagnosticHeaders(res.headers, secrets)
  let disposed = false
  const onAbort = (): void => {
    dispose()
  }
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    signal.removeEventListener('abort', onAbort)
    if (!res.destroyed) res.destroy()
    cleanupSockets()
  }
  signal.addEventListener('abort', onAbort, { once: true })
  res.once('close', () => {
    signal.removeEventListener('abort', onAbort)
    cleanupSockets()
  })

  if (!ok) {
    return {
      ok: false,
      status,
      body: null,
      ...(diagnosticHeaders !== undefined ? { diagnosticHeaders } : {}),
      text: async () => {
        try {
          return await readLimitedResponseText(res, MAX_ERROR_BODY_BYTES)
        } finally {
          dispose()
        }
      },
      dispose,
    }
  }

  const webBody = Readable.toWeb(res) as ReadableStream<Uint8Array>
  return {
    ok: true,
    status,
    body: webBody,
    ...(diagnosticHeaders !== undefined ? { diagnosticHeaders } : {}),
    text: async () => '',
    dispose,
  }
}

export function resolveHostLlmSecrets(
  route: ResolvedHostLlmRoute,
  proxyEnv?: Readonly<Record<string, string | undefined>>,
): string[] {
  const secrets: string[] = [route.apiKey, ...extractUrlSecrets(route.proxyUrl)]
  const resolved = resolveProviderProxyTarget({
    targetUrl: route.endpointUrl,
    ...(route.proxyMode !== undefined ? { proxyMode: route.proxyMode } : {}),
    ...(route.proxyUrl !== undefined ? { proxyUrl: route.proxyUrl } : {}),
    env: proxyEnv ?? process.env,
  })
  if (!resolved.bypassProxy && resolved.proxyUrl !== undefined) {
    secrets.push(...extractUrlSecrets(resolved.proxyUrl))
  }
  return secrets
}

/**
 * 遵循统一 Provider 代理策略（direct / auto / proxy + HTTP CONNECT / SOCKS5(h)）的流式 POST 传输层。
 * 拒绝 3xx 重定向，并在 AbortSignal 触发或流结束时释放全部底层隧道 socket。
 */
async function postHostLlmStream(input: {
  route: ResolvedHostLlmRoute
  headers: Record<string, string>
  body: string
  signal: AbortSignal
  timeoutMs: number
  secrets: readonly string[]
  forceFreshConnection?: boolean
  proxyEnv?: Readonly<Record<string, string | undefined>>
}): Promise<HostLlmHttpResponse> {
  const { route, headers, body, signal, timeoutMs, secrets, forceFreshConnection, proxyEnv } = input
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('request aborted')
  }
  const parsed = new URL(route.endpointUrl)
  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80
  const proxyResolution = resolveProviderProxyTarget({
    targetUrl: route.endpointUrl,
    ...(route.proxyMode !== undefined ? { proxyMode: route.proxyMode } : {}),
    ...(route.proxyUrl !== undefined ? { proxyUrl: route.proxyUrl } : {}),
    env: proxyEnv ?? process.env,
  })
  if (proxyResolution.error !== undefined) {
    throw new Error(proxyResolution.error)
  }

  const proxyUrl = proxyResolution.bypassProxy ? undefined : proxyResolution.proxyUrl
  const contentLength = Buffer.byteLength(body)
  const wireHeaders: Record<string, string | number> = {
    ...headers,
    'content-length': contentLength,
    ...(forceFreshConnection === true ? { connection: 'close' } : {}),
  }

  let rawSocket: Duplex | null = null
  let tlsSocket: TLSSocket | null = null
  const cleanupSockets = (): void => {
    if (tlsSocket !== null && !tlsSocket.destroyed) tlsSocket.destroy()
    if (rawSocket !== null && !rawSocket.destroyed) rawSocket.destroy()
  }

  if (proxyUrl !== undefined && (isHttps || isSocks5ProxyUrl(proxyUrl))) {
    const connectTimeoutMs = Math.max(1000, Math.min(timeoutMs, 30_000))
    rawSocket = await connectViaProxy(proxyUrl, parsed.hostname, targetPort, connectTimeoutMs)
    if (signal.aborted) {
      cleanupSockets()
      throw signal.reason instanceof Error ? signal.reason : new Error('request aborted')
    }
    if (isHttps) {
      tlsSocket = tlsConnect({ socket: rawSocket, servername: parsed.hostname })
    }
  }

  return new Promise<HostLlmHttpResponse>((resolvePromise, rejectPromise) => {
    let settled = false
    let req: ClientRequest
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onAbortBeforeResponse)
      cleanupSockets()
      rejectPromise(error)
    }
    const onAbortBeforeResponse = (): void => {
      const abortErr =
        signal.reason instanceof Error
          ? signal.reason
          : Object.assign(new Error('request aborted'), { name: 'AbortError' })
      req?.destroy(abortErr)
      fail(abortErr)
    }
    signal.addEventListener('abort', onAbortBeforeResponse, { once: true })

    if (tlsSocket !== null) {
      tlsSocket.on('error', fail)
    } else if (rawSocket !== null) {
      rawSocket.on('error', fail)
    }

    const onResponse = (res: IncomingMessage): void => {
      if (settled) {
        res.destroy()
        return
      }
      signal.removeEventListener('abort', onAbortBeforeResponse)
      const status = res.statusCode ?? 0
      if (status >= 300 && status < 400) {
        settled = true
        res.destroy()
        cleanupSockets()
        rejectPromise(new Error(`unexpected redirect status ${status}`))
        return
      }
      settled = true
      resolvePromise(wrapIncomingResponse(res, signal, cleanupSockets, secrets))
    }

    if (rawSocket !== null) {
      const requestFn = isHttps ? httpsRequest : httpRequest
      req = requestFn(
        {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers: { ...wireHeaders, Host: parsed.host },
          createConnection: () => (tlsSocket ?? rawSocket) as never,
        },
        onResponse,
      )
    } else if (proxyUrl !== undefined && !isHttps) {
      const proxy = new URL(proxyUrl)
      const proxyIsHttps = proxy.protocol === 'https:'
      const proxyPort = proxy.port !== '' ? Number(proxy.port) : proxyIsHttps ? 443 : 80
      const proxyAuth = buildProxyAuthHeader(proxy)
      const requestFn = proxyIsHttps ? httpsRequest : httpRequest
      req = requestFn(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          path: route.endpointUrl,
          method: 'POST',
          ...(forceFreshConnection === true ? { agent: false } : {}),
          headers: {
            ...wireHeaders,
            Host: parsed.host,
            ...(proxyAuth !== undefined ? { 'Proxy-Authorization': proxyAuth } : {}),
          },
        },
        onResponse,
      )
    } else {
      const requestFn = isHttps ? httpsRequest : httpRequest
      req = requestFn(
        parsed,
        {
          method: 'POST',
          ...(forceFreshConnection === true ? { agent: false } : {}),
          headers: wireHeaders,
        },
        onResponse,
      )
    }

    req.on('error', fail)
    req.end(body)
  })
}
