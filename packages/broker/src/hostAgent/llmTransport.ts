import { Readable } from 'node:stream'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { redact, sanitizeMessage } from '../agentConfig/modelTest.js'
import {
  openOutboundHttpStream,
  type OutboundHttpStreamHandle,
} from '../shared/outboundHttp.js'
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
  rawHeaders: Headers | Readonly<Record<string, string | string[] | undefined>> | undefined,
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
    for (const [key, value] of Object.entries(
      rawHeaders as Readonly<Record<string, string | string[] | undefined>>,
    )) {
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

function readLimitedResponseText(res: Readable, maxBytes: number): Promise<string> {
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

function wrapStreamHandle(
  handle: OutboundHttpStreamHandle,
  secrets: readonly string[],
): HostLlmHttpResponse {
  const ok = handle.status >= 200 && handle.status < 300
  const diagnosticHeaders = extractDiagnosticHeaders(handle.headers, secrets)

  if (!ok) {
    return {
      ok: false,
      status: handle.status,
      body: null,
      ...(diagnosticHeaders !== undefined ? { diagnosticHeaders } : {}),
      text: async () => {
        try {
          return await readLimitedResponseText(handle.stream, MAX_ERROR_BODY_BYTES)
        } finally {
          handle.dispose()
        }
      },
      dispose: handle.dispose,
    }
  }

  const webBody = Readable.toWeb(handle.stream) as ReadableStream<Uint8Array>
  return {
    ok: true,
    status: handle.status,
    body: webBody,
    ...(diagnosticHeaders !== undefined ? { diagnosticHeaders } : {}),
    text: async () => '',
    dispose: handle.dispose,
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
 * 委托 `openOutboundHttpStream` 发起流式 POST（遵循 Provider 代理策略、拒绝 3xx 重定向），
 * 并在 AbortSignal 触发或流结束时释放全部底层隧道 socket。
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
  const handle = await openOutboundHttpStream({
    method: 'POST',
    url: route.endpointUrl,
    headers,
    body,
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    connectTimeoutMs: Math.max(1000, Math.min(timeoutMs, 30_000)),
    redirect: 'error',
    forceFreshConnection: forceFreshConnection === true,
    signal,
  })
  return wrapStreamHandle(handle, secrets)
}
