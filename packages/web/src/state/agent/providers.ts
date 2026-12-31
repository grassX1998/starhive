import {
  getAgentPlugin,
  MODEL_PROTOCOLS,
  type AgentConfig,
  type EngineAuthMode,
  type EngineConfig,
  type HostAgentDefaultModel,
  type ModelEntry,
  type ModelProtocol,
  type ProviderConfig,
} from '@starhive/protocol'

import { ENGINES, type ConfigurableProviderEngine, type DeviceOverrideMode } from './items'

export type { DeviceOverrideMode }

export interface DefaultModelOption {
  value: string
  label: string
}

/** 官方订阅登录模式（subscription）下各引擎预设的可选默认模型列表（派生自插件注册表）。 */
export const SUBSCRIPTION_MODEL_PRESETS: Record<ConfigurableProviderEngine, readonly DefaultModelOption[]> =
  Object.fromEntries(
    ENGINES.map(engine => [
      engine,
      getAgentPlugin(engine).auth.subscriptionModelPresets ?? [],
    ]),
  ) as Record<ConfigurableProviderEngine, readonly DefaultModelOption[]>

/** 按鉴权通道与当前配置计算「默认模型」下拉候选项，以及当前已选值是否在列表外。 */
export function defaultModelOptionsFor(input: {
  mode: EngineAuthMode
  engine: ConfigurableProviderEngine
  provider?: ProviderConfig | undefined
  currentModel?: string | undefined
}): {
  options: DefaultModelOption[]
  hasCatalog: boolean
  currentOutsideList: boolean
} {
  let options: DefaultModelOption[]
  let hasCatalog: boolean
  if (input.mode === 'subscription') {
    options = [...SUBSCRIPTION_MODEL_PRESETS[input.engine]]
    hasCatalog = options.length > 0
  } else {
    const rawEntries = input.provider?.models ?? []
    const seen = new Set<string>()
    options = []
    for (const entry of rawEntries) {
      const id = entry.id.trim()
      if (id === '' || seen.has(id)) continue
      seen.add(id)
      const labelTrimmed = entry.label?.trim()
      const label =
        labelTrimmed !== undefined && labelTrimmed !== '' && labelTrimmed !== id
          ? `${labelTrimmed} (${id})`
          : id
      options.push({ value: id, label })
    }
    hasCatalog = options.length > 0
  }
  const current = input.currentModel?.trim() ?? ''
  const currentOutsideList = current !== '' && !options.some(opt => opt.value === current)
  return { options, hasCatalog, currentOutsideList }
}

export function providersOf(config: AgentConfig): ProviderConfig[] {
  return config.providers ?? []
}

export function providerProtocolsOf(provider: ProviderConfig): ModelProtocol[] {
  if (provider.protocols !== undefined && provider.protocols.length > 0) {
    return MODEL_PROTOCOLS.filter(proto => provider.protocols!.includes(proto))
  }
  return [...MODEL_PROTOCOLS]
}

export function defaultProviderSecretId(providerId: string): string {
  return providerId === 'magpie' ? 'model.key' : `provider.${providerId}.key`
}

export function nextProviderId(
  providers: readonly ProviderConfig[],
  baseName: string,
): string {
  const slug = baseName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  const seed = slug.length > 0 ? slug.slice(0, 48) : 'provider'
  const existing = new Set(providers.map(item => item.id))
  if (!existing.has(seed)) return seed
  let n = 2
  while (existing.has(`${seed}-${n}`)) n += 1
  return `${seed}-${n}`
}

export function withProviders(
  config: AgentConfig,
  providers: readonly ProviderConfig[],
): AgentConfig {
  const nextProviders = [...providers]
  const validIds = new Set(nextProviders.map(item => item.id))
  const firstId = nextProviders[0]?.id
  const nextEngines = { ...config.engines }
  for (const engine of ENGINES) {
    const entry = nextEngines[engine]
    if (
      entry.authMode === 'provider' &&
      entry.providerId !== undefined &&
      !validIds.has(entry.providerId)
    ) {
      const nextEntry: EngineConfig = { enabled: entry.enabled, authMode: 'provider' }
      if (firstId !== undefined) nextEntry.providerId = firstId
      if (entry.defaultModel !== undefined) nextEntry.defaultModel = entry.defaultModel
      nextEngines[engine] = nextEntry
    }
  }
  const hostDefault = config.hostAgent?.defaultModel
  const shouldDropHostDefault =
    hostDefault?.providerId !== undefined && !validIds.has(hostDefault.providerId)
  const baseConfig: AgentConfig = {
    ...config,
    providers: nextProviders,
    engines: nextEngines,
  }
  if (shouldDropHostDefault) {
    const { hostAgent: _oldHostAgent, ...rest } = baseConfig
    return rest
  }
  return baseConfig
}

