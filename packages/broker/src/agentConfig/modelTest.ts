import {
  type AgentConfigModelTestCheck,
  type AgentConfigModelTestResponse,
  type ChatErrorKind,
  type EffectiveAgentConfig,
  type ModelProtocol,
  type ProviderConfig,
} from '@starhive/protocol'

import { sendOutboundHttp } from '../shared/outboundHttp.js'
import { resolveProviderProxyTarget } from '../shared/providerProxy.js'
import { extractUrlSecrets, redactUrlCredentials } from '../shared/redact.js'
import {
  buildToolContractProbe,
  evaluateToolContractProbeResponse,
  isToolContractProbeProtocol,
} from './toolContractProbe.js'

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

/** 委托统一出站传输原语发起有界 JSON POST；模型连通测试用。 */
async function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
  proxyUrl?: string,
): Promise<{ status: number; body: string }> {
  const res = await sendOutboundHttp({
    method: 'POST',
    url,
    headers,
    body,
    ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    ...(timeoutMs > 0 ? { timeoutMs } : {}),
    redirect: 'manual',
    responseMode: 'tail',
    maxBytes: MAX_MODEL_TEST_BODY_BYTES,
  })
  return { status: res.status, body: res.body.toString('utf8') }
}

function pickModelForProtocol(
  protocol: ModelProtocol,
  provider: ProviderConfig,
  config: EffectiveAgentConfig,
): string | undefined {
  const defaultModelOf = (engine: 'codex' | 'dsh'): string | undefined => {
    const entry = config.engines[engine]
    return entry.authMode === 'provider' && entry.providerId === provider.id
      ? entry.defaultModel
      : undefined
  }
  const firstCatalogModel = provider.models?.[0]?.id

  if (protocol === 'openai-responses') {
    return (
      defaultModelOf('codex') ??
      firstCatalogModel ??
      defaultModelOf('dsh')
    )
  }

  return (
    defaultModelOf('dsh') ??
    firstCatalogModel ??
    defaultModelOf('codex')
  )
}

function protocolsToTest(
  provider: ProviderConfig,
  config: EffectiveAgentConfig,
  requestedProtocol?: ModelProtocol,
): ModelProtocol[] {
  if (requestedProtocol !== undefined) return [requestedProtocol]
  if (provider.protocols !== undefined && provider.protocols.length > 0) {
    return [...provider.protocols]
  }
  const protocols: ModelProtocol[] = ['anthropic-messages']
  const codex = config.engines.codex
  if (
    codex.authMode === 'provider' &&
    codex.providerId === provider.id &&
    (codex.defaultModel !== undefined || (provider.models?.length ?? 0) > 0)
  ) {
    protocols.push('openai-responses')
  }
  const dsh = config.engines.dsh
  if (
    dsh.authMode === 'provider' &&
    dsh.providerId === provider.id &&
    (dsh.defaultModel !== undefined || (provider.models?.length ?? 0) > 0)
  ) {
    protocols.push('openai-chat')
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
  const url = buildProtocolEndpointUrl(provider.baseUrl, protocol)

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
  /** 为 true 时在 anthropic-messages / openai-chat 连通测试通过后追加 1-Tool 确定性工具契约探针。 */
  probeToolContract?: boolean
  env?: Readonly<Record<string, string | undefined>>
  now: () => number
  timeoutMs: number
  fetchImpl?: typeof fetch
}

/** 向目标模型服务发起分协议 1-token ping 探测（遵循 Provider 代理策略），可选附带 1-Tool 确定性契约探针。 */
export async function runModelConnectivityTest(
  input: RunModelTestInput,
): Promise<AgentConfigModelTestResponse> {
  const { config, secrets, providerId, protocol, probeToolContract, env, now, timeoutMs, fetchImpl } =
    input
  if (config === null) {
    return { ok: false, kind: 'internal', message: '未配置模型服务' }
  }
  const providers = config.providers ?? []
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

  const baseSecretValues = [key, ...extractUrlSecrets(targetProvider.proxyUrl)]
  const targetProtocols = protocolsToTest(targetProvider, config, protocol)
  const plan: Array<{ protocol: ModelProtocol; model: string }> = []
  for (const proto of targetProtocols) {
    const model = pickModelForProtocol(proto, targetProvider, config)
    if (model !== undefined) plan.push({ protocol: proto, model })
  }

  if (plan.length === 0) {
    const fallbackModel = (['dsh', 'codex'] as const)
      .map(engine => config.engines[engine])
      .find(
        item =>
          item.authMode === 'provider' &&
          item.providerId === targetProvider.id &&
          item.defaultModel !== undefined,
      )?.defaultModel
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
    const sendProbe = (target: {
      url: string
      headers: Record<string, string>
      body: string
    }): Promise<{ status: number; body: string }> =>
      fetchImpl !== undefined
        ? postWithFetch(fetchImpl, target.url, target.headers, target.body, timeoutMs)
        : postJson(
            target.url,
            target.headers,
            target.body,
            timeoutMs,
            proxyResolution.bypassProxy ? undefined : proxyResolution.proxyUrl,
          )
    const started = now()
    try {
      const response = await sendProbe(probe)
      const latencyMs = Math.max(0, now() - started)
      if (response.status >= 200 && response.status < 300) {
        if (probeToolContract === true && isToolContractProbeProtocol(item.protocol)) {
          const toolProbe = buildToolContractProbe(item.protocol, probe.url, item.model, key)
          const probeStarted = now()
          const probeResp = await sendProbe(toolProbe)
          const probeLatencyMs = Math.max(0, now() - probeStarted)
          const toolContract = evaluateToolContractProbeResponse({
            protocol: item.protocol,
            status: probeResp.status,
            body: probeResp.body,
            latencyMs: probeLatencyMs,
            sanitizeAndRedact: raw => sanitizeAndRedact(raw, proxySecrets),
          })
          const totalCheckLatency = latencyMs + probeLatencyMs
          if (!toolContract.ok) {
            return {
              protocol: item.protocol,
              model: item.model,
              ok: false,
              status: toolContract.status ?? response.status,
              latencyMs: totalCheckLatency,
              kind:
                toolContract.status !== undefined && (toolContract.status < 200 || toolContract.status >= 300)
                  ? classifyHttpStatus(toolContract.status)
                  : 'engine',
              message: toolContract.message ?? '工具契约探针失败',
              toolContract,
            }
          }
          return {
            protocol: item.protocol,
            model: item.model,
            ok: true,
            status: response.status,
            latencyMs: totalCheckLatency,
            toolContract,
          }
        }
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
