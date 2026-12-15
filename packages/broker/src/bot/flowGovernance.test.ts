import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  botFlowsNs2Key,
  hostBotIdForDevice,
  type BotFlowsRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BOT_FLOW_TOOL_NAMES, ScenarioFlowEngine, ScenarioFlowStore } from '../flow/index.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { HostAgentStore } from '../hostAgent/store.js'
import { buildHostControlTools, type HostToolsBackend } from '../hostAgent/tools.js'
import type { HostFlowToolsBridge } from '../hostAgent/toolsShared.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { WorkspaceStore } from '../workspace/store.js'
import { createBotFlowToolsBridge } from './flowGovernance.js'
import { WorkspaceBotRegistryService } from './registry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function sampleFlow(id: string, name: string): ScenarioFlowUpsertInput {
  return {
    id,
    name,
    enabled: true,
    trigger: { kind: 'schedule', expr: '0 8 * * *' },
    steps: [{ id: 's1', kind: 'bot_synthesize', promptTemplate: '巡检报告', outputSchema: 'report' }],
  }
}

function makeStubBackend(flows: HostFlowToolsBridge): HostToolsBackend {
  return {
    listManagedProjects: () => [],
    flows,
    getStateBoard: vi.fn(),
    getTaskDetail: vi.fn(),
    createTask: vi.fn(),
    sendToTask: vi.fn(),
    stopTask: vi.fn(),
    archiveTask: vi.fn(),
    answerDecision: vi.fn(),
    setTaskConfirmationState: vi.fn(),
    listProposals: vi.fn(() => []),
    getProposal: vi.fn(() => null),
    approveProposal: vi.fn(),
    rejectProposal: vi.fn(),
    listCrons: vi.fn(() => ({ jobs: [], recentRuns: [] })),
    getMemory: vi.fn(() => ''),
    updateMemory: vi.fn(),
    compressHistory: vi.fn(() => ({ spans: 0 })),
  } as unknown as HostToolsBackend
}

