import { describe, expect, it } from 'vitest'

import { estimateTokens, estimateToolsTokens } from './contextBudget.js'
import { buildLayer0SystemPrefix } from './stateProjection.js'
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

function collectBareObjectSchemaPaths(
  node: unknown,
  path: string,
  out: string[],
): void {
  if (node === null || typeof node !== 'object' || Array.isArray(node)) return
  const obj = node as Record<string, unknown>
  const typeVal = obj.type
  const isObjectType =
    typeVal === 'object' || (Array.isArray(typeVal) && typeVal.includes('object'))
  if (isObjectType && obj.properties === undefined && obj.additionalProperties === undefined) {
    out.push(path)
  }
  if (obj.properties !== null && typeof obj.properties === 'object' && !Array.isArray(obj.properties)) {
    for (const [key, child] of Object.entries(obj.properties as Record<string, unknown>)) {
      collectBareObjectSchemaPaths(child, `${path}.properties.${key}`, out)
    }
  }
  if (obj.items !== undefined) {
    collectBareObjectSchemaPaths(obj.items, `${path}.items`, out)
  }
  if (obj.additionalProperties !== null && typeof obj.additionalProperties === 'object') {
    collectBareObjectSchemaPaths(obj.additionalProperties, `${path}.additionalProperties`, out)
  }
}

