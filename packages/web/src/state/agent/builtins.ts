import {
  AGENT_PLUGINS,
  ENGINE_NAMES,
  SYSTEM_SKILLS,
  getAgentPlugin,
  isDefaultAutoUpdateEngine,
  isEngineAutoUpdateEnabled,
  renderSystemSkillBrief,
  resolveEngineAutoUpdateDistTag,
  type AgentConfig,
  type BuiltinSkillSetting,
  type EngineAutoUpdateConfig,
  type EngineName,
  type EngineNpmDistTag,
  type Subagent,
} from '@starhive/protocol'

import type { DeviceOverrideMode } from './providers'

export type PluginAutoUpdateChoice = 'inherit' | 'on' | 'off'

export interface BuiltinSkillScopeState {
  overrideMode: 'global' | DeviceOverrideMode
  enabled: boolean
  engines: Record<EngineName, boolean>
}

export function builtinSkillItemKey(skillId: string): string {
  return `builtinSkill:${skillId}`
}

/** 计算内置 Skill 在全局或指定设备范围下的生效启停态。 */
export function builtinSkillStateInScope(
  config: AgentConfig,
  scope: 'global' | string,
  skillId: string,
): BuiltinSkillScopeState {
  const globalSetting = config.builtinSkills?.[skillId]
  const globalEnabled = globalSetting?.enabled ?? true
  const globalEngines = Object.fromEntries(
    ENGINE_NAMES.map(engine => [engine, globalSetting?.engines?.[engine]?.enabled ?? true]),
  ) as Record<EngineName, boolean>

  if (scope === 'global') {
    return {
      overrideMode: 'global',
      enabled: globalEnabled,
      engines: globalEngines,
    }
  }

  const override = config.deviceOverrides[scope]?.[builtinSkillItemKey(skillId)]
  if (override === undefined || override.mode === 'inherit') {
    return {
      overrideMode: 'inherit',
      enabled: globalEnabled,
      engines: globalEngines,
    }
  }
  if (override.mode === 'off') {
    return {
      overrideMode: 'off',
      enabled: false,
      engines: Object.fromEntries(ENGINE_NAMES.map(engine => [engine, false])) as Record<
        EngineName,
        boolean
      >,
    }
  }

  const fields = (override.fields ?? {}) as BuiltinSkillSetting
  const enabled = fields.enabled ?? globalEnabled
  const engines = Object.fromEntries(
    ENGINE_NAMES.map(engine => [
      engine,
      fields.engines?.[engine]?.enabled ?? globalEngines[engine],
    ]),
  ) as Record<EngineName, boolean>
  return {
    overrideMode: 'custom',
    enabled,
    engines,
  }
}

function cleanBuiltinSkillSetting(setting: BuiltinSkillSetting): BuiltinSkillSetting | undefined {
  const engines: NonNullable<BuiltinSkillSetting['engines']> = {}
  for (const engine of ENGINE_NAMES) {
    const val = setting.engines?.[engine]?.enabled
    if (val === false) engines[engine] = { enabled: false }
  }
  const hasEngineFalse = Object.keys(engines).length > 0
  const enabledFalse = setting.enabled === false
  if (!enabledFalse && !hasEngineFalse) return undefined
  return {
    ...(enabledFalse ? { enabled: false } : {}),
    ...(hasEngineFalse ? { engines } : {}),
  }
}

