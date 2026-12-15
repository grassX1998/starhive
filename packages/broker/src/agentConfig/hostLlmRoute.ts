import {
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  MANAGED_ENGINES,
  MAX_HOST_AGENT_MODELS,
  type EffectiveAgentConfig,
  type HostAgentModelOption,
  type HostAgentModelSelection,
  type ModelEntry,
  type ModelProtocol,
  type ProviderConfig,
  type ProviderProxyMode,
} from '@starhive/protocol'

export type SupportedHostLlmProtocol = 'anthropic-messages' | 'openai-chat'

export interface ResolvedHostLlmRoute {
  providerId: string
  providerName: string
  model: string
  protocol: SupportedHostLlmProtocol
  endpointUrl: string
  apiKey: string
  contextWindow?: number
  proxyMode?: ProviderProxyMode
  proxyUrl?: string
}

const UNCONFIGURED_FALLBACK_MODEL = {
  name: '未配置',
  baseUrl: 'https://unused.invalid',
  keySecret: { secretId: 'unused' },
  defaultModels: {},
} as const

function toResolveInput(config: EffectiveAgentConfig) {
  return {
    model: config.model ?? UNCONFIGURED_FALLBACK_MODEL,
    ...(config.providers !== undefined ? { providers: config.providers } : {}),
    ...(config.engineAuth !== undefined ? { engineAuth: config.engineAuth } : {}),
  }
}

function collectProviderModelEntries(provider: ProviderConfig): ModelEntry[] {
  const seen = new Set<string>()
  const entries: ModelEntry[] = []
  const catalogs = [
    provider.models?.opencode,
    provider.models?.claude,
    provider.models?.codex,
  ]
  for (const list of catalogs) {
    if (list === undefined) continue
    for (const item of list) {
      if (seen.has(item.id)) continue
      seen.add(item.id)
      entries.push(item)
    }
  }
  return entries
}

function pickSupportedProtocol(
  provider: ProviderConfig,
  modelEntry?: ModelEntry,
): SupportedHostLlmProtocol | null {
  const providerProtos: readonly ModelProtocol[] =
    provider.protocols !== undefined && provider.protocols.length > 0
      ? provider.protocols
      : ['anthropic-messages', 'openai-chat']
  const modelProtos =
    modelEntry?.protocols !== undefined && modelEntry.protocols.length > 0
      ? modelEntry.protocols
      : providerProtos
  const candidates = modelProtos.filter(proto => providerProtos.includes(proto))
  const effective = candidates.length > 0 ? candidates : modelProtos
  if (effective.includes('anthropic-messages')) return 'anthropic-messages'
  if (effective.includes('openai-chat')) return 'openai-chat'
  return null
}

