import { ENGINE_NAMES } from '@starhive/protocol'
import type {
  AgentConfig,
  AgentText,
  EngineName,
  EngineStatusMap,
} from '@starhive/protocol'

import {
  ENGINES,
  isGlobalScope,
  itemKey,
  listFor,
  textValue,
  type Scope,
} from './items'
import { engineAuthInScope, providersOf } from './providers'

export type SystemEngineDeviceChoice = 'inherit' | 'on' | 'off'

export function systemEngineGlobalEnabled(config: AgentConfig, engine: 'agy'): boolean {
  return config.engines[engine].enabled
}

export function systemEngineDeviceChoice(
  config: AgentConfig,
  engine: 'agy',
  deviceId: string,
): SystemEngineDeviceChoice {
  const ov = config.deviceOverrides[deviceId]?.[`engine:${engine}`]
  if (ov === undefined || ov.mode === 'inherit') return 'inherit'
  if (ov.mode === 'off') return 'off'
  const enabled = ov.fields?.enabled
  if (typeof enabled !== 'boolean') return 'inherit'
  return enabled ? 'on' : 'off'
}

export function systemEngineEnabledIn(config: AgentConfig, engine: 'agy', scope: Scope): boolean {
  if (isGlobalScope(scope)) return config.engines[engine].enabled
  const choice = systemEngineDeviceChoice(config, engine, scope)
  if (choice === 'inherit') return config.engines[engine].enabled
  return choice === 'on'
}

export function withSystemEngineEnabled(
  config: AgentConfig,
  engine: 'agy',
  enabled: boolean,
): AgentConfig {
  return {
    ...config,
    engines: {
      ...config.engines,
      [engine]: { ...config.engines[engine], enabled },
    },
  }
}

export function withSystemEngineDevice(
  config: AgentConfig,
  engine: 'agy',
  deviceId: string,
  choice: SystemEngineDeviceChoice,
): AgentConfig {
  const key = `engine:${engine}`
  const deviceMap = { ...(config.deviceOverrides[deviceId] ?? {}) }
  if (choice === 'inherit') {
    delete deviceMap[key]
  } else {
    deviceMap[key] = { mode: 'custom', fields: { enabled: choice === 'on' } }
  }
  const nextOverrides = { ...config.deviceOverrides }
  if (Object.keys(deviceMap).length === 0) delete nextOverrides[deviceId]
  else nextOverrides[deviceId] = deviceMap
  return { ...config, deviceOverrides: nextOverrides }
}

/** 判断指定范围（全局或某台设备）上某 Agent 引擎是否启用（三引擎完全对称）。 */
export function deviceEngineEnabled(
  config: AgentConfig,
  scope: Scope,
  engine: EngineName,
): boolean {
  if (engine === 'agy') return systemEngineEnabledIn(config, 'agy', scope)
  return engineAuthInScope(config, scope, engine).enabled
}

export function enabledEnginesForDevice(
  config: AgentConfig | null | undefined,
  deviceId: string,
): ReadonlySet<EngineName> | undefined {
  if (config === null || config === undefined) return undefined
  const enabled = new Set<EngineName>()
  for (const engine of ENGINE_NAMES) {
    if (deviceEngineEnabled(config, deviceId, engine)) enabled.add(engine)
  }
  return enabled
}

export function withDeviceEngineEnabled(
  config: AgentConfig,
  deviceId: string,
  engine: EngineName,
  enabled: boolean,
): AgentConfig {
  const globalEnabled = config.engines[engine].enabled
  const key = `engine:${engine}`
  const deviceMap = { ...(config.deviceOverrides[deviceId] ?? {}) }
  const prev = deviceMap[key]

  if (prev?.mode === 'custom') {
    const nextFields: Record<string, unknown> = { ...(prev.fields ?? {}) }
    if (enabled === globalEnabled) delete nextFields.enabled
    else nextFields.enabled = enabled
    if (Object.keys(nextFields).length === 0) delete deviceMap[key]
    else deviceMap[key] = { mode: 'custom', fields: nextFields }
  } else if (enabled === globalEnabled) {
    delete deviceMap[key]
  } else if (!enabled) {
    deviceMap[key] = { mode: 'off' }
  } else {
    deviceMap[key] = { mode: 'custom', fields: { enabled: true } }
  }

  const nextOverrides = { ...config.deviceOverrides }
  if (Object.keys(deviceMap).length === 0) delete nextOverrides[deviceId]
  else nextOverrides[deviceId] = deviceMap
  return { ...config, deviceOverrides: nextOverrides }
}

