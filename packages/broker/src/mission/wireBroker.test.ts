import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE,
  MIN_TASK_TRIGGER_DELAY_SECONDS,
  STARHIVE_BOT_ID,
  chatSendAnyBodySchema,
  chatSendV3BodySchema,
  type HostAgentStreamEvent,
  type MissionLedger,
  type TaskTriggerRecord,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotUiWatcher } from '../bot/uiWatcher.js'
import { BotUiWorkspace } from '../bot/uiWorkspace.js'
import { appendChatEvent, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import { createChatOpDispatcher } from '../chat/managerParts/ops.js'
import type { ChatManagerOpsContext } from '../chat/managerParts/types.js'
import { readMissionLedger, writeMissionLedger } from '../chat/storage/missionStore.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import type { Logger } from '../log.js'
import { createBrokerMissionRunner, createBrokerMissionService } from './wireBroker.js'

const NOW = '2026-12-18T09:00:00.000Z'
const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

const tempDirs: string[] = []

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-wire-broker-'))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function makeMeta(chatId: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'agy',
    cwd: '/repo/demo',
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    kind: 'task',
    taskKind: 'execution',
    projectPath: '/repo/demo',
    workspace: { mode: 'inplace', rootPath: '/repo/demo', vcsKind: 'git-remote', readonly: true },
    createdAt: NOW,
    updatedAt: NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeLedger(overrides: Partial<MissionLedger> = {}): MissionLedger {
  return {
    schemaVersion: 1,
    goal: '验证 v3 chat.send 载荷',
    phase: 'planning',
    milestones: [],
    stages: [
      {
        id: 's1',
        title: '阶段一',
        prompt: '执行阶段一任务',
        projectPath: '/repo/demo',
        dependsOn: [],
        status: 'pending',
        advanceOn: 'pr_merged',
        failureCount: 0,
        updatedAt: NOW,
      },
    ],
    budget: {
      maxAutoTurns: 8,
      autoTurnsUsed: 0,
      maxChildTasks: 8,
      childTasksCreated: 0,
      autoAdvanceEnabled: true,
    },
    updatedAt: NOW,
    ...overrides,
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error('waitUntil timeout')
    await new Promise(resolve => setTimeout(resolve, 10))
  }
}

describe('wireBroker chat.send v3 载荷契约与内部消息识别', () => {
  it('createStageTask（显式传 model）通过真实 chatSendAnyBodySchema/v3 校验', async () => {
    const root = await makeRoot()
    const missionId = 'missv3model1'
    const stageChatId = 'stgv3model01'
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        stages: [
          {
            id: 's1',
            title: '指定模型阶段',
            prompt: '请按方案修复',
            projectPath: '/repo/demo',
            model: 'claude-sonnet-4',
            dependsOn: [],
            status: 'pending',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: NOW,
          },
        ],
      }),
    )

    const dispatched: Array<{ op: string; body: unknown }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        dispatched.push({ op, body })
        if (op === 'task.create') {
          await writeChatMeta(root, makeMeta(stageChatId))
          return { chatId: stageChatId }
        }
        if (op === 'chat.send') {
          chatSendAnyBodySchema.parse(body)
          chatSendV3BodySchema.parse(body)
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.startMission(missionId)

    const sendCall = dispatched.find(c => c.op === 'chat.send')
    expect(sendCall).toBeDefined()
    const parsed = chatSendV3BodySchema.parse(sendCall?.body)
    expect(parsed.chatId).toBe(stageChatId)
    expect(parsed.clientMessageId).toMatch(/^mission-msg-/)
    expect(parsed.input).toEqual({ kind: 'prompt', text: '# 指定模型阶段\n\n请按方案修复' })
    expect(parsed.clientProto).toBe(3)
    expect('text' in (sendCall?.body as Record<string, unknown>)).toBe(false)
    expect(dispatched.map(c => c.op)).toEqual(['task.create', 'chat.setConfig', 'chat.send'])
  })

  it('deliverToOwnerPlan 发送标准 v3 + delivery: queue 载荷且不降级给 HostAgent', async () => {
    const root = await makeRoot()
    const planChatId = 'planowner001'
    const missionId = 'missowner001'
    await writeChatMeta(root, makeMeta(planChatId, { taskIntent: 'plan' }))
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        ownerPlanChatId: planChatId,
      }),
    )

    const sendBodies: unknown[] = []
    const publishControlEvent = vi.fn()
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        if (op === 'chat.send') {
          chatSendAnyBodySchema.parse(body)
          chatSendV3BodySchema.parse(body)
          sendBodies.push(body)
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => ({ publishControlEvent }) as never,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.pauseMission(missionId, '人工核查暂停')
    await waitUntil(() => sendBodies.length > 0)

    const parsed = chatSendV3BodySchema.parse(sendBodies[0])
    expect(parsed.chatId).toBe(planChatId)
    expect(parsed.clientMessageId).toMatch(/^mission-notice-/)
    expect(parsed.delivery).toBe('queue')
    expect(parsed.input.kind).toBe('prompt')
    if (parsed.input.kind === 'prompt') {
      expect(parsed.input.text).toContain('人工核查暂停')
    }
    expect(parsed.clientProto).toBe(3)
    expect('text' in (sendBodies[0] as Record<string, unknown>)).toBe(false)
    expect(publishControlEvent).not.toHaveBeenCalled()
  })

  it('ops.handleSend 将 mission-notice- 识别为内部消息，不触发 onUserChatSend', async () => {
    const onUserChatSend = vi.fn()
    const meta = makeMeta('planops00001', { taskIntent: 'plan' })
    const requestHost = vi.fn(async () => ({}))
    const ctx = {
      requireMeta: vi.fn(async () => meta),
      ensureHost: vi.fn(async () => meta),
      runtimeFor: vi.fn(() => ({ hostCaps: [] })),
      requestHost,
      notifyChatsChanged: vi.fn(),
      onUserChatSend,
    } as unknown as ChatManagerOpsContext

    const { dispatch } = createChatOpDispatcher(ctx)

    await dispatch('chat.send', {
      chatId: meta.chatId,
      clientMessageId: 'mission-notice-abc123',
      input: { kind: 'prompt', text: 'Mission 阶段完成通知' },
      delivery: 'queue',
      clientProto: 3,
    })
    expect(onUserChatSend).not.toHaveBeenCalled()

    await dispatch('chat.send', {
      chatId: meta.chatId,
      clientMessageId: 'user-msg-001',
      input: { kind: 'prompt', text: '用户输入' },
      clientProto: 3,
    })
    expect(onUserChatSend).toHaveBeenCalledTimes(1)
    expect(onUserChatSend).toHaveBeenCalledWith(meta.chatId)
  })
})

