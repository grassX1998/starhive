import { MANAGED_ENGINES } from '../engines.js'
import type { EffectiveAgentConfig } from './effective.js'
import type {
  AgentConfig,
  ModelCatalog,
  ModelService,
  ProviderConfig,
  Skill,
  SkillRepoSource,
  SystemEngineSetting,
  SystemEnginesConfig,
} from './model.js'
import {
  preserveAgyEnginesOnLegacyPut,
  stripAgyFromAgentConfig,
  stripAgyFromEffectiveAgentConfig,
} from './projectAgy.js'

type SystemEngineKey = keyof SystemEnginesConfig

/**
 * 投影掉模型目录（agentConfig.v2 未协商的对端）。
 * 默认模型 `defaultModels` 不受影响；返回新对象，不修改输入。
 */
export function projectModelServiceWithoutModels(model: ModelService): ModelService {
  if (model.models === undefined) return model
  const { models: _models, ...rest } = model
  return rest
}

/** 未协商 agentConfig.v2 的 Web GET：配置里去掉 models。 */
export function projectAgentConfigWithoutModels(config: AgentConfig): AgentConfig {
  if (config.model.models === undefined) return config
  return { ...config, model: projectModelServiceWithoutModels(config.model) }
}

/** 未协商 agentConfig.v2 的 broker：下发的有效配置去掉 models。 */
export function projectEffectiveAgentConfigWithoutModels(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  if (config.model === null || config.model.models === undefined) return config
  return { ...config, model: projectModelServiceWithoutModels(config.model) }
}

/** 未协商 engines.v2 的 Web GET：配置里去掉顶层 systemEngines、engineVersions.agy 与条目 engines.agy（A3）。 */
export function projectAgentConfigWithoutSystemEngines(config: AgentConfig): AgentConfig {
  const withoutAgy = stripAgyFromAgentConfig(config)
  const hasSystem = withoutAgy.systemEngines !== undefined
  const hasAgyVersion = withoutAgy.engineVersions?.agy !== undefined
  if (!hasSystem && !hasAgyVersion) return withoutAgy
  const { systemEngines: _systemEngines, ...rest } = withoutAgy
  if (!hasAgyVersion || rest.engineVersions === undefined) return rest
  const { agy: _agy, ...otherVersions } = rest.engineVersions
  if (Object.keys(otherVersions).length === 0) {
    const { engineVersions: _ev, ...withoutEv } = rest
    return withoutEv
  }
  return { ...rest, engineVersions: otherVersions }
}

/** 未协商 engines.v2 的 broker：apply 的有效配置去掉 systemEngines 与条目 engines.agy（A3/A4）。 */
export function projectEffectiveAgentConfigWithoutSystemEngines(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const withoutAgy = stripAgyFromEffectiveAgentConfig(config)
  if (withoutAgy.systemEngines === undefined) return withoutAgy
  const { systemEngines: _systemEngines, ...rest } = withoutAgy
  return rest
}

/**
 * 删掉 systemEngines 里已不存在的设备键（A3）。`knownDeviceIds` 为 gateway 当前设备集合；
 * devices 变空时去掉该字段。返回新对象，不修改输入。
 */
export function pruneSystemEngineDevices(
  systemEngines: SystemEnginesConfig,
  knownDeviceIds: Iterable<string>,
): SystemEnginesConfig {
  const known = new Set(knownDeviceIds)
  const result: SystemEnginesConfig = {}
  for (const [engine, setting] of Object.entries(systemEngines) as [
    SystemEngineKey,
    SystemEngineSetting | undefined,
  ][]) {
    if (setting === undefined) continue
    if (setting.devices === undefined) {
      result[engine] = { ...setting }
      continue
    }
    const devices = Object.fromEntries(
      Object.entries(setting.devices).filter(([deviceId]) => known.has(deviceId)),
    )
    const { devices: _devices, ...rest } = setting
    result[engine] = Object.keys(devices).length > 0 ? { ...rest, devices } : rest
  }
  return result
}

