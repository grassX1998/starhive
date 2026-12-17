import {
  ENGINE_NAMES,
  isManagedEngine,
  resolveSystemEngineEnabled,
} from '@starhive/protocol'
import type {
  AgentConfig,
  AgentText,
  EngineName,
  EngineStatusMap,
  ManagedEngine,
  ModelEntry,
  SystemEngine,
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

/** 某设备上系统引擎的覆盖三态：跟随全局 / 启用 / 停用。 */
export type SystemEngineDeviceChoice = 'inherit' | 'on' | 'off'

/** 系统引擎全局开关（缺省 = 启用，A3）。 */
export function systemEngineGlobalEnabled(config: AgentConfig, engine: SystemEngine): boolean {
  return config.systemEngines?.[engine]?.enabled ?? true
}

/** 系统引擎在某设备上的覆盖选择；没有写覆盖即跟随全局。 */
export function systemEngineDeviceChoice(
  config: AgentConfig,
  engine: SystemEngine,
  deviceId: string,
): SystemEngineDeviceChoice {
  const enabled = config.systemEngines?.[engine]?.devices?.[deviceId]?.enabled
  if (enabled === undefined) return 'inherit'
  return enabled ? 'on' : 'off'
}

/** 系统引擎在某个范围上的实际启停：全局范围看全局开关，设备范围按「设备覆盖 → 全局 → 启用」。 */
export function systemEngineEnabledIn(config: AgentConfig, engine: SystemEngine, scope: Scope): boolean {
  return isGlobalScope(scope)
    ? systemEngineGlobalEnabled(config, engine)
    : resolveSystemEngineEnabled(config, engine, scope)
}

/** 设置系统引擎全局开关；保留已有的设备覆盖。 */
export function withSystemEngineEnabled(
  config: AgentConfig,
  engine: SystemEngine,
  enabled: boolean,
): AgentConfig {
  const current = config.systemEngines?.[engine]
  return {
    ...config,
    systemEngines: {
      ...(config.systemEngines ?? {}),
      [engine]: { ...(current ?? {}), enabled },
    },
  }
}

/**
 * 设置系统引擎在某设备上的覆盖；`inherit` 删掉该设备键。尚未写过全局开关时按缺省启用补上，
 * 这样存下的结构总是完整的 `{ enabled, devices? }`。
 */
export function withSystemEngineDevice(
  config: AgentConfig,
  engine: SystemEngine,
  deviceId: string,
  choice: SystemEngineDeviceChoice,
): AgentConfig {
  const current = config.systemEngines?.[engine]
  const devices = { ...(current?.devices ?? {}) }
  if (choice === 'inherit') delete devices[deviceId]
  else devices[deviceId] = { enabled: choice === 'on' }
  const { devices: _previous, ...rest } = current ?? { enabled: true }
  return {
    ...config,
    systemEngines: {
      ...(config.systemEngines ?? {}),
      [engine]: { ...rest, ...(Object.keys(devices).length === 0 ? {} : { devices }) },
    },
  }
}

/** 判断指定范围（全局或某台设备）上某 Agent 引擎是否启用（统一覆盖托管引擎与系统引擎）。 */
export function deviceEngineEnabled(
  config: AgentConfig,
  scope: Scope,
  engine: EngineName,
): boolean {
  if (isManagedEngine(engine)) {
    return engineAuthInScope(config, scope, engine).enabled
  }
  return systemEngineEnabledIn(config, engine as SystemEngine, scope)
}

/** 计算指定设备上已启用的引擎集合；配置尚未加载时返回 undefined（表示不限制）。 */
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

/**
 * 切换某台设备对指定 Agent 引擎的启用/停用状态（统一处理托管引擎与系统引擎）：
 * - 与全局设置一致且无其他设备自定义字段时自动清理冗余覆盖，回到跟随全局；
 * - 托管引擎若存在其他自定义字段（mode / providerId / defaultModel），保留这些字段仅更新 `fields.enabled`；
 * - 同时支持「全局启用 + 单机停用」与「全局停用 + 单机启用」。
 */
export function withDeviceEngineEnabled(
  config: AgentConfig,
  deviceId: string,
  engine: EngineName,
  enabled: boolean,
): AgentConfig {
  if (!isManagedEngine(engine)) {
    const sysEngine = engine as SystemEngine
    const globalEnabled = systemEngineGlobalEnabled(config, sysEngine)
    return withSystemEngineDevice(
      config,
      sysEngine,
      deviceId,
      enabled === globalEnabled ? 'inherit' : enabled ? 'on' : 'off',
    )
  }

  const globalEnabled = config.engines[engine]?.enabled ?? true
  const key = `engineAuth:${engine}`
  const deviceMap = { ...(config.deviceOverrides[deviceId] ?? {}) }
  const prev = deviceMap[key]

  if (prev?.mode === 'custom') {
    const nextFields: Record<string, unknown> = { ...(prev.fields ?? {}) }
    if (enabled === globalEnabled) {
      delete nextFields.enabled
    } else {
      nextFields.enabled = enabled
    }
    if (Object.keys(nextFields).length === 0) {
      delete deviceMap[key]
    } else {
      deviceMap[key] = { mode: 'custom', fields: nextFields }
    }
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

/** 设备指令覆盖：append / replace；未选设备时写全局正文。 */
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

export function withInstructionEngineAppend(
  config: AgentConfig,
  engine: EngineName,
  text: string,
): AgentConfig {
  const byEngine = { ...(config.instructions.byEngine ?? {}) }
  if (text === '') delete byEngine[engine]
  else byEngine[engine] = { append: text }
  return {
    ...config,
    instructions: {
      text: config.instructions.text,
      ...(Object.keys(byEngine).length === 0 ? {} : { byEngine }),
    },
  }
}

export function withModelField(config: AgentConfig, field: string, value: unknown): AgentConfig {
  return { ...config, model: { ...config.model, [field]: value } as AgentConfig['model'] }
}

export function withDefaultModel(
  config: AgentConfig,
  engine: ManagedEngine,
  alias: string | undefined,
): AgentConfig {
  const defaultModels = { ...config.model.defaultModels }
  if (alias === undefined || alias === '') delete defaultModels[engine]
  else defaultModels[engine] = alias
  return { ...config, model: { ...config.model, defaultModels } }
}

/** agentConfig.v2：替换某个引擎的可选模型目录；空数组等价于删除该引擎的条目。 */
export function withModelCatalog(
  config: AgentConfig,
  engine: ManagedEngine,
  entries: readonly ModelEntry[],
): AgentConfig {
  const models = { ...(config.model.models ?? {}) }
  if (entries.length === 0) delete models[engine]
  else models[engine] = [...entries]
  const { models: _previous, ...rest } = config.model
  return {
    ...config,
    model: {
      ...rest,
      ...(Object.keys(models).length === 0 ? {} : { models }),
    } as AgentConfig['model'],
  }
}

/** 顶层条目差异；用于保存条计数与「切换范围不丢失」。 */
export function changedKeys(saved: AgentConfig, draft: AgentConfig): string[] {
  const keys = new Set<string>()
  const equal = (left: unknown, right: unknown): boolean =>
    JSON.stringify(left) === JSON.stringify(right)
  if (!equal(saved.model, draft.model)) keys.add('model')
  if (!equal(saved.providers, draft.providers)) keys.add('providers')
  if (!equal(saved.engineAuth, draft.engineAuth)) keys.add('engineAuth')
  if (!equal(saved.engines, draft.engines)) keys.add('engines')
  if (!equal(saved.engineVersions, draft.engineVersions)) keys.add('engineVersions')
  if (!equal(saved.engineAutoUpdate, draft.engineAutoUpdate)) keys.add('engineAutoUpdate')
  if (!equal(saved.opencode, draft.opencode)) keys.add('opencode')
  if (!equal(saved.instructions, draft.instructions)) keys.add('instructions')
  if (!equal(saved.systemEngines, draft.systemEngines)) keys.add('systemEngines')
  if (!equal(saved.builtinSkills, draft.builtinSkills)) keys.add('builtinSkills')
  if (!equal(saved.skillSources, draft.skillSources)) keys.add('skillSources')
  if (!equal(saved.hostAgent, draft.hostAgent)) keys.add('hostAgent')
  for (const kind of ['skill', 'mcp', 'agent'] as const) {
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
    config.model.name === '' &&
    config.model.baseUrl === '' &&
    (config.providers === undefined || config.providers.length === 0) &&
    config.engineAuth === undefined &&
    config.engineVersions === undefined &&
    config.engineAutoUpdate === undefined &&
    config.opencode === undefined &&
    config.builtinSkills === undefined &&
    (config.skillSources === undefined || config.skillSources.length === 0) &&
    config.hostAgent === undefined &&
    config.skills.length === 0 &&
    config.mcp.length === 0 &&
    config.agents.length === 0 &&
    textValue(config.instructions.text) === '' &&
    Object.keys(config.deviceOverrides).length === 0
  )
}

export function emptyAgentConfig(now: string): AgentConfig {
  return {
    rev: 0,
    updatedAt: now,
    model: {
      name: '',
      baseUrl: '',
      keySecret: { secretId: 'model.key' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
      dsh: { enabled: true },
    },
    deviceOverrides: {},
  }
}

/** 当前作用域内被选为 `provider` 模式且启用的引擎所引用的密钥 ID（用于缺失密钥提示）。 */
export function requiredProviderSecretIds(config: AgentConfig, scope: Scope): string[] {
  const providers = providersOf(config)
  if (providers.length === 0) return [config.model.keySecret.secretId]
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
