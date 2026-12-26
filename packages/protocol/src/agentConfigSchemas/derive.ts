import {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  getAgentPlugin,
  pluginCompat,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
  type EngineNpmDistTag,
} from '../agentPlugins/index.js'
import type { ChatEngine } from '../chat.js'
import { MANAGED_ENGINES, type EngineName, type ManagedEngine } from '../engines.js'
import type {
  AgentConfig,
  EngineAuthConfig,
  McpServer,
  ProviderConfig,
  Skill,
  Subagent,
  SystemEngineSetting,
  SystemEnginesConfig,
} from './model.js'

function deriveProviderId(name: string): string {
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
  return normalized.length > 0 ? normalized.slice(0, 64) : 'magpie'
}

/**
 * 读取生效的 Provider 列表（向后兼容旧 `config.model`）：
 * 优先返回 `config.providers`（非空时）；否则若 `model` 已配置（非占位 `'未配置'`），
 * 自动把 `model` 派生为第 1 个 Provider；空配置返回 `[]`。
 */
export function effectiveProvidersOf(
  config: Pick<AgentConfig, 'model' | 'providers'>,
): ProviderConfig[] {
  if (config.providers !== undefined && config.providers.length > 0) {
    return config.providers
  }
  if (config.model.name === '未配置' && Object.keys(config.model.defaultModels).length === 0) {
    return []
  }
  return [
    {
      id: deriveProviderId(config.model.name),
      name: config.model.name,
      baseUrl: config.model.baseUrl,
      keySecret: config.model.keySecret,
      ...(config.model.models !== undefined ? { models: config.model.models } : {}),
    },
  ]
}

/**
 * 解析每个托管引擎的接入模式（`provider` | `subscription`）：
 * 优先使用 `config.engineAuth?.[engine]`；缺失时回退为走第 1 个 Provider + `model.defaultModels[engine]`。
 */
export function effectiveEngineAuthOf(
  config: Pick<AgentConfig, 'model' | 'providers' | 'engineAuth'>,
): Record<ManagedEngine, EngineAuthConfig> {
  const providers = effectiveProvidersOf(config)
  const primaryId = providers[0]?.id
  const result = {} as Record<ManagedEngine, EngineAuthConfig>
  for (const engine of MANAGED_ENGINES) {
    const explicit = config.engineAuth?.[engine]
    if (explicit !== undefined) {
      result[engine] = {
        mode: explicit.mode,
        ...(explicit.mode === 'provider' && (explicit.providerId ?? primaryId) !== undefined
          ? { providerId: explicit.providerId ?? primaryId }
          : {}),
        ...(explicit.defaultModel !== undefined ? { defaultModel: explicit.defaultModel } : {}),
      }
      continue
    }
    const defaultModel = config.model.defaultModels[engine]
    result[engine] = {
      mode: 'provider',
      ...(primaryId !== undefined ? { providerId: primaryId } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    }
  }
  return result
}

/**
 * 同步回写兼容字段 `config.model`：保持未升级的旧 Broker / 旧 Web 与主 Provider 一致。
 * `providers` 缺失或为空时原样返回。
 */
export function syncLegacyModelFromProviders(config: AgentConfig): AgentConfig {
  const providers = config.providers
  if (providers === undefined || providers.length === 0) return config
  const auth = effectiveEngineAuthOf(config)
  const preferredProviderId = MANAGED_ENGINES.map(engine => auth[engine]).find(
    item => item.mode === 'provider' && item.providerId !== undefined,
  )?.providerId
  const primary = providers.find(item => item.id === preferredProviderId) ?? providers[0]!
  const defaultModels: AgentConfig['model']['defaultModels'] = {}
  for (const engine of MANAGED_ENGINES) {
    const entry = auth[engine]
    if (entry.mode === 'provider' && entry.providerId === primary.id) {
      if (entry.defaultModel !== undefined) defaultModels[engine] = entry.defaultModel
    } else if (
      config.engineAuth?.[engine] === undefined &&
      config.model.defaultModels[engine] !== undefined
    ) {
      defaultModels[engine] = config.model.defaultModels[engine]
    }
  }
  return {
    ...config,
    model: {
      name: primary.name,
      baseUrl: primary.baseUrl,
      keySecret: primary.keySecret,
      defaultModels,
      ...(primary.models !== undefined ? { models: primary.models } : {}),
    },
  }
}

// ---------------------------------------------------------------------------
// 兼容规则（委托给各 Agent 插件描述；web 提示与 broker 转换共用同一套纯函数）
// ---------------------------------------------------------------------------

export {
  AGENT_CONFIG_ITEM_KINDS,
  ENGINE_COMPAT_LEVELS,
  ENGINE_COMPAT_REASONS,
  type AgentConfigItemKind,
  type EngineCompatLevel,
  type EngineCompatReason,
  type EngineCompatResult,
}

export function engineCompat(
  kind: AgentConfigItemKind,
  item: Skill | McpServer | Subagent,
  engine: ChatEngine,
): EngineCompatResult {
  return pluginCompat(kind, item, engine)
}

/**
 * 删掉 systemEngines 里已不存在的设备键；devices 变空时去掉该字段。返回新对象，不修改输入。
 */
export function pruneSystemEngineDevices(
  systemEngines: SystemEnginesConfig,
  knownDeviceIds: Iterable<string>,
): SystemEnginesConfig {
  const known = new Set(knownDeviceIds)
  const result: SystemEnginesConfig = {}
  for (const [engine, setting] of Object.entries(systemEngines) as [
    keyof SystemEnginesConfig,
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

/** 判断某引擎是否在全局自动热更新开启时默认纳入（由插件声明 `lifecycle.autoUpdateDefault` 派生）。 */
export function isDefaultAutoUpdateEngine(engine: EngineName): boolean {
  return getAgentPlugin(engine).lifecycle.autoUpdateDefault === true
}

/** 解析某引擎的 npm distTag 通道（按插件显式配置 → 插件默认 distTag → undefined）。 */
export function resolveEngineAutoUpdateDistTag(
  config: Pick<AgentConfig, 'engineAutoUpdate'>,
  engine: EngineName,
): EngineNpmDistTag | undefined {
  const spec = getAgentPlugin(engine).lifecycle.npmPackage
  if (spec === undefined) return undefined
  const configured = config.engineAutoUpdate?.byEngine?.[engine]?.distTag
  if (configured !== undefined && spec.distTags.includes(configured)) {
    return configured
  }
  return spec.defaultDistTag
}

/** 某 Agent 插件是否启用了版本自动热更新（按插件显式覆盖 → 全局总开关开启时默认启用 autoUpdateDefault 插件 → false）。 */
export function isEngineAutoUpdateEnabled(
  config: Pick<AgentConfig, 'engineAutoUpdate'>,
  engine: EngineName,
): boolean {
  const autoUpdate = config.engineAutoUpdate
  if (autoUpdate === undefined) return false
  const explicit = autoUpdate.byEngine?.[engine]?.enabled
  if (explicit !== undefined) return explicit
  if (!autoUpdate.enabled) return false
  return isDefaultAutoUpdateEngine(engine)
}