/** 未协商 engines.v2 的 Web PUT（A3）：保留磁盘上的 systemEngines、engineVersions.agy 与条目 engines.agy 并清理已不存在设备键。 */
export function preserveSystemEnginesOnLegacyPut(
  incoming: AgentConfig,
  stored: Pick<AgentConfig, 'systemEngines' | 'engineVersions'> &
    Partial<Pick<AgentConfig, 'engines' | 'skills' | 'mcp' | 'agents' | 'deviceOverrides'>>,
  knownDeviceIds: Iterable<string>,
): AgentConfig {
  const { systemEngines: _dropped, ...rest } = incoming
  let next: AgentConfig = preserveAgyEnginesOnLegacyPut(rest, stored)
  if (stored.systemEngines !== undefined) {
    next = { ...next, systemEngines: pruneSystemEngineDevices(stored.systemEngines, knownDeviceIds) }
  }
  if (stored.engineVersions?.agy !== undefined) {
    next = {
      ...next,
      engineVersions: {
        ...(next.engineVersions ?? {}),
        agy: stored.engineVersions.agy,
      },
    }
  }
  return next
}

function projectModelCatalogWithoutPricing(
  catalog: ModelCatalog | undefined,
): ModelCatalog | undefined {
  if (catalog === undefined) return undefined
  let changed = false
  const next: ModelCatalog = {}
  for (const engine of MANAGED_ENGINES) {
    const list = catalog[engine]
    if (list === undefined) continue
    next[engine] = list.map(entry => {
      if (entry.pricing === undefined && entry.protocols === undefined) return entry
      changed = true
      const { pricing: _pricing, protocols: _protocols, ...rest } = entry
      return rest
    })
  }
  return changed ? next : catalog
}

function projectModelServiceWithoutPricing(model: ModelService): ModelService {
  const models = projectModelCatalogWithoutPricing(model.models)
  if (models === model.models) return model
  return models === undefined ? model : { ...model, models }
}

/** 未协商 agentConfig.v3 的 Web GET：剥离 providers / engineAuth / engineVersions / opencode 与模型 pricing。 */
export function projectAgentConfigWithoutV3(config: AgentConfig): AgentConfig {
  const model = projectModelServiceWithoutPricing(config.model)
  const hasV3Top =
    config.providers !== undefined ||
    config.engineAuth !== undefined ||
    config.engineVersions !== undefined ||
    config.opencode !== undefined
  const hasEngineAuthOverride = Object.values(config.deviceOverrides).some(map =>
    Object.keys(map).some(key => key.startsWith('engineAuth:')),
  )
  if (!hasV3Top && !hasEngineAuthOverride && model === config.model) return config
  const {
    providers: _providers,
    engineAuth: _engineAuth,
    engineVersions: _engineVersions,
    opencode: _opencode,
    ...rest
  } = config
  const deviceOverrides: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, overrides] of Object.entries(rest.deviceOverrides)) {
    const filtered = Object.fromEntries(
      Object.entries(overrides).filter(([key]) => !key.startsWith('engineAuth:')),
    )
    if (Object.keys(filtered).length > 0) deviceOverrides[deviceId] = filtered
  }
  return { ...rest, model, deviceOverrides }
}

/** 未协商 agentConfig.v3 的 broker：剥离 providers / engineAuth / opencode 与模型 pricing。 */
export function projectEffectiveAgentConfigWithoutV3(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const model = config.model === null ? null : projectModelServiceWithoutPricing(config.model)
  const hasV3Top =
    config.providers !== undefined ||
    config.engineAuth !== undefined ||
    config.opencode !== undefined
  if (!hasV3Top && model === config.model) return config
  const { providers: _providers, engineAuth: _engineAuth, opencode: _opencode, ...rest } = config
  return { ...rest, model }
}

