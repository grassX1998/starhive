import type { EffectiveAgentConfig } from './effective.js'
import type { AgentConfig, EngineUseMap, SkillRepoSource } from './model.js'

function stripAgyFromEngineUseMap(engines: EngineUseMap): EngineUseMap {
  if (engines.agy === undefined) return engines
  const { agy: _agy, ...rest } = engines
  return rest
}

function stripAgyFromEngineItems<T extends { engines: EngineUseMap }>(
  items: readonly T[],
): { items: T[]; changed: boolean } {
  let changed = false
  const next = items.map(item => {
    const engines = stripAgyFromEngineUseMap(item.engines)
    if (engines === item.engines) return item
    changed = true
    return { ...item, engines }
  })
  return changed ? { items: next, changed: true } : { items: items as T[], changed: false }
}

function stripAgyFromSkillSources(
  sources: readonly SkillRepoSource[] | undefined,
): { sources: SkillRepoSource[] | undefined; changed: boolean } {
  if (sources === undefined) return { sources: undefined, changed: false }
  let changed = false
  const next = sources.map(source => {
    const defaultEngines = stripAgyFromEngineUseMap(source.defaultEngines)
    if (defaultEngines === source.defaultEngines) return source
    changed = true
    return { ...source, defaultEngines }
  })
  return changed
    ? { sources: next, changed: true }
    : { sources: sources as SkillRepoSource[], changed: false }
}

function stripAgyFromDeviceOverrides(deviceOverrides: AgentConfig['deviceOverrides']): {
  deviceOverrides: AgentConfig['deviceOverrides']
  changed: boolean
} {
  let changed = false
  const next: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, overrides] of Object.entries(deviceOverrides)) {
    let devChanged = false
    const nextMap: AgentConfig['deviceOverrides'][string] = {}
    for (const [itemKey, override] of Object.entries(overrides)) {
      const rawEngines = override.fields?.['engines']
      if (
        rawEngines !== undefined &&
        rawEngines !== null &&
        typeof rawEngines === 'object' &&
        !Array.isArray(rawEngines) &&
        'agy' in rawEngines
      ) {
        const { agy: _agy, ...restEngines } = rawEngines as Record<string, unknown>
        const { engines: _oldEngines, ...restFields } = override.fields!
        const nextFields =
          Object.keys(restEngines).length > 0
            ? { ...restFields, engines: restEngines }
            : restFields
        nextMap[itemKey] =
          Object.keys(nextFields).length > 0
            ? { ...override, fields: nextFields }
            : { mode: override.mode }
        devChanged = true
        changed = true
      } else {
        nextMap[itemKey] = override
      }
    }
    next[deviceId] = devChanged ? nextMap : overrides
  }
  return changed ? { deviceOverrides: next, changed: true } : { deviceOverrides, changed: false }
}

/** 剥离 AgentConfig 各处条目与设备覆盖中的 `engines.agy`（供未协商 engines.v2 / agentConfig.v4 的旧端使用）。 */
export function stripAgyFromAgentConfig(config: AgentConfig): AgentConfig {
  const engines = stripAgyFromEngineUseMap(config.engines)
  const skills = stripAgyFromEngineItems(config.skills)
  const mcp = stripAgyFromEngineItems(config.mcp)
  const agents = stripAgyFromEngineItems(config.agents)
  const overrides = stripAgyFromDeviceOverrides(config.deviceOverrides)
  const skillSources = stripAgyFromSkillSources(config.skillSources)
  if (
    engines === config.engines &&
    !skills.changed &&
    !mcp.changed &&
    !agents.changed &&
    !overrides.changed &&
    !skillSources.changed
  ) {
    return config
  }
  return {
    ...config,
    engines,
    skills: skills.items,
    mcp: mcp.items,
    agents: agents.items,
    deviceOverrides: overrides.deviceOverrides,
    ...(skillSources.sources !== undefined ? { skillSources: skillSources.sources } : {}),
  }
}