export function withBuiltinSkillToggle(
  config: AgentConfig,
  scope: 'global' | string,
  skillId: string,
  patch: { enabled?: boolean; engine?: EngineName; engineEnabled?: boolean },
): AgentConfig {
  if (scope === 'global') {
    const current = config.builtinSkills?.[skillId] ?? {}
    const nextEngines = { ...(current.engines ?? {}) }
    if (patch.engine !== undefined && patch.engineEnabled !== undefined) {
      if (patch.engineEnabled) delete nextEngines[patch.engine]
      else nextEngines[patch.engine] = { enabled: false }
    }
    const candidate: BuiltinSkillSetting = {
      ...(patch.enabled !== undefined
        ? { enabled: patch.enabled }
        : current.enabled !== undefined
          ? { enabled: current.enabled }
          : {}),
      ...(Object.keys(nextEngines).length > 0 ? { engines: nextEngines } : {}),
    }
    const cleaned = cleanBuiltinSkillSetting(candidate)
    const nextMap = { ...(config.builtinSkills ?? {}) }
    if (cleaned === undefined) delete nextMap[skillId]
    else nextMap[skillId] = cleaned
    if (Object.keys(nextMap).length === 0) {
      const { builtinSkills: _dropped, ...rest } = config
      return rest
    }
    return { ...config, builtinSkills: nextMap }
  }

  const key = builtinSkillItemKey(skillId)
  const existing = config.deviceOverrides[scope]?.[key]
  const baseFields = (
    existing?.mode === 'custom' ? (existing.fields ?? {}) : {}
  ) as BuiltinSkillSetting
  const nextEngines = { ...(baseFields.engines ?? {}) }
  if (patch.engine !== undefined && patch.engineEnabled !== undefined) {
    nextEngines[patch.engine] = { enabled: patch.engineEnabled }
  }
  const nextFields: BuiltinSkillSetting = {
    ...baseFields,
    ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
    ...(Object.keys(nextEngines).length > 0 ? { engines: nextEngines } : {}),
  }
  return {
    ...config,
    deviceOverrides: {
      ...config.deviceOverrides,
      [scope]: {
        ...(config.deviceOverrides[scope] ?? {}),
        [key]: { mode: 'custom', fields: nextFields },
      },
    },
  }
}

export function withBuiltinSkillDeviceMode(
  config: AgentConfig,
  scope: 'global' | string,
  skillId: string,
  mode: DeviceOverrideMode,
): AgentConfig {
  if (scope === 'global') return config
  const key = builtinSkillItemKey(skillId)
  const current = config.deviceOverrides[scope]?.[key]
  const nextScopeMap = { ...(config.deviceOverrides[scope] ?? {}) }
  if (mode === 'inherit') {
    delete nextScopeMap[key]
  } else if (mode === 'off') {
    nextScopeMap[key] = { mode: 'off' }
  } else {
    nextScopeMap[key] = {
      mode: 'custom',
      fields: current?.mode === 'custom' ? (current.fields ?? {}) : {},
    }
  }
  const nextOverrides = { ...config.deviceOverrides }
  if (Object.keys(nextScopeMap).length === 0) delete nextOverrides[scope]
  else nextOverrides[scope] = nextScopeMap
  return { ...config, deviceOverrides: nextOverrides }
}

/** 读取 Agent 自动热更新配置及单个插件的选择态与发布通道。 */
export function engineAutoUpdateSummary(config: AgentConfig): {
  globalEnabled: boolean
  checkIntervalMin: number
  defaultEngines: readonly EngineName[]
  choiceFor: (engine: EngineName) => PluginAutoUpdateChoice
  effectiveFor: (engine: EngineName) => boolean
  distTagFor: (engine: EngineName) => EngineNpmDistTag | undefined
} {
  const auto = config.engineAutoUpdate
  const defaultEngines = AGENT_PLUGINS.filter(plugin => isDefaultAutoUpdateEngine(plugin.id)).map(
    plugin => plugin.id,
  )
  return {
    globalEnabled: auto?.enabled ?? false,
    checkIntervalMin: auto?.checkIntervalMin ?? 360,
    defaultEngines,
    choiceFor: engine => {
      const explicit = auto?.byEngine?.[engine]?.enabled
      if (explicit === undefined) return 'inherit'
      return explicit ? 'on' : 'off'
    },
    effectiveFor: engine => isEngineAutoUpdateEnabled(config, engine),
    distTagFor: engine => resolveEngineAutoUpdateDistTag(config, engine),
  }
}