/** 未协商 agentConfig.v3 的 Web PUT：从磁盘保留 providers / engineAuth / engineVersions / opencode 及 pricing。 */
export function preserveAgentConfigV3OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next: AgentConfig = { ...incoming }
  if (stored.providers !== undefined) next = { ...next, providers: stored.providers }
  if (stored.engineAuth !== undefined) next = { ...next, engineAuth: stored.engineAuth }
  if (stored.engineVersions !== undefined) next = { ...next, engineVersions: stored.engineVersions }
  if (stored.opencode !== undefined) next = { ...next, opencode: stored.opencode }
  // 保留磁盘模型目录上的 pricing。
  if (next.model.models !== undefined && stored.model.models !== undefined) {
    const updatedCatalog: ModelCatalog = { ...next.model.models }
    for (const engine of MANAGED_ENGINES) {
      const list = updatedCatalog[engine]
      const storedList = stored.model.models[engine]
      if (list === undefined || storedList === undefined) continue
      const metaById = new Map(
        storedList
          .filter(item => item.pricing !== undefined || item.protocols !== undefined)
          .map(item => [item.id, item]),
      )
      updatedCatalog[engine] = list.map(entry => {
        const prev = metaById.get(entry.id)
        if (prev === undefined) return entry
        const pricing = entry.pricing ?? prev.pricing
        const protocols = entry.protocols ?? prev.protocols
        return {
          ...entry,
          ...(pricing === undefined ? {} : { pricing }),
          ...(protocols === undefined ? {} : { protocols }),
        }
      })
    }
    next = { ...next, model: { ...next.model, models: updatedCatalog } }
  }
  // 保留磁盘设备级的 engineAuth:* 覆盖（与 projectAgentConfigWithoutV3 严格对称）。
  const mergedOverrides: AgentConfig['deviceOverrides'] = { ...next.deviceOverrides }
  let overridesChanged = false
  for (const [deviceId, storedMap] of Object.entries(stored.deviceOverrides)) {
    const preserved = Object.entries(storedMap).filter(([key]) => key.startsWith('engineAuth:'))
    if (preserved.length === 0) continue
    mergedOverrides[deviceId] = {
      ...(mergedOverrides[deviceId] ?? {}),
      ...Object.fromEntries(preserved),
    }
    overridesChanged = true
  }
  if (overridesChanged) next = { ...next, deviceOverrides: mergedOverrides }
  return next
}

/** 未协商 agentConfig.v4 的 Web GET：剥离 builtinSkills、engineAutoUpdate、instructions.byEngine.agy、engines.agy 与 builtinSkill:* 设备覆盖。 */
export function projectAgentConfigWithoutV4(config: AgentConfig): AgentConfig {
  const base = stripAgyFromAgentConfig(config)
  const hasAgyAppend = base.instructions.byEngine?.agy !== undefined
  const hasV4Top = base.builtinSkills !== undefined || base.engineAutoUpdate !== undefined
  const hasBuiltinOverride = Object.values(base.deviceOverrides).some(map =>
    Object.keys(map).some(key => key.startsWith('builtinSkill:')),
  )
  if (!hasAgyAppend && !hasV4Top && !hasBuiltinOverride) return base

  const {
    builtinSkills: _builtinSkills,
    engineAutoUpdate: _engineAutoUpdate,
    ...rest
  } = base

  let instructions = rest.instructions
  if (hasAgyAppend && instructions.byEngine !== undefined) {
    const { agy: _agy, ...otherEngines } = instructions.byEngine
    instructions =
      Object.keys(otherEngines).length > 0
        ? { ...instructions, byEngine: otherEngines }
        : { text: instructions.text }
  }

  let deviceOverrides = rest.deviceOverrides
  if (hasBuiltinOverride) {
    const nextOverrides: AgentConfig['deviceOverrides'] = {}
    for (const [deviceId, overrides] of Object.entries(rest.deviceOverrides)) {
      const filtered = Object.fromEntries(
        Object.entries(overrides).filter(([key]) => !key.startsWith('builtinSkill:')),
      )
      if (Object.keys(filtered).length > 0) nextOverrides[deviceId] = filtered
    }
    deviceOverrides = nextOverrides
  }

  return { ...rest, instructions, deviceOverrides }
}

