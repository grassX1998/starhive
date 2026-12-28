import { describe, expect, it } from 'vitest'

import { estimateToolsTokens } from './contextBudget.js'
import type { HostAgentStore } from './store.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'

function createFullMockBackend(overrides: Partial<HostToolsBackend> = {}): HostToolsBackend {
  const noop = async () => ({ ok: true })
  return {
    getStateBoard: noop as unknown as HostToolsBackend['getStateBoard'],
    getTaskDetail: noop as unknown as HostToolsBackend['getTaskDetail'],
    listManagedProjects: () => ['/repo/a'],
    createTask: noop as unknown as HostToolsBackend['createTask'],
    createDeviceTask: noop as unknown as HostToolsBackend['createDeviceTask'],
    sendToTask: noop as unknown as HostToolsBackend['sendToTask'],
    promoteTaskWorkspace: noop as unknown as HostToolsBackend['promoteTaskWorkspace'],
    stopTask: noop as unknown as HostToolsBackend['stopTask'],
    archiveTask: noop as unknown as HostToolsBackend['archiveTask'],
    resumeTaskDelivery: noop as unknown as HostToolsBackend['resumeTaskDelivery'],
    pauseTaskDelivery: noop as unknown as HostToolsBackend['pauseTaskDelivery'],
    mergeTaskLocal: noop as unknown as HostToolsBackend['mergeTaskLocal'],
    getTaskDiff: noop as unknown as HostToolsBackend['getTaskDiff'],
    applyTaskCopy: noop as unknown as HostToolsBackend['applyTaskCopy'],
    rollbackTaskChanges: noop as unknown as HostToolsBackend['rollbackTaskChanges'],
    answerDecision: noop as unknown as HostToolsBackend['answerDecision'],
    setTaskConfirmationState: noop as unknown as HostToolsBackend['setTaskConfirmationState'],
    listCrons: () => ({ jobs: [], recentRuns: [] }),
    compressHistory: () => ({ spans: 0 }),
    listDevices: noop as unknown as HostToolsBackend['listDevices'],
    reopenTask: noop as unknown as HostToolsBackend['reopenTask'],
    listBots: noop as unknown as HostToolsBackend['listBots'],
    delegateToBot: noop as unknown as HostToolsBackend['delegateToBot'],
    listProjects: noop as unknown as HostToolsBackend['listProjects'],
    listClusterProjects: noop as unknown as HostToolsBackend['listClusterProjects'],
    registerProject: noop as unknown as HostToolsBackend['registerProject'],
    canManageSkillSources: () => true,
    listSkillSources: noop as unknown as HostToolsBackend['listSkillSources'],
    upsertSkillSource: noop as unknown as HostToolsBackend['upsertSkillSource'],
    syncSkillSource: noop as unknown as HostToolsBackend['syncSkillSource'],
    deleteSkillSource: noop as unknown as HostToolsBackend['deleteSkillSource'],
    canManageCrossBotFlows: () => true,
    executeFlowTool: noop as unknown as HostToolsBackend['executeFlowTool'],
    memory: {
      list: () => [],
      read: () => null,
      note: () => ({ id: '1' }) as never,
      forget: () => ({ trashedTopics: [], removedInboxEntries: 0, indexRebuilt: false }),
    },
    triggers: {
      upsertTrigger: noop as never,
      listTriggers: () => ({ triggers: [] }) as never,
      cancelTriggers: () => [],
    },
    missions: {
      getMission: noop as never,
      listMissions: noop as never,
      controlMission: noop as never,
    },
    botUi: {
      listPages: noop as never,
      readFile: noop as never,
      history: noop as never,
      writePage: noop as never,
      manageTabs: noop as never,
      deletePage: noop as never,
      writeData: noop as never,
      rollback: noop as never,
      createUiTask: noop as never,
    } as unknown as NonNullable<HostToolsBackend['botUi']>,
    ideas: {
      list: () => ({ ideas: [], updatedAt: 0 }),
      get: () => undefined,
      upsert: noop as never,
      delete: noop as never,
      markPromoted: noop as never,
      getHourlyEventCreateCount: () => 0,
      recordEventCreate: () => {},
    },
    ...overrides,
  }
}

function serializeSchemas(tools: ReturnType<typeof buildHostControlTools>): string {
  return JSON.stringify(
    tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })),
  )
}

describe('control plane tool schemas slimming & steady-state pruning', () => {
  it('keeps all 58 control plane tools intact while cutting total schema tokens below 10.5k (down from 15.2k baseline)', () => {
    const tools = buildHostControlTools(
      { kind: 'device' },
      {} as HostAgentStore,
      createFullMockBackend(),
      { includeFlowTools: true },
    )
    const names = tools.map(t => t.name)
    expect(tools).toHaveLength(58)
    expect(new Set(names).size).toBe(58)
    for (const tool of tools) {
      expect(tool.description.trim().length).toBeGreaterThan(0)
      expect(tool.inputSchema.type).toBe('object')
    }
    const totalTokens = estimateToolsTokens(tools)
    expect(totalTokens).toBeLessThanOrEqual(10_500)
  })

  it('prunes unavailable steady-state capabilities cleanly without leaking dead tool schemas', () => {
    const full = buildHostControlTools(
      { kind: 'device' },
      {} as HostAgentStore,
      createFullMockBackend(),
      { includeFlowTools: true },
    )

    const prunedBackend = createFullMockBackend({
      memory: undefined,
      pauseTaskDelivery: undefined,
      executeFlowTool: undefined,
      botUi: undefined,
      ideas: undefined,
      canManageSkillSources: () => false,
    })
    const pruned = buildHostControlTools(
      { kind: 'device' },
      {} as HostAgentStore,
      prunedBackend,
      { includeFlowTools: true },
    )
    const names = new Set(pruned.map(t => t.name))

    for (const removed of [
      'memory_list',
      'memory_read',
      'memory_note',
      'memory_forget',
      'pause_task_delivery',
      'list_flows',
      'upsert_flow',
      'bot_ui_list',
      'bot_ui_write_page',
      'list_ideas',
      'create_idea',
      'list_skill_sources',
      'manage_skill_source',
    ]) {
      expect(names.has(removed)).toBe(false)
    }
    expect(names.has('create_task')).toBe(true)
    expect(names.has('resume_task_delivery')).toBe(true)
    expect(estimateToolsTokens(pruned)).toBeLessThan(estimateToolsTokens(full) * 0.65)
  })

  it('produces byte-identical tool schemas across repeated builds to preserve Prompt Cache prefix', () => {
    const backend = createFullMockBackend()
    const first = buildHostControlTools({ kind: 'device' }, {} as HostAgentStore, backend, {
      includeFlowTools: true,
    })
    const second = buildHostControlTools({ kind: 'device' }, {} as HostAgentStore, backend, {
      includeFlowTools: true,
    })
    expect(serializeSchemas(first)).toBe(serializeSchemas(second))
  })
})
