import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { connect as tlsConnect } from 'node:tls'

import {
  MANAGED_ENGINES,
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  type AgentConfigModelTestCheck,
  type AgentConfigModelTestResponse,
  type ChatErrorKind,
  type EffectiveAgentConfig,
  type EngineAuthConfig,
  type ManagedEngine,
  type ModelEntry,
  type ModelProtocol,
  type ProviderConfig,
} from '@starhive/protocol'

import { connectViaProxy, isSocks5ProxyUrl } from '../shared/httpProxy.js'
import { resolveProviderProxyTarget } from '../shared/providerProxy.js'
import { extractUrlSecrets, redactUrlCredentials } from '../shared/redact.js'

const ERROR_MAX_CHARS = 4000
const MAX_MODEL_TEST_BODY_BYTES = 64 * 1024

const PROTOCOL_LABELS: Record<ModelProtocol, string> = {
  'anthropic-messages': 'Anthropic Messages',
  'openai-responses': 'OpenAI Responses (Codex)',
  'openai-chat': 'OpenAI Chat',
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function sanitizeMessage(message: string): string {
  const collapsed = message.replace(/[\r\n]+/g, ' ').trim()
  return collapsed.length > ERROR_MAX_CHARS ? `${collapsed.slice(0, ERROR_MAX_CHARS - 1)}…` : collapsed
}

/** 把内存里的密钥值从错误文本中彻底抹掉（防万一）。 */
export function redact(message: string, secrets: Iterable<string>): string {
  let result = message
  for (const secret of secrets) {
    if (secret.length === 0) continue
    result = result.split(secret).join('[redacted]')
  }
  return result
}

/** 有界读取 HTTP 响应体，超过上限立即截断并关闭流，防止异常大响应导致 OOM。 */
function readBoundedIncomingBody(
  response: IncomingMessage,
  onDone: (result: { status: number; body: string }) => void,
  onError: (error: Error) => void,
): void {
  const chunks: Buffer[] = []
  let totalBytes = 0
  let finished = false
  const complete = (): void => {
    if (finished) return
    finished = true
    onDone({
      status: response.statusCode ?? 0,
      body: Buffer.concat(chunks).toString('utf8'),
    })
  }
  response.on('data', (chunk: Buffer) => {
    if (finished) return
    const remaining = MAX_MODEL_TEST_BODY_BYTES - totalBytes
    if (remaining <= 0) return
    if (chunk.byteLength >= remaining) {
      chunks.push(chunk.subarray(0, remaining))
      totalBytes = MAX_MODEL_TEST_BODY_BYTES
      complete()
      response.destroy()
      return
    }
    chunks.push(chunk)
    totalBytes += chunk.byteLength
  })
  response.on('end', complete)
  response.on('error', error => {
    if (!finished) onError(error)
  })
  response.on('close', () => {
    if (!finished && !response.complete) {
      onError(new Error('model test response closed prematurely'))
    }
  })
}

async function postWithFetch(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers,
    body,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await response.text()
  return { status: response.status, body: text.slice(0, MAX_MODEL_TEST_BODY_BYTES) }
}

function buildProxyAuthHeader(proxy: URL): string | undefined {
  if (proxy.username === '' && proxy.password === '') return undefined
  const raw = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
  return `Basic ${Buffer.from(raw).toString('base64')}`
}

/** 支持直连、HTTP(S) 代理、HTTPS CONNECT 与 SOCKS5(h) 隧道的有界 JSON POST；模型连通测试用。 */
async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  proxyUrl?: string,
): Promise<{ status: number; body: string }> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new Error(`invalid model service URL: ${url}`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`unsupported model service protocol: ${parsed.protocol}`)
  }

  const contentLength = Buffer.byteLength(body)
  const isHttps = parsed.protocol === 'https:'
  const targetPort = parsed.port !== '' ? Number(parsed.port) : isHttps ? 443 : 80

  if (proxyUrl !== undefined && (isHttps || isSocks5ProxyUrl(proxyUrl))) {
    const rawSocket = await connectViaProxy(proxyUrl, parsed.hostname, targetPort, timeoutMs)
    const tlsSocket = isHttps
      ? tlsConnect({ socket: rawSocket, servername: parsed.hostname })
      : null
    const requestFn = isHttps ? httpsRequest : httpRequest
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      const cleanup = (): void => {
        tlsSocket?.destroy()
        rawSocket.destroy()
      }
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        cleanup()
        rejectPromise(error)
      }
      if (tlsSocket !== null) tlsSocket.on('error', fail)
      else rawSocket.on('error', fail)
      const req = requestFn(
        {
          hostname: parsed.hostname,
          port: targetPort,
          path: `${parsed.pathname}${parsed.search}`,
          method: 'POST',
          headers: { ...headers, Host: parsed.host, 'content-length': contentLength },
          createConnection: () => (tlsSocket ?? rawSocket) as never,
        },
        response => {
          readBoundedIncomingBody(
            response,
            result => {
              if (settled) return
              settled = true
              cleanup()
              resolvePromise(result)
            },
            fail,
          )
        },
      )
      req.on('error', fail)
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error(`model test timed out after ${timeoutMs}ms`))
        })
      }
      req.end(body)
    })
  }

  if (proxyUrl !== undefined && !isHttps) {
    const proxy = new URL(proxyUrl)
    const proxyIsHttps = proxy.protocol === 'https:'
    const proxyPort = proxy.port !== '' ? Number(proxy.port) : proxyIsHttps ? 443 : 80
    const proxyAuth = buildProxyAuthHeader(proxy)
    const requestFn = proxyIsHttps ? httpsRequest : httpRequest
    return new Promise((resolvePromise, rejectPromise) => {
      let settled = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        rejectPromise(error)
      }
      const req = requestFn(
        {
          hostname: proxy.hostname,
          port: proxyPort,
          path: url,
          method: 'POST',
          headers: {
            ...headers,
            Host: parsed.host,
            'content-length': contentLength,
            ...(proxyAuth !== undefined ? { 'Proxy-Authorization': proxyAuth } : {}),
          },
        },
        response => {
          readBoundedIncomingBody(
            response,
            result => {
              if (settled) return
              settled = true
              resolvePromise(result)
            },
            fail,
          )
        },
      )
      req.on('error', fail)
      if (timeoutMs > 0) {
        req.setTimeout(timeoutMs, () => {
          req.destroy(new Error(`model test timed out after ${timeoutMs}ms`))
        })
      }
      req.end(body)
    })
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const requestFn = isHttps ? httpsRequest : httpRequest
    let settled = false
    const fail = (error: Error): void => {
      if (settled) return
      settled = true
      rejectPromise(error)
    }
    const request = requestFn(
      parsed,
      {
        method: 'POST',
        headers: { ...headers, 'content-length': contentLength },
      },
      response => {
        readBoundedIncomingBody(
          response,
          result => {
            if (settled) return
            settled = true
            resolvePromise(result)
          },
          fail,
        )
      },
    )
    request.on('error', error => fail(error))
    if (timeoutMs > 0) {
      request.setTimeout(timeoutMs, () => {
        request.destroy(new Error(`model test timed out after ${timeoutMs}ms`))
      })
    }
    request.end(body)
  })
}