/** 未协商 agentConfig.v4 的 broker：剥离 effective.builtinSkills、instructions.byEngine.agy 与 engines.agy。 */
export function projectEffectiveAgentConfigWithoutV4(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const base = stripAgyFromEffectiveAgentConfig(config)
  const hasAgyAppend = base.instructions.byEngine?.agy !== undefined
  const hasBuiltinSkills = base.builtinSkills !== undefined
  if (!hasAgyAppend && !hasBuiltinSkills) return base
  const { builtinSkills: _builtinSkills, ...rest } = base
  let instructions = rest.instructions
  if (hasAgyAppend && instructions.byEngine !== undefined) {
    const { agy: _agy, ...otherEngines } = instructions.byEngine
    const { byEngine: _oldByEngine, ...instRest } = instructions
    instructions =
      Object.keys(otherEngines).length > 0
        ? { ...instRest, byEngine: otherEngines }
        : instRest
  }
  return { ...rest, instructions }
}

/** 未协商 agentConfig.v4 的 Web PUT：从磁盘保留 builtinSkills、engineAutoUpdate、byEngine.agy、engines.agy 与 builtinSkill:* 覆盖。 */
export function preserveAgentConfigV4OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next: AgentConfig = preserveAgyEnginesOnLegacyPut({ ...incoming }, stored)
  if (stored.builtinSkills !== undefined) next = { ...next, builtinSkills: stored.builtinSkills }
  if (stored.engineAutoUpdate !== undefined) {
    next = { ...next, engineAutoUpdate: stored.engineAutoUpdate }
  }
  if (stored.instructions.byEngine?.agy !== undefined) {
    next = {
      ...next,
      instructions: {
        ...next.instructions,
        byEngine: {
          ...(next.instructions.byEngine ?? {}),
          agy: stored.instructions.byEngine.agy,
        },
      },
    }
  }
  const mergedOverrides: AgentConfig['deviceOverrides'] = { ...next.deviceOverrides }
  for (const [deviceId, storedMap] of Object.entries(stored.deviceOverrides)) {
    const preserved = Object.entries(storedMap).filter(([key]) => key.startsWith('builtinSkill:'))
    if (preserved.length === 0) continue
    mergedOverrides[deviceId] = {
      ...(mergedOverrides[deviceId] ?? {}),
      ...Object.fromEntries(preserved),
    }
  }
  return { ...next, deviceOverrides: mergedOverrides }
}

function projectProvidersWithoutV6(
  providers: readonly ProviderConfig[] | undefined,
): ProviderConfig[] | undefined {
  if (providers === undefined) return undefined
  let changed = false
  const next = providers.map(provider => {
    if (provider.proxyMode === undefined && provider.proxyUrl === undefined) return provider
    changed = true
    const { proxyMode: _proxyMode, proxyUrl: _proxyUrl, ...rest } = provider
    return rest
  })
  return changed ? next : undefined
}

function projectSkillsWithoutV8(skills: readonly Skill[]): Skill[] | undefined {
  let changed = false
  const next = skills.map(skill => {
    if (skill.onlyDevices === undefined && skill.env === undefined) return skill
    changed = true
    const { onlyDevices: _onlyDevices, env: _env, ...rest } = skill
    return rest
  })
  return changed ? next : undefined
}

function projectSkillSourcesWithoutV8(
  sources: readonly SkillRepoSource[] | undefined,
): SkillRepoSource[] | undefined {
  if (sources === undefined) return undefined
  let changed = false
  const next = sources.map(source => {
    const hasTop = source.devices !== undefined || source.syncDeviceId !== undefined
    const hasSyncedBy = source.lastSync?.syncedByDeviceId !== undefined
    if (!hasTop && !hasSyncedBy) return source
    changed = true
    const { devices: _devices, syncDeviceId: _syncDeviceId, ...rest } = source
    if (!hasSyncedBy || rest.lastSync === undefined) return rest
    const { syncedByDeviceId: _syncedBy, ...lastSyncRest } = rest.lastSync
    return { ...rest, lastSync: lastSyncRest }
  })
  return changed ? next : undefined
}

function projectDeviceOverridesWithoutV8(
  deviceOverrides: AgentConfig['deviceOverrides'],
): AgentConfig['deviceOverrides'] | undefined {
  let changed = false
  const next: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, overrides] of Object.entries(deviceOverrides)) {
    let deviceChanged = false
    const nextOverrides: Record<string, (typeof overrides)[string]> = {}
    for (const [itemKey, override] of Object.entries(overrides)) {
      if (
        itemKey.startsWith('skill:') &&
        override.fields !== undefined &&
        'env' in override.fields
      ) {
        deviceChanged = true
        changed = true
        const { env: _env, ...fieldsRest } = override.fields
        nextOverrides[itemKey] = { ...override, fields: fieldsRest }
      } else {
        nextOverrides[itemKey] = override
      }
    }
    next[deviceId] = deviceChanged ? nextOverrides : overrides
  }
  return changed ? next : undefined
}

