import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import {
  effectiveProvidersOf,
  MANAGED_ENGINES,
  MODEL_PROTOCOLS,
  modelEntrySchema,
  syncLegacyModelFromProviders,
  type AgentConfig,
  type AgentConfigSyncProviderModelsItem,
  type AgentConfigSyncProviderModelsRequest,
  type ModelCatalog,
  type ModelEntry,
  type ModelPricing,
  type ModelProtocol,
} from '@starhive/protocol'

const DEFAULT_SYNC_TIMEOUT_MS = 10_000
const MAX_MODELS_RESPONSE_BYTES = 2 * 1024 * 1024
const MAX_MODEL_ENTRIES = 256

export type ProviderModelsFetcher = (
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
) => Promise<{ status: number; body: string }>

export function buildModelsEndpointUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, '')
  if (/\/v1$/i.test(trimmed)) return `${trimmed}/models`
  return `${trimmed}/v1/models`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseNonNegativeNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

function roundUsdPer1M(usdPerToken: number): number {
  return Math.round(usdPerToken * 1_000_000 * 1_000_000) / 1_000_000
}

function parseEntryLabel(item: Record<string, unknown>, id: string): string | undefined {
  for (const key of ['magpie_label', 'display_name', 'name'] as const) {
    const raw = item[key]
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed === '' || trimmed === id) continue
    return trimmed.slice(0, 200)
  }
  return undefined
}

function parseContextWindow(item: Record<string, unknown>): number | undefined {
  for (const key of ['context_window', 'context_length', 'max_input_tokens'] as const) {
    const raw = parseNonNegativeNumber(item[key])
    if (raw !== undefined && Number.isInteger(raw) && raw > 0) return raw
  }
  return undefined
}

function parseEfforts(item: Record<string, unknown>): string[] | undefined {
  const seen = new Set<string>()
  const out: string[] = []
  const push = (val: unknown): void => {
    if (typeof val !== 'string') return
    const trimmed = val.trim().slice(0, 64)
    if (trimmed === '' || seen.has(trimmed)) return
    seen.add(trimmed)
    if (out.length < 16) out.push(trimmed)
  }
  if (Array.isArray(item.reasoning_levels)) {
    for (const level of item.reasoning_levels) push(level)
  }
  if (out.length === 0 && Array.isArray(item.supported_reasoning_levels)) {
    for (const entry of item.supported_reasoning_levels) {
      if (isRecord(entry)) push(entry.effort)
    }
  }
  return out.length > 0 ? out : undefined
}

function parsePricing(item: Record<string, unknown>): ModelPricing | undefined {
  const raw = item.pricing
  if (!isRecord(raw)) return undefined

  const directIn = parseNonNegativeNumber(raw.inputPer1M)
  const directOut = parseNonNegativeNumber(raw.outputPer1M)
  if (directIn !== undefined || directOut !== undefined) {
    const cacheRead = parseNonNegativeNumber(raw.cacheReadPer1M)
    const cacheWrite = parseNonNegativeNumber(raw.cacheWritePer1M)
    return {
      inputPer1M: directIn ?? 0,
      outputPer1M: directOut ?? 0,
      ...(cacheRead !== undefined ? { cacheReadPer1M: cacheRead } : {}),
      ...(cacheWrite !== undefined ? { cacheWritePer1M: cacheWrite } : {}),
    }
  }

  const prompt = parseNonNegativeNumber(raw.prompt)
  const completion = parseNonNegativeNumber(raw.completion)
  if (prompt === undefined && completion === undefined) return undefined
  const cacheRead = parseNonNegativeNumber(raw.input_cache_read ?? raw.cache_read)
  const cacheWrite = parseNonNegativeNumber(raw.input_cache_write ?? raw.cache_write)
  return {
    inputPer1M: roundUsdPer1M(prompt ?? 0),
    outputPer1M: roundUsdPer1M(completion ?? 0),
    ...(cacheRead !== undefined ? { cacheReadPer1M: roundUsdPer1M(cacheRead) } : {}),
    ...(cacheWrite !== undefined ? { cacheWritePer1M: roundUsdPer1M(cacheWrite) } : {}),
  }
}

function parseProtocols(item: Record<string, unknown>): ModelProtocol[] | undefined {
  const candidates = Array.isArray(item.native_endpoints)
    ? item.native_endpoints
    : Array.isArray(item.protocols)
      ? item.protocols
      : null
  if (candidates === null) return undefined
  const found = new Set<ModelProtocol>()
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const val = raw.trim().toLowerCase()
    if (val === 'anthropic-messages' || val.includes('/messages')) {
      found.add('anthropic-messages')
    } else if (val === 'openai-responses' || val.includes('/responses')) {
      found.add('openai-responses')
    } else if (val === 'openai-chat' || val.includes('/chat/completions')) {
      found.add('openai-chat')
    }
  }
  if (found.size === 0) return undefined
  return MODEL_PROTOCOLS.filter(proto => found.has(proto))
}