function allProviderCatalogEntries(provider: ProviderConfig): ModelEntry[] {
  return [
    ...(provider.models?.claude ?? []),
    ...(provider.models?.codex ?? []),
    ...(provider.models?.opencode ?? []),
  ]
}

function pickModelForProtocol(
  protocol: ModelProtocol,
  provider: ProviderConfig,
  authMap: Record<ManagedEngine, EngineAuthConfig>,
  config: EffectiveAgentConfig,
): string | undefined {
  const authDefaultOf = (engine: ManagedEngine): string | undefined => {
    const entry = authMap[engine]
    return entry.mode === 'provider' && entry.providerId === provider.id
      ? entry.defaultModel
      : undefined
  }
  const catalogEntries = allProviderCatalogEntries(provider)
  const nativeForProtocol = catalogEntries.find(entry => entry.protocols?.includes(protocol))?.id

  if (protocol === 'anthropic-messages') {
    return (
      authDefaultOf('claude') ??
      authDefaultOf('opencode') ??
      nativeForProtocol ??
      provider.models?.claude?.[0]?.id ??
      provider.models?.opencode?.[0]?.id ??
      config.model?.defaultModels.claude ??
      config.model?.defaultModels.opencode ??
      authDefaultOf('codex') ??
      provider.models?.codex?.[0]?.id ??
      config.model?.defaultModels.codex
    )
  }

  if (protocol === 'openai-responses') {
    return (
      authDefaultOf('codex') ??
      nativeForProtocol ??
      provider.models?.codex?.[0]?.id ??
      config.model?.defaultModels.codex ??
      authDefaultOf('claude') ??
      authDefaultOf('opencode')
    )
  }

  return (
    nativeForProtocol ??
    authDefaultOf('claude') ??
    authDefaultOf('codex') ??
    authDefaultOf('opencode') ??
    provider.models?.claude?.[0]?.id ??
    provider.models?.codex?.[0]?.id ??
    provider.models?.opencode?.[0]?.id ??
    config.model?.defaultModels.claude ??
    config.model?.defaultModels.codex ??
    config.model?.defaultModels.opencode
  )
}