describe('wireBroker 跨工作区派发与 bot_ui Fail-Closed 校验广播', () => {
  it('device_workspace 阶段幂等初始化目录并透传 ops + inplace + allowSharedInplace + fetchRemote=false，不走 PR 流', async () => {
    const root = await makeRoot()
    const missionId = 'missdevws001'
    const dwPath = deviceWorkspacePathFor(root)
    await writeChatMeta(root, makeMeta(missionId, { engine: DEFAULT_ENGINE, taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
        stages: [
          {
            id: 'ops-1',
            title: '设备运维巡检',
            prompt: '执行运维巡检',
            workspaceTarget: 'device_workspace',
            projectPath: dwPath,
            dependsOn: [],
            status: 'pending',
            advanceOn: 'completed',
            workspaceMode: 'inplace',
            failureCount: 0,
            updatedAt: NOW,
          },
        ],
      }),
    )

    const createCalls: Array<Record<string, unknown>> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.create') {
          createCalls.push(body)
          await writeChatMeta(root, makeMeta('stgops000001', { engine: DEFAULT_ENGINE, projectPath: dwPath }))
          return { chatId: 'stgops000001' }
        }
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.startMission(missionId)

    expect(existsSync(dwPath)).toBe(true)
    expect(createCalls).toHaveLength(1)
    expect(createCalls[0]).toMatchObject({
      projectPath: dwPath,
      taskIntent: 'ops',
      workspaceMode: 'inplace',
      allowSharedInplace: true,
      fetchRemote: false,
    })
    expect('deliveryOverride' in createCalls[0]!).toBe(false)
    expect('baseRef' in createCalls[0]!).toBe(false)
    expect('branch' in createCalls[0]!).toBe(false)
    expect('autoApplyCopy' in createCalls[0]!).toBe(false)
  })

  it('bot_ui 阶段派发前初始化工作区，完成时非法 ui/pages.json Fail-Closed 阻断推进，修复后广播 ui_pages_changed 并推进下游', async () => {
    const root = await makeRoot()
    const botId = 'bot:scn_ui_mission'
    const missionId = 'missbotui001'
    const uiWs = new BotUiWorkspace({ brokerRoot: root, homeDir: join(root, 'home') })
    const uiDir = uiWs.dirFor(botId)
    const events: Array<{ botId: string; event: HostAgentStreamEvent }> = []
    const watcher = new BotUiWatcher({
      brokerRoot: root,
      debounceMs: 60_000,
      publishBotEvent: (id, event) => {
        events.push({ botId: id, event })
        return true
      },
    })
    watcher.watchBot(botId)

    try {
      const ensureBotUiWorkspace = vi.fn(async (id: string) => uiWs.ensureWorkspace(id))
      const reconcileBotUiWorkspace = vi.fn(async (id: string) => watcher.reconcileBotWorkspace(id, 'all'))
      const fakeBotMgr = {
        listHostedBots: () => [{ id: botId, name: 'UI Bot', defaultEngine: DEFAULT_ENGINE }],
        ensureBotUiWorkspace,
        reconcileBotUiWorkspace,
      }

      await writeChatMeta(root, makeMeta(missionId, { engine: DEFAULT_ENGINE, taskKind: 'orchestrator' }))
      await writeMissionLedger(
        root,
        missionId,
        makeLedger({
          ownerBotId: botId,
          deliveryOverride: { mode: 'autopilot', autoMerge: true },
          stages: [
            {
              id: 'ui-stage',
              title: '开发 Bot 自定义页面',
              prompt: '生成 ui/pages.json 与入口页',
              workspaceTarget: 'bot_ui',
              projectPath: uiDir,
              dependsOn: [],
              status: 'pending',
              advanceOn: 'completed',
              workspaceMode: 'inplace',
              failureCount: 0,
              updatedAt: NOW,
            },
            {
              id: 'after-ui',
              title: '下游验收阶段',
              prompt: '核验页面产出',
              workspaceTarget: 'device_workspace',
              projectPath: deviceWorkspacePathFor(root),
              dependsOn: ['ui-stage'],
              status: 'pending',
              advanceOn: 'completed',
              workspaceMode: 'inplace',
              failureCount: 0,
              updatedAt: NOW,
            },
          ],
        }),
      )

      const createCalls: Array<Record<string, unknown>> = []
      let seq = 0
      const fakeChat = {
        dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
          if (op === 'task.create') {
            seq += 1
            const id = `stgbotui000${seq}`
            createCalls.push(body)
            await writeChatMeta(root, makeMeta(id, { engine: DEFAULT_ENGINE, projectPath: String(body.projectPath) }))
            return { chatId: id }
          }
          return {}
        }),
        invalidateChatSummary: vi.fn(),
      }

      const runner = createBrokerMissionRunner({
        brokerRoot: root,
        getChat: () => fakeChat as never,
        getGit: () => null,
        getHostAgent: () => null,
        getBotManager: () => fakeBotMgr as never,
        logger: silentLogger,
      })

      await runner.startMission(missionId)

      expect(ensureBotUiWorkspace).toHaveBeenCalledWith(botId)
      expect(createCalls).toHaveLength(1)
      expect(createCalls[0]).toMatchObject({
        projectPath: uiDir,
        workspaceMode: 'inplace',
        allowSharedInplace: true,
        fetchRemote: false,
      })
      expect('deliveryOverride' in createCalls[0]!).toBe(false)

      // 1) 写入非法 ui/pages.json 后触发 completed：Fail-Closed 阻断推进并暂停 Mission
      await writeFile(join(uiDir, 'ui', 'pages.json'), '{ invalid json', 'utf8')
      await runner.onTaskSignal({ chatId: 'stgbotui0001', event: 'completed' })

      const pausedLedger = await readMissionLedger(root, missionId)
      expect(pausedLedger?.phase).toBe('paused')
      const failedStage = pausedLedger?.stages?.find(s => s.id === 'ui-stage')
      expect(failedStage?.status).toBe('failed')
      expect(failedStage?.failureCount).toBe(1)
      expect(failedStage?.errorReason).toContain('Bot UI 校验失败')
      expect(pausedLedger?.stages?.find(s => s.id === 'after-ui')?.status).toBe('pending')
      expect(events.some(e => e.event.type === 'ui_pages_changed')).toBe(false)

      // 2) 修复 ui/pages.json 与入口文件，续跑重派并完成：广播 ui_pages_changed 并自动推进下游阶段
      await mkdir(join(uiDir, 'ui', 'metrics'), { recursive: true })
      await writeFile(
        join(uiDir, 'ui', 'pages.json'),
        JSON.stringify({ schemaVersion: 1, pages: [{ id: 'metrics', title: '指标看板', entry: 'index.html', order: 0 }] }),
        'utf8',
      )
      await writeFile(join(uiDir, 'ui', 'metrics', 'index.html'), '<h1>Ready</h1>', 'utf8')

      await runner.resumeMission(missionId)
      await runner.onTaskSignal({ chatId: 'stgbotui0002', event: 'completed' })

      const advancedLedger = await readMissionLedger(root, missionId)
      expect(advancedLedger?.pausedReason).toBeUndefined()
      expect(advancedLedger?.phase).toBe('running')
      expect(advancedLedger?.stages?.find(s => s.id === 'ui-stage')?.status).toBe('completed')
      expect(advancedLedger?.stages?.find(s => s.id === 'after-ui')?.status).toBe('running')
      expect(events.some(e => e.event.type === 'ui_pages_changed')).toBe(true)
    } finally {
      watcher.dispose()
    }
  })

  it('verify 阶段 >12KB（30 项 RTM）裁决围栏不被截断，且 runningSubagents 受 isHostAlive 保护防误判与防卡死', async () => {
    const root = await makeRoot()
    const missionId = 'missverify64k'
    const verifyChatId = 'stgverify64k1'
    const criteria = Array.from({ length: 30 }, (_, i) => ({
      id: `AC-${String(i + 1).padStart(2, '0')}`,
      summary: `验收标准第 ${i + 1} 项：确保完整契约、边界条件与回归断言全部通过`,
      ownerStageId: 's1',
      verifyKind: 'unit' as const,
      mandatory: true,
    }))
    const verdictObj = {
      verdict: 'pass',
      tier: 'L2',
      summary: '30 项 RTM 全部通过',
      checks: [{ name: 'pnpm verify', command: 'pnpm verify', status: 'pass', evidence: 'all green' }],
      criteriaResults: criteria.map(ac => ({
        id: ac.id,
        status: 'met',
        evidence: `实测命令与代码定位已验证 ${ac.id}（${'x'.repeat(320)}）`,
      })),
      findings: [],
    }
    const longReply = `验收说明前缀。\n\n\`\`\`starhive-verify-verdict\n${JSON.stringify(verdictObj, null, 2)}\n\`\`\`\n`
    expect(longReply.length).toBeGreaterThan(12_000)

    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        acceptanceCriteria: criteria,
        stages: [
          {
            id: 's1',
            title: '实施阶段',
            prompt: 'done',
            projectPath: '/repo/demo',
            dependsOn: [],
            status: 'merged',
            advanceOn: 'pr_merged',
            failureCount: 0,
            updatedAt: NOW,
          },
          {
            id: '__verify__',
            kind: 'verify',
            title: '自动测试与方案验收',
            prompt: 'verify',
            projectPath: '/repo/demo',
            dependsOn: ['s1'],
            status: 'running',
            advanceOn: 'completed',
            chatId: verifyChatId,
            failureCount: 0,
            updatedAt: NOW,
          },
        ],
      }),
    )
    await ensureChatDir(root, verifyChatId)
    await writeChatMeta(root, makeMeta(verifyChatId))
    await appendChatEvent(root, verifyChatId, 1, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      status: 'running',
      summary: '运行子代理',
    })
    await appendChatEvent(root, verifyChatId, 2, {
      type: 'message',
      message: { id: 'm1', role: 'assistant', text: longReply, at: NOW },
    })
    await appendChatEvent(root, verifyChatId, 3, { type: 'turn_state', state: 'idle' })

    let hostAlive = true
    const fakeChat = {
      dispatch: vi.fn(async () => ({})),
      invalidateChatSummary: vi.fn(),
      isHostAlive: vi.fn(() => hostAlive),
    }
    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getHostAgent: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })
    await runner.recoverOnStart()

    // 1) 宿主存活且仍有活跃 subagent：onChatEvent(idle) 暂缓终结，不误判 Fail-Closed
    await runner.onChatEvent({ chatId: verifyChatId, seq: 3, event: { type: 'turn_state', state: 'idle' } })
    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('running')
    expect(ledger?.stages?.[1]?.status).toBe('running')

    // 2) 宿主失活后 runningSubagents 归零防卡死，且 >12KB 30 项 RTM 裁决完整解析并 PASS
    hostAlive = false
    await runner.onTaskSignal({ chatId: verifyChatId, event: 'completed' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('completed')
    expect(ledger?.stages?.[1]?.status).toBe('completed')
  })

  it.each([
    ['远端活跃 Scenario Bot Mission', 'bot:scn_remote_pa', false],
    ['独立 Mission（无 ownerBotId）', undefined, false],
    ['已归档 Scenario Bot Mission（回落本机 bot:starhive）', 'bot:scn_archived', true],
  ] as const)('Mission 宿主路由隔离：%s', async (_label, ownerBotId, expectStarhiveFallback) => {
    const root = await makeRoot()
    const missionId = 'missowneriso1'
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        ...(ownerBotId !== undefined ? { ownerBotId } : {}),
      }),
    )

    const starhivePublish = vi.fn()
    const fakeBotMgr = {
      listHostedBots: () => [{ id: STARHIVE_BOT_ID, name: 'Starhive', defaultEngine: DEFAULT_ENGINE }],
      listActiveScenarioBotIds: () => new Set(['bot:scn_remote_pa']),
      getOrCreateRuntime: vi.fn((botId: string) => {
        if (botId === STARHIVE_BOT_ID) return { publishControlEvent: starhivePublish }
        throw new Error(`not hosted locally: ${botId}`)
      }),
      notifyBoardMutated: vi.fn(),
    }
    const fakeChat = {
      dispatch: vi.fn(async () => ({})),
      invalidateChatSummary: vi.fn(),
    }

    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getBotManager: () => fakeBotMgr as never,
      logger: silentLogger,
    })
    createBrokerMissionService({
      brokerRoot: root,
      runner,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getBotManager: () => fakeBotMgr as never,
      logger: silentLogger,
    })

    await runner.pauseMission(missionId, '测试隔离暂停')
    await new Promise(r => setTimeout(r, 40))

    if (expectStarhiveFallback) {
      expect(starhivePublish).toHaveBeenCalledTimes(1)
    } else {
      expect(starhivePublish).not.toHaveBeenCalled()
    }
  })

  it('schedules timer wakeups with bounded delaySeconds, falls back on trigger error, and surfaces wake_mission in listRelatedTriggers', async () => {
    const root = await makeRoot()
    const missionId = 'misswakeup01'
    const nowIso = new Date().toISOString()
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        stages: [
          {
            id: 'gate',
            kind: 'time_gate',
            title: '短延迟门禁',
            prompt: 'wait',
            projectPath: '/repo/demo',
            dependsOn: [],
            status: 'pending',
            advanceOn: 'completed',
            timeGate: { notBefore: new Date(Date.now() + 1_500).toISOString() },
            failureCount: 0,
            updatedAt: nowIso,
          },
        ],
      }),
    )

    const upsertedInputs: Array<Record<string, unknown>> = []
    const storedTriggers: TaskTriggerRecord[] = []
    const fakeTriggers = {
      upsertTrigger: vi.fn(async (req: Record<string, unknown>) => {
        upsertedInputs.push(req)
        const rec: TaskTriggerRecord = {
          id: 'trg-wake-1',
          name: String(req.name ?? 'wake'),
          status: 'pending',
          createdOrigin: 'user',
          chainId: 'chain-wake-1',
          chainDepth: 0,
          category: 'orchestrator',
          ownerChatId: missionId,
          when: { kind: 'timer', fireAt: new Date(Date.now() + 5_000).toISOString(), misfirePolicy: 'fire_immediately', graceSeconds: 300 },
          then: { kind: 'wake_mission', missionChatId: missionId, stageId: 'gate' },
          onExpire: 'silent',
          createdAt: nowIso,
          updatedAt: nowIso,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        }
        storedTriggers.push(rec)
        return rec
      }),
      cancelTriggers: vi.fn(),
      store: {
        listAll: () => storedTriggers,
        listPending: () => storedTriggers,
        list: () => storedTriggers,
      },
    }

    const fakeChat = { dispatch: vi.fn(async () => ({})), invalidateChatSummary: vi.fn() }
    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getBotManager: () => null,
      getDeviceRuntime: () => ({ triggers: fakeTriggers, getTaskBridge: () => null }) as never,
      logger: silentLogger,
    })
    const service = createBrokerMissionService({
      brokerRoot: root,
      runner,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getBotManager: () => null,
      getDeviceRuntime: () => ({ triggers: fakeTriggers, getTaskBridge: () => null }) as never,
      logger: silentLogger,
    })

    await runner.startMission(missionId)
    expect(upsertedInputs).toHaveLength(1)
    const when = upsertedInputs[0]!.when as { kind: string; delaySeconds?: number; at?: string }
    expect(when.kind).toBe('timer')
    expect(when.at).toBeUndefined()
    expect(when.delaySeconds).toBeGreaterThanOrEqual(MIN_TASK_TRIGGER_DELAY_SECONDS)

    const mission = await service.getMission(missionId)
    expect(mission?.triggers?.map(t => t.id)).toContain('trg-wake-1')
    runner.stop()
  })

  it('wires sendToStageTask to chat.send(delivery=queue) for __verify__ 1-round verdict JSON repair and passes chatSendV3BodySchema', async () => {
    const root = await makeRoot()
    const missionId = 'missrepair01'
    const verifyChatId = 'verrepair001'
    await ensureChatDir(root, missionId)
    await ensureChatDir(root, verifyChatId)
    await writeChatMeta(root, makeMeta(missionId, { taskKind: 'orchestrator' }))
    await writeChatMeta(root, makeMeta(verifyChatId, { taskIntent: 'explore', recyclePolicy: 'on_stage_done' }))
    await appendChatEvent(root, verifyChatId, 1, {
      type: 'message',
      message: { id: 'm1', role: 'assistant', text: '所有检查通过但忘了输出围栏块', at: NOW },
    })
    await appendChatEvent(root, verifyChatId, 2, { type: 'turn_state', state: 'idle' })
    await writeMissionLedger(
      root,
      missionId,
      makeLedger({
        phase: 'running',
        stages: [
          {
            id: '__verify__',
            kind: 'verify',
            title: '自动验收',
            prompt: '验收',
            projectPath: '/repo/demo',
            dependsOn: [],
            status: 'running',
            advanceOn: 'completed',
            chatId: verifyChatId,
            failureCount: 0,
            updatedAt: NOW,
          },
        ],
      }),
    )

    const dispatched: Array<{ op: string; body: Record<string, unknown> }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        dispatched.push({ op, body })
        return {}
      }),
      invalidateChatSummary: vi.fn(),
    }
    const runner = createBrokerMissionRunner({
      brokerRoot: root,
      getChat: () => fakeChat as never,
      getGit: () => null,
      getBotManager: () => null,
      logger: silentLogger,
    })

    await runner.recoverOnStart()
    const sendCalls = dispatched.filter(d => d.op === 'chat.send')
    expect(sendCalls).toHaveLength(1)
    const body = sendCalls[0]!.body
    expect(body.chatId).toBe(verifyChatId)
    expect(body.delivery).toBe('queue')
    expect(String(body.clientMessageId)).toMatch(/^mission-verdict-repair-/)
    expect(chatSendV3BodySchema.safeParse(body).success).toBe(true)
    expect(chatSendAnyBodySchema.safeParse(body).success).toBe(true)
    const updated = await readMissionLedger(root, missionId)
    expect(updated?.stages?.[0]?.verdictRepairAttempts).toBe(1)
    expect(updated?.stages?.[0]?.status).toBe('running')
    runner.stop()
  })
})