function buildEndpointUrl(
  provider: ProviderConfig,
  protocol: SupportedHostLlmProtocol,
): string | null {
  const rawBase =
    protocol === 'anthropic-messages'
      ? (provider.anthropicBaseUrl ?? provider.baseUrl)
      : (provider.openaiBaseUrl ?? provider.baseUrl)
  let url: URL
  try {
    url = new URL(rawBase.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null
  }
  const basePath = url.pathname.replace(/\/+$/, '')
  if (protocol === 'anthropic-messages') {
    if (basePath.endsWith('/v1/messages')) {
      url.pathname = basePath
    } else if (basePath.endsWith('/v1')) {
      url.pathname = `${basePath}/messages`
    } else {
      url.pathname = `${basePath}/v1/messages`
    }
  } else {
    if (basePath.endsWith('/v1/chat/completions')) {
      url.pathname = basePath
    } else if (basePath.endsWith('/v1')) {
      url.pathname = `${basePath}/chat/completions`
    } else {
      url.pathname = `${basePath}/v1/chat/completions`
    }
  }
  url.hash = ''
  return url.toString()
}

function defaultModelForProvider(
  config: EffectiveAgentConfig,
  provider: ProviderConfig,
  entries: readonly ModelEntry[],
): { model: string; entry?: ModelEntry } | null {
  const authMap = effectiveEngineAuthOf(toResolveInput(config))
  for (const engine of MANAGED_ENGINES) {
    const auth = authMap[engine]
    if (auth.mode === 'provider' && auth.providerId === provider.id && auth.defaultModel) {
      const matched = entries.find(item => item.id === auth.defaultModel)
      if (pickSupportedProtocol(provider, matched) !== null) {
        return { model: auth.defaultModel, ...(matched !== undefined ? { entry: matched } : {}) }
      }
    }
  }
  const firstSupported = entries.find(item => pickSupportedProtocol(provider, item) !== null)
  if (firstSupported !== undefined) {
    return { model: firstSupported.id, entry: firstSupported }
  }
  if (provider.id === 'magpie' || config.providers === undefined || config.providers.length === 0) {
    const legacyDefault =
      config.model?.defaultModels.opencode ??
      config.model?.defaultModels.claude ??
      config.model?.defaultModels.codex
    if (legacyDefault !== undefined && legacyDefault.trim().length > 0) {
      return { model: legacyDefault.trim() }
    }
  }
  return null
}

/** 列出当前配置中所有可用于 Host Agent 路由的 Provider + Model 目录（不含任何密钥）。 */
export function listHostLlmModels(
  config: EffectiveAgentConfig | null,
  secrets: ReadonlyMap<string, string>,
): HostAgentModelOption[] {
  if (config === null) return []
  const providers = effectiveProvidersOf(toResolveInput(config))
  const ordered = [...providers].sort((a, b) => {
    if (a.id === 'magpie' && b.id !== 'magpie') return -1
    if (b.id === 'magpie' && a.id !== 'magpie') return 1
    return 0
  })
  const result: HostAgentModelOption[] = []
  for (const provider of ordered) {
    if (result.length >= MAX_HOST_AGENT_MODELS) break
    const key = secrets.get(provider.keySecret.secretId)
    if (key === undefined || key.length === 0) continue
    const entries = collectProviderModelEntries(provider)
    if (entries.length > 0) {
      for (const entry of entries) {
        if (result.length >= MAX_HOST_AGENT_MODELS) break
        const protocol = pickSupportedProtocol(provider, entry)
        if (protocol === null || buildEndpointUrl(provider, protocol) === null) continue
        result.push({
          providerId: provider.id,
          providerName: provider.name,
          model: entry.id,
          ...(entry.label !== undefined ? { label: entry.label } : {}),
          protocol,
          ...(entry.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
        })
      }
      continue
    }
    const protocol = pickSupportedProtocol(provider)
    if (protocol === null || buildEndpointUrl(provider, protocol) === null) continue
    const fallback = defaultModelForProvider(config, provider, entries)
    if (fallback !== null && result.length < MAX_HOST_AGENT_MODELS) {
      result.push({
        providerId: provider.id,
        providerName: provider.name,
        model: fallback.model,
        protocol,
      })
    }
  }
  return result
}

function resolveForProvider(
  config: EffectiveAgentConfig,
  provider: ProviderConfig,
  secrets: ReadonlyMap<string, string>,
  requestedModel?: string,
): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string } {
  const apiKey = secrets.get(provider.keySecret.secretId)
  if (apiKey === undefined || apiKey.length === 0) {
    return {
      ok: false,
      reason: `Provider "${provider.name}" 缺少有效的 API Key（${provider.keySecret.secretId}）`,
    }
  }
  const entries = collectProviderModelEntries(provider)
  let model = requestedModel
  let entry =
    model !== undefined && model.length > 0 ? entries.find(item => item.id === model) : undefined
  if (model === undefined || model.length === 0) {
    const fallback = defaultModelForProvider(config, provider, entries)
    if (fallback === null) {
      return {
        ok: false,
        reason: `Provider "${provider.name}" 未配置任何可用模型（请同步模型目录或填写默认模型）`,
      }
    }
    model = fallback.model
    entry = fallback.entry
  }
  const protocol = pickSupportedProtocol(provider, entry)
  if (protocol === null) {
    return {
      ok: false,
      reason: `模型 "${model}" 仅声明了暂不支持的协议（当前内置循环支持 anthropic-messages 与 openai-chat）`,
    }
  }
  const endpointUrl = buildEndpointUrl(provider, protocol)
  if (endpointUrl === null) {
    return {
      ok: false,
      reason: `Provider "${provider.name}" 的端点 URL 非法或协议不受支持（仅允许 http/https）`,
    }
  }
  return {
    ok: true,
    route: {
      providerId: provider.id,
      providerName: provider.name,
      model,
      protocol,
      endpointUrl,
      apiKey,
      ...(entry?.contextWindow !== undefined ? { contextWindow: entry.contextWindow } : {}),
      ...(provider.proxyMode !== undefined ? { proxyMode: provider.proxyMode } : {}),
      ...(provider.proxyUrl !== undefined ? { proxyUrl: provider.proxyUrl } : {}),
    },
  }
}

function resolveRouteInternal(
  config: EffectiveAgentConfig,
  secrets: ReadonlyMap<string, string>,
  selection?: HostAgentModelSelection,
): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string } {
  const providers = effectiveProvidersOf(toResolveInput(config))
  if (providers.length === 0) {
    return { ok: false, reason: '未配置任何可用的模型 Provider' }
  }
  const requestedModel = selection?.model?.trim()
  if (selection?.providerId !== undefined) {
    const provider = providers.find(item => item.id === selection.providerId)
    if (provider === undefined) {
      return { ok: false, reason: `未找到指定的 Provider：${selection.providerId}` }
    }
    return resolveForProvider(config, provider, secrets, requestedModel)
  }

  const hasSecret = (item: ProviderConfig): boolean => Boolean(secrets.get(item.keySecret.secretId))
  const ordered: ProviderConfig[] = []
  const seen = new Set<string>()
  const addCandidate = (item: ProviderConfig): void => {
    if (seen.has(item.id)) return
    seen.add(item.id)
    ordered.push(item)
  }

  if (requestedModel !== undefined && requestedModel.length > 0) {
    for (const item of providers) {
      if (hasSecret(item) && collectProviderModelEntries(item).some(e => e.id === requestedModel)) {
        addCandidate(item)
      }
    }
  }
  for (const item of providers) {
    if (item.id === 'magpie' && hasSecret(item)) addCandidate(item)
  }
  for (const item of providers) {
    if (hasSecret(item)) addCandidate(item)
  }
  for (const item of providers) {
    addCandidate(item)
  }

  let firstFailure: { ok: false; reason: string } | null = null
  for (const candidate of ordered) {
    const resolved = resolveForProvider(config, candidate, secrets, requestedModel)
    if (resolved.ok) return resolved
    if (firstFailure === null) firstFailure = resolved
  }
  return firstFailure ?? { ok: false, reason: '未找到可用的模型 Provider' }
}