/** 未协商 agentConfig.v6 的 Web GET：剥离 providers[*].proxyMode 与 proxyUrl。 */
export function projectAgentConfigWithoutV6(config: AgentConfig): AgentConfig {
  const providers = projectProvidersWithoutV6(config.providers)
  return providers === undefined ? config : { ...config, providers }
}

/** 未协商 agentConfig.v6 的 broker：剥离 effective.providers[*].proxyMode 与 proxyUrl。 */
export function projectEffectiveAgentConfigWithoutV6(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const providers = projectProvidersWithoutV6(config.providers)
  return providers === undefined ? config : { ...config, providers }
}

/** 未协商 agentConfig.v6 的 Web PUT：从磁盘保留已有同 id Provider 的 proxyMode/proxyUrl。 */
export function preserveAgentConfigV6OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  if (incoming.providers === undefined || stored.providers === undefined) return incoming
  const storedById = new Map(
    stored.providers
      .filter(item => item.proxyMode !== undefined || item.proxyUrl !== undefined)
      .map(item => [item.id, item]),
  )
  if (storedById.size === 0) return incoming
  let providersChanged = false
  const providers = incoming.providers.map(provider => {
    const prev = storedById.get(provider.id)
    if (prev === undefined) return provider
    const proxyMode = provider.proxyMode ?? prev.proxyMode
    const proxyUrl = provider.proxyUrl ?? prev.proxyUrl
    if (proxyMode === provider.proxyMode && proxyUrl === provider.proxyUrl) return provider
    providersChanged = true
    return {
      ...provider,
      ...(proxyMode !== undefined ? { proxyMode } : {}),
      ...(proxyUrl !== undefined ? { proxyUrl } : {}),
    }
  })
  return providersChanged ? { ...incoming, providers } : incoming
}

/** 未协商 agentConfig.v7 的 Web GET：剥离顶层 hostAgent。 */
export function projectAgentConfigWithoutV7(config: AgentConfig): AgentConfig {
  if (config.hostAgent === undefined) return config
  const { hostAgent: _hostAgent, ...rest } = config
  return rest
}

/** 未协商 agentConfig.v7 的 broker：剥离 effective.hostAgent。 */
export function projectEffectiveAgentConfigWithoutV7(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  if (config.hostAgent === undefined) return config
  const { hostAgent: _hostAgent, ...rest } = config
  return rest
}

/** 未协商 agentConfig.v7 的 Web PUT：从磁盘保留 hostAgent。 */
export function preserveAgentConfigV7OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  if (stored.hostAgent === undefined || incoming.hostAgent !== undefined) return incoming
  return { ...incoming, hostAgent: stored.hostAgent }
}

/**
 * 未协商 agentConfig.v8 的 Web GET：
 * 剥离 skillSources[*].devices/syncDeviceId/lastSync.syncedByDeviceId、
 * skills[*].onlyDevices/env 与 deviceOverrides[*]['skill:*'].fields.env。
 */
export function projectAgentConfigWithoutV8(config: AgentConfig): AgentConfig {
  const skills = projectSkillsWithoutV8(config.skills)
  const skillSources = projectSkillSourcesWithoutV8(config.skillSources)
  const deviceOverrides = projectDeviceOverridesWithoutV8(config.deviceOverrides)
  if (skills === undefined && skillSources === undefined && deviceOverrides === undefined) {
    return config
  }
  return {
    ...config,
    ...(skills !== undefined ? { skills } : {}),
    ...(skillSources !== undefined ? { skillSources } : {}),
    ...(deviceOverrides !== undefined ? { deviceOverrides } : {}),
  }
}

/** 未协商 agentConfig.v8 的 broker：剥离 effective.skills[*].onlyDevices/env。 */
export function projectEffectiveAgentConfigWithoutV8(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const skills = projectSkillsWithoutV8(config.skills)
  return skills === undefined ? config : { ...config, skills }
}

