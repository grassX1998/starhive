import type { AgentConfig, McpServer, Skill, Subagent } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  changedKeys,
  emptyAgentConfig,
  fieldValue,
  isFieldOverridden,
  isEmptyConfig,
  itemKey,
  nameError,
  nextItemId,
  recordToRows,
  rowsToRecord,
  textValue,
  visibleItems,
  withDefaultModel,
  withEngineToggle,
  withInstructionEngineAppend,
  withInstructions,
  withItemField,
  withModelCatalog,
  withNewItem,
  withOnlyDevice,
  withOverrideField,
  withOverrideMode,
  withoutOverrideField,
} from './agentModel'

const NOW = '2026-11-21T10:00:00.000Z'

function sampleConfig(): AgentConfig {
  const engines = {
    claude: { enabled: true },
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
      defaultModels: { claude: 'main' },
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
    const added = withModelCatalog(config, 'claude', [
      { id: 'group/main', label: 'main', efforts: ['low', 'high'], thinking: true, contextWindow: 200000 },
    ])
    expect(added.model.models?.claude?.[0]?.id).toBe('group/main')
    expect(config.model.models).toBeUndefined()
    const removed = withModelCatalog(added, 'claude', [])
    expect(removed.model.models).toBeUndefined()
  })
})

const messageSet = { empty: '名称不能为空', format: '格式', duplicate: '重名' }
