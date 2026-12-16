import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  botFlowsNs2Key,
  createBuiltinHostBot,
  createGenesisStarhiveBot,
  hostBotIdForDevice,
  scenarioFlowSchema,
  type BotDefinition,
  type CronJob,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { HierarchicalMemoryStore } from '../memory/index.js'
import { HostAgentStore } from '../hostAgent/store.js'
import { buildHostControlTools } from '../hostAgent/tools.js'
import { createHostToolsBackend } from '../hostAgent/toolsBackend.js'
import { buildFlowControlTools } from '../hostAgent/toolsFlow.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { assertPeerRequestAuthorized } from '../mesh/peerAuthz.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { executeBotFlowTool } from './botFlowTools.js'
import { ScenarioFlowEngine } from './engine.js'
import { ScenarioFlowStore } from './store.js'

const tempDirs: string[] = []
function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-legacy-flow-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeBot(input: {
  id: string
  kind: BotDefinition['kind']
  name: string
  hostDeviceId: string
  archived?: boolean
  scope?: BotDefinition['scope']
}): BotDefinition {
  return {
    id: input.id,
    kind: input.kind,
    name: input.name,
    description: '',
    personaPrompt: '',
    scope: input.scope ?? { mode: 'scoped', deviceIds: [input.hostDeviceId] },
    hostDeviceId: input.hostDeviceId,
    attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
    ...(input.archived !== undefined ? { archived: input.archived } : {}),
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function makeScheduleFlowInput(
  id: string,
  name: string,
  deviceId: string,
  createdBy: ScenarioFlowUpsertInput['createdBy'] = 'cron_migration',
  projectPath = '/srv/trade',
): ScenarioFlowUpsertInput {
  return {
    id,
    name,
    enabled: true,
    trigger: { kind: 'schedule', expr: '*/5 * * * *' },
    steps: [
      {
        id: 'step-1',
        kind: 'dispatch_task',
        target: { deviceId, projectPath },
        mode: 'readonly_scout',
        engine: 'claude',
        promptTemplate: 'check status',
        awaitCompletion: true,
      },
    ],
    createdBy,
  }
}

function makeMockWorkspace(opts: { isTrusted: boolean; trustedDevices?: string[] }) {
  const store = new Map<string, unknown>()
  const putConfig = vi.fn(async (key: string, val: unknown) => {
    store.set(key, val)
  })
  const trustedSet = new Set(opts.trustedDevices ?? (opts.isTrusted ? ['dev-root'] : []))
  const ws = {
    isTrusted: opts.isTrusted,
    isTrustedRole: (devId: string) => trustedSet.has(devId),
    getConfig: <T>(key: string) => store.get(key) as T | undefined,
    putConfig,
  } as unknown as WorkspaceRuntime
  return { ws, store, putConfig }
}

describe('Legacy Host Bot flow migration dedupe & reconcile', () => {
  it('skips migrating cron jobs already owned by or superseded by active Scenario Bots without losing unmigrated jobs', async () => {
    const root = makeTempRoot()
    const deviceId = 'glu-research'
    const hostBotId = hostBotIdForDevice(deviceId)
    const scnBot = makeBot({
      id: 'bot:scn_gluttonous_trade',
      kind: 'scenario',
      name: 'Gluttonous Trade',
      hostDeviceId: deviceId,
    })

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })

    // Scenario Bot 已有同 ID 的 cron_cron-c16a06d0 与同名的「每日盘后复盘」
    await store.upsertFlow(scnBot.id, makeScheduleFlowInput('cron_cron-c16a06d0', '盘前健康巡检', deviceId, 'user'))
    await store.upsertFlow(scnBot.id, makeScheduleFlowInput('flow_post_market', '每日盘后复盘', deviceId, 'user'))

    const cronDir = join(root, 'state', 'cron')
    mkdirSync(cronDir, { recursive: true })
    const jobs: CronJob[] = [
      {
        id: 'cron-c16a06d0',
        scope: { kind: 'project', projectPath: '/srv/trade' },
        name: '盘前健康巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 8 * * *' },
        action: { mode: 'proposal', engine: 'claude', promptTemplate: 'check' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      {
        id: 'cron-b1896456',
        scope: { kind: 'project', projectPath: '/srv/trade' },
        name: '每日盘后复盘',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 16 * * *' },
        action: { mode: 'proposal', engine: 'claude', promptTemplate: 'review' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      {
        id: 'cron-unmigrated',
        scope: { kind: 'project', projectPath: '/srv/other' },
        name: '本机未迁移磁盘巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: 'df -h' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 600_000 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
    ]
    atomicWriteJsonSync(join(cronDir, 'jobs.json'), { version: 1, jobs })

    const res = await store.migrateLegacyCronJobs(deviceId, {
      listActiveNonHostBots: () => [scnBot],
    })

    expect(res.migratedCount).toBe(1)
    expect(res.flowIds).toEqual(['cron_cron-unmigrated'])
    expect(res.skippedSupersededIds).toEqual(['cron_cron-c16a06d0', 'cron_cron-b1896456'])
    expect(store.listFlows(hostBotId).map(f => f.id)).toEqual(['cron_cron-unmigrated'])
    expect(store.listFlows(scnBot.id).map(f => f.id)).toEqual(['cron_cron-c16a06d0', 'flow_post_market'])
  })

  it('reconciles superseded legacy host flows while preserving unmigrated, manual, archived-only, and Scenario Bot flows', async () => {
    const root = makeTempRoot()
    const devA = 'glu-research'
    const devB = 'other-node'
    const hostA = hostBotIdForDevice(devA)
    const hostB = hostBotIdForDevice(devB)
    const { ws, putConfig } = makeMockWorkspace({ isTrusted: true, trustedDevices: ['dev-root'] })

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      workspace: ws,
    })

    const activeScn = makeBot({
      id: 'bot:scn_gluttonous_trade',
      kind: 'scenario',
      name: 'Gluttonous Trade',
      hostDeviceId: devA,
    })
    const archivedScn = makeBot({
      id: 'bot:scn_archived',
      kind: 'scenario',
      name: 'Archived Bot',
      hostDeviceId: devA,
      archived: true,
    })

    // Scenario Bot 正式 Flow
    await store.upsertFlow(activeScn.id, makeScheduleFlowInput('cron_cron-c16a06d0', '策略巡检', devA, 'user'))
    await store.upsertFlow(activeScn.id, makeScheduleFlowInput('flow_rebalance', '每日调仓检查', devA, 'user'))
    await store.upsertFlow(archivedScn.id, makeScheduleFlowInput('cron_cron-archived', '归档任务', devA, 'user'))

    // Host A 残留旧副本 + 未迁移旧 Flow + 手工 Flow + 仅归档 Bot 持有的旧 Flow
    await store.upsertFlow(hostA, makeScheduleFlowInput('cron_cron-c16a06d0', '策略巡检', devA, 'cron_migration'))
    await store.upsertFlow(hostA, makeScheduleFlowInput('cron_cron-b1896456', '每日调仓检查', devA, 'cron_migration'))
    await store.upsertFlow(hostA, makeScheduleFlowInput('cron_cron-unmigrated', '主机独有巡检', devA, 'cron_migration'))
    await store.upsertFlow(hostA, makeScheduleFlowInput('flow_manual_same_name', '每日调仓检查', devA, 'user'))
    await store.upsertFlow(hostA, makeScheduleFlowInput('cron_cron-archived', '归档任务', devA, 'cron_migration'))

    // Host B 上跨无关设备的同名旧 Flow（activeScn scope 仅覆盖 devA，不覆盖 devB）
    await store.upsertFlow(hostB, makeScheduleFlowInput('cron_cron-devb', '每日调仓检查', devB, 'cron_migration'))

    putConfig.mockClear()

    const result = await store.reconcileLegacyHostFlows({
      selfDeviceId: 'dev-root',
      activeNonHostBots: [activeScn, archivedScn],
      targetDeviceIds: ['dev-root', devA, devB],
    })

    expect(result.cleaned).toHaveLength(1)
    expect(result.cleaned[0]!.hostBotId).toBe(hostA)
    expect(result.cleaned[0]!.removedFlowIds).toEqual(['cron_cron-c16a06d0', 'cron_cron-b1896456'])
    expect(result.cleaned[0]!.matchedBy['cron_cron-c16a06d0']?.matchKind).toBe('id')
    expect(result.cleaned[0]!.matchedBy['cron_cron-b1896456']?.matchKind).toBe('name')

    // 验证未迁移、手工新建、仅归档 Bot 持有、跨无关设备以及 Scenario Bot 正式 Flow 全部保留
    expect(store.listFlows(hostA).map(f => f.id)).toEqual([
      'cron_cron-unmigrated',
      'flow_manual_same_name',
      'cron_cron-archived',
    ])
    expect(store.listFlows(hostB).map(f => f.id)).toEqual(['cron_cron-devb'])
    expect(store.listFlows(activeScn.id).map(f => f.id)).toEqual(['cron_cron-c16a06d0', 'flow_rebalance'])
    expect(putConfig).toHaveBeenCalledWith(botFlowsNs2Key(hostA), expect.anything())
  })

  it('prevents untrusted node reconcile from writing NS2 or touching other devices', async () => {
    const root = makeTempRoot()
    const { ws, putConfig } = makeMockWorkspace({ isTrusted: false })
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      workspace: ws,
    })

    const scn = makeBot({ id: 'bot:scn_local', kind: 'scenario', name: 'Local', hostDeviceId: 'dev-untrusted' })
    const selfHost = hostBotIdForDevice('dev-untrusted')
    const otherHost = hostBotIdForDevice('dev-other')

    await store.upsertFlow(scn.id, makeScheduleFlowInput('cron_dup', '巡检', 'dev-untrusted', 'user'))
    await store.upsertFlow(selfHost, makeScheduleFlowInput('cron_dup', '巡检', 'dev-untrusted', 'cron_migration'))
    await store.upsertFlow(otherHost, makeScheduleFlowInput('cron_dup', '巡检', 'dev-other', 'cron_migration'))

    const res = await store.reconcileLegacyHostFlows({
      selfDeviceId: 'dev-untrusted',
      activeNonHostBots: [scn],
      targetDeviceIds: ['dev-untrusted', 'dev-other'],
    })

    expect(res.cleaned.map(c => c.hostBotId)).toEqual([selfHost])
    expect(store.listFlows(selfHost)).toHaveLength(0)
    expect(store.listFlows(otherHost)).toHaveLength(1)
    expect(putConfig).not.toHaveBeenCalled()
  })

  it('skips superseded legacy host flows at schedule tick time so untrusted nodes never double-run', async () => {
    const root = makeTempRoot()
    const deviceId = 'glu-research'
    const hostBot = createBuiltinHostBot(deviceId, 'glu-research', 1000)
    const scnBot = makeBot({
      id: 'bot:scn_gluttonous_trade',
      kind: 'scenario',
      name: 'Gluttonous Trade',
      hostDeviceId: deviceId,
    })

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    await store.upsertFlow(scnBot.id, makeScheduleFlowInput('cron_cron-c16a06d0', '策略巡检', deviceId, 'user'))
    await store.upsertFlow(hostBot.id, makeScheduleFlowInput('cron_cron-c16a06d0', '策略巡检', deviceId, 'cron_migration'))
    await store.upsertFlow(hostBot.id, makeScheduleFlowInput('cron_cron-only-host', '主机独有巡检', deviceId, 'cron_migration'))

    const dispatched: string[] = []
    const engine = new ScenarioFlowEngine({
      selfDeviceId: deviceId,
      store,
      listHostedBots: () => [hostBot, scnBot],
      listActiveNonHostBots: () => [scnBot],
      getBot: id => (id === hostBot.id ? hostBot : id === scnBot.id ? scnBot : undefined),
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
      listKnownDeviceIds: () => [deviceId],
      dispatchTask: async input => {
        dispatched.push(`${input.botId}:${input.title}`)
        return { chatId: `chat_${dispatched.length}` }
      },
      now: () => Date.parse('2026-12-15T10:05:00.000Z'),
    })

    const triggered = await engine.tickSchedule()
    // 仅触发 scnBot 的「策略巡检」与 hostBot 的未迁移「主机独有巡检」，绝不双跑 hostBot 的「策略巡检」
    expect(triggered).toBe(2)
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(dispatched.sort()).toEqual([
      `${hostBot.id}:[Flow] 主机独有巡检 · step-1`,
      `${scnBot.id}:[Flow] 策略巡检 · step-1`,
    ].sort())
  })
})