export function withUpsertedProvider(
  config: AgentConfig,
  provider: ProviderConfig,
): AgentConfig {
  const current = providersOf(config)
  const index = current.findIndex(item => item.id === provider.id)
  const next =
    index === -1
      ? [...current, provider]
      : current.map((item, idx) => (idx === index ? provider : item))
  return withProviders(config, next)
}

export function withoutProvider(config: AgentConfig, providerId: string): AgentConfig {
  return withProviders(
    config,
    providersOf(config).filter(item => item.id !== providerId),
  )
}

/** 将 `/v1/models` 同步得到的模型列表写入指定 Provider 的扁平模型目录（保留既有自定义 pricing）。 */
export function withProviderModelsSynced(
  config: AgentConfig,
  providerId: string,
  fetched: readonly ModelEntry[],
): AgentConfig {
  if (fetched.length === 0) return config
  const current = providersOf(config)
  const target = current.find(item => item.id === providerId)
  if (target === undefined) return config

  const prevById = new Map<string, ModelEntry>()
  for (const prev of target.models ?? []) {
    if (!prevById.has(prev.id)) prevById.set(prev.id, prev)
  }
  const mergedModels: ModelEntry[] = fetched.map(item => {
    const prev = prevById.get(item.id)
    const pricing = item.pricing ?? prev?.pricing
    return {
      ...item,
      ...(pricing !== undefined ? { pricing } : {}),
    }
  })
  return withUpsertedProvider(config, {
    ...target,
    protocols: target.protocols ?? [...MODEL_PROTOCOLS],
    models: mergedModels,
  })
}

export function engineAuthInScope(
  config: AgentConfig,
  scope: string,
  engine: ConfigurableProviderEngine,
): {
  overrideMode: DeviceOverrideMode
  enabled: boolean
  mode: EngineAuthMode
  providerId?: string
  defaultModel?: string
  ownDefaultModel?: string
} {
  const base = config.engines[engine]
  if (scope === 'global') {
    return {
      overrideMode: 'inherit',
      enabled: base.enabled,
      mode: base.authMode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined
        ? {}
        : { defaultModel: base.defaultModel, ownDefaultModel: base.defaultModel }),
    }
  }
  const override = config.deviceOverrides[scope]?.[`engine:${engine}`]
  if (override?.mode === 'off') {
    return {
      overrideMode: 'off',
      enabled: false,
      mode: base.authMode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined ? {} : { defaultModel: base.defaultModel }),
    }
  }
  const fields = override?.mode === 'custom' ? override.fields : undefined
  const mode = (fields?.authMode as EngineAuthMode | undefined) ?? base.authMode
  const sameModeAsBase = mode === base.authMode
  const providerId =
    (fields?.providerId as string | undefined) ?? (sameModeAsBase ? base.providerId : undefined)
  const ownDefaultModel = fields?.defaultModel as string | undefined
  const defaultModel = ownDefaultModel ?? (sameModeAsBase ? base.defaultModel : undefined)
  const enabled = typeof fields?.enabled === 'boolean' ? fields.enabled : base.enabled
  return {
    overrideMode: override?.mode === 'custom' ? 'custom' : 'inherit',
    enabled,
    mode,
    ...(mode === 'provider' && providerId !== undefined ? { providerId } : {}),
    ...(defaultModel === undefined ? {} : { defaultModel }),
    ...(ownDefaultModel === undefined ? {} : { ownDefaultModel }),
  }
}