export function withInstructions(
  config: AgentConfig,
  scope: Scope,
  patch: { text?: AgentText; operation?: 'append' | 'replace' },
): AgentConfig {
  if (isGlobalScope(scope)) {
    return {
      ...config,
      instructions: {
        ...config.instructions,
        ...(patch.text === undefined ? {} : { text: patch.text }),
      },
    }
  }
  const current = config.deviceOverrides[scope]?.instructions
  const fields = { ...(current?.mode === 'custom' ? (current.fields ?? {}) : {}) }
  if (patch.text !== undefined) fields.text = patch.text
  if (patch.operation !== undefined) fields.operation = patch.operation
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: {
        ...(config.deviceOverrides[scope] ?? {}),
        instructions: { mode: 'custom', fields },
      },
    },
  }
}

export function changedKeys(saved: AgentConfig, draft: AgentConfig): string[] {
  const keys = new Set<string>()
  const equal = (left: unknown, right: unknown): boolean =>
    JSON.stringify(left) === JSON.stringify(right)
  if (!equal(saved.providers, draft.providers)) keys.add('providers')
  if (!equal(saved.engines, draft.engines)) keys.add('engines')
  if (!equal(saved.engineUpdate, draft.engineUpdate)) keys.add('engineUpdate')
  if (!equal(saved.instructions, draft.instructions)) keys.add('instructions')
  if (!equal(saved.skillSources, draft.skillSources)) keys.add('skillSources')
  if (!equal(saved.hostAgent, draft.hostAgent)) keys.add('hostAgent')
  for (const kind of ['skill', 'mcp'] as const) {
    const before = listFor(saved, kind)
    const after = listFor(draft, kind)
    const ids = new Set([...before.map(item => item.id), ...after.map(item => item.id)])
    for (const id of ids) {
      const left = before.find(item => item.id === id)
      const right = after.find(item => item.id === id)
      if (!equal(left, right)) keys.add(itemKey(kind, id))
    }
  }
  for (const [deviceId, overrides] of Object.entries(draft.deviceOverrides)) {
    if (!equal(saved.deviceOverrides[deviceId], overrides)) keys.add(`device:${deviceId}`)
  }
  for (const deviceId of Object.keys(saved.deviceOverrides)) {
    if (!equal(saved.deviceOverrides[deviceId], draft.deviceOverrides[deviceId])) {
      keys.add(`device:${deviceId}`)
    }
  }
  return [...keys]
}

export function isEmptyConfig(config: AgentConfig): boolean {
  return (
    config.rev === 0 &&
    (config.providers === undefined || config.providers.length === 0) &&
    config.engineUpdate === undefined &&
    (config.skillSources === undefined || config.skillSources.length === 0) &&
    config.hostAgent === undefined &&
    config.skills.length === 0 &&
    config.mcp.length === 0 &&
    textValue(config.instructions.text) === '' &&
    Object.keys(config.deviceOverrides).length === 0
  )
}

export function emptyAgentConfig(now: string): AgentConfig {
  return {
    rev: 0,
    updatedAt: now,
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider' },
      dsh: { enabled: true, authMode: 'provider' },
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    deviceOverrides: {},
  }
}

export function requiredProviderSecretIds(config: AgentConfig, scope: Scope): string[] {
  const providers = providersOf(config)
  if (providers.length === 0) return []
  const used = new Set<string>()
  for (const engine of ENGINES) {
    const auth = engineAuthInScope(config, scope, engine)
    if (!auth.enabled || auth.mode !== 'provider') continue
    const provider =
      providers.find(item => item.id === auth.providerId) ?? providers[0]
    if (provider !== undefined) used.add(provider.keySecret.secretId)
  }
  return [...used]
}

export function engineStatusOf(
  deviceEngines: EngineStatusMap | undefined,
  liveEngines: EngineStatusMap | undefined,
): EngineStatusMap | undefined {
  return liveEngines ?? deviceEngines
}
