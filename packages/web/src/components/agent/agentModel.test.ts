import {
  SYSTEM_SKILLS,
  type AgentConfig,
  type McpServer,
  type Skill,
  type Subagent,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  SUBSCRIPTION_MODEL_PRESETS,
  changedKeys,
  defaultModelOptionsFor,
  defaultProviderSecretId,
  deviceEngineEnabled,
  emptyAgentConfig,
  enabledEnginesForDevice,
  engineAuthInScope,
  fieldValue,
  hostAgentDefaultModelOptions,
  inferSkillRelativePath,
  isFieldOverridden,
  isEmptyConfig,
  isLikelyExecutableSkillFile,
  isValidSkillRelativePath,
  itemKey,
  mergedItem,
  nameError,
  nextItemId,
  nextProviderId,
  providersOf,
  recordToRows,
  requiredProviderSecretIds,
  rowsToRecord,
  secretRefsOf,
  textValue,
  visibleItems,
  withDefaultModel,
  withDeviceEngineEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withEngineToggle,
  withHostAgentDefaultModel,
  withInstructionEngineAppend,
  withInstructions,
  withItemField,
  withModelCatalog,
  withNewItem,
  withNewSkillSource,
  withOnlyDevice,
  withoutProvider,
  withoutSkillSource,
  withOverrideField,
  withOverrideMode,
  withProviderModelsSynced,
  withUpdatedSkillSource,
  withUpsertedProvider,
  withoutOverrideField,
} from '../../state/agent'
import {
  builtinSkillStateInScope,
  composeEffectiveInstructionsPreview,
  engineAutoUpdateSummary,
  subagentsForPlugin,
  withBuiltinSkillDeviceMode,
  withBuiltinSkillToggle,
  withEngineAutoUpdateGlobal,
  withEngineAutoUpdatePluginChoice,
  withEngineAutoUpdatePluginDistTag,
  withNewPluginSubagent,
  withoutPluginSubagent,
} from '../../state/agent'

const NOW = '2026-11-21T10:00:00.000Z'

function sampleConfig(): AgentConfig {
  const engines = {
    codex: { enabled: true },
    opencode: { enabled: true },
  }
  const skill: Skill = {
    id: 'commit-zh',
    name: 'commit-zh',
    description: '中文提交信息',
    body: '用中文写提交信息',
    files: [],
    engines,
  }
  const mcp: McpServer = {
    id: 'fs',
    name: 'fs',
    transport: { type: 'stdio', command: 'npx', cwd: '/srv' },
    engines,
  }
  const agent: Subagent = {
    id: 'fixer',
    name: 'fixer',
    description: '有界实现',
    prompt: '先写测试',
    tools: ['read', 'edit'],
    engines,
  }
  return {
    ...emptyAgentConfig(NOW),
    model: {
      name: 'magpie',
      baseUrl: 'http://10.0.0.1:3425',
      keySecret: { secretId: 'model.key' },
      defaultModels: { opencode: 'main' },
    },
    instructions: { text: '全局说明' },
    skills: [skill],
    mcp: [mcp],
    agents: [agent],
  }
}