export function withEngineAuthInScope(
  config: AgentConfig,
  scope: string,
  engine: ConfigurableProviderEngine,
  patch: {
    mode?: EngineAuthMode
    providerId?: string | undefined
    defaultModel?: string | undefined
    enabled?: boolean
  },
): AgentConfig {
  const current = engineAuthInScope(config, scope, engine)
  const nextMode = patch.mode ?? current.mode
  const providers = providersOf(config)
  const fallbackProviderId = providers[0]?.id
  const nextProviderId =
    nextMode === 'provider'
      ? ('providerId' in patch ? patch.providerId : current.providerId) ?? fallbackProviderId
      : undefined
  const modeChanged = patch.mode !== undefined && patch.mode !== current.mode
  let nextDefaultModel = 'defaultModel' in patch ? patch.defaultModel : current.defaultModel
  let clearDefaultModelOnModeChange = false
  if (modeChanged && !('defaultModel' in patch) && nextDefaultModel !== undefined) {
    if (nextMode === 'subscription') {
      const inPresets = SUBSCRIPTION_MODEL_PRESETS[engine].some(
        opt => opt.value === nextDefaultModel,
      )
      if (!inPresets) {
        nextDefaultModel = undefined
        clearDefaultModelOnModeChange = true
      }
    } else {
      const targetProvider = providers.find(item => item.id === nextProviderId) ?? providers[0]
      const providerModels = targetProvider?.models ?? []
      const inProvider = providerModels.some(entry => entry.id.trim() === nextDefaultModel)
      const isSubPreset = SUBSCRIPTION_MODEL_PRESETS[engine].some(
        opt => opt.value === nextDefaultModel,
      )
      if ((providerModels.length > 0 && !inProvider) || isSubPreset) {
        nextDefaultModel = undefined
        clearDefaultModelOnModeChange = true
      }
    }
  }
  const nextEnabled = patch.enabled ?? current.enabled

  if (scope === 'global') {
    const entry: EngineConfig = { enabled: nextEnabled, authMode: nextMode }
    if (nextProviderId !== undefined) entry.providerId = nextProviderId
    if (nextDefaultModel !== undefined && nextDefaultModel !== '') {
      entry.defaultModel = nextDefaultModel
    }
    return {
      ...config,
      engines: {
        ...config.engines,
        [engine]: entry,
      },
    }
  }

  const key = `engine:${engine}`
  const deviceMap = { ...(config.deviceOverrides[scope] ?? {}) }
  const prevOverride = deviceMap[key]
  const fields: Record<string, unknown> = {
    ...(prevOverride?.mode === 'custom' ? prevOverride.fields : {}),
    ...(patch.mode === undefined ? {} : { authMode: nextMode }),
    ...(nextMode === 'subscription'
      ? { providerId: undefined }
      : nextProviderId !== undefined
        ? { providerId: nextProviderId }
        : {}),
    ...('defaultModel' in patch || clearDefaultModelOnModeChange
      ? { defaultModel: nextDefaultModel === '' ? undefined : nextDefaultModel }
      : {}),
    ...(patch.enabled === undefined ? {} : { enabled: nextEnabled }),
  }
  for (const fieldKey of Object.keys(fields)) {
    if (fields[fieldKey] === undefined) delete fields[fieldKey]
  }
  deviceMap[key] = { mode: 'custom', fields }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: deviceMap,
    },
  }
}

export function withEngineAuthDeviceMode(
  config: AgentConfig,
  deviceId: string,
  engine: ConfigurableProviderEngine,
  overrideMode: DeviceOverrideMode,
): AgentConfig {
  const key = `engine:${engine}`
  const deviceMap = { ...(config.deviceOverrides[deviceId] ?? {}) }
  if (overrideMode === 'inherit') {
    delete deviceMap[key]
    const nextOverrides = { ...config.deviceOverrides }
    if (Object.keys(deviceMap).length === 0) delete nextOverrides[deviceId]
    else nextOverrides[deviceId] = deviceMap
    return { ...config, deviceOverrides: nextOverrides }
  }
  if (overrideMode === 'off') {
    deviceMap[key] = { mode: 'off' }
  } else {
    const base = config.engines[engine]
    deviceMap[key] = {
      mode: 'custom',
      fields: {
        authMode: base.authMode,
        ...(base.providerId !== undefined ? { providerId: base.providerId } : {}),
        ...(base.defaultModel !== undefined ? { defaultModel: base.defaultModel } : {}),
        ...(!base.enabled ? { enabled: true } : {}),
      },
    }
  }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [deviceId]: deviceMap,
    },
  }
}