/** 剥离 EffectiveAgentConfig 各处条目中的 `engines.agy`（供旧 broker apply 投影使用）。 */
export function stripAgyFromEffectiveAgentConfig(
  config: EffectiveAgentConfig,
): EffectiveAgentConfig {
  const engines = stripAgyFromEngineUseMap(config.engines)
  const skills = stripAgyFromEngineItems(config.skills)
  const mcp = stripAgyFromEngineItems(config.mcp)
  const agents = stripAgyFromEngineItems(config.agents)
  if (engines === config.engines && !skills.changed && !mcp.changed && !agents.changed) {
    return config
  }
  return {
    ...config,
    engines,
    skills: skills.items,
    mcp: mcp.items,
    agents: agents.items,
  }
}

function preserveAgyOnItems<T extends { id: string; engines: EngineUseMap }>(
  incoming: readonly T[],
  stored: readonly T[] | undefined,
): T[] {
  if (stored === undefined || stored.length === 0) return incoming as T[]
  const agyById = new Map<string, NonNullable<EngineUseMap['agy']>>()
  for (const item of stored) {
    if (item.engines.agy !== undefined) agyById.set(item.id, item.engines.agy)
  }
  if (agyById.size === 0) return incoming as T[]
  let changed = false
  const next = incoming.map(item => {
    if (item.engines.agy !== undefined) return item
    const agy = agyById.get(item.id)
    if (agy === undefined) return item
    changed = true
    return { ...item, engines: { ...item.engines, agy } }
  })
  return changed ? next : (incoming as T[])
}

/** 旧 Web PUT 时从磁盘保留顶层/条目/设备覆盖上的 `engines.agy`。 */
export function preserveAgyEnginesOnLegacyPut(
  incoming: AgentConfig,
  stored: Partial<Pick<AgentConfig, 'engines' | 'skills' | 'mcp' | 'agents' | 'deviceOverrides'>>,
): AgentConfig {
  let next = incoming
  if (incoming.engines.agy === undefined && stored.engines?.agy !== undefined) {
    next = { ...next, engines: { ...next.engines, agy: stored.engines.agy } }
  }
  const skills = preserveAgyOnItems(next.skills, stored.skills)
  const mcp = preserveAgyOnItems(next.mcp, stored.mcp)
  const agents = preserveAgyOnItems(next.agents, stored.agents)
  if (skills !== next.skills || mcp !== next.mcp || agents !== next.agents) {
    next = { ...next, skills, mcp, agents }
  }
  if (stored.deviceOverrides !== undefined) {
    let overridesChanged = false
    const mergedOverrides: AgentConfig['deviceOverrides'] = { ...next.deviceOverrides }
    for (const [deviceId, storedMap] of Object.entries(stored.deviceOverrides)) {
      const incomingMap = mergedOverrides[deviceId]
      if (incomingMap === undefined) continue
      let devChanged = false
      const nextDevMap = { ...incomingMap }
      for (const [itemKey, storedOv] of Object.entries(storedMap)) {
        const storedEngines = storedOv.fields?.['engines']
        if (
          storedEngines === undefined ||
          storedEngines === null ||
          typeof storedEngines !== 'object' ||
          Array.isArray(storedEngines) ||
          !('agy' in storedEngines)
        ) {
          continue
        }
        const incOv = nextDevMap[itemKey]
        if (incOv === undefined) continue
        const incEngines = incOv.fields?.['engines']
        if (
          incEngines !== undefined &&
          incEngines !== null &&
          typeof incEngines === 'object' &&
          !Array.isArray(incEngines) &&
          'agy' in incEngines
        ) {
          continue
        }
        const mergedEngines = {
          ...(incEngines !== undefined && incEngines !== null && typeof incEngines === 'object'
            ? (incEngines as Record<string, unknown>)
            : {}),
          agy: (storedEngines as Record<string, unknown>)['agy'],
        }
        nextDevMap[itemKey] = {
          ...incOv,
          fields: { ...(incOv.fields ?? {}), engines: mergedEngines },
        }
        devChanged = true
        overridesChanged = true
      }
      if (devChanged) mergedOverrides[deviceId] = nextDevMap
    }
    if (overridesChanged) next = { ...next, deviceOverrides: mergedOverrides }
  }
  return next
}
