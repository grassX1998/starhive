import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_BOT_ATTENTION_POLICY,
  hostBotIdForDevice,
  type BotDefinition,
  type CronJob,
  type HostAgentScope,
  type HostAgentStreamEvent,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { isCronInspectTaskMeta } from '../hostAgent/cronAutoRecycle.js'
import { dispatchHostAgentRpc, type HostAgentDispatchTarget } from '../hostAgent/rpcDispatch.js'
import { buildFlowControlTools } from '../hostAgent/toolsFlow.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import { silentLogger } from '../log.js'
import { startBrokerBackgroundServices } from '../rpc/clientLifecycle.js'
import type { BrokerServices } from '../rpc/clientServices.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { createFlowCronCompatBridge } from './cronCompatBridge.js'
import { executeBotFlowTool } from './botFlowTools.js'
import { ScenarioFlowEngine } from './engine.js'
import { ScenarioFlowStore } from './store.js'

const tempRoots: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cron-consolidation-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

function makeLegacyCronJob(overrides: Partial<CronJob> = {}): CronJob {
  return {
    id: 'job_daily_review',
    scope: { kind: 'project', projectPath: '/srv/starhive' },
    name: '每日 Code Review 巡检',
    enabled: true,
    trigger: { kind: 'schedule', expr: '0 9 * * *', timezone: 'Asia/Shanghai' },
    gate: { requireGitChangesSinceLastRun: true },
    action: { mode: 'proposal', engine: 'agy', promptTemplate: '检查近 24 小时提交风险' },
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    consecutiveFailures: 0,
    ...overrides,
  }
}