describe('bot:starhive cross-bot flow governance & Zero-Hub authorization', () => {
  it('allows bot:starhive on trusted node to inspect cluster flows and delete remote legacy host flows', async () => {
    const root = makeTempRoot()
    const remoteDev = 'glu-research'
    const remoteHostBot = createBuiltinHostBot(remoteDev, 'glu-research', 1000)
    const starhiveBot = createGenesisStarhiveBot('dev-root', 1000)

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-root',
      store,
      listHostedBots: () => [starhiveBot],
      getBot: id => (id === starhiveBot.id ? starhiveBot : undefined),
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
      listKnownDeviceIds: () => ['dev-root', remoteDev],
      dispatchTask: async () => ({ chatId: 'chat_1' }),
    })

    // 模拟远端 untrusted 节点本地残留旧 Flow（未入 NS2）
    const remoteOnlyFlows = [
      {
        ...makeScheduleFlowInput('cron_cron-7dd2d15d', '残留旧巡检', remoteDev, 'cron_migration'),
        id: 'cron_cron-7dd2d15d',
        botId: remoteHostBot.id,
        description: '',
        attentionGate: { notifyWhen: 'on_anomaly_or_proposal', cooldownMinutes: 60, recordDigestOnSilent: true },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
        version: 1,
        updatedAt: 1000,
        consecutiveFailures: 0,
        silentCount: 0,
      },
    ]
    const dispatchRemoteFlowRpc = vi.fn(async (_bot: BotDefinition, action: string, payload: Record<string, unknown>) => {
      if (action === 'flow.list') return { flows: remoteOnlyFlows, recentRuns: [] }
      if (action === 'flow.get') return { flow: remoteOnlyFlows.find(f => f.id === payload.flowId) }
      if (action === 'flow.delete') {
        const idx = remoteOnlyFlows.findIndex(f => f.id === payload.flowId)
        if (idx >= 0) {
          remoteOnlyFlows.splice(idx, 1)
          return { deleted: true }
        }
        return { deleted: false }
      }
      return {}
    })

    const ctx = {
      botId: STARHIVE_BOT_ID,
      botKind: 'starhive' as const,
      isTrustedNode: true,
      store,
      engine,
      listAllBots: () => [starhiveBot, remoteHostBot],
      selfDeviceId: 'dev-root',
      dispatchRemoteFlowRpc,
    }

    const clusterList = (await executeBotFlowTool(ctx, 'list_flows', { targetBotId: '*' })) as {
      totalFlows: number
      bots: Array<{ botId: string; flows: Array<{ id: string; isLegacyCronMigrated: boolean }> }>
    }
    expect(clusterList.totalFlows).toBe(1)
    const remoteEntry = clusterList.bots.find(b => b.botId === remoteHostBot.id)
    expect(remoteEntry?.flows[0]).toMatchObject({ id: 'cron_cron-7dd2d15d', isLegacyCronMigrated: true })

    const fetched = (await executeBotFlowTool(ctx, 'get_flow', {
      targetBotId: remoteHostBot.id,
      flowId: 'cron_cron-7dd2d15d',
    })) as { ok: boolean; flow?: { id: string } }
    expect(fetched.ok).toBe(true)
    expect(fetched.flow?.id).toBe('cron_cron-7dd2d15d')

    // 事件轮次写操作仍被 Origin Gate 硬拦截
    const blocked = (await executeBotFlowTool(
      { ...ctx, isEventTurn: true },
      'delete_flow',
      { targetBotId: remoteHostBot.id, flowId: 'cron_cron-7dd2d15d' },
    )) as { ok: boolean; blockedByOriginGate?: boolean }
    expect(blocked.ok).toBe(false)
    expect(blocked.blockedByOriginGate).toBe(true)

    // 用户轮次允许清理远端遗留 Host Bot Flow
    const deleted = (await executeBotFlowTool(ctx, 'delete_flow', {
      targetBotId: remoteHostBot.id,
      flowId: 'cron_cron-7dd2d15d',
    })) as { ok: boolean; deleted: boolean; remoteSynced?: boolean }
    expect(deleted).toEqual({
      ok: true,
      botId: remoteHostBot.id,
      deleted: true,
      remoteSynced: true,
    })
    expect(remoteOnlyFlows).toHaveLength(0)
  })

  it.each([
    { label: 'Scenario Bot cannot cross-bot list/delete', botId: 'bot:scn_trade', botKind: 'scenario' as const, isTrustedNode: true },
    { label: 'Host Bot cannot cross-bot list/delete', botId: 'bot:host:dev-1', botKind: 'host' as const, isTrustedNode: true },
    { label: 'starhive on untrusted node cannot cross-bot', botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, isTrustedNode: false },
  ])('blocks unauthorized cross-bot governance: $label', async ({ botId, botKind, isTrustedNode }) => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [],
      getBot: () => undefined,
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
      listKnownDeviceIds: () => ['dev-1'],
      dispatchTask: async () => ({ chatId: 'c1' }),
    })

    for (const tool of ['list_flows', 'get_flow', 'toggle_flow', 'delete_flow'] as const) {
      const res = (await executeBotFlowTool(
        { botId, botKind, isTrustedNode, store, engine },
        tool,
        { targetBotId: 'bot:host:glu-research', flowId: 'cron_cron-c16a06d0', enabled: false },
      )) as { ok: boolean; error?: string }
      expect(res.ok).toBe(false)
      expect(res.error).toMatch(/权限拒绝/)
    }
  })

  it('exposes targetBotId on Flow control tools only when canManageCrossBotFlows returns true', () => {
    const scnTools = buildFlowControlTools({
      canManageCrossBotFlows: () => false,
      executeFlowTool: vi.fn(),
    } as unknown as HostToolsBackend)
    expect(scnTools.map(t => t.name)).toContain('list_flows')
    expect(scnTools.find(t => t.name === 'list_flows')?.inputSchema.properties).not.toHaveProperty('targetBotId')

    const starhiveTools = buildFlowControlTools({
      canManageCrossBotFlows: () => true,
      executeFlowTool: vi.fn(),
    } as unknown as HostToolsBackend)
    expect(starhiveTools.find(t => t.name === 'list_flows')?.inputSchema.properties).toHaveProperty('targetBotId')
    expect(starhiveTools.find(t => t.name === 'delete_flow')?.inputSchema.properties).toHaveProperty('targetBotId')
    expect(starhiveTools.find(t => t.name === 'delete_flow')?.allowInEventTurn).toBe(false)
  })

  it('blocks untrusted peer from invoking remote bot.rpc flow.* while allowing trusted root peer', () => {
    const { ws } = makeMockWorkspace({ isTrusted: true, trustedDevices: ['dev-root'] })
    const frame = {
      t: 'req' as const,
      id: 'req-1',
      op: 'bot.rpc' as const,
      body: {
        botId: 'bot:host:glu-research',
        action: 'flow.delete',
        payload: { flowId: 'cron_cron-c16a06d0', callerBotId: 'bot:scn_attacker' },
      },
    }

    expect(() =>
      assertPeerRequestAuthorized({
        frame: frame as never,
        peerDeviceId: 'dev-untrusted',
        selfDeviceId: 'glu-research',
        workspace: ws,
      }),
    ).toThrow(/UNAUTHORIZED|拒绝|不允许/)

    expect(() =>
      assertPeerRequestAuthorized({
        frame: frame as never,
        peerDeviceId: 'dev-root',
        selfDeviceId: 'glu-research',
        workspace: ws,
      }),
    ).not.toThrow()
  })

  it('blocks cross-bot Flow writes during isRemoteDelegatedTurn and hides targetBotId on write tool schemas', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-root',
      store,
      listHostedBots: () => [],
      getBot: () => undefined,
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
      listKnownDeviceIds: () => ['dev-root'],
      dispatchTask: async () => ({ chatId: 'c1' }),
    })

    const delegatedTools = buildFlowControlTools(
      { canManageCrossBotFlows: () => true, executeFlowTool: vi.fn() } as unknown as HostToolsBackend,
      { isRemoteDelegatedTurn: true },
    )
    expect(delegatedTools.find(t => t.name === 'list_flows')?.inputSchema.properties).toHaveProperty('targetBotId')
    for (const writeName of ['upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now']) {
      expect(delegatedTools.find(t => t.name === writeName)?.inputSchema.properties).not.toHaveProperty('targetBotId')
    }

    for (const writeTool of ['toggle_flow', 'delete_flow'] as const) {
      const blocked = (await executeBotFlowTool(
        {
          botId: STARHIVE_BOT_ID,
          botKind: 'starhive',
          isTrustedNode: true,
          isRemoteDelegatedTurn: true,
          store,
          engine,
        },
        writeTool,
        { targetBotId: 'bot:host:dev-edge', flowId: 'cron_cron-c16a06d0', enabled: false },
      )) as { ok: boolean; error?: string }
      expect(blocked.ok).toBe(false)
      expect(blocked.error).toMatch(/委托轮次/)
    }
  })

  it('resolves untrusted node NS2 shadow via updatedAt arbitration and disables legacy jobs.json entries on migration', async () => {
    const root = makeTempRoot()
    const hostBotId = hostBotIdForDevice('dev-edge')
    const { ws, store: ns2 } = makeMockWorkspace({ isTrusted: false })
    let clock = 10_000
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
      workspace: ws,
      now: () => clock,
    })

    const legacyFlow = scenarioFlowSchema.parse({ ...makeScheduleFlowInput('cron_cron-c16a06d0', '残留巡检', 'cron_migration'), botId: hostBotId, version: 1, updatedAt: 20_000 })
    ns2.set(botFlowsNs2Key(hostBotId), { version: 1, botId: hostBotId, flows: [legacyFlow], updatedAt: 20_000 })
    expect(store.listFlows(hostBotId).map(f => f.id)).toEqual(['cron_cron-c16a06d0'])

    // bot:host:* 通过 getFlowToolsContext 暴露 8 个自管理 Flow 工具（无 targetBotId），且本地删除不被旧 NS2 阴影覆盖
    const hostEngine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-edge', store, listHostedBots: () => [], getBot: () => undefined,
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }), listKnownDeviceIds: () => ['dev-edge'],
      dispatchTask: async () => ({ chatId: 'c1' }),
    })
    const hostBackend = createHostToolsBackend({
      brokerRoot: root, store: new HostAgentStore(root), memoryStore: new HierarchicalMemoryStore(root), proposals: { list: () => [], get: () => null } as never,
      confirmations: { list: () => [] } as never, taskBridge: {} as never, now: () => new Date(clock),
      listManagedProjects: () => [], getCronBridge: () => null, emit: vi.fn(), approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      getFlowToolsContext: () => ({ botId: hostBotId, botKind: 'host', isTrustedNode: false, store, engine: hostEngine }),
    })
    expect(hostBackend.canManageCrossBotFlows?.()).toBe(false)
    const hostTools = buildHostControlTools({ kind: 'device' }, new HostAgentStore(root), hostBackend, { includeFlowTools: hostBackend.executeFlowTool !== undefined })
    const delTool = hostTools.find(t => t.name === 'delete_flow')!
    expect(delTool.inputSchema.properties).not.toHaveProperty('targetBotId')
    const delOut = await delTool.execute({ flowId: 'cron_cron-c16a06d0' }, { hostId: 'device:self', scope: { kind: 'device' }, origin: 'user', signal: new AbortController().signal })
    expect(delOut.isError).toBeUndefined()
    expect(store.listFlows(hostBotId)).toHaveLength(0)

    // 随后 Root/Trusted 推送更高 updatedAt 的 NS2 快照时正常收敛覆盖
    const freshFlow = scenarioFlowSchema.parse({ ...makeScheduleFlowInput('flow_new', '新巡检', 'user'), botId: hostBotId, version: 1, updatedAt: 30_000 })
    ns2.set(botFlowsNs2Key(hostBotId), { version: 1, botId: hostBotId, flows: [freshFlow], updatedAt: 30_000 })
    expect(store.listFlows(hostBotId).map(f => f.id)).toEqual(['flow_new'])

    // migrateLegacyCronJobs 迁移完成后将源 jobs.json 中 enabled:true 条目停用并记录 pausedReason
    const cronDir = join(root, 'state', 'cron')
    mkdirSync(cronDir, { recursive: true })
    const jobsPath = join(cronDir, 'jobs.json')
    const legacyCron: CronJob = {
      id: 'cron-old-1', scope: { kind: 'project', projectPath: '/srv/app' }, name: '旧单机巡检', enabled: true,
      trigger: { kind: 'schedule', expr: '0 9 * * *' }, action: { mode: 'report_only', engine: 'claude', promptTemplate: '巡检' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', consecutiveFailures: 0,
    }
    atomicWriteJsonSync(jobsPath, [legacyCron])
    clock = 40_000
    const migrated = await store.migrateLegacyCronJobs('dev-edge')
    expect(migrated.disabledLegacyJobIds).toEqual(['cron-old-1'])
    const persisted = JSON.parse(readFileSync(jobsPath, 'utf8')) as CronJob[]
    expect(persisted[0]?.enabled).toBe(false)
    expect(persisted[0]?.pausedReason).toBe('migrated_to_unified_flow')
  })
})
