import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import {
  MANAGED_ENGINES,
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  type AgentConfigModelTestResponse,
  type EffectiveAgentConfig,
} from '@starhive/protocol'

const ERROR_MAX_CHARS = 4000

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
  return { status: response.status, body: await response.text() }
}

/** 直连（不经代理）的 JSON POST；模型连通测试用。 */
function postJson(
  url: string,
  headers: Record<string, string>,
  body: string,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      rejectPromise(new Error(`invalid model service URL: ${url}`))
      return
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      rejectPromise(new Error(`unsupported model service protocol: ${parsed.protocol}`))
      return
    }
    const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest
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
        headers: { ...headers, 'content-length': Buffer.byteLength(body) },
      },
      response => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          if (settled) return
          settled = true
          resolvePromise({
            status: response.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          })
        })
        response.on('error', error => fail(error))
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

export interface RunModelTestInput {
  config: EffectiveAgentConfig | null
  secrets: ReadonlyMap<string, string>
  providerId?: string
  now: () => number
  timeoutMs: number
  fetchImpl?: typeof fetch
}

/** 向目标模型服务直连发起 1-token ping 探测，验证配置与密钥可用性。 */
export async function runModelConnectivityTest(
  input: RunModelTestInput,
): Promise<AgentConfigModelTestResponse> {
  const { config, secrets, providerId, now, timeoutMs, fetchImpl } = input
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
  const authDefault = MANAGED_ENGINES.map(engine => authMap[engine]).find(
    item =>
      item.mode === 'provider' &&
      item.providerId === targetProvider.id &&
      item.defaultModel !== undefined,
  )?.defaultModel
  const catalogDefault =
    targetProvider.models?.claude?.[0]?.id ??
    targetProvider.models?.codex?.[0]?.id ??
    targetProvider.models?.opencode?.[0]?.id
  const model =
    authDefault ??
    catalogDefault ??
    config.model?.defaultModels.claude ??
    config.model?.defaultModels.codex ??
    config.model?.defaultModels.opencode
  if (model === undefined) {
    return { ok: false, kind: 'internal', message: '未配置默认模型' }
  }
  const url = `${targetProvider.baseUrl.replace(/\/+$/, '')}/v1/messages`
  const body = JSON.stringify({
    model,
    max_tokens: 1,
    messages: [{ role: 'user', content: 'ping' }],
  })
  const headers = {
    'content-type': 'application/json',
    'x-api-key': key,
    'anthropic-version': '2023-06-01',
  }
  const started = now()
  try {
    const response =
      fetchImpl !== undefined
        ? await postWithFetch(fetchImpl, url, headers, body, timeoutMs)
        : await postJson(url, headers, body, timeoutMs)
    const latencyMs = Math.max(0, now() - started)
    if (response.status >= 200 && response.status < 300) {
      return { ok: true, latencyMs }
    }
    const kind = response.status === 401 || response.status === 403 ? 'auth' : 'engine'
    return {
      ok: false,
      kind,
      message: redact(sanitizeMessage(`HTTP ${response.status}: ${response.body.slice(0, 400)}`), [key]),
      latencyMs,
    }
  } catch (error) {
    const latencyMs = Math.max(0, now() - started)
    return {
      ok: false,
      kind: 'network',
      message: redact(sanitizeMessage(describeError(error)), [key]),
      latencyMs,
    }
  }
}
