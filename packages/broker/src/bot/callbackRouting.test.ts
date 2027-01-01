import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  type BrokerEvtBody,
  type DeviceSummary,
  type HostAgentStreamEvent,
  type TaskRemoteStatus,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, ensureChatDir, readChatMeta, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { syncSubtaskEventToHosts } from '../hostAgent/decisionSync.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { MOCK_HOST_ROUTE } from '../hostAgent/testFixtures.js'
import type { HostToolsBackend } from '../hostAgent/tools.js'
import type { PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotManager } from './manager.js'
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

function setupRootWorkspace(rootDir: string, deviceId = 'dev-root'): WorkspaceRuntime {
  return WorkspaceRuntime.initRoot({
    root: rootDir,
    label: 'Root-Mac',
    deviceId,
    webPassphrase: 'test-passphrase-1234',
  }).runtime
}

function makeFakeChat(rootDir: string, projectPath: string): ChatManager {
  let seq = 0
  return {
    dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
      if (op === 'task.create') {
        seq += 1
        const chatId = `chat-${seq}`
        const proj = typeof body.projectPath === 'string' ? body.projectPath : projectPath
        await writeChatMeta(rootDir, {
          chatId,
          engine: 'agy',
          mode: 'default',
          title: `Task ${seq}`,
          cwd: proj,
          projectPath: proj,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        } as never)
        return { chatId, workspace: { mode: 'worktree' }, worktree: { branch: `task/${chatId}` } }
      }
      return { ok: true }
    }),
    invalidateChatSummary: vi.fn(),
  } as unknown as ChatManager
}

function makeHostManager(input: {
  rootDir: string
  projectPath: string
  chat: ChatManager
  stateDir?: string
  botContext?: { id: string; kind: 'scenario' | 'starhive'; name: string; description: string; personaPrompt: string; hostDeviceId: string }
  listActiveScenarioBotIds?: () => ReadonlySet<string>
  peerPool?: HostRemotePeerPool | null
  onEvent?: (ev: HostAgentStreamEvent) => void
  onLlmCall?: () => void
}): HostAgentManager {
  return new HostAgentManager({
    brokerRoot: input.rootDir,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    ...(input.botContext !== undefined ? { botContext: input.botContext } : {}),
    ...(input.listActiveScenarioBotIds !== undefined ? { listActiveScenarioBotIds: input.listActiveScenarioBotIds } : {}),
    hostname: 'Root-Mac',
    getChat: () => input.chat,
    listManagedProjects: () => [input.projectPath],
    listLlmModels: () => [{ providerId: MOCK_HOST_ROUTE.providerId, providerName: MOCK_HOST_ROUTE.providerName, model: MOCK_HOST_ROUTE.model, label: 'M1', protocol: MOCK_HOST_ROUTE.protocol }],
    resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
    publishEvent: body => {
      input.onEvent?.(body.event)
      return true
    },
    eventCoalesceWindowMs: 5,
    remote: {
      selfDeviceId: 'dev-root',
      getSelfHostname: () => 'Root-Mac',
      getSelfRole: () => 'root',
      getPeerRole: () => 'member',
      getPeerPool: () => input.peerPool ?? null,
    },
    streamImpl: async () => {
      input.onLlmCall?.()
      return { text: '收到任务回调', reasoning: '', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } }
    },
  })
}

async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (cond()) return
    await new Promise(r => setTimeout(r, 15))
  }
  throw new Error('waitUntil timed out')
}