export function withEngineAutoUpdateGlobal(
  config: AgentConfig,
  patch: { enabled?: boolean; checkIntervalMin?: number },
): AgentConfig {
  const current = config.engineAutoUpdate ?? { enabled: false }
  const next: EngineAutoUpdateConfig = {
    enabled: patch.enabled ?? current.enabled,
    ...(patch.checkIntervalMin !== undefined
      ? { checkIntervalMin: patch.checkIntervalMin }
      : current.checkIntervalMin !== undefined
        ? { checkIntervalMin: current.checkIntervalMin }
        : {}),
    ...(current.byEngine !== undefined && Object.keys(current.byEngine).length > 0
      ? { byEngine: current.byEngine }
      : {}),
  }
  return { ...config, engineAutoUpdate: next }
}

export function withEngineAutoUpdatePluginChoice(
  config: AgentConfig,
  engine: EngineName,
  choice: PluginAutoUpdateChoice,
): AgentConfig {
  const current = config.engineAutoUpdate ?? { enabled: false }
  const nextByEngine = { ...(current.byEngine ?? {}) }
  const existing = nextByEngine[engine]
  const distTag = existing?.distTag
  if (choice === 'inherit') {
    if (distTag !== undefined) nextByEngine[engine] = { distTag }
    else delete nextByEngine[engine]
  } else {
    nextByEngine[engine] = {
      enabled: choice === 'on',
      ...(distTag !== undefined ? { distTag } : {}),
    }
  }
  const next: EngineAutoUpdateConfig = {
    enabled: current.enabled,
    ...(current.checkIntervalMin !== undefined
      ? { checkIntervalMin: current.checkIntervalMin }
      : {}),
    ...(Object.keys(nextByEngine).length > 0 ? { byEngine: nextByEngine } : {}),
  }
  return { ...config, engineAutoUpdate: next }
}

export function withEngineAutoUpdatePluginDistTag(
  config: AgentConfig,
  engine: EngineName,
  distTag: EngineNpmDistTag,
): AgentConfig {
  const spec = getAgentPlugin(engine).lifecycle.npmPackage
  if (spec === undefined || !spec.distTags.includes(distTag)) return config
  const current = config.engineAutoUpdate ?? { enabled: false }
  const nextByEngine = { ...(current.byEngine ?? {}) }
  const existing = nextByEngine[engine]
  const enabled = existing?.enabled
  if (distTag === spec.defaultDistTag) {
    if (enabled !== undefined) nextByEngine[engine] = { enabled }
    else delete nextByEngine[engine]
  } else {
    nextByEngine[engine] = {
      ...(enabled !== undefined ? { enabled } : {}),
      distTag,
    }
  }
  const next: EngineAutoUpdateConfig = {
    enabled: current.enabled,
    ...(current.checkIntervalMin !== undefined
      ? { checkIntervalMin: current.checkIntervalMin }
      : {}),
    ...(Object.keys(nextByEngine).length > 0 ? { byEngine: nextByEngine } : {}),
  }
  return { ...config, engineAutoUpdate: next }
}