/**
 * 解析上游 `/v1/models` 响应为协议 `ModelEntry[]`；
 * 兼容 Magpie、OpenRouter、OpenAI、Anthropic 等格式并按 `id` 去重。
 */
export function parseProviderModelsPayload(raw: unknown): ModelEntry[] {
  let list: unknown[] = []
  if (Array.isArray(raw)) {
    list = raw
  } else if (isRecord(raw)) {
    if (Array.isArray(raw.data)) list = raw.data
    else if (Array.isArray(raw.models)) list = raw.models
  }
  const seen = new Set<string>()
  const entries: ModelEntry[] = []
  for (const item of list) {
    if (entries.length >= MAX_MODEL_ENTRIES) break
    if (!isRecord(item)) continue
    const rawId = typeof item.id === 'string' ? item.id.trim() : ''
    if (rawId === '' || rawId.length > 200 || seen.has(rawId)) continue

    const label = parseEntryLabel(item, rawId)
    const contextWindow = parseContextWindow(item)
    const efforts = parseEfforts(item)
    const pricing = parsePricing(item)
    const protocols = parseProtocols(item)
    const thinking = item.reasoning === true || item.thinking === true

    const candidate: ModelEntry = {
      id: rawId,
      ...(label !== undefined ? { label } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(thinking ? { thinking: true } : {}),
      ...(pricing !== undefined ? { pricing } : {}),
      ...(protocols !== undefined ? { protocols } : {}),
    }
    const checked = modelEntrySchema.safeParse(candidate)
    if (!checked.success) continue
    seen.add(rawId)
    entries.push(checked.data)
  }
  return entries
}

/** 根据模型列表推导 Provider 支持协议（若存在无限制模型则返回全协议）。 */
export function deriveProviderProtocols(fetched: readonly ModelEntry[]): ModelProtocol[] {
  if (fetched.length === 0 || fetched.some(entry => entry.protocols === undefined)) {
    return [...MODEL_PROTOCOLS]
  }
  const union = new Set<ModelProtocol>()
  for (const entry of fetched) {
    for (const proto of entry.protocols ?? []) union.add(proto)
  }
  return union.size === 0 ? [...MODEL_PROTOCOLS] : MODEL_PROTOCOLS.filter(proto => union.has(proto))
}

/**
 * 将上游拉取的模型列表合入三引擎目录，保留已有条目上手动填写的自定义单价、variants 与协议。
 */
export function mergeSyncedProviderModels(
  existing: ModelCatalog | undefined,
  fetched: readonly ModelEntry[],
): ModelCatalog {
  const anyPrevById = new Map<string, ModelEntry>()
  for (const engine of MANAGED_ENGINES) {
    for (const prev of existing?.[engine] ?? []) {
      if (!anyPrevById.has(prev.id)) anyPrevById.set(prev.id, prev)
    }
  }
  const catalog: ModelCatalog = {}
  for (const engine of MANAGED_ENGINES) {
    const enginePrevById = new Map<string, ModelEntry>()
    for (const prev of existing?.[engine] ?? []) {
      enginePrevById.set(prev.id, prev)
    }
    catalog[engine] = fetched.map(item => {
      const prev = enginePrevById.get(item.id) ?? anyPrevById.get(item.id)
      const pricing = item.pricing ?? prev?.pricing
      const variants = item.variants ?? prev?.variants
      const protocols = item.protocols ?? prev?.protocols
      return {
        ...item,
        ...(pricing !== undefined ? { pricing } : {}),
        ...(variants !== undefined ? { variants } : {}),
        ...(protocols !== undefined ? { protocols } : {}),
      }
    })
  }
  return catalog
}

/** 直连 GET JSON（绕过 https_proxy，保证内网 ZT / tailnet 地址直连可达）。 */
export function getJsonDirect(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const transport = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = transport(target, { method: 'GET', headers }, response => {
      const chunks: Buffer[] = []
      let total = 0
      response.on('data', (chunk: Buffer) => {
        total += chunk.byteLength
        if (total <= MAX_MODELS_RESPONSE_BYTES) chunks.push(chunk)
      })
      response.on('end', () => {
        if (total > MAX_MODELS_RESPONSE_BYTES) {
          reject(new Error(`models response exceeded ${MAX_MODELS_RESPONSE_BYTES} bytes`))
          return
        }
        resolve({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        })
      })
      response.on('error', reject)
    })
    request.setTimeout(timeoutMs, () => request.destroy(new Error('models request timed out')))
    request.on('error', reject)
    request.end()
  })
}

function redactSecret(text: string, secret: string): string {
  const redacted = secret === '' ? text : text.split(secret).join('[redacted]')
  return redacted.length > 300 ? `${redacted.slice(0, 300)}...` : redacted
}