function protocolsToTest(
  provider: ProviderConfig,
  authMap: Record<ManagedEngine, EngineAuthConfig>,
  requestedProtocol?: ModelProtocol,
): ModelProtocol[] {
  if (requestedProtocol !== undefined) return [requestedProtocol]
  if (provider.protocols !== undefined && provider.protocols.length > 0) {
    return [...provider.protocols]
  }
  const protocols: ModelProtocol[] = ['anthropic-messages']
  const codexAuth = authMap.codex
  if (
    codexAuth.mode === 'provider' &&
    codexAuth.providerId === provider.id &&
    (codexAuth.defaultModel !== undefined || (provider.models?.codex?.length ?? 0) > 0)
  ) {
    protocols.push('openai-responses')
  }
  return protocols
}

function buildProtocolEndpointUrl(rawBase: string, protocol: ModelProtocol): string {
  const url = new URL(rawBase.trim())
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`unsupported model service protocol: ${url.protocol}`)
  }
  url.hash = ''
  const basePath = url.pathname.replace(/\/+$/, '')
  if (protocol === 'anthropic-messages') {
    if (!basePath.endsWith('/v1/messages')) {
      url.pathname = basePath.endsWith('/v1') ? `${basePath}/messages` : `${basePath}/v1/messages`
    } else {
      url.pathname = basePath
    }
    return url.toString()
  }
  if (protocol === 'openai-responses') {
    if (!basePath.endsWith('/v1/responses')) {
      url.pathname = basePath.endsWith('/v1') ? `${basePath}/responses` : `${basePath}/v1/responses`
    } else {
      url.pathname = basePath
    }
    return url.toString()
  }
  if (!basePath.endsWith('/v1/chat/completions')) {
    url.pathname = basePath.endsWith('/v1')
      ? `${basePath}/chat/completions`
      : `${basePath}/v1/chat/completions`
  } else {
    url.pathname = basePath
  }
  return url.toString()
}