describe('control plane tool schemas slimming & steady-state pruning', () => {
  it('forbids bare type="object" schemas without properties or additionalProperties across all control plane tools', () => {
    const tools = buildHostControlTools(
      { kind: 'device' },
      {} as HostAgentStore,
      createFullMockBackend(),
      { includeFlowTools: true },
    )
    const barePaths: string[] = []
    for (const tool of tools) {
      collectBareObjectSchemaPaths(tool.inputSchema, tool.name, barePaths)
    }
    expect(barePaths).toEqual([])
  })

  it('keeps all 58 control plane tools intact while cutting total schema tokens <= 7.95k and Layer 0 core rules <= 1.7k', () => {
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
    expect(totalTokens).toBeLessThanOrEqual(7_950)

    const layer0Core = buildLayer0SystemPrefix({ scope: { kind: 'device' } })
    expect(estimateTokens(layer0Core)).toBeLessThanOrEqual(1_750)
    const coreRulesStart = layer0Core.indexOf('核心准则：')
    expect(coreRulesStart).toBeGreaterThanOrEqual(0)
    expect(estimateTokens(layer0Core.slice(coreRulesStart))).toBeLessThanOrEqual(1_700)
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

  it('returns compact JSON and applies lossless compact projections for read-only control plane tools', async () => {
    const longOutput = `HEAD_MARKER_${'正文内容分析结论'.repeat(400)}_TAIL_MARKER`
    const mockRuns = Array.from({ length: 12 }, (_, i) => ({
      id: `run-${i + 1}`,
      triggerId: `trg-${i + 1}`,
      status: 'succeeded',
      at: '2026-12-28T01:00:00.000Z',
    }))
    const mockDevices = [
      {
        deviceId: 'dev-1',
        hostname: 'node-a',
        isSelf: true,
        online: true,
        role: 'root' as const,
        supportsRemoteHost: true,
        canDispatch: true,
        managedProjectsCount: 3,
        activeTasksCount: 2,
        blockedDecisionsCount: 0,
        metrics: {
          cpuLoad: { load1: 1.25, load5: 1.1, load15: 0.9 },
          mem: { totalBytes: 1000, usedBytes: 620 },
          disk: { totalBytes: 2000, usedBytes: 800 },
          uptimeSec: 3600,
          cpuPercent: 24.4,
          cpuCores: 8,
          disks: [{ mount: '/', totalBytes: 2000, usedBytes: 800 }],
        },
      },
    ]
    const hugeTasks = Array.from({ length: 40 }, (_, i) => ({
      chatId: `chat-${i}`,
      title: `超长任务标题-${i}-${'X'.repeat(200)}`,
      projectPath: '/repo/a',
      turnState: 'idle',
    }))

    const backend = createFullMockBackend({
      getTaskDetail: async () => ({
        chatId: 'chat-1',
        title: '测试任务',
        projectPath: '/repo/a',
        branch: 'feat/x',
        baseRef: 'master',
        workspace: { mode: 'worktree', path: '/repo/a', branch: 'feat/x', baseBranch: 'master' },
        worktree: { path: '/repo/a', repoPath: '/repo/a', branch: 'feat/x', baseBranch: 'master' },
        pendingQuestions: [],
        pendingApprovals: [],
        lastAssistantTextMeta: { totalChars: longOutput.length, returnedChars: longOutput.length, truncated: false, mode: 'full' },
        lastAssistantText: longOutput,
      }),
      triggers: {
        upsertTrigger: async () => ({ trigger: {} as never }),
        listTriggers: () => ({ triggers: [], recentRuns: mockRuns as never }),
        cancelTriggers: () => [],
      },
      listDevices: async () => mockDevices as never,
      getStateBoard: async () =>
        ({
          generatedAt: '2026-12-28T01:00:00.000Z',
          scope: { kind: 'device' },
          activeTasks: hugeTasks,
          pendingDecisions: [],
          enabledCronsCount: 0,
        }) as never,
    })

    const tools = buildHostControlTools({ kind: 'device' }, {} as HostAgentStore, backend)
    const ctx = {
      hostId: 'device:self',
      scope: { kind: 'device' as const },
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    // 1. get_task_detail 默认紧凑视图 + includeFullOutput 按需全量
    const detailTool = tools.find(t => t.name === 'get_task_detail')!
    const compactDetailRes = await detailTool.execute({ chatId: 'chat-1' }, ctx)
    expect(compactDetailRes.text).not.toContain('\n  ')
    const compactDetail = JSON.parse(compactDetailRes.text) as Record<string, unknown>
    expect(compactDetail.pendingQuestions).toBeUndefined()
    expect(compactDetail.pendingApprovals).toBeUndefined()
    expect(compactDetail.worktree).toBeUndefined()
    expect(compactDetail.workspace).toEqual({ mode: 'worktree' })
    expect(typeof compactDetail.lastAssistantText).toBe('string')
    expect((compactDetail.lastAssistantText as string).length).toBeLessThanOrEqual(1_800)
    expect(compactDetail.lastAssistantText as string).toContain('HEAD_MARKER_')
    expect(compactDetail.lastAssistantText as string).toContain('_TAIL_MARKER')
    expect(compactDetail.lastAssistantText as string).toContain(`共 ${longOutput.length} 字`)

    const fullDetailRes = await detailTool.execute({ chatId: 'chat-1', includeFullOutput: true }, ctx)
    const fullDetail = JSON.parse(fullDetailRes.text) as Record<string, unknown>
    expect(fullDetail.lastAssistantText).toBe(longOutput)

    // 2. list_task_triggers 默认省略 recentRuns，按需返回最多 5 条
    const triggersTool = tools.find(t => t.name === 'list_task_triggers')!
    const defaultTriggers = JSON.parse((await triggersTool.execute({}, ctx)).text) as Record<string, unknown>
    expect(defaultTriggers.recentRuns).toBeUndefined()
    const withRuns = JSON.parse((await triggersTool.execute({ includeRecentRuns: true }, ctx)).text) as {
      recentRuns: unknown[]
    }
    expect(withRuns.recentRuns).toHaveLength(5)

    // 3. list_devices 默认省略嵌套 metrics，保留 metricsSummary；includeMetrics=true 返回完整 metrics
    const devicesTool = tools.find(t => t.name === 'list_devices')!
    const compactDevices = JSON.parse((await devicesTool.execute({}, ctx)).text) as Array<Record<string, unknown>>
    expect(compactDevices[0]?.metrics).toBeUndefined()
    expect(compactDevices[0]?.metricsSummary).toEqual({ cpuPct: 24, load1: 1.25, memPct: 62, diskPct: 40 })
    const fullDevices = JSON.parse((await devicesTool.execute({ includeMetrics: true }, ctx)).text) as Array<
      Record<string, unknown>
    >
    expect(fullDevices[0]?.metrics).toBeDefined()

    // 4. get_state_snapshot 单段上限 <= 6,000 字符
    const snapshotTool = tools.find(t => t.name === 'get_state_snapshot')!
    const snapRes = await snapshotTool.execute({ section: 'tasks' }, ctx)
    expect(snapRes.text.length).toBeLessThanOrEqual(6_000)
    expect(snapRes.text).toContain('…[快照已截断，总长度')
  })
})