describe('Agent 配置纯数据', () => {
  it('空配置与脏键统计', () => {
    const blank = emptyAgentConfig(NOW)
    expect(isEmptyConfig(blank)).toBe(true)
    const filled = sampleConfig()
    expect(isEmptyConfig(filled)).toBe(false)

    expect(changedKeys(blank, blank)).toEqual([])
    const edited = withItemField(filled, itemKey('skill', 'commit-zh'), 'name', 'commit-zh2')
    expect(changedKeys(filled, edited)).toEqual(['skill:commit-zh'])
    const renamed = withDefaultModel(filled, 'codex', 'flash')
    expect(changedKeys(filled, renamed)).toEqual(['model'])
  })

  it('设备覆盖三态：custom 字段级合并、reset 保留条目、off', () => {
    const config = sampleConfig()
    const key = itemKey('skill', 'commit-zh')
    const custom = withOverrideField(config, 'd-1', key, 'description', '只在设备上')
    const override = custom.deviceOverrides['d-1']?.[key]
    expect(override?.mode).toBe('custom')
    expect(isFieldOverridden(override, 'description')).toBe(true)
    const skill = custom.skills[0]!
    expect(fieldValue(skill, override, 'description')).toBe('只在设备上')
    expect(fieldValue(skill, override, 'name')).toBe('commit-zh')

    const reset = withoutOverrideField(custom, 'd-1', key, 'description')
    expect(isFieldOverridden(reset.deviceOverrides['d-1']?.[key], 'description')).toBe(false)

    const off = withOverrideMode(config, 'd-1', key, 'off')
    expect(off.deviceOverrides['d-1']?.[key]?.mode).toBe('off')
    const inherit = withOverrideMode(off, 'd-1', key, 'inherit')
    expect(inherit.deviceOverrides['d-1']?.[key]).toBeUndefined()
  })

  it('onlyDevice 只在所属设备可见；可改为所有设备', () => {
    const config = withNewItem(sampleConfig(), 'skill', 'd-2', 'local-only')
    expect(visibleItems(config, 'skill', 'global').map(item => item.id)).toContain('local-only')
    expect(visibleItems(config, 'skill', 'd-2').map(item => item.id)).toContain('local-only')
    expect(visibleItems(config, 'skill', 'd-1').map(item => item.id)).not.toContain('local-only')
    const promoted = withOnlyDevice(config, itemKey('skill', 'local-only'), undefined)
    expect(promoted.skills.find(item => item.id === 'local-only')?.onlyDevice).toBeUndefined()
  })

  it('设备指令 append / replace', () => {
    const config = sampleConfig()
    const replace = withInstructions(config, 'd-1', { text: '设备专用', operation: 'replace' })
    expect(replace.deviceOverrides['d-1']?.instructions).toEqual({
      mode: 'custom',
      fields: { text: '设备专用', operation: 'replace' },
    })
    const global = withInstructions(config, 'global', { text: '新说明' })
    expect(global.instructions.text).toBe('新说明')
    const byEngine = withInstructionEngineAppend(global, 'codex', '补充')
    expect(byEngine.instructions.byEngine?.codex?.append).toBe('补充')
    const cleared = withInstructionEngineAppend(byEngine, 'codex', '')
    expect(cleared.instructions.byEngine).toBeUndefined()
  })

  it('按引擎启用与确认（确认前不下发由 resolver 负责）', () => {
    const config = sampleConfig()
    const key = itemKey('agent', 'fixer')
    const off = withEngineToggle(config, 'global', key, 'codex', false)
    expect((off.agents[0]?.engines.codex as { enabled: boolean }).enabled).toBe(false)
    const confirmed = withEngineToggle(config, 'global', key, 'codex', true, true)
    expect((confirmed.agents[0]?.engines.codex as { confirmed?: boolean }).confirmed).toBe(true)
  })

  it('名称校验与重名', () => {
    const list = sampleConfig().skills
    expect(nameError('skill', '', list, undefined, messageSet)).toBe('名称不能为空')
    expect(nameError('skill', 'Bad Name', list, undefined, messageSet)).toBe('格式')
    expect(nameError('skill', 'commit-zh', list, undefined, messageSet)).toBe('重名')
    expect(nameError('skill', 'commit-zh', list, 'commit-zh', messageSet)).toBe('')
    expect(nameError('mcp', '任意 名字', list, undefined, messageSet)).toBe('')
  })

  it('新建 id 不重名', () => {
    const config = sampleConfig()
    expect(nextItemId(config, 'skill', 'new-skill')).toBe('new-skill')
    const added = withNewItem(config, 'skill', 'global', 'new-skill')
    expect(nextItemId(added, 'skill', 'new-skill')).toBe('new-skill-2')
  })

  it('键值表与 blob 文本', () => {
    const rows = recordToRows(
      {
        TOKEN: { literal: 'plain' },
        AUTH: { secret: { secretId: 'mcp:fs:headers:AUTH' } },
      },
      'fs:headers',
    )
    expect(rows).toEqual([
      { key: 'TOKEN', kind: 'literal', literal: 'plain', secretId: 'fs:headers:TOKEN' },
      { key: 'AUTH', kind: 'secret', literal: '', secretId: 'mcp:fs:headers:AUTH' },
    ])
    expect(rowsToRecord(rows)).toEqual({
      TOKEN: { literal: 'plain' },
      AUTH: { secret: { secretId: 'mcp:fs:headers:AUTH' } },
    })
    expect(textValue({ blob: 'a'.repeat(64), size: 10 })).toBe('')
    expect(textValue('inline')).toBe('inline')
  })

  it('agentConfig.v2 模型目录按引擎替换，空列表删除该引擎条目', () => {
    const config = sampleConfig()
    const added = withModelCatalog(config, 'opencode', [
      { id: 'group/main', label: 'main', efforts: ['low', 'high'], thinking: true, contextWindow: 200000 },
    ])
    expect(added.model.models?.opencode?.[0]?.id).toBe('group/main')
    expect(config.model.models).toBeUndefined()
    const removed = withModelCatalog(added, 'opencode', [])
    expect(removed.model.models).toBeUndefined()
  })

  it('v2 多 Provider 管理、密钥采集与删除回退', () => {
    const config = sampleConfig()
    const initial = providersOf(config)
    expect(initial.map(item => item.id)).toEqual(['magpie'])

    const secondId = nextProviderId(initial, 'anthropic-direct')
    expect(defaultProviderSecretId(secondId)).toBe('provider.anthropic-direct.key')
    let next = withUpsertedProvider(config, {
      id: secondId,
      name: 'anthropic-direct',
      baseUrl: 'https://api.anthropic.com',
      keySecret: { secretId: defaultProviderSecretId(secondId) },
    })
    expect(providersOf(next)).toHaveLength(2)
    expect(secretRefsOf(next)).toContain('provider.anthropic-direct.key')
    expect(changedKeys(config, next)).toContain('providers')

    next = withEngineAuthInScope(next, 'global', 'codex', {
      mode: 'provider',
      providerId: secondId,
      defaultModel: 'gpt-5',
    })
    expect(engineAuthInScope(next, 'global', 'codex')).toMatchObject({
      mode: 'provider',
      providerId: secondId,
      defaultModel: 'gpt-5',
    })

    const afterDelete = withoutProvider(next, secondId)
    expect(providersOf(afterDelete).map(item => item.id)).toEqual(['magpie'])
    expect(engineAuthInScope(afterDelete, 'global', 'codex').providerId).toBe('magpie')
  })

  it('v2 引擎鉴权通道与设备覆盖 / requiredProviderSecretIds', () => {
    let config = sampleConfig()
    config = withEngineAuthInScope(config, 'global', 'opencode', { mode: 'subscription' })
    config = withEngineAuthInScope(config, 'global', 'codex', { mode: 'subscription' })
    config = withEngineAuthInScope(config, 'global', 'opencode', { mode: 'subscription' })
    config = withEngineAuthInScope(config, 'global', 'dsh', { mode: 'subscription' })
    config = withEngineAuthInScope(config, 'global', 'omo', { mode: 'subscription' })
    expect(requiredProviderSecretIds(config, 'global')).toEqual([])

    config = withEngineAuthDeviceMode(config, 'd-1', 'opencode', 'custom')
    config = withEngineAuthInScope(config, 'd-1', 'opencode', {
      mode: 'provider',
      providerId: 'magpie',
    })
    expect(engineAuthInScope(config, 'd-1', 'opencode')).toMatchObject({
      overrideMode: 'custom',
      mode: 'provider',
      providerId: 'magpie',
    })
    expect(requiredProviderSecretIds(config, 'd-1')).toEqual(['model.key'])

    const off = withEngineAuthDeviceMode(config, 'd-1', 'opencode', 'off')
    expect(engineAuthInScope(off, 'd-1', 'opencode').enabled).toBe(false)
    const inherited = withEngineAuthDeviceMode(off, 'd-1', 'opencode', 'inherit')
    expect(engineAuthInScope(inherited, 'd-1', 'opencode')).toMatchObject({
      overrideMode: 'inherit',
      mode: 'subscription',
    })
  })

  it('defaultModelOptionsFor 与跨模式/清空 defaultModel 处理', () => {
    const provModels = {
      opencode: [
        { id: 'group/main', label: '主力' },
        { id: 'group/main', label: '重复项' },
        { id: 'group/fast' },
        { id: '   ' },
      ],
    }
    const withCatalog = defaultModelOptionsFor({
      mode: 'provider',
      engine: 'opencode',
      provider: {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
        models: provModels,
      },
      currentModel: 'legacy-unknown',
    })
    expect(withCatalog.hasCatalog).toBe(true)
    expect(withCatalog.currentOutsideList).toBe(true)
    expect(withCatalog.options).toEqual([
      { value: 'group/main', label: '主力 (group/main)' },
      { value: 'group/fast', label: 'group/fast' },
    ])

    const emptyCatalog = defaultModelOptionsFor({
      mode: 'provider',
      engine: 'codex',
      provider: {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
      },
      currentModel: 'group/main',
    })
    expect(emptyCatalog.hasCatalog).toBe(false)
    expect(emptyCatalog.currentOutsideList).toBe(true)
    expect(emptyCatalog.options).toEqual([])

    const sub = defaultModelOptionsFor({
      mode: 'subscription',
      engine: 'opencode',
      currentModel: SUBSCRIPTION_MODEL_PRESETS.opencode[0]!.value,
    })
    expect(sub.hasCatalog).toBe(true)
    expect(sub.currentOutsideList).toBe(false)
    expect(sub.options).toEqual([...SUBSCRIPTION_MODEL_PRESETS.opencode])

    // 1. 从 legacy defaultModels 清空 defaultModel 后，不得弹回旧值
    let cfg = sampleConfig()
    cfg = {
      ...cfg,
      model: {
        ...cfg.model,
        defaultModels: { codex: 'group/main', opencode: 'group/main' },
        models: provModels,
      },
    }
    const cleared = withEngineAuthInScope(cfg, 'global', 'opencode', { defaultModel: undefined })
    expect(engineAuthInScope(cleared, 'global', 'opencode').defaultModel).toBeUndefined()

    // 2. 从 provider (group/main) 切到 subscription 时清理不兼容的 provider 模型
    const switchedSub = withEngineAuthInScope(cfg, 'global', 'opencode', { mode: 'subscription' })
    expect(engineAuthInScope(switchedSub, 'global', 'opencode')).toMatchObject({
      mode: 'subscription',
    })
    expect(engineAuthInScope(switchedSub, 'global', 'opencode').defaultModel).toBeUndefined()

    // 3. 从 subscription (gpt-5.4) 切回带目录或默认模式的 provider 时清理订阅模型
    let subCodex = withEngineAuthInScope(cfg, 'global', 'codex', {
      mode: 'subscription',
      defaultModel: 'gpt-5.4',
    })
    subCodex = withEngineAuthInScope(subCodex, 'global', 'codex', { mode: 'provider' })
    expect(engineAuthInScope(subCodex, 'global', 'codex').defaultModel).toBeUndefined()

    // 4. 设备范围自定义切换 mode 不继承全局不同模式的 defaultModel，也不保留旧字段
    let devCfg = withEngineAuthInScope(cfg, 'global', 'opencode', {
      mode: 'provider',
      providerId: 'magpie',
      defaultModel: 'group/main',
    })
    devCfg = withEngineAuthInScope(devCfg, 'd-1', 'opencode', { mode: 'subscription' })
    expect(engineAuthInScope(devCfg, 'd-1', 'opencode')).toMatchObject({
      overrideMode: 'custom',
      mode: 'subscription',
    })
    expect(engineAuthInScope(devCfg, 'd-1', 'opencode').defaultModel).toBeUndefined()
    expect(engineAuthInScope(devCfg, 'd-1', 'opencode').ownDefaultModel).toBeUndefined()
  })

  it('withProviderModelsSynced 写入三引擎并保留已有自定义单价与 variants', () => {
    const base = {
      ...sampleConfig(),
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'http://10.0.0.1:3425',
          keySecret: { secretId: 'model.key' },
          models: {
            opencode: [
              {
                id: 'group/oracle',
                variants: ['fast'],
                pricing: { inputPer1M: 9, outputPer1M: 45 },
              },
            ],
          },
        },
      ],
    }

    const synced = withProviderModelsSynced(base, 'magpie', [
      { id: 'group/main', label: 'main', pricing: { inputPer1M: 4, outputPer1M: 20 } },
      { id: 'group/oracle', label: 'oracle' },
    ])
    const provider = providersOf(synced)[0]!
    expect(provider.models?.opencode).toEqual([
      { id: 'group/main', label: 'main', pricing: { inputPer1M: 4, outputPer1M: 20 } },
      {
        id: 'group/oracle',
        label: 'oracle',
        variants: ['fast'],
        pricing: { inputPer1M: 9, outputPer1M: 45 },
      },
    ])
    expect(provider.models?.codex).toEqual(provider.models?.opencode)
    expect(provider.models?.codex).toEqual(provider.models?.opencode)
  })

  it('v4 辅助函数：自动热更新、内置 Skill 启停与脏键追踪、按插件 Subagents 与生效预览', () => {
    const base = sampleConfig()
    const autoOn = withEngineAutoUpdateGlobal(base, { enabled: true, checkIntervalMin: 720 })
    expect(changedKeys(base, autoOn)).toContain('engineAutoUpdate')
    expect(engineAutoUpdateSummary(autoOn).defaultEngines).toEqual(['agy', 'dsh', 'omo'])
    expect(engineAutoUpdateSummary(autoOn).effectiveFor('dsh')).toBe(true)
    const dshAlpha = withEngineAutoUpdatePluginDistTag(autoOn, 'dsh', 'alpha')
    expect(engineAutoUpdateSummary(dshAlpha).distTagFor('dsh')).toBe('alpha')
    const agyOff = withEngineAutoUpdatePluginChoice(dshAlpha, 'agy', 'off')
    expect(agyOff.engineAutoUpdate?.byEngine?.agy?.enabled).toBe(false)

    const skillOff = withBuiltinSkillToggle(base, 'global', 'starhive-plan', {
      engine: 'agy',
      engineEnabled: false,
    })
    expect(changedKeys(base, skillOff)).toContain('builtinSkills')
    expect(builtinSkillStateInScope(skillOff, 'global', 'starhive-plan').engines.agy).toBe(false)

    const devOff = withBuiltinSkillDeviceMode(base, 'd-1', 'starhive-plan', 'off')
    expect(builtinSkillStateInScope(devOff, 'd-1', 'starhive-plan').enabled).toBe(false)

    const globalOff = withBuiltinSkillToggle(base, 'global', 'starhive-plan', { enabled: false })
    expect(builtinSkillStateInScope(globalOff, 'global', 'starhive-plan').enabled).toBe(false)

    const agyPreview = composeEffectiveInstructionsPreview(
      withInstructionEngineAppend(skillOff, 'agy', 'AGY_ONLY_RULE'),
      'global',
      'agy',
    )
    expect(agyPreview.text).toContain('全局说明')
    expect(agyPreview.text).toContain('AGY_ONLY_RULE')
    expect(agyPreview.text).not.toContain('starhive-plan')
    expect(agyPreview.text).not.toContain('starhive-cross-task')
    expect(agyPreview.text).toContain('starhive-task-delivery')
    expect(agyPreview.text).not.toContain('starhive-prompt-slimming')
    expect(agyPreview.text).not.toContain('starhive-tailnet-ops')
    expect(agyPreview.text).not.toContain('\n\n\n')
    expect(agyPreview.activeBuiltinCount).toBe(SYSTEM_SKILLS.length - 1)

    const { config: withCodexSub, id: codexId } = withNewPluginSubagent(
      base,
      'global',
      'codex',
      'codex-helper',
    )
    expect(codexId).toBe('codex-helper')
    expect(subagentsForPlugin(withCodexSub, 'global', 'codex').map(item => item.id)).toContain(
      'codex-helper',
    )
    expect(subagentsForPlugin(withCodexSub, 'global', 'opencode').map(item => item.id)).not.toContain(
      'codex-helper',
    )
    const afterDetach = withoutPluginSubagent(withCodexSub, 'codex', 'fixer')
    expect(subagentsForPlugin(afterDetach, 'global', 'codex').map(item => item.id)).not.toContain(
      'fixer',
    )
    expect(subagentsForPlugin(afterDetach, 'global', 'opencode').map(item => item.id)).toContain(
      'fixer',
    )
  })

  it('deviceEngineEnabled / withDeviceEngineEnabled / enabledEnginesForDevice 支持每台机器独立启停任意 Agent', () => {
    const base = sampleConfig()
    expect([...(enabledEnginesForDevice(base, 'd-1') ?? [])]).toEqual([
      'agy',
      'codex',
      'opencode',
      'dsh',
      'omo',
    ])
    expect(enabledEnginesForDevice(null, 'd-1')).toBeUndefined()

    // 1. 全局启用时，在 d-1 停用 opencode 与 agy；d-2 不受影响
    let next = withDeviceEngineEnabled(base, 'd-1', 'opencode', false)
    next = withDeviceEngineEnabled(next, 'd-1', 'agy', false)
    expect(deviceEngineEnabled(next, 'd-1', 'opencode')).toBe(false)
    expect(deviceEngineEnabled(next, 'd-1', 'agy')).toBe(false)
    expect(deviceEngineEnabled(next, 'd-2', 'opencode')).toBe(true)
    expect(deviceEngineEnabled(next, 'd-2', 'agy')).toBe(true)
    expect([...(enabledEnginesForDevice(next, 'd-1') ?? [])]).toEqual(['codex', 'dsh', 'omo'])

    // 重新开启回到与全局一致时自动清理冗余覆盖
    const restored = withDeviceEngineEnabled(
      withDeviceEngineEnabled(next, 'd-1', 'opencode', true),
      'd-1',
      'agy',
      true,
    )
    expect(restored.deviceOverrides['d-1']).toBeUndefined()
    expect(restored.systemEngines?.agy?.devices).toBeUndefined()

    // 2. 已有 custom 字段时仅更新 fields.enabled，不丢失 mode/providerId
    const custom = withEngineAuthInScope(base, 'd-1', 'codex', { mode: 'subscription' })
    const customDisabled = withDeviceEngineEnabled(custom, 'd-1', 'codex', false)
    expect(deviceEngineEnabled(customDisabled, 'd-1', 'codex')).toBe(false)
    expect(engineAuthInScope(customDisabled, 'd-1', 'codex').mode).toBe('subscription')
    const customReEnabled = withDeviceEngineEnabled(customDisabled, 'd-1', 'codex', true)
    expect(deviceEngineEnabled(customReEnabled, 'd-1', 'codex')).toBe(true)
    expect(engineAuthInScope(customReEnabled, 'd-1', 'codex').mode).toBe('subscription')

    // 3. 全局停用时，支持在单机单独启用
    const globalOff: AgentConfig = {
      ...base,
      engines: {
        ...base.engines,
        opencode: { enabled: false },
      },
      systemEngines: { agy: { enabled: false } },
    }
    const devOn = withDeviceEngineEnabled(
      withDeviceEngineEnabled(globalOff, 'd-1', 'opencode', true),
      'd-1',
      'agy',
      true,
    )
    expect(deviceEngineEnabled(devOn, 'd-1', 'opencode')).toBe(true)
    expect(deviceEngineEnabled(devOn, 'd-1', 'agy')).toBe(true)
    expect(deviceEngineEnabled(devOn, 'd-2', 'opencode')).toBe(false)
    expect(deviceEngineEnabled(devOn, 'd-2', 'agy')).toBe(false)
  })

  it('withNewItem 默认开启 agy，mergedItem 正确合并单设备 agy 覆盖，且支持 skillSources 与相对路径推断', () => {
    const base = sampleConfig()
    const created = withNewItem(base, 'skill', 'global', 'fresh-skill')
    const fresh = created.skills.find(s => s.id === 'fresh-skill')!
    expect(fresh.engines.agy?.enabled).toBe(true)

    // 单设备覆盖 agy 开关
    const overridden = mergedItem(fresh, {
      mode: 'custom',
      fields: { engines: { agy: { enabled: false } } },
    })
    expect(overridden.engines.agy?.enabled).toBe(false)
    expect(overridden.engines.codex.enabled).toBe(true)

    // Skill 仓库源增改删与密钥引用
    const added = withNewSkillSource(base)
    expect(added.config.skillSources).toHaveLength(1)
    expect(changedKeys(base, added.config)).toContain('skillSources')
    const withToken = withUpdatedSkillSource(added.config, added.id, s => ({
      ...s,
      url: 'https://git.example.com/team/skills.git',
      auth: { type: 'token', secret: { secretId: 'skill-source.skills-repo.token' } },
    }))
    expect(secretRefsOf(withToken)).toContain('skill-source.skills-repo.token')
    const removed = withoutSkillSource(withToken, added.id)
    expect(removed.skillSources).toBeUndefined()

    // 文件夹上传相对路径提取与可执行推断
    const nestedFile = new File(['print(1)'], 'run.py')
    Object.defineProperty(nestedFile, 'webkitRelativePath', {
      value: 'my-skill/scripts/run.py',
    })
    expect(inferSkillRelativePath(nestedFile)).toBe('scripts/run.py')
    expect(isValidSkillRelativePath('scripts/run.py')).toBe(true)
    expect(isValidSkillRelativePath('../escape.py')).toBe(false)
    expect(isLikelyExecutableSkillFile('scripts/helper')).toBe(true)
    expect(isLikelyExecutableSkillFile('references/doc.md')).toBe(false)
  })

  it('hostAgentDefaultModelOptions 与 withHostAgentDefaultModel 正确过滤协议、追踪脏键并在删除 Provider 时清理引用', () => {
    const base: AgentConfig = {
      ...sampleConfig(),
      providers: [
        {
          id: 'alt',
          name: 'Alt',
          baseUrl: 'https://alt.example',
          keySecret: { secretId: 'provider.alt.key' },
          protocols: ['openai-chat'],
          models: {
            opencode: [{ id: 'gpt-4o-mini', label: 'GPT-4o mini', protocols: ['openai-chat'] }],
          },
        },
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example',
          keySecret: { secretId: 'model.key' },
          protocols: ['anthropic-messages', 'openai-responses'],
          models: {
            opencode: [
              { id: 'group/neon', label: 'neon', protocols: ['anthropic-messages'] },
              { id: 'codex/only-resp', label: 'resp', protocols: ['openai-responses'] },
            ],
          },
        },
      ],
    }

    const opts = hostAgentDefaultModelOptions(base)
    expect(opts.map(o => `${o.providerId}:${o.model}`)).toEqual([
      'magpie:group/neon',
      'alt:gpt-4o-mini',
    ])

    const withNeon = withHostAgentDefaultModel(base, {
      providerId: 'magpie',
      model: 'group/neon',
    })
    expect(withNeon.hostAgent).toEqual({
      defaultModel: { providerId: 'magpie', model: 'group/neon' },
    })
    expect(changedKeys(base, withNeon)).toContain('hostAgent')

    const cleared = withHostAgentDefaultModel(withNeon, undefined)
    expect(cleared.hostAgent).toBeUndefined()
    expect(changedKeys(base, cleared)).toEqual([])

    const withAlt = withHostAgentDefaultModel(base, {
      providerId: 'alt',
      model: 'gpt-4o-mini',
    })
    const afterRemoveAlt = withoutProvider(withAlt, 'alt')
    expect(afterRemoveAlt.hostAgent).toBeUndefined()
  })
})

const messageSet = { empty: '名称不能为空', format: '格式', duplicate: '重名' }