export interface HostAgentDefaultModelOption {
  providerId: string
  providerName: string
  model: string
  label?: string
  secretId: string
}

function supportsHostAgentProtocol(provider: ProviderConfig): boolean {
  const providerProtos: readonly ModelProtocol[] =
    provider.protocols !== undefined && provider.protocols.length > 0
      ? provider.protocols
      : ['anthropic-messages', 'openai-chat']
  return providerProtos.includes('anthropic-messages') || providerProtos.includes('openai-chat')
}

export function hostAgentDefaultModelOptions(
  config: AgentConfig,
): HostAgentDefaultModelOption[] {
  const providers = [...providersOf(config)].sort((a, b) => {
    if (a.id === 'magpie' && b.id !== 'magpie') return -1
    if (b.id === 'magpie' && a.id !== 'magpie') return 1
    return 0
  })
  const out: HostAgentDefaultModelOption[] = []
  for (const provider of providers) {
    if (!supportsHostAgentProtocol(provider)) continue
    const entries = provider.models ?? []
    if (entries.length > 0) {
      for (const entry of entries) {
        out.push({
          providerId: provider.id,
          providerName: provider.name.trim() === '' ? provider.id : provider.name,
          model: entry.id,
          ...(entry.label !== undefined ? { label: entry.label } : {}),
          secretId: provider.keySecret.secretId,
        })
      }
      continue
    }
    let fallbackModel: string | undefined
    for (const engine of ENGINES) {
      const cfg = config.engines[engine]
      if (cfg.authMode === 'provider' && cfg.providerId === provider.id && cfg.defaultModel) {
        fallbackModel = cfg.defaultModel
        break
      }
    }
    if (fallbackModel !== undefined) {
      out.push({
        providerId: provider.id,
        providerName: provider.name.trim() === '' ? provider.id : provider.name,
        model: fallbackModel,
        secretId: provider.keySecret.secretId,
      })
    }
  }
  return out
}

export function withHostAgentDefaultModel(
  config: AgentConfig,
  selection: HostAgentDefaultModel | undefined,
): AgentConfig {
  const providerId = selection?.providerId?.trim()
  const model = selection?.model?.trim()
  if ((providerId === undefined || providerId === '') && (model === undefined || model === '')) {
    if (config.hostAgent?.defaultModel === undefined) return config
    const { defaultModel: _old, ...remainingHostAgent } = config.hostAgent
    if (Object.keys(remainingHostAgent).length === 0) {
      const { hostAgent: _removed, ...rest } = config
      return rest
    }
    return { ...config, hostAgent: remainingHostAgent }
  }
  const nextDefault: HostAgentDefaultModel = {
    ...(providerId !== undefined && providerId !== '' ? { providerId } : {}),
    ...(model !== undefined && model !== '' ? { model } : {}),
  }
  return {
    ...config,
    hostAgent: {
      ...(config.hostAgent ?? {}),
      defaultModel: nextDefault,
    },
  }
}

export function withHostAgentDreamModel(
  config: AgentConfig,
  selection: HostAgentDefaultModel | undefined,
): AgentConfig {
  const providerId = selection?.providerId?.trim()
  const model = selection?.model?.trim()
  if ((providerId === undefined || providerId === '') && (model === undefined || model === '')) {
    if (config.hostAgent?.dreamModel === undefined) return config
    const { dreamModel: _old, ...remainingHostAgent } = config.hostAgent
    if (Object.keys(remainingHostAgent).length === 0) {
      const { hostAgent: _removed, ...rest } = config
      return rest
    }
    return { ...config, hostAgent: remainingHostAgent }
  }
  const nextDream: HostAgentDefaultModel = {
    ...(providerId !== undefined && providerId !== '' ? { providerId } : {}),
    ...(model !== undefined && model !== '' ? { model } : {}),
  }
  return {
    ...config,
    hostAgent: {
      ...(config.hostAgent ?? {}),
      dreamModel: nextDream,
    },
  }
}