/**
 * 未协商 agentConfig.v8 的 Web PUT：
 * 从磁盘保留已有同 id SkillRepoSource 的 devices/syncDeviceId/syncedByDeviceId、
 * 同 id Skill 的 onlyDevices/env 以及 deviceOverrides[*]['skill:*'].fields.env。
 */
export function preserveAgentConfigV8OnLegacyPut(
  incoming: AgentConfig,
  stored: AgentConfig,
): AgentConfig {
  let next = incoming
  let changed = false

  if (next.skillSources !== undefined && stored.skillSources !== undefined) {
    const storedSourceById = new Map(stored.skillSources.map(item => [item.id, item]))
    let sourcesChanged = false
    const skillSources = next.skillSources.map(source => {
      const prev = storedSourceById.get(source.id)
      if (prev === undefined) return source
      const devices = source.devices ?? prev.devices
      const syncDeviceId = source.syncDeviceId ?? prev.syncDeviceId
      const syncedByDeviceId =
        source.lastSync !== undefined
          ? (source.lastSync.syncedByDeviceId ?? prev.lastSync?.syncedByDeviceId)
          : undefined
      const lastSyncChanged =
        source.lastSync !== undefined &&
        syncedByDeviceId !== undefined &&
        source.lastSync.syncedByDeviceId === undefined
      if (devices === source.devices && syncDeviceId === source.syncDeviceId && !lastSyncChanged) {
        return source
      }
      sourcesChanged = true
      return {
        ...source,
        ...(devices !== undefined ? { devices } : {}),
        ...(syncDeviceId !== undefined ? { syncDeviceId } : {}),
        ...(lastSyncChanged && source.lastSync !== undefined
          ? { lastSync: { ...source.lastSync, syncedByDeviceId } }
          : {}),
      }
    })
    if (sourcesChanged) {
      next = { ...next, skillSources }
      changed = true
    }
  }

  if (stored.skills.some(item => item.onlyDevices !== undefined || item.env !== undefined)) {
    const storedSkillById = new Map(stored.skills.map(item => [item.id, item]))
    let skillsChanged = false
    const skills = next.skills.map(skill => {
      const prev = storedSkillById.get(skill.id)
      if (prev === undefined) return skill
      const onlyDevices = skill.onlyDevices ?? prev.onlyDevices
      const env = skill.env ?? prev.env
      if (onlyDevices === skill.onlyDevices && env === skill.env) return skill
      skillsChanged = true
      return {
        ...skill,
        ...(onlyDevices !== undefined ? { onlyDevices } : {}),
        ...(env !== undefined ? { env } : {}),
      }
    })
    if (skillsChanged) {
      next = { ...next, skills }
      changed = true
    }
  }

  let overridesChanged = false
  const mergedOverrides: AgentConfig['deviceOverrides'] = { ...next.deviceOverrides }
  for (const [deviceId, storedMap] of Object.entries(stored.deviceOverrides)) {
    const incomingMap = mergedOverrides[deviceId]
    if (incomingMap === undefined) continue
    let deviceUpdated = false
    const nextDeviceMap = { ...incomingMap }
    for (const [itemKey, storedOverride] of Object.entries(storedMap)) {
      if (!itemKey.startsWith('skill:')) continue
      const storedEnv = storedOverride.fields?.env
      if (storedEnv === undefined) continue
      const incomingOverride = nextDeviceMap[itemKey]
      if (incomingOverride?.mode !== 'custom') continue
      if (incomingOverride.fields !== undefined && 'env' in incomingOverride.fields) continue
      deviceUpdated = true
      overridesChanged = true
      nextDeviceMap[itemKey] = {
        ...incomingOverride,
        fields: {
          ...(incomingOverride.fields ?? {}),
          env: storedEnv,
        },
      }
    }
    if (deviceUpdated) mergedOverrides[deviceId] = nextDeviceMap
  }
  if (overridesChanged) {
    next = { ...next, deviceOverrides: mergedOverrides }
    changed = true
  }

  return changed ? next : incoming
}