describe('PR 2: Legacy Cron consolidation & CronScheduler retirement', () => {
  it('migrates legacy jobs.json once per botId, writes migrated-to-flow.json, and does not resurrect deleted flows', async () => {
    const root = makeRoot()
    const cronDir = join(root, 'state', 'cron')
    mkdirSync(cronDir, { recursive: true })
    atomicWriteJsonSync(join(cronDir, 'jobs.json'), {
      version: 1,
      jobs: [
        makeLegacyCronJob({ id: 'job_host_review' }),
        makeLegacyCronJob({
          id: 'job_bot_review',
          botId: 'bot:scn_qa',
          name: 'QA 夜间巡检',
          action: { mode: 'report_only', engine: 'claude', promptTemplate: '汇报单测稳定性' },
        }),
      ],
    })

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })

    const first = await store.migrateLegacyCronJobs('dev-1')
    expect(first.migratedCount).toBe(2)
    expect(first.alreadyMigrated).toBe(false)
    expect(first.flowIds).toEqual(['cron_job_host_review', 'cron_job_bot_review'])

    const hostBotId = hostBotIdForDevice('dev-1')
    const hostFlows = store.listFlows(hostBotId)
    expect(hostFlows).toHaveLength(1)
    expect(hostFlows[0]!.trigger).toEqual({ kind: 'schedule', expr: '0 9 * * *', timezone: 'Asia/Shanghai' })
    expect(hostFlows[0]!.steps[0]).toMatchObject({
      kind: 'dispatch_task',
      mode: 'readonly_scout',
      awaitCompletion: true,
      autoRecycleWorktree: true,
    })

    const qaFlows = store.listFlows('bot:scn_qa')
    expect(qaFlows).toHaveLength(1)
    expect(qaFlows[0]!.approvalPolicy?.mode).toBe('report_only')

    // 落盘 migrated-to-flow.json 标记
    const markerPath = join(cronDir, 'migrated-to-flow.json')
    expect(existsSync(markerPath)).toBe(true)
    const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as {
      version: number
      migratedCount: number
      flowIds: string[]
    }
    expect(marker.version).toBe(1)
    expect(marker.migratedCount).toBe(2)
    expect(marker.flowIds).toEqual(['cron_job_host_review', 'cron_job_bot_review'])

    // 用户删除已迁移的 Flow 后重启再次调用迁移，绝不复活
    expect(await store.deleteFlow(hostBotId, 'cron_job_host_review')).toBe(true)
    const second = await store.migrateLegacyCronJobs('dev-1')
    expect(second.alreadyMigrated).toBe(true)
    expect(second.migratedCount).toBe(0)
    expect(store.listFlows(hostBotId)).toHaveLength(0)
  })

  it('never starts legacy CronScheduler timer in startBrokerBackgroundServices (prevents double-scheduling)', () => {
    const cronStart = vi.fn()
    const services = {
      engines: null,
      authProbe: null,
      taskMonitor: null,
      cron: { start: cronStart },
      taskBridge: null,
      subtaskIpc: null,
      chat: null,
      hostAgent: null,
      botManager: null,
      missionRunner: null,
    } as unknown as BrokerServices

    startBrokerBackgroundServices(services, false, { probe: vi.fn() } as never, silentLogger)
    expect(cronStart).not.toHaveBeenCalled()
  })

  it('forwards legacy cron.* RPCs through 3-day thin compat bridge onto UnifiedFlowStore & UnifiedFlowEngine', async () => {
    const root = makeRoot()
    const botId = 'bot:scn_ops'
    const bot: BotDefinition = {
      id: botId,
      kind: 'scenario',
      name: 'Ops Bot',
      description: '',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['dev-1'] },
      attentionPolicy: DEFAULT_BOT_ATTENTION_POLICY,
      hostDeviceId: 'dev-1',
      createdAt: 1,
      updatedAt: 1,
    }

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const dispatched: Array<{ autoRecycleWorktree?: boolean; cronActionMode?: string }> = []
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [bot],
      getBot: id => (id === botId ? bot : undefined),
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {}, updatedAt: 1 }),
      listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/starhive'],
      dispatchTask: async input => {
        dispatched.push({
          ...(input.autoRecycleWorktree !== undefined ? { autoRecycleWorktree: input.autoRecycleWorktree } : {}),
          ...(input.cronActionMode !== undefined ? { cronActionMode: input.cronActionMode } : {}),
        })
        return { chatId: 'chat_scout_1' }
      },
      waitForTaskCompletion: async () => ({
        finalAssistantText: '巡检完成，未发现异常',
        timedOut: false,
        aborted: false,
      }),
    })

    // 写入一个 github_issue Flow，确保旧 cron.list 不会因非 cron 触发类型报错
    await store.upsertFlow(botId, {
      id: 'flow_issue_triage',
      name: 'Issue 分诊',
      enabled: true,
      trigger: {
        kind: 'github_issue',
        source: { projectPath: '/srv/starhive' },
        events: ['opened'],
      },
      steps: [
        {
          id: 's1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: 'triage',
        },
      ],
    })

    const bridge = createFlowCronCompatBridge({
      botId,
      selfDeviceId: 'dev-1',
      store,
      engine,
    })

    const emitted: HostAgentStreamEvent[] = []
    const dispatchTarget: HostAgentDispatchTarget = {
      listAgents: vi.fn(),
      getAgent: vi.fn(),
      configureAgent: vi.fn(),
      subscribeAgent: vi.fn(),
      getHistory: vi.fn(),
      sendUserMessage: vi.fn(),
      sendUserMessageWithDelivery: vi.fn(),
      queueEdit: vi.fn(),
      abortTurn: vi.fn(),
      retryLastFailedTurn: vi.fn(),
      compressNow: vi.fn(),
      dismissConfirmation: vi.fn(),
      listProposals: vi.fn(),
      approveProposal: vi.fn(),
      rejectProposal: vi.fn(),
      getCronBridge: () => bridge,
      emitEvent: (_scope: HostAgentScope, event: HostAgentStreamEvent) => {
        emitted.push(event)
      },
    }

    // 1. hostAgent.cron.upsert -> 写入 UnifiedFlowStore
    const upsertRes = (await dispatchHostAgentRpc(dispatchTarget, 'hostAgent.cron.upsert', {
      job: {
        id: 'daily_audit',
        scope: { kind: 'project', projectPath: '/srv/starhive' },
        name: '每日安全巡检',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 8 * * *' },
        action: { mode: 'proposal', engine: 'agy', promptTemplate: '检查高危改动' },
      },
    })) as { job: CronJob }
    expect(upsertRes.job.id).toBe('daily_audit')
    expect(store.getFlow(botId, 'daily_audit')?.name).toBe('每日安全巡检')
    expect(emitted.some(e => e.type === 'crons_changed')).toBe(true)

    // 2. hostAgent.cron.list -> 仅返回兼容的 schedule/event Flow，过滤 github_issue
    const listRes = (await dispatchHostAgentRpc(dispatchTarget, 'hostAgent.cron.list', {})) as {
      jobs: CronJob[]
    }
    expect(listRes.jobs.map(j => j.id)).toEqual(['daily_audit'])
    expect(bridge.countEnabled()).toBe(1)

    // 3. hostAgent.cron.runNow -> 异步经 UnifiedFlowEngine 启动并传递 autoRecycleWorktree=true
    const runRes = (await dispatchHostAgentRpc(dispatchTarget, 'hostAgent.cron.runNow', {
      jobId: 'daily_audit',
    })) as { run: { jobId: string; status: string } }
    expect(runRes.run.jobId).toBe('daily_audit')
    expect(runRes.run.status).toBe('running')
    await vi.waitFor(() => {
      expect(dispatched).toEqual([{ autoRecycleWorktree: true, cronActionMode: 'proposal' }])
      expect(store.listRecentRuns(botId, 5, 'daily_audit')[0]?.status).toBe('notified')
    })

    // 校验产出的 ChatMeta 标记符合 CronScoutAutoRecycler 自动回收条件
    expect(
      isCronInspectTaskMeta({
        chatId: 'chat_scout_1',
        kind: 'task',
        worktree: { path: '/tmp/wt', branch: 'task/1', baseBranch: 'master', repoRoot: '/srv/starhive' },
        cronScout: true,
        cronActionMode: 'proposal',
      } as never),
    ).toBe(true)

    // 4. hostAgent.cron.toggle & delete -> 同步操作 UnifiedFlowStore
    const toggleRes = (await dispatchHostAgentRpc(dispatchTarget, 'hostAgent.cron.toggle', {
      jobId: 'daily_audit',
      enabled: false,
    })) as { job: CronJob }
    expect(toggleRes.job.enabled).toBe(false)
    expect(store.getFlow(botId, 'daily_audit')?.enabled).toBe(false)

    await dispatchHostAgentRpc(dispatchTarget, 'hostAgent.cron.delete', { jobId: 'daily_audit' })
    expect(store.getFlow(botId, 'daily_audit')).toBeUndefined()
  })

  it('enforces Origin Gate on unified Flow write tools in event turns while allowing readonly/draft tools', async () => {
    const root = makeRoot()
    const botId = 'bot:scn_ops'
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: id => join(root, 'state', 'bots', id.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [],
      getBot: () => undefined,
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {}, updatedAt: 1 }),
      listKnownDeviceIds: () => ['dev-1'],
      dispatchTask: async () => ({ chatId: 'c1' }),
    })

    const backend: Partial<HostToolsBackend> = {
      executeFlowTool: (toolName, args, opts) =>
        executeBotFlowTool(
          { botId, store, engine, ...(opts?.isEventTurn === true ? { isEventTurn: true } : {}) },
          toolName,
          args,
        ),
    }

    const tools = buildFlowControlTools(backend as HostToolsBackend)
    const eventCtx = {
      hostId: botId,
      scope: { kind: 'device' as const },
      origin: 'event' as const,
      signal: new AbortController().signal,
    }
    const userCtx = { ...eventCtx, origin: 'user' as const }

    // 只读与预览工具在事件轮允许执行
    for (const ro of ['list_flows', 'get_flow', 'list_flow_runs', 'draft_flow']) {
      expect(tools.find(t => t.name === ro)?.allowInEventTurn).toBe(true)
    }
    const draftRes = await tools.find(t => t.name === 'draft_flow')!.execute(
      {
        name: '磁盘巡检',
        trigger: { kind: 'schedule', expr: '0 * * * *' },
        steps: [{ id: 's1', kind: 'remote_check', target: { deviceId: 'dev-1' }, command: 'df -h' }],
      },
      eventCtx,
    )
    expect(draftRes.isError).toBeUndefined()
    expect(draftRes.text).toContain('"__starhiveCard": "flow_draft"')

    // 4 个写工具在事件轮受 Origin Gate 硬拦截
    for (const writeName of ['upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now']) {
      const t = tools.find(x => x.name === writeName)!
      expect(t.allowInEventTurn).toBe(false)
      expect(t.resultKind).toBe('mutation')
      const res = await t.execute({ flowId: 'f1', enabled: true, name: 'x', trigger: { kind: 'schedule', expr: '0 * * * *' }, steps: [] }, eventCtx)
      expect(res.isError).toBe(true)
      expect(res.text).toContain('blockedByOriginGate')
    }

    // 用户轮次正常写入 UnifiedFlowStore
    const okRes = await tools.find(t => t.name === 'upsert_flow')!.execute(
      {
        id: 'flow_user_ok',
        name: '用户新建巡检',
        trigger: { kind: 'schedule', expr: '0 9 * * *' },
        steps: [
          {
            id: 's1',
            kind: 'dispatch_task',
            target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
            mode: 'readonly_scout',
            engine: 'agy',
            promptTemplate: '巡检',
          },
        ],
      },
      userCtx,
    )
    expect(okRes.isError).toBeUndefined()
    expect(store.getFlow(botId, 'flow_user_ok')?.name).toBe('用户新建巡检')
  })
})