/**
 * 解析 Host Agent 本次请求使用的 Provider 路由（BaseURL + 协议 + 内存 API Key + 模型）。
 * 优先级：单 Agent 显式选择 > 全局 `hostAgent.defaultModel`（不可用时自动降级）> 优先 `magpie` Provider。
 */
export function resolveHostLlmRoute(
  config: EffectiveAgentConfig | null,
  secrets: ReadonlyMap<string, string>,
  selection?: HostAgentModelSelection,
): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string } {
  if (config === null) {
    return { ok: false, reason: '未下发 Agent 模型配置（请先在设置中配置 Provider 与密钥）' }
  }
  const hasExplicitSelection =
    selection?.providerId !== undefined || (selection?.model?.trim().length ?? 0) > 0
  if (!hasExplicitSelection) {
    const globalDefault = config.hostAgent?.defaultModel
    const hasGlobalDefault =
      globalDefault?.providerId !== undefined || (globalDefault?.model?.trim().length ?? 0) > 0
    if (hasGlobalDefault) {
      const configured = resolveRouteInternal(config, secrets, globalDefault)
      if (configured.ok) return configured
      const fallback = resolveRouteInternal(config, secrets)
      return fallback.ok ? fallback : configured
    }
  }
  return resolveRouteInternal(config, secrets, selection)
}

/**
 * 解析后台 Dreaming 巩固引擎使用的模型路由：
 * - 优先使用全局 `hostAgent.dreamModelSelection`（可选低成本模型覆盖项，若可用）；
 * - 若未配置或覆盖项不可用，则无缝回退复用当前 HostAgent / Bot 自身模型路由。
 */
export function resolveDreamLlmRoute(
  config: EffectiveAgentConfig | null,
  secrets: ReadonlyMap<string, string>,
  agentSelection?: HostAgentModelSelection,
): { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string } {
  if (config !== null) {
    const dreamOverride = config.hostAgent?.dreamModelSelection
    const hasOverride =
      dreamOverride?.providerId !== undefined || (dreamOverride?.model?.trim().length ?? 0) > 0
    if (hasOverride) {
      const overrideRes = resolveRouteInternal(config, secrets, dreamOverride)
      if (overrideRes.ok) return overrideRes
    }
  }
  return resolveHostLlmRoute(config, secrets, agentSelection)
}
