import {
  AGENT_PLUGINS,
  SYSTEM_SKILLS,
  getAgentPlugin,
  isDefaultAutoUpdateEngine,
  isEngineAutoUpdateEnabled,
  renderSystemSkillBrief,
  resolveEngineAutoUpdateDistTag,
  type AgentConfig,
  type EngineName,
  type EngineNpmDistTag,
  type EngineUpdateConfig,
} from '@starhive/protocol'

export type PluginAutoUpdateChoice = 'inherit' | 'on' | 'off'

/** 读取极简 Agent 自动热更新配置（autoUpdate + dshChannel）。 */
export function engineAutoUpdateSummary(config: AgentConfig): {
  globalEnabled: boolean
  checkIntervalMin: number
  defaultEngines: readonly EngineName[]
  choiceFor: (engine: EngineName) => PluginAutoUpdateChoice
  effectiveFor: (engine: EngineName) => boolean
  distTagFor: (engine: EngineName) => EngineNpmDistTag | undefined
} {
  const auto = config.engineUpdate
  const defaultEngines = AGENT_PLUGINS.filter(plugin => isDefaultAutoUpdateEngine(plugin.id)).map(
    plugin => plugin.id,
  )
  return {
    globalEnabled: auto?.autoUpdate ?? false,
    checkIntervalMin: 360,
    defaultEngines,
    choiceFor: () => 'inherit',
    effectiveFor: engine => isEngineAutoUpdateEnabled(config, engine),
    distTagFor: engine => resolveEngineAutoUpdateDistTag(config, engine),
  }
}

export function withEngineAutoUpdateGlobal(
  config: AgentConfig,
  patch: { enabled?: boolean; checkIntervalMin?: number },
): AgentConfig {
  const current = config.engineUpdate ?? { autoUpdate: false }
  const next: EngineUpdateConfig = {
    autoUpdate: patch.enabled ?? current.autoUpdate,
    ...(current.dshChannel !== undefined ? { dshChannel: current.dshChannel } : {}),
  }
  return { ...config, engineUpdate: next }
}

export function withEngineAutoUpdatePluginChoice(
  config: AgentConfig,
  _engine: EngineName,
  _choice: PluginAutoUpdateChoice,
): AgentConfig {
  return config
}

export function withEngineAutoUpdatePluginDistTag(
  config: AgentConfig,
  engine: EngineName,
  distTag: EngineNpmDistTag,
): AgentConfig {
  if (engine !== 'dsh') return config
  const spec = getAgentPlugin(engine).lifecycle.npmPackage
  if (spec === undefined || !spec.distTags.includes(distTag)) return config
  const current = config.engineUpdate ?? { autoUpdate: false }
  const next: EngineUpdateConfig = {
    autoUpdate: current.autoUpdate,
    ...(distTag !== spec.defaultDistTag ? { dshChannel: distTag } : {}),
  }
  return { ...config, engineUpdate: next }
}

/** 预览某 Agent 插件在当前作用域下实际生效的统一 AGENTS.md 正文（含内置 Skills 引导）。 */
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
    // 全局正文与设备覆盖被关闭，仅保留内置 Skills 引导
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

  let activeBuiltinCount = 0
  for (const skill of SYSTEM_SKILLS) {
    activeBuiltinCount += 1
    const brief = renderSystemSkillBrief(skill, engine).trim()
    if (brief !== '') parts.push(brief)
  }

  return {
    text: parts.join('\n\n'),
    activeBuiltinCount,
  }
}