describe('Scenario Bot task callback routing', () => {
  it('persists orchestrator.botId on create_task / create_device_task and routes local callbacks exclusively to the originating bot', async () => {
    const rootDir = makeTempDir('starhive-bot-cb-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.upsertBot({
      id: 'bot:scn_ops',
      kind: 'scenario',
      name: 'Ops Bot',
      hostDeviceId: 'dev-root',
    })

    const chat = makeFakeChat(rootDir, projectPath)
    const deviceEvents: HostAgentStreamEvent[] = []
    const botEvents: Array<{ botId: string; event: HostAgentStreamEvent }> = []
    let deviceLlmCalls = 0
    let botLlmCalls = 0

    const deviceHost = makeHostManager({
      rootDir,
      projectPath,
      chat,
      onEvent: ev => deviceEvents.push(ev),
      onLlmCall: () => { deviceLlmCalls += 1 },
    })
    const manager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      getLocalTriggers: () => deviceHost.triggers,
      publishBotEvent: (botId, event) => {
        botEvents.push({ botId, event })
        return true
      },
      createBotHostAgent: (bot, stateDir, publishBotEvent) =>
        makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id,
            kind: bot.kind === 'starhive' ? 'starhive' : 'scenario',
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
          },
          onEvent: publishBotEvent,
          onLlmCall: () => { botLlmCalls += 1 },
        }),
    })

    try {
      const botRuntime = manager.getOrCreateRuntime('bot:scn_ops')
      const backend = (botRuntime as unknown as { buildToolsBackend(): HostToolsBackend }).buildToolsBackend()

      // 1. create_task 与 create_device_task 均持久化 orchestrator.botId / botName
      const created = await backend.createTask({ projectPath, title: 'Fix deploy', prompt: 'fix it' })
      const devTask = await backend.createDeviceTask!({ title: 'Check disk', prompt: 'df -h' })

      const meta1 = await readChatMeta(rootDir, created.chatId)
      expect(meta1?.orchestrator).toMatchObject({
        deviceId: 'dev-root',
        hostId: 'bot:scn_ops',
        botId: 'bot:scn_ops',
        botName: 'Ops Bot',
      })
      const meta2 = await readChatMeta(rootDir, devTask.chatId)
      expect(meta2?.projectPath).toBe(deviceWorkspacePathFor(rootDir))
      expect(meta2?.orchestrator?.botId).toBe('bot:scn_ops')

      // 2. task.completed（含 device-workspace 任务）精准路由到发起方 Scenario Bot，不唤醒设备 Host Agent
      await manager.onChatEvent({
        chatId: created.chatId,
        seq: 10,
        event: { type: 'turn_state', state: 'idle' },
      })
      await manager.onChatEvent({
        chatId: devTask.chatId,
        seq: 11,
        event: { type: 'turn_state', state: 'idle' },
      })
      await waitUntil(() => botLlmCalls >= 1 && botEvents.some(e => e.botId === 'bot:scn_ops' && e.event.type === 'turn_end'))
      expect(deviceLlmCalls).toBe(0)
      expect(deviceEvents.filter(e => e.type === 'entry_appended')).toHaveLength(0)

      // 3. PR/CI 失败状态回调同样路由到发起方 Scenario Bot
      const ciFailed: TaskRemoteStatus = {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/app',
        branch: 'task/chat-1',
        baseBranch: 'main',
        syncedAt: new Date().toISOString(),
        pr: { number: 42, title: 'Fix', url: 'https://example/42', state: 'open', draft: false },
        ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
        mergedIntoBase: false,
      }
      const prevBotCalls = botLlmCalls
      await manager.onTaskRemoteStatus(created.chatId, ciFailed)
      await waitUntil(() => botLlmCalls > prevBotCalls)
      expect(deviceLlmCalls).toBe(0)
    } finally {
      manager.dispose()
      deviceHost.stop()
    }
  })

  it.each([
    ['task explicitly owned by bot:starhive', { deviceId: 'dev-root', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, boundAt: new Date().toISOString() }],
    ['task owned by legacy bot:host:*', { deviceId: 'dev-root', hostId: 'bot:host:dev-root', botId: 'bot:host:dev-root', boundAt: new Date().toISOString() }],
    ['task whose originating scenario bot was archived', { deviceId: 'dev-root', hostId: 'bot:scn_gone', botId: 'bot:scn_gone', botName: 'Gone', boundAt: new Date().toISOString() }],
  ] as const)('falls back to bot:starhive for %s', async (_label, orchestrator) => {
    const rootDir = makeTempDir('starhive-bot-fallback-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.ensureGenesisStarhiveBot()
    await registry.upsertBot({
      id: 'bot:scn_gone',
      kind: 'scenario',
      name: 'Gone',
      hostDeviceId: 'dev-root',
    })
    await registry.archiveBot('bot:scn_gone')

    const chat = makeFakeChat(rootDir, projectPath)
    let starhiveLlmCalls = 0
    const manager: BotManager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      createBotHostAgent: (bot, stateDir) =>
        makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id,
            kind: bot.kind,
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
          },
          listActiveScenarioBotIds: () => manager.listActiveScenarioBotIds(),
          onLlmCall: () => {
            if (bot.id === STARHIVE_BOT_ID) starhiveLlmCalls += 1
          },
        }),
    })

    try {
      await writeChatMeta(rootDir, {
        chatId: 'chat-fb',
        engine: 'agy',
        mode: 'default',
        title: 'Fallback task',
        cwd: projectPath,
        projectPath,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        ...(orchestrator !== undefined ? { orchestrator } : {}),
      } as never)

      await manager.onChatEvent({
        chatId: 'chat-fb',
        seq: 1,
        event: { type: 'turn_state', state: 'idle' },
      })
      await waitUntil(() => starhiveLlmCalls >= 1)
      expect(starhiveLlmCalls).toBe(1)
    } finally {
      manager.dispose()
    }
  })

  it('isolates remote tracked tasks per bot and routes remote peer callbacks back to the originating Scenario Bot', async () => {
    const rootDir = makeTempDir('starhive-bot-remote-cb-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.upsertBot({
      id: 'bot:scn_remote',
      kind: 'scenario',
      name: 'Remote Ops',
      hostDeviceId: 'dev-root',
    })

    const listeners = new Set<PeerPoolEventListener>()
    const rpcCalls: Array<{ deviceId: string; op: string; body: Record<string, unknown> }> = []
    const nasSummary: DeviceSummary = {
      deviceId: 'dev-nas',
      hostname: 'NAS',
      status: 'online',
      version: '1.0.0',
      os: 'linux',
      arch: 'x64',
      lastSeenAt: new Date().toISOString(),
      tools: { codex: false, agy: true },
    }
    const peerPool: HostRemotePeerPool = {
      listSummaries: () => [nasSummary],
      getSummary: id => (id === 'dev-nas' ? nasSummary : undefined),
      isOnline: id => id === 'dev-nas',
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: (async (deviceId: string, op: string, body: Record<string, unknown>) => {
        rpcCalls.push({ deviceId, op, body })
        if (op === 'hostAgent.remote.taskCreate') {
          return { chatId: 'rem-chat-9', projectPath: '/srv/nas-app', workspaceMode: 'worktree' }
        }
        if (op === 'hostAgent.remote.board') {
          return {
            deviceId: 'dev-nas',
            hostname: 'NAS',
            board: {
              scope: { kind: 'device' },
              activeTasks: [{ chatId: 'rem-chat-9', title: 'Upgrade nginx', projectPath: '/srv/nas-app', turnState: 'idle', updatedAt: new Date().toISOString() }],
              pendingDecisions: [],
              pendingProposalsCount: 0,
              enabledCronsCount: 0,
              updatedAt: new Date().toISOString(),
            },
            managedProjects: ['/srv/nas-app'],
          }
        }
        return { ok: true }
      }) as HostRemotePeerPool['request'],
      addEventListener: listener => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
    }

    const chat = makeFakeChat(rootDir, projectPath)
    let deviceLlmCalls = 0
    let botLlmCalls = 0
    const deviceHost = makeHostManager({
      rootDir,
      projectPath,
      chat,
      peerPool,
      onLlmCall: () => { deviceLlmCalls += 1 },
    })
    deviceHost.attachRemotePool()

    const createBotRuntime = (bot: { id: string; kind: string; name: string; description: string; personaPrompt: string; hostDeviceId: string }, stateDir: string, publishBotEvent: (ev: HostAgentStreamEvent) => boolean) =>
      makeHostManager({
        rootDir,
        projectPath,
        chat,
        stateDir,
        peerPool,
        botContext: {
          id: bot.id,
          kind: bot.kind === 'starhive' ? 'starhive' : 'scenario',
          name: bot.name,
          description: bot.description,
          personaPrompt: bot.personaPrompt,
          hostDeviceId: bot.hostDeviceId,
        },
        onEvent: publishBotEvent,
        onLlmCall: () => { botLlmCalls += 1 },
      })

    const manager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => peerPool,
      getLocalTriggers: () => deviceHost.triggers,
      createBotHostAgent: createBotRuntime,
    })

    try {
      const botRuntime = manager.getOrCreateRuntime('bot:scn_remote')
      const backend = (botRuntime as unknown as { buildToolsBackend(): HostToolsBackend }).buildToolsBackend()
      await backend.createTask({
        deviceId: 'dev-nas',
        projectPath: '/srv/nas-app',
        title: 'Upgrade nginx',
        prompt: 'upgrade nginx',
      })

      // 1. 远端 taskCreate 透传 callerHostId / callerBotId / callerBotName
      const createCall = rpcCalls.find(c => c.op === 'hostAgent.remote.taskCreate')
      expect(createCall?.body).toMatchObject({
        callerHostId: 'bot:scn_remote',
        callerBotId: 'bot:scn_remote',
        callerBotName: 'Remote Ops',
      })

      // 2. 追踪表落盘在 Bot 独立目录，不污染 device-self
      expect(existsSync(join(manager.store.dirFor('bot:scn_remote'), 'tracked-remote-tasks.json'))).toBe(true)
      expect(existsSync(join(rootDir, 'state', 'host-agents', 'device-self', 'tracked-remote-tasks.json'))).toBe(false)

      // 3. 远端 chat.event 仅触发发起方 Scenario Bot，不唤醒设备 Host Agent
      const remoteEv: BrokerEvtBody<'chat.event'> = {
        chatId: 'rem-chat-9',
        seq: 5,
        event: { type: 'turn_state', state: 'idle' },
      }
      for (const l of listeners) l.onChatEvent?.('dev-nas', remoteEv)
      await waitUntil(() => botLlmCalls >= 1)
      expect(deviceLlmCalls).toBe(0)

      // 4. 重启后通过 attachRemotePool 自动恢复存在 tracked-remote-tasks.json 的 Bot 监听
      manager.evictRuntime('bot:scn_remote')
      const prevCalls = botLlmCalls
      manager.attachRemotePool()
      const remoteEv2: BrokerEvtBody<'chat.event'> = {
        chatId: 'rem-chat-9',
        seq: 6,
        event: { type: 'error', kind: 'engine', message: 'nginx reload failed' },
      }
      for (const l of listeners) l.onChatEvent?.('dev-nas', remoteEv2)
      await waitUntil(() => botLlmCalls > prevCalls)
      expect(deviceLlmCalls).toBe(0)
    } finally {
      manager.dispose()
      deviceHost.stop()
    }
  })

  it('preserves Scenario Bot remote tasks in hostAgent.remote.board when remote host filters by hostBotId, reconciles missed completions, and isolates per-bot keepAlive', async () => {
    const rootA = mkdtempSync(join(tmpdir(), 'starhive-bot-src-'))
    const rootB = mkdtempSync(join(tmpdir(), 'starhive-bot-dst-'))
    tempDirs.push(rootA, rootB)
    const projB = join(rootB, 'magpie-docker')
    mkdirSync(projB, { recursive: true })

    // 远端节点 B 开启 hostBotId + listActiveScenarioBotIds（还原线上生产配置）
    const activeScenarioIds = new Set(['bot:scn_infra_ops'])
    const chatB = makeFakeChat(rootB, projB)
    const remoteHostB = new HostAgentManager({
      brokerRoot: rootB,
      hostname: 'tencent-sh1',
      hostBotId: 'bot:host:dev-b',
      listActiveScenarioBotIds: () => activeScenarioIds,
      getChat: () => chatB,
      listManagedProjects: () => [projB],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'unused' }),
      publishEvent: () => true,
      remote: { selfDeviceId: 'dev-b', getSelfHostname: () => 'tencent-sh1' },
    })

    // 模拟在远端节点 B 创建归属 bot:scn_infra_ops 的任务
    const created = (await remoteHostB.dispatch(
      'hostAgent.remote.taskCreate',
      {
        projectPath: projB,
        title: '排查 Magpie 容器状态',
        prompt: 'check docker',
        callerHostId: 'bot:scn_infra_ops',
        callerBotId: 'bot:scn_infra_ops',
        callerBotName: 'Infra Ops',
        callerHostname: 'root-node',
      },
      { peer: { deviceId: 'dev-a', role: 'root' } },
    )) as { chatId: string; projectPath: string }

    // 1. 远端 hostAgent.remote.board 必须包含 bot:scn_infra_ops 的任务（不能被远端 hostBotId 过滤掉）
    const remoteBoardRes = (await remoteHostB.dispatch(
      'hostAgent.remote.board',
      { chatIds: [created.chatId] },
      { peer: { deviceId: 'dev-a', role: 'root' } },
    )) as { board: { activeTasks: Array<{ chatId: string; orchestrator?: { botId?: string } }> } }
    expect(remoteBoardRes.board.activeTasks.map(t => t.chatId)).toEqual([created.chatId])
    expect(remoteBoardRes.board.activeTasks[0]?.orchestrator?.botId).toBe('bot:scn_infra_ops')

    // 2. 源节点 Bot 追踪该任务，拉取状态板后仍在活跃列表且不被误删；重连对账发现已转 idle 时补发 task.completed
    const listeners = new Set<PeerPoolEventListener>()
    const keepAlives = new Set<string>()
    let remoteTurnState: 'running' | 'idle' = 'running'
    const remoteSummary: DeviceSummary = {
      deviceId: 'dev-b',
      hostname: 'tencent-sh1',
      status: 'online',
      version: '0.90.1',
      os: 'linux',
      arch: 'x64',
      lastSeenAt: new Date().toISOString(),
      tools: { codex: false, agy: false },
    }
    const peerPool: HostRemotePeerPool = {
      listSummaries: () => [remoteSummary],
      getSummary: id => (id === 'dev-b' ? remoteSummary : undefined),
      isOnline: id => id === 'dev-b',
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: (async (_deviceId: string, op: string, body: Record<string, unknown>) => {
        if (op === 'hostAgent.remote.board') {
          const res = (await remoteHostB.dispatch('hostAgent.remote.board', body, {
            peer: { deviceId: 'dev-a', role: 'root' },
          })) as {
            deviceId: string
            hostname: string
            board: { activeTasks: Array<Record<string, unknown>>; pendingDecisions: unknown[] }
            managedProjects: string[]
          }
          return {
            ...res,
            board: {
              ...res.board,
              activeTasks: res.board.activeTasks.map(t => ({ ...t, turnState: remoteTurnState })),
            },
          }
        }
        return {}
      }) as HostRemotePeerPool['request'],
      addEventListener: l => {
        listeners.add(l)
        return () => listeners.delete(l)
      },
      acquireKeepAlive: r => { keepAlives.add(r) },
      releaseKeepAlive: r => { keepAlives.delete(r) },
    }

    let botWakes = 0
    const botA = makeHostManager({
      rootDir: rootA,
      projectPath: projB,
      chat: makeFakeChat(rootA, projB),
      stateDir: join(rootA, 'state', 'bots', 'bot-scn-infra'),
      peerPool,
      botContext: {
        id: 'bot:scn_infra_ops',
        kind: 'scenario',
        name: 'Infra Ops',
        description: 'ops',
        personaPrompt: 'ops',
        hostDeviceId: 'dev-a',
      },
      onLlmCall: () => { botWakes += 1 },
    })
    const botB = makeHostManager({
      rootDir: rootA,
      projectPath: projB,
      chat: makeFakeChat(rootA, projB),
      stateDir: join(rootA, 'state', 'bots', 'bot-scn-other'),
      peerPool,
      botContext: {
        id: 'bot:scn_other',
        kind: 'scenario',
        name: 'Other',
        description: 'other',
        personaPrompt: 'other',
        hostDeviceId: 'dev-a',
      },
    })

    try {
      botA.remote.tracker.track({
        deviceId: 'dev-b',
        deviceHostname: 'tencent-sh1',
        chatId: created.chatId,
        projectPath: projB,
        title: '排查 Magpie 容器状态',
        relation: 'owner',
      })
      botB.remote.tracker.track({
        deviceId: 'dev-b',
        deviceHostname: 'tencent-sh1',
        chatId: 'other-chat',
        projectPath: projB,
        title: 'Other task',
        relation: 'owner',
      })
      // 3. 多 Bot 保活键隔离：botB untrack 不影响 botA 的 keepAlive
      expect(keepAlives.size).toBe(2)
      botB.remote.tracker.untrack('dev-b', 'other-chat')
      expect(keepAlives.size).toBe(1)

      // 4. 拉取 botA 状态板：跨设备任务可见且保留在追踪表
      const agentSnap = await botA.getAgent({ kind: 'device' })
      expect(agentSnap.board.activeTasks.some(t => t.chatId === created.chatId && t.isRemote)).toBe(true)
      expect(botA.remote.tracker.list().some(t => t.chatId === created.chatId)).toBe(true)

      // 5. 模拟断线期间远端任务完成（错过实时 chat.event），Peer 重连对账必须补发 task.completed 唤醒 botA
      remoteTurnState = 'idle'
      for (const l of listeners) l.onPeerConnected?.('dev-b')
      await waitUntil(() => botWakes >= 1)
      expect(botWakes).toBe(1)
    } finally {
      botA.stop()
      botB.stop()
      remoteHostB.stop()
    }
  })

  it('triggers Bot-registered task_event(completed -> wake_bot) even when the task is under AutoMerge/CI', async () => {
    const rootDir = makeTempDir('starhive-bot-trigger-automerge-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.upsertBot({
      id: 'bot:scn_release',
      kind: 'scenario',
      name: 'Release Bot',
      hostDeviceId: 'dev-root',
    })

    const chat = makeFakeChat(rootDir, projectPath)
    let botLlmCalls = 0
    let deviceLlmCalls = 0
    const deviceHost = makeHostManager({
      rootDir,
      projectPath,
      chat,
      onLlmCall: () => { deviceLlmCalls += 1 },
    })
    const manager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      getLocalTriggers: () => deviceHost.triggers,
      createBotHostAgent: (bot, stateDir, publishBotEvent) =>
        makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id,
            kind: bot.kind === 'starhive' ? 'starhive' : 'scenario',
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
          },
          onEvent: publishBotEvent,
          onLlmCall: () => { botLlmCalls += 1 },
        }),
    })

    try {
      const botRuntime = manager.getOrCreateRuntime('bot:scn_release')
      const backend = (botRuntime as unknown as { buildToolsBackend(): HostToolsBackend }).buildToolsBackend()
      const created = await backend.createTask({ projectPath, title: 'AutoMerge PR Task', prompt: 'run dry-run' })

      // 标记该任务处于 AutoMerge + CI 运行中
      await writeTaskRemoteStatus(rootDir, created.chatId, {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/app',
        branch: `task/${created.chatId}`,
        baseBranch: 'main',
        pr: { number: 88, title: 'Auto PR', url: 'https://example/88', state: 'open', draft: false, autoMergeEnabled: true },
        ci: { state: 'running', total: 1, passed: 0, failed: 0, pending: 1, checks: [] },
        mergedIntoBase: false,
        syncedAt: new Date().toISOString(),
      })
      await writeTaskDeliveryState(rootDir, created.chatId, {
        phase: 'watching',
        policy: { autoMerge: true, mergeMethod: 'squash', autoFixCi: true, autoResolveConflict: true, conflictStrategy: 'merge', maxCiFixRounds: 3, maxConflictRounds: 2 },
        ciFixRounds: 0,
        conflictRounds: 0,
        updatedAt: new Date().toISOString(),
      })

      // Bot 显式注册 task_event(on: ['completed'], then: wake_bot)
      const { trigger } = await botRuntime.triggers.upsertTrigger(
        {
          name: '子任务完成后唤醒汇报',
          when: { kind: 'task_event', target: { chatId: created.chatId }, on: ['completed'] },
          then: { kind: 'wake_bot', instruction: '请读取子任务产出并向用户汇报', includeSourceContext: false, severity: 'medium' },
        },
        { origin: 'user' },
      )

      await manager.onChatEvent({ chatId: created.chatId, seq: 20, event: { type: 'turn_state', state: 'idle' } })
      await waitUntil(() => botLlmCalls >= 1 && botRuntime.triggers.store.get(trigger.id)?.status === 'fired')
      expect(deviceLlmCalls).toBe(0)
    } finally {
      manager.dispose()
      deviceHost.stop()
    }
  })

  it('BotManager.onChatEvent 对 interrupted 不误发 completed，且对活跃后台任务执行有效空闲门控与 tool_call 归零补发', async () => {
    const rootDir = makeTempDir('starhive-bot-effective-idle-')
    const chatId = 't-bot-eff-idle'
    await ensureChatDir(rootDir, chatId)
    await writeChatMeta(rootDir, {
      chatId,
      engine: 'agy',
      cwd: '/repo/demo',
      projectPath: '/repo/demo',
      mode: 'bypassPermissions',
      kind: 'task',
      title: '有效空闲路由测试',
      createdAt: '2026-12-28T01:00:00.000Z',
      updatedAt: '2026-12-28T01:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await appendChatEvent(rootDir, chatId, 1, {
      type: 'tool_call',
      id: 'sub-9',
      name: 'invoke_subagent',
      status: 'running',
      summary: '运行子代理',
    })
    await appendChatEvent(rootDir, chatId, 2, { type: 'turn_state', state: 'idle' })

    const signals: Array<{ chatId: string; event: string }> = []
    const manager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-a',
      hostname: 'node-a',
      registry: { getBot: () => undefined, listBots: () => [] } as never,
      getLocalTaskBridge: () => null,
      getLocalTriggers: () =>
        ({
          onTaskSignal: vi.fn(async (sig: { chatId: string; event: string }) => {
            signals.push(sig)
            return 1
          }),
        }) as never,
      getPeerPool: () => null,
    })

    // 1) interrupted -> 映射为 error，严禁误发 completed
    await manager.onChatEvent({
      chatId,
      seq: 1,
      event: { type: 'turn_state', state: 'interrupted', reason: 'host_restart' },
    })
    expect(signals).toEqual([{ chatId, event: 'error' }])

    // 2) idle 期间有活跃后台 subagent -> 不发 completed
    await manager.onChatEvent({ chatId, seq: 2, event: { type: 'turn_state', state: 'idle' } })
    expect(signals).toEqual([{ chatId, event: 'error' }])

    // 3) subagent tool_call 终态归零且主 turn 为 idle -> 补发 completed
    await appendChatEvent(rootDir, chatId, 3, {
      type: 'tool_call',
      id: 'sub-9',
      name: 'invoke_subagent',
      status: 'succeeded',
      summary: '子代理完成',
    })
    await manager.onChatEvent({
      chatId,
      seq: 3,
      event: { type: 'tool_call', id: 'sub-9', name: 'invoke_subagent', status: 'succeeded', summary: '子代理完成' },
    })
    expect(signals).toEqual([
      { chatId, event: 'error' },
      { chatId, event: 'completed' },
    ])
  })

  it.each([
    [
      '远端活跃 Scenario Bot',
      { deviceId: 'dev-remote', hostId: 'bot:scn_remote_active', botId: 'bot:scn_remote_active', botName: 'Remote PA', boundAt: '2026-12-28T01:00:00.000Z' },
    ],
    [
      '独立 Mission（无 botId）',
      { deviceId: 'dev-root', hostId: 'mission:m-standalone', parentTaskId: 'm-standalone', boundAt: '2026-12-28T01:00:00.000Z' },
    ],
    [
      '本机活跃 Scenario Bot 运行时初始化异常',
      { deviceId: 'dev-root', hostId: 'bot:scn_broken_local', botId: 'bot:scn_broken_local', botName: 'Broken Local', boundAt: '2026-12-28T01:00:00.000Z' },
    ],
  ] as const)('绝不将 %s 的本地事件或控制事件 fallthrough 给 bot:starhive，且不阻断 localTriggers', async (_label, orchestrator) => {
    const rootDir = makeTempDir('starhive-bot-no-leak-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const remoteId = generateDeviceIdentity('dev-remote')
    await ws.approveDevice({
      deviceId: remoteId.deviceId,
      signPubKey: remoteId.sign.pubKey,
      boxPubKey: remoteId.box.pubKey,
      role: 'member',
      label: 'Remote-Mac',
    })
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.ensureGenesisStarhiveBot()
    await registry.upsertBot({ id: 'bot:scn_remote_active', kind: 'scenario', name: 'Remote PA', hostDeviceId: 'dev-remote' })
    await registry.upsertBot({ id: 'bot:scn_broken_local', kind: 'scenario', name: 'Broken Local', hostDeviceId: 'dev-root' })
    await registry.upsertBot({ id: 'bot:scn_local_ok', kind: 'scenario', name: 'Local OK', hostDeviceId: 'dev-root' })

    const chat = makeFakeChat(rootDir, projectPath)
    let starhiveLlmCalls = 0
    const starhiveEntries: HostAgentStreamEvent[] = []
    const localOkEvents: HostAgentStreamEvent[] = []
    const triggerSignals: Array<{ chatId: string; event: string }> = []

    const manager: BotManager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      getLocalTriggers: () => ({ onTaskSignal: vi.fn(async (s: { chatId: string; event: string }) => { triggerSignals.push(s); return 1 }) }) as never,
      createBotHostAgent: (bot, stateDir) => {
        if (bot.id === 'bot:scn_broken_local') throw new Error('simulated runtime init failure')
        return makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id,
            kind: bot.kind,
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
          },
          listActiveScenarioBotIds: () => manager.listActiveScenarioBotIds(),
          onEvent: ev => {
            if (bot.id === STARHIVE_BOT_ID && ev.type === 'entry_appended') starhiveEntries.push(ev)
            if (bot.id === 'bot:scn_local_ok' && ev.type === 'entry_appended') localOkEvents.push(ev)
          },
          onLlmCall: () => { if (bot.id === STARHIVE_BOT_ID) starhiveLlmCalls += 1 },
        })
      },
    })

    try {
      const chatId = 'chat-isolated'
      await writeChatMeta(rootDir, {
        chatId,
        engine: 'agy',
        mode: 'default',
        title: 'Isolated Task',
        cwd: projectPath,
        projectPath,
        createdAt: '2026-12-28T01:00:00.000Z',
        updatedAt: '2026-12-28T01:00:00.000Z',
        orchestrator,
      } as never)

      // 预热 bot:starhive 运行时以便观察是否收到串台事件
      const starhiveRt = manager.getOrCreateRuntime(STARHIVE_BOT_ID)

      await manager.onChatEvent({ chatId, seq: 1, event: { type: 'turn_state', state: 'idle' } })
      await manager.onTaskRemoteStatus(chatId, {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/app',
        branch: 'task/iso',
        baseBranch: 'main',
        syncedAt: '2026-12-28T01:00:00.000Z',
        pr: { number: 7, title: 'Iso', url: 'https://example/7', state: 'open', draft: false },
        ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
        mergedIntoBase: false,
      })
      await manager.onTaskStalled({
        chatId,
        turnId: 'turn-1',
        title: 'Isolated Task',
        engine: 'agy',
        projectPath,
        runningSince: '2026-12-28T01:00:00.000Z',
        lastActivityAt: '2026-12-28T01:00:00.000Z',
        stalledSince: '2026-12-28T01:05:00.000Z',
        silentMs: 60_000,
      })
      await manager.onTaskArchived(chatId)
      await manager.routeControlEvent({
        scope: { kind: 'device' },
        source: 'trigger.fired',
        summary: 'wake from trigger',
        chatId,
        projectPath,
        at: '2026-12-28T01:06:00.000Z',
      })

      await new Promise(r => setTimeout(r, 80))
      expect(starhiveLlmCalls).toBe(0)
      expect(starhiveEntries).toHaveLength(0)
      expect(starhiveRt.store.readAllTranscript('device:self')).toHaveLength(0)
      expect(triggerSignals.some(s => s.chatId === chatId && s.event === 'completed')).toBe(true)

      // 同时校验 routeControlEvent 能将本机活跃 Scenario Bot 任务精准路由给对应 Bot
      await writeChatMeta(rootDir, {
        chatId: 'chat-local-ok',
        engine: 'agy',
        mode: 'default',
        title: 'Local Bot Task',
        cwd: projectPath,
        projectPath,
        createdAt: '2026-12-28T01:00:00.000Z',
        updatedAt: '2026-12-28T01:00:00.000Z',
        orchestrator: { deviceId: 'dev-root', hostId: 'bot:scn_local_ok', botId: 'bot:scn_local_ok', botName: 'Local OK', boundAt: '2026-12-28T01:00:00.000Z' },
      } as never)
      await manager.routeControlEvent({
        scope: { kind: 'device' },
        source: 'trigger.fired',
        summary: 'wake local scenario bot',
        chatId: 'chat-local-ok',
        projectPath,
        at: '2026-12-28T01:07:00.000Z',
      })
      await waitUntil(() => localOkEvents.length > 0)
      expect(starhiveLlmCalls).toBe(0)
      expect(starhiveEntries).toHaveLength(0)
    } finally {
      manager.dispose()
    }
  })

  it('无主手动任务仅刷新状态板与 0-Token Trigger，绝不唤醒 bot:starhive 消耗 Token', async () => {
    const rootDir = makeTempDir('starhive-manual-no-wake-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.ensureGenesisStarhiveBot()

    const chat = makeFakeChat(rootDir, projectPath)
    let starhiveLlmCalls = 0
    const boardEvents: HostAgentStreamEvent[] = []
    const manager: BotManager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      createBotHostAgent: (bot, stateDir) =>
        makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id,
            kind: bot.kind,
            name: bot.name,
            description: bot.description,
            personaPrompt: bot.personaPrompt,
            hostDeviceId: bot.hostDeviceId,
          },
          listActiveScenarioBotIds: () => manager.listActiveScenarioBotIds(),
          onEvent: ev => {
            if (bot.id === STARHIVE_BOT_ID && ev.type === 'state_board') boardEvents.push(ev)
          },
          onLlmCall: () => { if (bot.id === STARHIVE_BOT_ID) starhiveLlmCalls += 1 },
        }),
    })

    try {
      const starhiveRt = manager.getOrCreateRuntime(STARHIVE_BOT_ID)
      await writeChatMeta(rootDir, {
        chatId: 'chat-manual-1',
        engine: 'agy',
        mode: 'default',
        kind: 'task',
        title: '用户手动创建的任务',
        cwd: projectPath,
        projectPath,
        createdAt: '2026-12-29T01:00:00.000Z',
        updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)
      await writeChatMeta(rootDir, {
        chatId: 'chat-manual-2',
        engine: 'agy',
        mode: 'default',
        kind: 'task',
        title: '无 botId 的手动任务',
        cwd: projectPath,
        projectPath,
        orchestrator: { deviceId: 'dev-root', hostId: 'device:self', boundAt: '2026-12-29T01:00:00.000Z' },
        createdAt: '2026-12-29T01:00:00.000Z',
        updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)

      // 显式挂在手动任务上的 0-Token 联动 Trigger 仍应正常触发（使用 send_to_task 不唤醒 LLM）
      const { trigger } = await starhiveRt.triggers.upsertTrigger(
        {
          name: '手动任务完成后联动目标任务',
          when: { kind: 'task_event', target: { chatId: 'chat-manual-1' }, on: ['completed'] },
          then: { kind: 'send_to_task', target: { chatId: 'chat-manual-2' }, text: '继续', delivery: 'queue', includeSourceContext: false },
        },
        { origin: 'user' },
      )

      await manager.onChatEvent({ chatId: 'chat-manual-1', seq: 1, event: { type: 'turn_state', state: 'idle' } })
      await manager.onChatEvent({ chatId: 'chat-manual-2', seq: 1, event: { type: 'error', kind: 'engine', message: 'boom' } })
      await manager.onTaskRemoteStatus('chat-manual-1', {
        provider: 'github', host: 'github.com', ownerRepo: 'org/app', branch: 'feat/manual', baseBranch: 'main',
        syncedAt: '2026-12-29T01:05:00.000Z',
        pr: { number: 99, title: 'Manual PR', url: 'https://example/99', state: 'open', draft: false },
        ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
        mergedIntoBase: false,
      })
      await manager.onTaskStalled({
        chatId: 'chat-manual-2', turnId: 't1', title: '无 botId 的手动任务', engine: 'agy', projectPath,
        runningSince: '2026-12-29T01:00:00.000Z', lastActivityAt: '2026-12-29T01:00:00.000Z',
        stalledSince: '2026-12-29T01:10:00.000Z', silentMs: 600_000,
      })

      await waitUntil(() => starhiveRt.triggers.store.get(trigger.id)?.status === 'fired')
      await new Promise(r => setTimeout(r, 80))

      expect(starhiveLlmCalls).toBe(0)
      expect(starhiveRt.store.readAllTranscript('device:self')).toHaveLength(0)
      expect(boardEvents.length).toBeGreaterThan(0)
      const board = await starhiveRt.getTaskBridge().buildStateBoard({ kind: 'device' })
      expect(board.activeTasks.map(t => t.chatId).sort()).toEqual(['chat-manual-1', 'chat-manual-2'])
    } finally {
      manager.dispose()
    }
  })

  it('RemoteTaskTracker watched 远端任务 0-Token 触发 Trigger、绝不唤醒 LLM、不混入状态板并在 Trigger 终态后自动 untrack', async () => {
    const rootDir = makeTempDir('starhive-watched-remote-')
    const projectPath = join(rootDir, 'repo-app')
    const chat = makeFakeChat(rootDir, projectPath)
    let llmCalls = 0
    const listenerRef: { current: PeerPoolEventListener | null } = { current: null }
    const sentToLocal: string[] = []
    const origDispatch = chat.dispatch as ReturnType<typeof vi.fn>
    ;(chat as unknown as { dispatch: ReturnType<typeof vi.fn> }).dispatch = vi.fn(async (op: string, body: Record<string, unknown>) => {
      if (op === 'chat.send') sentToLocal.push(String(body.chatId))
      return origDispatch(op, body)
    })

    const peerPool: HostRemotePeerPool = {
      listSummaries: () => [
        { deviceId: 'dev-remote', hostname: 'glu-research', os: 'linux', arch: 'x64', version: '0.197.0', status: 'online', lastSeenAt: '2026-12-29T01:00:00.000Z' },
      ],
      getSummary: id => (id === 'dev-remote' ? { deviceId: 'dev-remote', hostname: 'glu-research', os: 'linux', arch: 'x64', version: '0.197.0', status: 'online', lastSeenAt: '2026-12-29T01:00:00.000Z' } : undefined),
      isOnline: id => id === 'dev-remote',
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: vi.fn(async (_devId: string, op: string) => {
        if (op === 'hostAgent.remote.taskDetail') {
          return { detail: { chatId: 'rem-watched-1', title: '远端量化任务', projectPath: '/remote/quant', turnState: 'running', lastSeq: 1 } }
        }
        if (op === 'hostAgent.remote.board') {
          return {
            deviceId: 'dev-remote',
            hostname: 'glu-research',
            managedProjects: ['/remote/quant'],
            board: {
              generatedAt: '2026-12-29T01:05:00.000Z',
              scope: { kind: 'device' },
              activeTasks: [
                {
                  chatId: 'rem-watched-1', title: '远端量化任务', engine: 'codex', projectPath: '/remote/quant',
                  turnState: 'running', stallLevel: 'critical', stalledSince: '2026-12-29T01:04:00.000Z',
                  updatedAt: '2026-12-29T01:05:00.000Z',
                },
                {
                  chatId: 'rem-owner-keep', title: 'Owner 任务', engine: 'codex', projectPath: '/remote/quant',
                  turnState: 'running', updatedAt: '2026-12-29T01:05:00.000Z',
                },
              ],
              pendingDecisions: [
                {
                  kind: 'approval', chatId: 'rem-watched-1', projectPath: '/remote/quant', taskTitle: '远端量化任务',
                  requestId: 'req-rem-1', summary: '审批远端命令', createdAt: '2026-12-29T01:05:00.000Z',
                },
              ],
              enabledCronsCount: 0,
            },
          }
        }
        return { ok: true }
      }) as never,
      addEventListener: l => { listenerRef.current = l; return () => { listenerRef.current = null } },
    }

    const host = new HostAgentManager({
      brokerRoot: rootDir,
      hostname: 'Root-Mac',
      getChat: () => chat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 10,
      botContext: { id: STARHIVE_BOT_ID, kind: 'starhive', name: 'Starhive', description: '', personaPrompt: '', hostDeviceId: 'dev-root' },
      remote: { selfDeviceId: 'dev-root', getSelfHostname: () => 'Root-Mac', getPeerPool: () => peerPool },
      streamImpl: async () => {
        llmCalls += 1
        return { text: 'unexpected', toolCalls: [], stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 1 } }
      },
    })

    try {
      await writeChatMeta(rootDir, {
        chatId: 'local-target-1', engine: 'agy', mode: 'default', kind: 'task', title: '本地接收任务',
        cwd: projectPath, projectPath,
        orchestrator: { deviceId: 'dev-root', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, boundAt: '2026-12-29T01:00:00.000Z' },
        createdAt: '2026-12-29T01:00:00.000Z', updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)

      // 同时追踪一条 owner 条目以验证不会被误清理
      host.remote.tracker.track({
        deviceId: 'dev-remote', chatId: 'rem-owner-keep', projectPath: '/remote/quant', title: 'Owner 任务', relation: 'owner',
      })

      // 挂两个触发器引用同一远端 watched 任务：一个触发后仍有另一个活跃引用，直到第二个也终态才 untrack
      const { trigger: t1 } = await host.triggers.upsertTrigger(
        {
          name: '监听远端 watched 任务完成',
          when: { kind: 'task_event', target: { deviceId: 'dev-remote', chatId: 'rem-watched-1' }, on: ['completed'] },
          then: { kind: 'send_to_task', target: { chatId: 'local-target-1' }, text: '远端已完成', delivery: 'queue', includeSourceContext: false },
        },
        { origin: 'user' },
      )
      const { trigger: t2 } = await host.triggers.upsertTrigger(
        {
          name: '监听远端 watched 任务合并',
          when: { kind: 'task_event', target: { deviceId: 'dev-remote', chatId: 'rem-watched-1' }, on: ['pr_merged'] },
          then: { kind: 'send_to_task', target: { chatId: 'local-target-1' }, text: '远端已合并', delivery: 'queue', includeSourceContext: false },
        },
        { origin: 'user' },
      )

      expect(host.remote.tracker.list().some(e => e.chatId === 'rem-watched-1' && e.relation === 'watched')).toBe(true)

      // 1. collectBoardOverlay 严禁混入 watched 条目
      const overlay = await host.remote.tracker.collectBoardOverlay()
      expect(overlay.activeTasks.some(t => t.chatId === 'rem-watched-1')).toBe(false)
      expect(overlay.pendingDecisions.some(d => d.chatId === 'rem-watched-1')).toBe(false)

      // 2. watched 远端实时事件（question_req / error / idle / remoteStatus / reconcilePeer）均不唤醒 LLM
      listenerRef.current?.onChatEvent?.('dev-remote', { chatId: 'rem-watched-1', seq: 2, event: { type: 'error', kind: 'engine', message: 'remote err' } })
      listenerRef.current?.onTaskRemoteStatus?.('dev-remote', {
        chatId: 'rem-watched-1',
        status: {
          provider: 'github', host: 'github.com', ownerRepo: 'org/quant', branch: 'feat/q', baseBranch: 'main',
          syncedAt: '2026-12-29T01:02:00.000Z',
          pr: { number: 3, title: 'Q', url: 'https://example/3', state: 'open', draft: false },
          ci: { state: 'failed', total: 1, passed: 0, failed: 1, pending: 0, checks: [] },
          mergedIntoBase: false,
        },
      })
      await host.remote.tracker.reconcilePeer('dev-remote')

      // 触发 t1（completed）-> 0-Token 触发 send_to_task，因 t2 仍 pending 暂不 untrack
      listenerRef.current?.onChatEvent?.('dev-remote', { chatId: 'rem-watched-1', seq: 3, event: { type: 'turn_state', state: 'idle' } })
      await waitUntil(() => host.triggers.store.get(t1.id)?.status === 'fired')
      expect(sentToLocal).toContain('local-target-1')
      expect(host.remote.tracker.list().some(e => e.chatId === 'rem-watched-1')).toBe(true)

      // 取消 t2 -> 无剩余活跃触发器引用 -> watched 自动 untrack，而 owner 保留
      host.triggers.cancelTriggers({ triggerId: t2.id, reason: 'done' })
      expect(host.remote.tracker.list().some(e => e.chatId === 'rem-watched-1')).toBe(false)
      expect(host.remote.tracker.list().some(e => e.chatId === 'rem-owner-keep' && e.relation === 'owner')).toBe(true)

      await new Promise(r => setTimeout(r, 80))
      expect(llmCalls).toBe(0)
      expect(host.store.readAllTranscript('device:self')).toHaveLength(0)
    } finally {
      host.stop()
    }
  })

  it('跨项目 Subtask 与 syncSubtaskEventToHosts botOwnership 守卫完全隔离，绝不污染 bot:starhive', async () => {
    const rootDir = makeTempDir('starhive-subtask-iso-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.ensureGenesisStarhiveBot()
    await registry.upsertBot({ id: 'bot:scn_dev', kind: 'scenario', name: 'Dev Bot', hostDeviceId: 'dev-root' })

    const chat = makeFakeChat(rootDir, projectPath)
    let starhiveLlmCalls = 0
    const triggerSignals: Array<{ chatId: string; event: string }> = []
    const manager: BotManager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'Root-Mac',
      registry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      getLocalTriggers: () => ({ onTaskSignal: vi.fn(async (s: { chatId: string; event: string }) => { triggerSignals.push(s); return 1 }) }) as never,
      createBotHostAgent: (bot, stateDir) =>
        makeHostManager({
          rootDir,
          projectPath,
          chat,
          stateDir,
          botContext: {
            id: bot.id, kind: bot.kind, name: bot.name, description: bot.description,
            personaPrompt: bot.personaPrompt, hostDeviceId: bot.hostDeviceId,
          },
          listActiveScenarioBotIds: () => manager.listActiveScenarioBotIds(),
          onLlmCall: () => { if (bot.id === STARHIVE_BOT_ID) starhiveLlmCalls += 1 },
        }),
    })

    try {
      const starhiveRt = manager.getOrCreateRuntime(STARHIVE_BOT_ID)
      // 同时构造新格式（带 subtask: orchestrator）与历史格式（仅 parentTask）的跨项目 Subtask
      const parentTask = {
        linkId: 'lnk-1',
        parent: { nodeId: 'dev-root', projectPath, chatId: 'parenttask01' },
        ancestors: [],
        depth: 1,
        relation: 'subtask' as const,
        goal: '调研跨项目接口',
        idempotencyKey: 'idem-sub-1',
        createdAt: '2026-12-29T01:00:00.000Z',
      }
      await writeChatMeta(rootDir, {
        chatId: 'subtask-new', engine: 'agy', mode: 'default', kind: 'task', title: '新格式子任务',
        cwd: projectPath, projectPath, parentTask,
        orchestrator: { deviceId: 'dev-root', hostId: 'subtask:parenttask01', boundAt: '2026-12-29T01:00:00.000Z' },
        createdAt: '2026-12-29T01:00:00.000Z', updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)
      await writeChatMeta(rootDir, {
        chatId: 'subtask-legacy', engine: 'agy', mode: 'default', kind: 'task', title: '历史格式子任务',
        cwd: projectPath, projectPath, parentTask,
        createdAt: '2026-12-29T01:00:00.000Z', updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)
      await writeChatMeta(rootDir, {
        chatId: 'task-other-scn', engine: 'agy', mode: 'default', kind: 'task', title: 'Dev Bot 任务',
        cwd: projectPath, projectPath,
        orchestrator: { deviceId: 'dev-root', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-12-29T01:00:00.000Z' },
        createdAt: '2026-12-29T01:00:00.000Z', updatedAt: '2026-12-29T01:00:00.000Z',
      } as never)

      // 1. Subtask 不进入 bot:starhive 状态板，事件不唤醒 bot:starhive，但 localTriggers 照常收到信号以唤醒父 Task
      const board = await starhiveRt.getTaskBridge().buildStateBoard({ kind: 'device' })
      expect(board.activeTasks).toEqual([])
      for (const cid of ['subtask-new', 'subtask-legacy']) {
        await manager.onChatEvent({ chatId: cid, seq: 1, event: { type: 'turn_state', state: 'idle' } })
        await manager.routeControlEvent({ scope: { kind: 'device' }, source: 'trigger.fired', summary: 'sub', chatId: cid, projectPath, at: '2026-12-29T01:02:00.000Z' })
      }
      await new Promise(r => setTimeout(r, 80))
      expect(starhiveLlmCalls).toBe(0)
      expect(starhiveRt.store.readAllTranscript('device:self')).toHaveLength(0)
      expect(triggerSignals.some(s => s.chatId === 'subtask-new' && s.event === 'completed')).toBe(true)
      expect(triggerSignals.some(s => s.chatId === 'subtask-legacy' && s.event === 'completed')).toBe(true)

      // 2. syncSubtaskEventToHosts 补齐 botOwnership 守卫：非归属任务/Subtask 的审批批复不写脏 transcript、不触发无效广播
      const recorded: unknown[] = []
      const broadcastState = vi.fn(async () => undefined)
      await syncSubtaskEventToHosts(
        rootDir,
        { chatId: 'task-other-scn', seq: 2, event: { type: 'approval_res', requestId: 'req-1', status: 'decided', decision: 'once', by: 'user' } },
        {
          botOwnership: { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: () => new Set(['bot:scn_dev']) },
          isManagedProject: () => true,
          recordResolution: info => recorded.push(info),
          broadcastState,
        },
      )
      await syncSubtaskEventToHosts(
        rootDir,
        { chatId: 'subtask-legacy', seq: 2, event: { type: 'approval_res', requestId: 'req-2', status: 'decided', decision: 'once', by: 'user' } },
        {
          botOwnership: { botId: STARHIVE_BOT_ID, botKind: 'starhive', listActiveScenarioBotIds: () => new Set(['bot:scn_dev']) },
          isManagedProject: () => true,
          recordResolution: info => recorded.push(info),
          broadcastState,
        },
      )
      expect(recorded).toHaveLength(0)
      expect(broadcastState).not.toHaveBeenCalled()
    } finally {
      manager.dispose()
    }
  })
})