function buildProtocolProbe(
  protocol: ModelProtocol,
  provider: ProviderConfig,
  model: string,
  key: string,
): { url: string; headers: Record<string, string>; body: string } {
  const rawBase =
    protocol === 'anthropic-messages'
      ? (provider.anthropicBaseUrl ?? provider.baseUrl)
      : (provider.openaiBaseUrl ?? provider.baseUrl)
  const url = buildProtocolEndpointUrl(rawBase, protocol)

  if (protocol === 'anthropic-messages') {
    return {
      url,
      headers: {
        'content-type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model,
        max_tokens: 1,
        messages: [{ role: 'user', content: 'ping' }],
      }),
    }
  }

  if (protocol === 'openai-responses') {
    return {
      url,
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        input: 'ping',
        max_output_tokens: 16,
      }),
    }
  }

  return {
    url,
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${key}`,
    },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: 'user', content: 'ping' }],
    }),
  }
}

function classifyHttpStatus(status: number): ChatErrorKind {
  if (status === 401 || status === 403) return 'auth'
  if (status === 429 || status >= 500) return 'network'
  return 'engine'
}

export interface RunModelTestInput {
  config: EffectiveAgentConfig | null
  secrets: ReadonlyMap<string, string>
  providerId?: string
  protocol?: ModelProtocol
  env?: Readonly<Record<string, string | undefined>>
  now: () => number
  timeoutMs: number
  fetchImpl?: typeof fetch
}

/** 向目标模型服务发起分协议 1-token ping 探测（遵循 Provider 代理策略），验证配置、网络与密钥可用性。 */
export async function runModelConnectivityTest(
  input: RunModelTestInput,
): Promise<AgentConfigModelTestResponse> {
  const { config, secrets, providerId, protocol, env, now, timeoutMs, fetchImpl } = input
  if (config === null) {
    return { ok: false, kind: 'internal', message: '未配置模型服务' }
  }
  const resolveInput = {
    model: config.model ?? {
      name: '未配置',
      baseUrl: 'https://unused.invalid',
      keySecret: { secretId: 'unused' },
      defaultModels: {},
    },
    ...(config.providers !== undefined ? { providers: config.providers } : {}),
    ...(config.engineAuth !== undefined ? { engineAuth: config.engineAuth } : {}),
  }
  const providers = effectiveProvidersOf(resolveInput)
  const targetProvider =
    providerId !== undefined ? providers.find(item => item.id === providerId) : providers[0]
  if (targetProvider === undefined) {
    return {
      ok: false,
      kind: 'internal',
      message: providerId !== undefined ? `Provider ${providerId} 未配置` : '未配置模型服务',
    }
  }
  const key = secrets.get(targetProvider.keySecret.secretId)
  if (key === undefined) {
    return { ok: false, kind: 'auth', message: '缺少模型服务密钥' }
  }

  const authMap = effectiveEngineAuthOf(resolveInput)
  const baseSecretValues = [key, ...extractUrlSecrets(targetProvider.proxyUrl)]
  const targetProtocols = protocolsToTest(targetProvider, authMap, protocol)
  const plan: Array<{ protocol: ModelProtocol; model: string }> = []
  for (const proto of targetProtocols) {
    const model = pickModelForProtocol(proto, targetProvider, authMap, config)
    if (model !== undefined) plan.push({ protocol: proto, model })
  }

  if (plan.length === 0) {
    const fallbackModel =
      MANAGED_ENGINES.map(engine => authMap[engine]).find(
        item =>
          item.mode === 'provider' &&
          item.providerId === targetProvider.id &&
          item.defaultModel !== undefined,
      )?.defaultModel ??
      config.model?.defaultModels.claude ??
      config.model?.defaultModels.codex ??
      config.model?.defaultModels.opencode
    if (fallbackModel === undefined) {
      return { ok: false, kind: 'internal', message: '未配置默认模型' }
    }
    plan.push({ protocol: targetProtocols[0] ?? 'anthropic-messages', model: fallbackModel })
  }

  const runSingle = async (item: {
    protocol: ModelProtocol
    model: string
  }): Promise<AgentConfigModelTestCheck> => {
    const sanitizeAndRedact = (raw: string, extraSecrets: readonly string[] = []): string =>
      redactUrlCredentials(redact(sanitizeMessage(raw), [...baseSecretValues, ...extraSecrets]))
    let probe: { url: string; headers: Record<string, string>; body: string }
    try {
      probe = buildProtocolProbe(item.protocol, targetProvider, item.model, key)
    } catch (error) {
      return {
        protocol: item.protocol,
        model: item.model,
        ok: false,
        kind: 'internal',
        message: sanitizeAndRedact(describeError(error)),
      }
    }
    const proxyResolution = resolveProviderProxyTarget({
      targetUrl: probe.url,
      ...(targetProvider.proxyMode !== undefined ? { proxyMode: targetProvider.proxyMode } : {}),
      ...(targetProvider.proxyUrl !== undefined ? { proxyUrl: targetProvider.proxyUrl } : {}),
      ...(env !== undefined ? { env } : {}),
    })
    const proxySecrets = extractUrlSecrets(proxyResolution.proxyUrl)
    if (proxyResolution.error !== undefined) {
      return {
        protocol: item.protocol,
        model: item.model,
        ok: false,
        kind: 'network',
        message: sanitizeAndRedact(proxyResolution.error, proxySecrets),
      }
    }
    const started = now()
    try {
      const response =
        fetchImpl !== undefined
          ? await postWithFetch(fetchImpl, probe.url, probe.headers, probe.body, timeoutMs)
          : await postJson(
              probe.url,
              probe.headers,
              probe.body,
              timeoutMs,
              proxyResolution.bypassProxy ? undefined : proxyResolution.proxyUrl,
            )
      const latencyMs = Math.max(0, now() - started)
      if (response.status >= 200 && response.status < 300) {
        return {
          protocol: item.protocol,
          model: item.model,
          ok: true,
          status: response.status,
          latencyMs,
        }
      }
      return {
        protocol: item.protocol,
        model: item.model,
        ok: false,
        status: response.status,
        latencyMs,
        kind: classifyHttpStatus(response.status),
        message: sanitizeAndRedact(
          `HTTP ${response.status}: ${response.body.slice(0, 400)}`,
          proxySecrets,
        ),
      }
    } catch (error) {
      const latencyMs = Math.max(0, now() - started)
      return {
        protocol: item.protocol,
        model: item.model,
        ok: false,
        latencyMs,
        kind: 'network',
        message: sanitizeAndRedact(describeError(error), proxySecrets),
      }
    }
  }

  const startedAll = now()
  const checks = await Promise.all(plan.map(item => runSingle(item)))
  const totalLatencyMs = Math.max(
    0,
    checks.reduce((max, item) => Math.max(max, item.latencyMs ?? 0), now() - startedAll),
  )

  const failed = checks.filter(item => !item.ok)
  if (failed.length === 0) {
    return { ok: true, latencyMs: totalLatencyMs, checks }
  }

  const primaryKind: ChatErrorKind =
    failed.find(item => item.kind === 'auth')?.kind ??
    failed.find(item => item.kind === 'network')?.kind ??
    failed[0]?.kind ??
    'engine'

  const summary =
    checks.length === 1
      ? (failed[0]?.message ?? '连接失败')
      : failed
          .map(
            item =>
              `${PROTOCOL_LABELS[item.protocol]} (${item.model}): ${item.message ?? '连接失败'}`,
          )
          .join('；')

  return {
    ok: false,
    kind: primaryKind,
    message: sanitizeMessage(summary),
    latencyMs: totalLatencyMs,
    checks,
  }
}
