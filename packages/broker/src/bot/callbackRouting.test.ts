import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  hostBotIdForDevice,
  type BrokerEvtBody,
  type DeviceSummary,
  type HostAgentStreamEvent,
  type TaskRemoteStatus,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readChatMeta, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import { MOCK_HOST_ROUTE } from '../hostAgent/testFixtures.js'
import type { HostToolsBackend } from '../hostAgent/tools.js'
import type { PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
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
  peerPool?: HostRemotePeerPool | null
  onEvent?: (ev: HostAgentStreamEvent) => void
  onLlmCall?: () => void
}): HostAgentManager {
  return new HostAgentManager({
    brokerRoot: input.rootDir,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    ...(input.botContext !== undefined ? { botContext: input.botContext } : {}),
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
      getPeerRole: () => 'trusted',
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
      scope: { mode: 'cluster' },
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
      getDeviceHostAgent: () => deviceHost,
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
    ['legacy task without orchestrator', undefined],
    ['task owned by device host bot', { deviceId: 'dev-root', hostId: hostBotIdForDevice('dev-root'), botId: hostBotIdForDevice('dev-root'), boundAt: new Date().toISOString() }],
    ['task whose originating scenario bot was archived', { deviceId: 'dev-root', hostId: 'bot:scn_gone', botId: 'bot:scn_gone', botName: 'Gone', boundAt: new Date().toISOString() }],
  ] as const)('falls back to device Host Agent for %s', async (_label, orchestrator) => {
    const rootDir = makeTempDir('starhive-bot-fallback-')
    const projectPath = join(rootDir, 'repo-app')
    const ws = setupRootWorkspace(rootDir, 'dev-root')
    const registry = new WorkspaceBotRegistryService(ws)
    await registry.upsertBot({
      id: 'bot:scn_gone',
      kind: 'scenario',
      name: 'Gone',
      hostDeviceId: 'dev-root',
      scope: { mode: 'cluster' },
    })
    await registry.archiveBot('bot:scn_gone')

    const chat = makeFakeChat(rootDir, projectPath)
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
      getDeviceHostAgent: () => deviceHost,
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
      await waitUntil(() => deviceLlmCalls >= 1)
      expect(deviceLlmCalls).toBe(1)
    } finally {
      manager.dispose()
      deviceHost.stop()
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
      scope: { mode: 'cluster' },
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
      tools: { claude: false, codex: false, agy: true },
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
      getDeviceHostAgent: () => deviceHost,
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
      scope: { mode: 'cluster' },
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
      getDeviceHostAgent: () => deviceHost,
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
})
