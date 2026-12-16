import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatManager } from '../chat/manager.js'
import type { HostControlEvent } from '../hostAgent/eventBus.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import type { HostCreateTaskInput } from '../hostAgent/taskBridgeHelpers.js'
import { CronScheduler } from './scheduler.js'
import type { RunScoutSubtaskInput } from './scoutRunner.js'

const tempDirs: string[] = []
function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-bot-cron-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeFakeHostAgent() {
  const createdPlanTasks: HostCreateTaskInput[] = []
  const confirmations: unknown[] = []
  const events: HostControlEvent[] = []
  const broadcastCrons = vi.fn()
  const agent = {
    store: { readCombinedMemory: () => 'bot-memory' },
    confirmations: {
      upsertPending: vi.fn((input: unknown) => {
        confirmations.push(input)
      }),
    },
    getTaskBridge: () => ({
      createTask: vi.fn(async (input: HostCreateTaskInput) => {
        createdPlanTasks.push(input)
        return { chatId: `plan-${createdPlanTasks.length}`, projectPath: input.projectPath }
      }),
    }),
    publishControlEvent: vi.fn((ev: HostControlEvent) => {
      events.push(ev)
    }),
    broadcastCronsChanged: broadcastCrons,
  } as unknown as HostAgentManager
  return { agent, createdPlanTasks, confirmations, events, broadcastCrons }
}

describe('Scenario Bot Cron isolation and routing', () => {
  it('enforces botId isolation across Scenario Bots via forBot() bridge', () => {
    const root = makeTempRoot()
    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => null,
    })

    const botA = scheduler.forBot('bot:scn_a')
    const botB = scheduler.forBot('bot:scn_b')

    const jobA = botA.upsert({
      scope: { kind: 'project', projectPath: '/repo/a' },
      name: 'Bot A Cron',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'task', engine: 'claude', promptTemplate: 'run A' },
    })

    expect(jobA.botId).toBe('bot:scn_a')
    expect(botA.list().jobs).toHaveLength(1)
    expect(botB.list().jobs).toHaveLength(0)

    expect(() => botB.toggle(jobA.id, false)).toThrow(/权限拒绝/)
    expect(() => botB.delete(jobA.id)).toThrow(/权限拒绝/)
    expect(() =>
      botB.upsert({
        id: jobA.id,
        scope: { kind: 'project', projectPath: '/repo/a' },
        name: 'Hijack',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 3 * * *' },
        action: { mode: 'task', engine: 'claude', promptTemplate: 'hijack' },
      }),
    ).toThrow(/权限拒绝/)
  })

  it('routes proposals, report_only events and orchestrator metadata to owning Scenario Bot', async () => {
    const root = makeTempRoot()
    const deviceHost = makeFakeHostAgent()
    const scenarioHost = makeFakeHostAgent()
    const capturedScoutInputs: RunScoutSubtaskInput[] = []

    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => ({}) as unknown as ChatManager,
      getHostAgent: () => deviceHost.agent,
      gateImpl: async () => ({ pass: true, reason: 'ok' }),
      scoutImpl: async input => {
        capturedScoutInputs.push(input)
        return {
          scoutChatId: `chat-${capturedScoutInputs.length}`,
          summary: '巡检完成摘要',
          timedOut: false,
          aborted: false,
          findings:
            input.job.action.mode === 'plan'
              ? [
                  {
                    title: '优化并发锁',
                    category: 'architecture',
                    severity: 'high',
                    fingerprint: 'arch:lock:src/lock.ts',
                    summary: '锁粒度过大',
                    context: 'lock.ts',
                    proposedPlan: '拆分锁',
                    affectedFiles: ['src/lock.ts'],
                  },
                ]
              : [],
        }
      },
    })

    scheduler.attachBotResolver({
      selfDeviceId: 'dev-1',
      hostname: 'node-1',
      resolveBot: id =>
        id === 'bot:scn_alpha' ? { id: 'bot:scn_alpha', name: 'Alpha 场景', hostDeviceId: 'dev-1' } : null,
      getBotRuntime: id => (id === 'bot:scn_alpha' ? scenarioHost.agent : null),
      onBotCronsChanged: (botId, jobs) => {
        if (botId === 'bot:scn_alpha') scenarioHost.broadcastCrons({ kind: 'device' }, jobs)
      },
    })

    const botBridge = scheduler.forBot('bot:scn_alpha')
    const propJob = botBridge.upsert({
      scope: { kind: 'project', projectPath: '/repo/alpha' },
      name: '方案巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'plan', engine: 'claude', promptTemplate: 'inspect' },
    })
    const reportJob = botBridge.upsert({
      scope: { kind: 'device' },
      name: '日报汇报',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 9 * * *' },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'report' },
    })

    const propRun = await botBridge.runNow(propJob.id)
    const reportRun = await botBridge.runNow(reportJob.id)

    expect(propRun.botId).toBe('bot:scn_alpha')
    expect(reportRun.botId).toBe('bot:scn_alpha')
    expect(capturedScoutInputs[0]?.orchestrator).toEqual({
      deviceId: 'dev-1',
      hostId: 'bot:scn_alpha',
      botId: 'bot:scn_alpha',
      botName: 'Alpha 场景',
      hostname: 'node-1',
    })

    // Plan Task 与汇报均路由至 Scenario Bot，而非 Host Device
    expect(scenarioHost.createdPlanTasks).toHaveLength(1)
    expect(scenarioHost.createdPlanTasks[0]?.taskIntent).toBe('plan')
    expect(scenarioHost.confirmations).toHaveLength(1)
    expect(deviceHost.createdPlanTasks).toHaveLength(0)
    expect(scenarioHost.events.some(e => e.source === 'cron.reported')).toBe(true)
    expect(deviceHost.events).toHaveLength(0)
    expect(botBridge.list().recentRuns).toHaveLength(2)
  })
})
