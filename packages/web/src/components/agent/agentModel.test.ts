import {
  type AgentConfig,
  type McpServer,
  type Skill,
} from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  SUBSCRIPTION_MODEL_PRESETS,
  changedKeys,
  composeEffectiveInstructionsPreview,
  defaultModelOptionsFor,
  defaultProviderSecretId,
  deviceEngineEnabled,
  emptyAgentConfig,
  enabledEnginesForDevice,
  engineAuthInScope,
  engineAutoUpdateSummary,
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
  withDeviceEngineEnabled,
  withEngineAuthDeviceMode,
  withEngineAuthInScope,
  withEngineAutoUpdateGlobal,
  withEngineAutoUpdatePluginDistTag,
  withEngineToggle,
  withHostAgentDefaultModel,
  withHostAgentDreamModel,
  withInstructions,
  withItemField,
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

const NOW = '2026-11-21T10:00:00.000Z'

function sampleConfig(): AgentConfig {
  const engines = {
    agy: { enabled: true },
    codex: { enabled: true },
    dsh: { enabled: true },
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
  return {
    ...emptyAgentConfig(NOW),
    providers: [
      {
        id: 'magpie',
        name: 'magpie',
        baseUrl: 'http://10.0.0.1:3425',
        keySecret: { secretId: 'model.key' },
        models: [{ id: 'main', label: 'Main' }],
      },
    ],
    engines: {
      agy: { enabled: true, authMode: 'subscription' },
      codex: { enabled: true, authMode: 'provider', providerId: 'magpie' },
      dsh: { enabled: true, authMode: 'provider', providerId: 'magpie', defaultModel: 'main' },
    },
    instructions: { text: '全局说明' },
    skills: [skill],
    mcp: [mcp],
  }
}

describe('极简 Agent 配置纯数据状态', () => {
  it('空配置与脏键统计', () => {
    const blank = emptyAgentConfig(NOW)
    expect(isEmptyConfig(blank)).toBe(true)
    expect(changedKeys(blank, blank)).toEqual([])

    const edited = withInstructions(blank, 'global', { text: 'hello' })
    expect(isEmptyConfig(edited)).toBe(false)
    expect(changedKeys(blank, edited)).toContain('instructions')
  })

  it('三引擎对称启停、设备覆盖与默认模型选项', () => {
    const base = sampleConfig()
    expect(deviceEngineEnabled(base, 'global', 'agy')).toBe(true)
    expect(deviceEngineEnabled(base, 'global', 'codex')).toBe(true)
    expect(deviceEngineEnabled(base, 'global', 'dsh')).toBe(true)

    const disabledAgy = withDeviceEngineEnabled(base, 'dev-1', 'agy', false)
    expect(deviceEngineEnabled(disabledAgy, 'dev-1', 'agy')).toBe(false)
    expect(enabledEnginesForDevice(disabledAgy, 'dev-1')?.has('agy')).toBe(false)
    expect(enabledEnginesForDevice(disabledAgy, 'dev-2')?.has('agy')).toBe(true)

    const subCodex = withEngineAuthInScope(base, 'global', 'codex', {
      mode: 'subscription',
      defaultModel: SUBSCRIPTION_MODEL_PRESETS.codex[0]?.value,
    })
    expect(engineAuthInScope(subCodex, 'global', 'codex').mode).toBe('subscription')

    const devCustom = withEngineAuthDeviceMode(base, 'dev-1', 'dsh', 'custom')
    expect(engineAuthInScope(devCustom, 'dev-1', 'dsh').overrideMode).toBe('custom')

    const opts = defaultModelOptionsFor({
      mode: 'provider',
      engine: 'dsh',
      provider: base.providers?.[0],
      currentModel: 'main',
    })
    expect(opts.hasCatalog).toBe(true)
    expect(opts.options[0]?.value).toBe('main')
  })

  it('Provider 增删改、模型同步拍平与 HostAgent/Dream 路由', () => {
    const base = sampleConfig()
    expect(defaultProviderSecretId('magpie')).toBe('model.key')
    expect(defaultProviderSecretId('acme')).toBe('provider.acme.key')
    expect(nextProviderId(providersOf(base), 'magpie')).toBe('magpie-2')

    const added = withUpsertedProvider(base, {
      id: 'acme',
      name: 'Acme',
      baseUrl: 'https://acme.example',
      keySecret: { secretId: 'provider.acme.key' },
    })
    expect(providersOf(added)).toHaveLength(2)

    const synced = withProviderModelsSynced(added, 'acme', [
      { id: 'ds-chat', label: 'DeepSeek Chat' },
      { id: 'gpt-5', contextWindow: 200000 },
    ])
    expect(synced.providers?.find(p => p.id === 'acme')?.models).toEqual([
      { id: 'ds-chat', label: 'DeepSeek Chat' },
      { id: 'gpt-5', contextWindow: 200000 },
    ])
    expect(hostAgentDefaultModelOptions(synced).some(o => o.model === 'ds-chat')).toBe(true)

    const withRoutes = withHostAgentDreamModel(
      withHostAgentDefaultModel(synced, { providerId: 'acme', model: 'ds-chat' }),
      { providerId: 'magpie', model: 'main' },
    )
    expect(withRoutes.hostAgent).toEqual({
      defaultModel: { providerId: 'acme', model: 'ds-chat' },
      dreamModel: { providerId: 'magpie', model: 'main' },
    })

    const removed = withoutProvider(withRoutes, 'acme')
    expect(providersOf(removed).map(p => p.id)).toEqual(['magpie'])
    expect(requiredProviderSecretIds(removed, 'global')).toEqual(['model.key'])
  })

  it('极简 engineUpdate 与指令预览', () => {
    const base = sampleConfig()
    const enabled = withEngineAutoUpdatePluginDistTag(
      withEngineAutoUpdateGlobal(base, { enabled: true }),
      'dsh',
      'next',
    )
    expect(enabled.engineUpdate).toEqual({ autoUpdate: true, dshChannel: 'next' })
    const summary = engineAutoUpdateSummary(enabled)
    expect(summary.globalEnabled).toBe(true)
    expect(summary.effectiveFor('agy')).toBe(true)
    expect(summary.effectiveFor('dsh')).toBe(true)
    expect(summary.distTagFor('dsh')).toBe('next')

    const preview = composeEffectiveInstructionsPreview(enabled, 'global', 'agy')
    expect(preview.text).toContain('全局说明')
    expect(preview.activeBuiltinCount).toBeGreaterThan(0)
  })

  it('条目、设备覆盖、Skill 附件路径与仓库源 CRUD', () => {
    const base = sampleConfig()
    const key = itemKey('skill', 'commit-zh')
    const withOv = withOverrideField(base, 'dev-1', key, 'name', '本地名')
    expect(isFieldOverridden(withOv.deviceOverrides['dev-1']?.[key], 'name')).toBe(true)
    expect(fieldValue(withOv.skills[0]!, withOv.deviceOverrides['dev-1']?.[key], 'name')).toBe('本地名')
    expect(mergedItem(withOv.skills[0]!, withOv.deviceOverrides['dev-1']?.[key]).name).toBe('本地名')

    const cleared = withoutOverrideField(withOv, 'dev-1', key, 'name')
    expect(isFieldOverridden(cleared.deviceOverrides['dev-1']?.[key], 'name')).toBe(false)

    const offMode = withOverrideMode(base, 'dev-1', key, 'off')
    expect(offMode.deviceOverrides['dev-1']?.[key]?.mode).toBe('off')

    const toggled = withEngineToggle(base, 'global', key, 'dsh', false)
    expect(toggled.skills[0]?.engines.dsh?.enabled).toBe(false)

    const added = withNewItem(base, 'skill', 'dev-1', nextItemId(base, 'skill', 'commit-zh'))
    expect(visibleItems(added, 'skill', 'dev-1')).toHaveLength(2)
    expect(visibleItems(added, 'skill', 'dev-2')).toHaveLength(1)

    const promoted = withOnlyDevice(added, itemKey('skill', 'commit-zh-2'), undefined)
    expect(visibleItems(promoted, 'skill', 'dev-2')).toHaveLength(2)

    expect(nameError('skill', 'bad name', base.skills, undefined, { empty: 'e', format: 'f', duplicate: 'd' })).toBe('f')
    expect(textValue('hi')).toBe('hi')
    expect(isValidSkillRelativePath('scripts/run.sh')).toBe(true)
    expect(isLikelyExecutableSkillFile('scripts/run.sh')).toBe(true)
    expect(inferSkillRelativePath({ name: 'run.sh' } as File)).toBe('run.sh')
    expect(secretRefsOf(base)).toEqual(['model.key'])

    const rows = recordToRows({ A: { literal: '1' }, B: { secret: { secretId: 'k' } } }, 'p')
    expect(rowsToRecord(rows)).toEqual({ A: { literal: '1' }, B: { secret: { secretId: 'k' } } })

    const updatedItem = withItemField(base, key, 'description', '新描述')
    expect(updatedItem.skills[0]?.description).toBe('新描述')

    const { config: withSrc, id: srcId } = withNewSkillSource(base)
    const updSrc = withUpdatedSkillSource(withSrc, srcId, src => ({ ...src, name: 'Team V2' }))
    expect(updSrc.skillSources?.[0]?.name).toBe('Team V2')
    expect(withoutSkillSource(updSrc, srcId).skillSources).toBeUndefined()
  })
})
