import {
  effectiveEngineAuthOf,
  effectiveProvidersOf,
  MANAGED_ENGINES,
  MODEL_PROTOCOLS,
  type AgentConfig,
  type EngineAuthConfig,
  type EngineAuthMode,
  type ManagedEngine,
  type ModelCatalog,
  type ModelEntry,
  type ModelProtocol,
  type ProviderConfig,
} from '@starhive/protocol'

/** 设备覆盖三态（protocol 只导出 schema，这里给本地类型别名）。 */
export type DeviceOverrideMode = 'inherit' | 'custom' | 'off'

export interface DefaultModelOption {
  value: string
  label: string
}

/** 官方订阅登录模式（subscription）下各托管引擎预设的可选默认模型列表。 */
export const SUBSCRIPTION_MODEL_PRESETS: Record<ManagedEngine, readonly DefaultModelOption[]> = {
  claude: [
    { value: 'sonnet', label: 'Claude Sonnet（自动最新 · sonnet）' },
    { value: 'opus', label: 'Claude Opus（自动最新 · opus）' },
    { value: 'haiku', label: 'Claude Haiku（自动最新 · haiku）' },
    { value: 'claude-opus-4-6', label: 'Claude Opus 4.6 (claude-opus-4-6)' },
    { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (claude-sonnet-4-6)' },
    { value: 'claude-haiku-4-5', label: 'Claude Haiku 4.5 (claude-haiku-4-5)' },
  ],
  codex: [
    { value: 'gpt-5.4', label: 'GPT-5.4 (gpt-5.4)' },
    { value: 'gpt-5.3-codex', label: 'GPT-5.3 Codex (gpt-5.3-codex)' },
    { value: 'gpt-5.2-codex', label: 'GPT-5.2 Codex (gpt-5.2-codex)' },
    { value: 'gpt-5-codex', label: 'GPT-5 Codex (gpt-5-codex)' },
    { value: 'gpt-5', label: 'GPT-5 (gpt-5)' },
    { value: 'gpt-5-mini', label: 'GPT-5 mini (gpt-5-mini)' },
  ],
  opencode: [
    { value: 'anthropic/claude-opus-4-6', label: 'Anthropic · Claude Opus 4.6' },
    { value: 'anthropic/claude-sonnet-4-6', label: 'Anthropic · Claude Sonnet 4.6' },
    { value: 'openai/gpt-5.4', label: 'OpenAI · GPT-5.4' },
    { value: 'openai/gpt-5-codex', label: 'OpenAI · GPT-5 Codex' },
  ],
}

/** 按鉴权通道与当前配置计算「默认模型」下拉候选项，以及当前已选值是否在列表外。 */
export function defaultModelOptionsFor(input: {
  mode: EngineAuthMode
  engine: ManagedEngine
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
    hasCatalog = true
  } else {
    const rawEntries = input.provider?.models?.[input.engine] ?? []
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
  return effectiveProvidersOf(config)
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
  let nextAuth = config.engineAuth
  if (nextAuth !== undefined) {
    const updatedAuth: Partial<Record<ManagedEngine, EngineAuthConfig>> = { ...nextAuth }
    let changed = false
    for (const engine of MANAGED_ENGINES) {
      const entry = updatedAuth[engine]
      if (
        entry?.mode === 'provider' &&
        entry.providerId !== undefined &&
        !validIds.has(entry.providerId)
      ) {
        const nextEntry: EngineAuthConfig = { mode: 'provider' }
        if (firstId !== undefined) nextEntry.providerId = firstId
        if (entry.defaultModel !== undefined) nextEntry.defaultModel = entry.defaultModel
        updatedAuth[engine] = nextEntry
        changed = true
      }
    }
    if (changed) nextAuth = updatedAuth
  }
  return {
    ...config,
    providers: nextProviders,
    ...(nextAuth === undefined ? {} : { engineAuth: nextAuth }),
  }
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

/** 将 `/v1/models` 同步得到的模型列表写入指定 Provider 的三引擎目录（保留既有自定义 pricing/variants）。 */
export function withProviderModelsSynced(
  config: AgentConfig,
  providerId: string,
  fetched: readonly ModelEntry[],
): AgentConfig {
  if (fetched.length === 0) return config
  const current = providersOf(config)
  const target = current.find(item => item.id === providerId)
  if (target === undefined) return config

  const anyPrevById = new Map<string, ModelEntry>()
  for (const engine of MANAGED_ENGINES) {
    for (const prev of target.models?.[engine] ?? []) {
      if (!anyPrevById.has(prev.id)) anyPrevById.set(prev.id, prev)
    }
  }
  const mergedCatalog: ModelCatalog = {}
  for (const engine of MANAGED_ENGINES) {
    const enginePrevById = new Map<string, ModelEntry>()
    for (const prev of target.models?.[engine] ?? []) {
      enginePrevById.set(prev.id, prev)
    }
    mergedCatalog[engine] = fetched.map(item => {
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
  let nextProtocols = target.protocols
  if (nextProtocols === undefined) {
    if (fetched.some(entry => entry.protocols === undefined)) {
      nextProtocols = [...MODEL_PROTOCOLS]
    } else {
      const union = new Set<ModelProtocol>()
      for (const entry of fetched) {
        for (const proto of entry.protocols ?? []) union.add(proto)
      }
      nextProtocols = union.size === 0 ? [...MODEL_PROTOCOLS] : MODEL_PROTOCOLS.filter(p => union.has(p))
    }
  }
  return withUpsertedProvider(config, {
    ...target,
    protocols: nextProtocols,
    models: mergedCatalog,
  })
}

export function engineAuthInScope(
  config: AgentConfig,
  scope: string,
  engine: ManagedEngine,
): {
  overrideMode: DeviceOverrideMode
  enabled: boolean
  mode: EngineAuthMode
  providerId?: string
  defaultModel?: string
  ownDefaultModel?: string
} {
  const base = effectiveEngineAuthOf(config)[engine]
  const baseEnabled = config.engines[engine].enabled
  if (scope === 'global') {
    return {
      overrideMode: 'inherit',
      enabled: baseEnabled,
      mode: base.mode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined
        ? {}
        : { defaultModel: base.defaultModel, ownDefaultModel: base.defaultModel }),
    }
  }
  const override = config.deviceOverrides[scope]?.[`engineAuth:${engine}`]
  if (override?.mode === 'off') {
    return {
      overrideMode: 'off',
      enabled: false,
      mode: base.mode,
      ...(base.providerId === undefined ? {} : { providerId: base.providerId }),
      ...(base.defaultModel === undefined ? {} : { defaultModel: base.defaultModel }),
    }
  }
  const fields = override?.mode === 'custom' ? override.fields : undefined
  const mode = (fields?.mode as EngineAuthMode | undefined) ?? base.mode
  const sameModeAsBase = mode === base.mode
  const providerId =
    (fields?.providerId as string | undefined) ?? (sameModeAsBase ? base.providerId : undefined)
  const ownDefaultModel = fields?.defaultModel as string | undefined
  const defaultModel = ownDefaultModel ?? (sameModeAsBase ? base.defaultModel : undefined)
  const enabled = typeof fields?.enabled === 'boolean' ? fields.enabled : baseEnabled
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
  engine: ManagedEngine,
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
      const providerModels = targetProvider?.models?.[engine] ?? []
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
    const baseAuth = effectiveEngineAuthOf(config)
    const entry: EngineAuthConfig = { mode: nextMode }
    if (nextProviderId !== undefined) entry.providerId = nextProviderId
    if (nextDefaultModel !== undefined && nextDefaultModel !== '') {
      entry.defaultModel = nextDefaultModel
    }
    return {
      ...config,
      engines: {
        ...config.engines,
        [engine]: { ...config.engines[engine], enabled: nextEnabled },
      },
      engineAuth: {
        ...baseAuth,
        [engine]: entry,
      },
    }
  }

  const key = `engineAuth:${engine}`
  const deviceMap = { ...(config.deviceOverrides[scope] ?? {}) }
  const prevOverride = deviceMap[key]
  const fields: Record<string, unknown> = {
    ...(prevOverride?.mode === 'custom' ? prevOverride.fields : {}),
    ...(patch.mode === undefined ? {} : { mode: nextMode }),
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
  engine: ManagedEngine,
  overrideMode: DeviceOverrideMode,
): AgentConfig {
  const key = `engineAuth:${engine}`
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
    const base = effectiveEngineAuthOf(config)[engine]
    deviceMap[key] = {
      mode: 'custom',
      fields: {
        mode: base.mode,
        ...(base.providerId !== undefined ? { providerId: base.providerId } : {}),
        ...(base.defaultModel !== undefined ? { defaultModel: base.defaultModel } : {}),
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