export async function fetchModelsFromProvider(input: {
  baseUrl: string
  apiKey: string
  timeoutMs?: number
  fetchImpl?: ProviderModelsFetcher
}): Promise<{ ok: true; models: ModelEntry[] } | { ok: false; error: string }> {
  let endpoint: string
  try {
    const parsed = new URL(input.baseUrl)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, error: 'Base URL 仅支持 http/https 协议' }
    }
    endpoint = buildModelsEndpointUrl(input.baseUrl)
  } catch {
    return { ok: false, error: 'Base URL 格式无效' }
  }

  const headers: Record<string, string> = {
    accept: 'application/json',
    authorization: `Bearer ${input.apiKey}`,
    'x-api-key': input.apiKey,
    'anthropic-version': '2023-06-01',
  }
  const fetchFn = input.fetchImpl ?? getJsonDirect
  const timeoutMs = input.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS

  try {
    const response = await fetchFn(endpoint, headers, timeoutMs)
    if (response.status < 200 || response.status >= 300) {
      const detail = redactSecret(response.body.replace(/\s+/g, ' ').trim(), input.apiKey)
      return {
        ok: false,
        error: detail === '' ? `HTTP ${response.status}` : `HTTP ${response.status}: ${detail}`,
      }
    }
    const parsedJson: unknown = JSON.parse(response.body)
    const models = parseProviderModelsPayload(parsedJson)
    if (models.length === 0) {
      return { ok: false, error: '接口未返回任何可用模型' }
    }
    return { ok: true, models }
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return { ok: false, error: redactSecret(msg, input.apiKey) }
  }
}

export function providerCatalogEmpty(models: ModelCatalog | undefined): boolean {
  if (models === undefined) return true
  return !MANAGED_ENGINES.some(engine => (models[engine]?.length ?? 0) > 0)
}

export function applySyncedModelsToConfig(
  latest: AgentConfig,
  fetchedById: ReadonlyMap<string, readonly ModelEntry[]>,
): { changed: boolean; nextConfig: AgentConfig } {
  const currentProviders = effectiveProvidersOf(latest)
  const mergedProviders = currentProviders.map(provider => {
    const fetched = fetchedById.get(provider.id)
    if (fetched === undefined || fetched.length === 0) return provider
    const protocols = provider.protocols ?? deriveProviderProtocols(fetched)
    return {
      ...provider,
      protocols,
      models: mergeSyncedProviderModels(provider.models, fetched),
    }
  })
  const nextConfig = syncLegacyModelFromProviders({
    ...latest,
    providers: mergedProviders,
  })
  const changed =
    JSON.stringify(latest.providers) !== JSON.stringify(nextConfig.providers) ||
    JSON.stringify(latest.model.models) !== JSON.stringify(nextConfig.model.models)
  return { changed, nextConfig }
}

export async function syncTargetsFromConfig(input: {
  config: AgentConfig
  request: AgentConfigSyncProviderModelsRequest
  getSecret: (secretId: string) => string | undefined
  timeoutMs: number
  fetchImpl?: ProviderModelsFetcher
}): Promise<{
  missingProviderError?: AgentConfigSyncProviderModelsItem
  fetchedById: Map<string, ModelEntry[]>
  results: AgentConfigSyncProviderModelsItem[]
}> {
  const persist = input.request.persist !== false
  const providers = effectiveProvidersOf(input.config)
  const targets: Array<{ id: string; baseUrl: string; secretId: string }> = []

  if (input.request.providerId !== undefined) {
    const existing = providers.find(item => item.id === input.request.providerId)
    const baseUrl = !persist ? (input.request.baseUrl ?? existing?.baseUrl) : existing?.baseUrl
    const secretId = !persist
      ? (input.request.secretId ?? existing?.keySecret.secretId)
      : existing?.keySecret.secretId
    if (baseUrl === undefined || secretId === undefined) {
      return {
        missingProviderError: {
          providerId: input.request.providerId,
          ok: false,
          count: 0,
          error: `Provider ${input.request.providerId} 未配置`,
        },
        fetchedById: new Map(),
        results: [],
      }
    }
    targets.push({ id: input.request.providerId, baseUrl, secretId })
  } else {
    for (const provider of providers) {
      targets.push({
        id: provider.id,
        baseUrl: provider.baseUrl,
        secretId: provider.keySecret.secretId,
      })
    }
  }

  const fetchedById = new Map<string, ModelEntry[]>()
  const results: AgentConfigSyncProviderModelsItem[] = await Promise.all(
    targets.map(async target => {
      const apiKey = input.getSecret(target.secretId)
      if (apiKey === undefined) {
        return { providerId: target.id, ok: false, count: 0, error: '缺少 API Key' }
      }
      const fetched = await fetchModelsFromProvider({
        baseUrl: target.baseUrl,
        apiKey,
        timeoutMs: input.timeoutMs,
        ...(input.fetchImpl !== undefined ? { fetchImpl: input.fetchImpl } : {}),
      })
      if (!fetched.ok) {
        return { providerId: target.id, ok: false, count: 0, error: fetched.error }
      }
      fetchedById.set(target.id, fetched.models)
      return {
        providerId: target.id,
        ok: true,
        count: fetched.models.length,
        models: fetched.models,
      }
    }),
  )
  return { fetchedById, results }
}