async function setupCluster() {
  const rootDir = makeTempDir('sh-flow-gov-root-')
  const edgeDir = makeTempDir('sh-flow-gov-edge-')
  const { runtime: rootWs } = WorkspaceRuntime.initRoot({
    root: rootDir,
    label: 'root-box',
    deviceId: 'dev-root',
    webPassphrase: 'test-passphrase-1234',
  })
  const edgeId = generateDeviceIdentity('dev-edge')
  rootWs.approveDevice({
    deviceId: edgeId.deviceId,
    signPubKey: edgeId.sign.pubKey,
    boxPubKey: edgeId.box.pubKey,
    role: 'untrusted',
    label: 'edge-box',
  })
  const rootRegistry = new WorkspaceBotRegistryService(rootWs)
  await rootRegistry.ensureGenesisStarhiveBot()
  await rootRegistry.upsertBot({
    id: 'bot:scn_trade',
    kind: 'scenario',
    name: 'Trade Bot',
    description: '交易监控',
    personaPrompt: '',
    scope: { mode: 'scoped', deviceIds: ['dev-root'] },
    hostDeviceId: 'dev-root',
  })

  const edgeStore = new WorkspaceStore({ identity: edgeId, snapshot: rootWs.store.getSnapshot() })
  const edgeWs = new WorkspaceRuntime({ root: edgeDir, store: edgeStore })
  const edgeRegistry = new WorkspaceBotRegistryService(edgeWs)

  const rootFlowStore = new ScenarioFlowStore({
    brokerRoot: rootDir,
    getBotStateDir: botId => join(rootDir, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    workspace: rootWs,
  })
  const edgeFlowStore = new ScenarioFlowStore({
    brokerRoot: edgeDir,
    getBotStateDir: botId => join(edgeDir, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    workspace: edgeWs,
  })

  const makeEngine = (deviceId: string, store: ScenarioFlowStore, reg: WorkspaceBotRegistryService) =>
    new ScenarioFlowEngine({
      selfDeviceId: deviceId,
      store,
      listHostedBots: () => reg.listBots({ includeBuiltinHosts: true }).filter(b => b.hostDeviceId === deviceId),
      getBot: id => reg.getBot(id),
      getTags: () => reg.readTagsRecord(),
      listKnownDeviceIds: () => ['dev-root', edgeId.deviceId],
      dispatchTask: vi.fn(async () => ({ chatId: 'chat-1' })),
    })

  return {
    rootDir,
    edgeDir,
    rootWs,
    edgeWs,
    edgeDeviceId: edgeId.deviceId,
    rootRegistry,
    edgeRegistry,
    rootFlowStore,
    edgeFlowStore,
    rootFlowEngine: makeEngine('dev-root', rootFlowStore, rootRegistry),
    edgeFlowEngine: makeEngine(edgeId.deviceId, edgeFlowStore, edgeRegistry),
  }
}

describe('Unified Flow 工具挂载、Origin Gate 与跨 Bot 治理', () => {
  it.each([
    { label: 'bot:host:*（单机内置 Host Bot）', botId: hostBotIdForDevice('dev-root'), kind: 'host' as const, expectCross: false },
    { label: 'bot:scn_*（场景 Bot）', botId: 'bot:scn_trade', kind: 'scenario' as const, expectCross: false },
    { label: 'bot:starhive（Root 总控 Bot）', botId: STARHIVE_BOT_ID, kind: 'starhive' as const, expectCross: true },
  ])('$label 暴露全套 Flow 工具并按角色精确门控 targetBotId 与 Origin Gate', async ({ botId, kind, expectCross }) => {
    const c = await setupCluster()
    const bridge = createBotFlowToolsBridge({
      selfBotId: botId,
      selfBotKind: kind,
      selfDeviceId: 'dev-root',
      registry: c.rootRegistry,
      flowStore: c.rootFlowStore,
      flowEngine: c.rootFlowEngine,
      getPeerPool: () => null,
    })
    expect(bridge.canCrossBotGovern).toBe(expectCross)

    const tools = buildHostControlTools(
      { kind: 'device' },
      new HostAgentStore(c.rootDir),
      makeStubBackend(bridge),
      { includeFlowTools: kind !== 'host' },
    )
    const byName = new Map(tools.map(t => [t.name, t]))
    for (const name of BOT_FLOW_TOOL_NAMES) {
      expect(byName.has(name)).toBe(true)
    }

    // 只读工具允许 event Turn；写工具严格 mutation + allowInEventTurn=false
    for (const ro of ['list_flows', 'get_flow', 'list_flow_runs', 'draft_flow']) {
      expect(byName.get(ro)!.allowInEventTurn).toBe(true)
    }
    for (const rw of ['upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now']) {
      expect(byName.get(rw)!.resultKind).toBe('mutation')
      expect(byName.get(rw)!.allowInEventTurn).toBe(false)
    }

    // schema 中仅 bot:starhive 暴露 targetBotId
    const deleteProps = (byName.get('delete_flow')!.inputSchema.properties ?? {}) as Record<string, unknown>
    expect('targetBotId' in deleteProps).toBe(expectCross)

    // 自管理：写入 -> 查询 -> event Turn 拦写 -> 用户轮删除
    const userCtx = { hostId: 'device:self', scope: { kind: 'device' as const }, origin: 'user' as const, signal: new AbortController().signal }
    const eventCtx = { ...userCtx, origin: 'event' as const }
    const saved = await byName.get('upsert_flow')!.execute(sampleFlow('cron_c1', '旧巡检') as unknown as Record<string, unknown>, userCtx)
    expect(saved.isError).toBeUndefined()

    const blockedInEvent = await byName.get('delete_flow')!.execute({ flowId: 'cron_c1' }, eventCtx)
    expect(blockedInEvent.isError).toBe(true)
    expect(blockedInEvent.text).toContain('blockedByOriginGate')

    const deleted = await byName.get('delete_flow')!.execute({ flowId: 'cron_c1' }, userCtx)
    expect(deleted.isError).toBeUndefined()
    expect(c.rootFlowStore.listFlows(botId)).toHaveLength(0)

    // 非 starhive 即使手动传入 targetBotId 也会被桥接层硬拒绝
    if (!expectCross) {
      const denied = await bridge.execute({
        toolName: 'list_flows',
        args: { targetBotId: STARHIVE_BOT_ID },
        origin: 'user',
      })
      expect((denied as { ok?: boolean }).ok).toBe(false)
    }
  })

  it('bot:starhive 跨机盘点与清理 untrusted 节点 bot:host:* 残留 Flow，同步 NS2 且委托轮次禁写', async () => {
    const c = await setupCluster()
    const edgeHostBotId = hostBotIdForDevice(c.edgeDeviceId)

    // 模拟 untrusted 远端节点存在残留旧 Flow，且 NS2 也有旧快照（阴影场景）
    await c.rootFlowStore.upsertFlow(edgeHostBotId, sampleFlow('cron_cron-c16a06d0', '残留巡检 A'))
    await c.rootFlowStore.upsertFlow(edgeHostBotId, sampleFlow('cron_cron-b1896456', '残留巡检 B'))
    const ns2Snap = c.rootWs.getConfig<BotFlowsRecord>(botFlowsNs2Key(edgeHostBotId))!
    // 同步快照到 untrusted 节点内存
    c.edgeWs.store.applySnapshotReset(c.rootWs.store.getSnapshot())
    expect(c.edgeFlowStore.listFlows(edgeHostBotId)).toHaveLength(2)

    // untrusted 节点本机自管理删除 1 条后，即使 NS2 仍是旧快照，本地查询立即生效（不被阴影覆盖）
    expect(await c.edgeFlowStore.deleteFlow(edgeHostBotId, 'cron_cron-b1896456')).toBe(true)
    expect(c.edgeFlowStore.listFlows(edgeHostBotId).map(f => f.id)).toEqual(['cron_cron-c16a06d0'])
    expect(ns2Snap.flows).toHaveLength(2)

    // 构造 PeerPool mock，将 bot.rpc 路由至 edgeFlowStore
    const peerPool = {
      isOnline: vi.fn((devId: string) => devId === c.edgeDeviceId),
      request: vi.fn(async (_devId: string, op: string, body: Record<string, unknown>) => {
        expect(op).toBe('bot.rpc')
        const botId = String(body.botId)
        const action = String(body.action)
        const payload = (body.payload ?? {}) as Record<string, unknown>
        if (action === 'flow.list') return { flows: c.edgeFlowStore.listFlows(botId), recentRuns: [] }
        if (action === 'flow.toggle') return { flow: await c.edgeFlowStore.toggleFlow(botId, String(payload.flowId), Boolean(payload.enabled)) }
        if (action === 'flow.delete') return { deleted: await c.edgeFlowStore.deleteFlow(botId, String(payload.flowId)) }
        throw new Error(`unexpected action ${action}`)
      }),
    } as unknown as HostRemotePeerPool

    const starhiveBridge = createBotFlowToolsBridge({
      selfBotId: STARHIVE_BOT_ID,
      selfBotKind: 'starhive',
      selfDeviceId: 'dev-root',
      registry: c.rootRegistry,
      flowStore: c.rootFlowStore,
      flowEngine: c.rootFlowEngine,
      getPeerPool: () => peerPool,
    })

    // 1. targetBotId="*" 全集群汇总能看到远端 untrusted bot:host:* 的实时残留 Flow
    const clusterList = (await starhiveBridge.execute({
      toolName: 'list_flows',
      args: { targetBotId: '*' },
      origin: 'user',
    })) as { totalFlows: number; bots: Array<{ botId: string; source: string; flows: Array<{ id: string }> }> }
    const edgeEntry = clusterList.bots.find(b => b.botId === edgeHostBotId)
    expect(edgeEntry?.source).toBe('remote_rpc')
    expect(edgeEntry?.flows.map(f => f.id)).toEqual(['cron_cron-c16a06d0'])

    // 2. 委托轮次（isRemoteDelegatedTurn=true）下隐藏 targetBotId 且桥接层硬拦截跨 Bot 写操作
    const delegatedTools = buildHostControlTools(
      { kind: 'device' },
      new HostAgentStore(c.rootDir),
      makeStubBackend(starhiveBridge),
      { isRemoteDelegatedTurn: true },
    )
    const delegatedDelete = delegatedTools.find(t => t.name === 'delete_flow')!
    expect('targetBotId' in ((delegatedDelete.inputSchema.properties ?? {}) as Record<string, unknown>)).toBe(false)
    const blockedDelegated = await starhiveBridge.execute({
      toolName: 'delete_flow',
      args: { targetBotId: edgeHostBotId, flowId: 'cron_cron-c16a06d0' },
      origin: 'user',
      isRemoteDelegatedTurn: true,
    })
    expect((blockedDelegated as { ok?: boolean }).ok).toBe(false)

    // 3. 用户在 bot:starhive 直接调用 delete_flow 清理远端残留 Flow，并自动回写 NS2 收敛
    const delRes = (await starhiveBridge.execute({
      toolName: 'delete_flow',
      args: { targetBotId: edgeHostBotId, flowId: 'cron_cron-c16a06d0' },
      origin: 'user',
    })) as { ok: boolean; deleted: boolean; ns2Synced: boolean }
    expect(delRes.ok).toBe(true)
    expect(delRes.deleted).toBe(true)
    expect(delRes.ns2Synced).toBe(true)
    expect(c.edgeFlowStore.listFlows(edgeHostBotId)).toHaveLength(0)
    expect(c.rootFlowStore.listFlows(edgeHostBotId)).toHaveLength(0)

    // 4. 跨 Bot 禁止 upsert_flow / run_flow_now（最小权限）
    const crossUpsert = await starhiveBridge.execute({
      toolName: 'upsert_flow',
      args: { targetBotId: edgeHostBotId, ...sampleFlow('f_bad', '非法注入') },
      origin: 'user',
    })
    expect((crossUpsert as { ok?: boolean }).ok).toBe(false)
  })
})