/** 预览某 Agent 插件在当前作用域下实际生效的统一 AGENTS.md 正文（含已启用的内置 Skills 引导）。 */
export function composeEffectiveInstructionsPreview(
  config: AgentConfig,
  scope: 'global' | string,
  engine: EngineName,
): { text: string; activeBuiltinCount: number } {
  const textOfInline = (v: unknown): string => {
    if (typeof v === 'string') return v
    if (v !== null && typeof v === 'object' && 'blob' in v) return '（大文本 blob 内容）'
    return ''
  }
  const parts: string[] = []
  const override = scope === 'global' ? undefined : config.deviceOverrides[scope]?.instructions
  if (override?.mode === 'off') {
    // 全局正文与设备覆盖被关闭，仅保留启用的内置 Skills 引导
  } else if (override?.mode === 'custom' && override.fields !== undefined) {
    const op = override.fields.operation === 'replace' ? 'replace' : 'append'
    const devText = textOfInline(override.fields.text)
    if (op === 'replace') {
      if (devText.trim() !== '') parts.push(devText.trim())
    } else {
      const common = textOfInline(config.instructions.text)
      if (common.trim() !== '') parts.push(common.trim())
      if (devText.trim() !== '') parts.push(devText.trim())
    }
  } else {
    const common = textOfInline(config.instructions.text)
    if (common.trim() !== '') parts.push(common.trim())
  }

  const pluginAppend = textOfInline(config.instructions.byEngine?.[engine]?.append)
  if (override?.mode !== 'off' && pluginAppend.trim() !== '') {
    parts.push(pluginAppend.trim())
  }

  let activeBuiltinCount = 0
  for (const skill of SYSTEM_SKILLS) {
    const st = builtinSkillStateInScope(config, scope, skill.id)
    if (st.enabled && st.engines[engine]) {
      activeBuiltinCount += 1
      const brief = renderSystemSkillBrief(skill, engine).trim()
      if (brief !== '') parts.push(brief)
    }
  }

  return {
    text: parts.join('\n\n'),
    activeBuiltinCount,
  }
}

/** 筛选某个插件下可见且针对该插件启用的 Subagents（全部四个引擎统一支持）。 */
export function subagentsForPlugin(
  config: AgentConfig,
  scope: 'global' | string,
  engine: EngineName,
): Subagent[] {
  return config.agents.filter(item => {
    if (item.onlyDevice !== undefined && scope !== 'global' && item.onlyDevice !== scope) {
      return false
    }
    return item.engines[engine]?.enabled === true
  })
}

/** 为指定插件新建一个专属 Subagent（仅默认勾选当前插件，不影响其他插件）。 */
export function withNewPluginSubagent(
  config: AgentConfig,
  scope: 'global' | string,
  engine: EngineName,
  baseId = `${engine}-agent`,
): { config: AgentConfig; id: string } {
  const taken = new Set(config.agents.map(item => item.id))
  let id = baseId
  let n = 2
  while (taken.has(id)) {
    id = `${baseId}-${n}`
    n += 1
  }
  const engines = Object.fromEntries(
    ENGINE_NAMES.map(name => [name, { enabled: name === engine }]),
  ) as Subagent['engines']
  const item: Subagent = {
    id,
    name: id,
    description: '',
    prompt: '',
    tools: 'all',
    engines,
    ...(scope === 'global' ? {} : { onlyDevice: scope }),
  }
  return {
    config: { ...config, agents: [...config.agents, item] },
    id,
  }
}

/**
 * 从当前插件移除 Subagent：
 * 若该条目也被其他插件使用（历史多引擎共享条目），仅对当前插件停用，避免误删其他插件配置；
 * 若仅当前插件使用，则彻底删除条目并清理设备覆盖。
 */
export function withoutPluginSubagent(
  config: AgentConfig,
  engine: EngineName,
  agentId: string,
): AgentConfig {
  const target = config.agents.find(item => item.id === agentId)
  if (target === undefined) return config
  const usedByOthers = ENGINE_NAMES.some(
    other => other !== engine && target.engines[other]?.enabled === true,
  )
  if (usedByOthers) {
    return {
      ...config,
      agents: config.agents.map(item =>
        item.id === agentId
          ? {
              ...item,
              engines: {
                ...item.engines,
                [engine]: { ...(item.engines[engine] ?? {}), enabled: false },
              },
            }
          : item,
      ),
    }
  }
  const key = `agent:${agentId}`
  const deviceOverrides: AgentConfig['deviceOverrides'] = {}
  for (const [deviceId, map] of Object.entries(config.deviceOverrides)) {
    const next = Object.fromEntries(Object.entries(map).filter(([k]) => k !== key))
    if (Object.keys(next).length > 0) deviceOverrides[deviceId] = next
  }
  return {
    ...config,
    agents: config.agents.filter(item => item.id !== agentId),
    deviceOverrides,
  }
}
