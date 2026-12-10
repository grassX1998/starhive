import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  createGenesisStarhiveBot,
  type BotDefinition,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatManager } from '../chat/manager.js'
import type { HostControlEvent } from '../hostAgent/eventBus.js'
import type { HostAgentManager } from '../hostAgent/manager.js'
import type { CreateProposalInput } from '../hostAgent/proposalStore.js'
import { resolveLegacyCronOwnerBotId } from './botMigration.js'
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

function makeScenarioBot(overrides: Partial<BotDefinition> & { id: string; name: string }): BotDefinition {
  const { id, name, ...rest } = overrides
  return {
    id,
    kind: 'scenario',
    name,
    description: '',
    personaPrompt: '',
    scope: { mode: 'scoped', projects: [] },
    hostDeviceId: 'dev-1',
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 1000,
    ...rest,
  }
}

function makeFakeHostAgent() {
  const proposals: CreateProposalInput[] = []
  const events: HostControlEvent[] = []
  const broadcastCrons = vi.fn()
  const agent = {
    store: { readCombinedMemory: () => 'bot-memory' },
    proposals: {
      list: () => [],
      listDismissed: () => [],
    },
    createProposal: vi.fn((input: CreateProposalInput) => {
      proposals.push(input)
      return { id: `prop-${proposals.length}`, ...input }
    }),
    publishControlEvent: vi.fn((ev: HostControlEvent) => {
      events.push(ev)
    }),
    broadcastCronsChanged: broadcastCrons,
  } as unknown as HostAgentManager
  return { agent, proposals, events, broadcastCrons }
}

describe('Scenario Bot Cron migration, isolation and routing', () => {
  it('resolves legacy cron owner by project/device scope and falls back to bot:starhive', () => {
    const starhive = createGenesisStarhiveBot('dev-1', 100)
    const botAlpha = makeScenarioBot({
      id: 'bot:scn_alpha',
      name: 'Alpha Bot',
      scope: { mode: 'scoped', projects: [{ deviceId: 'dev-1', projectPath: '/repo/alpha' }] },
      createdAt: 200,
    })
    const botOps = makeScenarioBot({
      id: 'bot:scn_ops',
      name: 'Ops Bot',
      scope: { mode: 'scoped', deviceIds: ['dev-2'] },
      hostDeviceId: 'dev-2',
      createdAt: 300,
    })

    const root = makeTempRoot()
    const scheduler = new CronScheduler({
      brokerRoot: root,
      getChat: () => null,
      getHostAgent: () => null,
    })

    const legacyProjectJob = scheduler.upsert({
      scope: { kind: 'project', projectPath: '/repo/alpha' },
      name: 'Alpha 每日巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'check alpha' },
    })
    const legacyUnmatchedJob = scheduler.upsert({
      scope: { kind: 'project', projectPath: '/repo/unmatched' },
      name: '未匹配项目巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 4 * * *' },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'check unmatched' },
    })
    const legacyDeviceJob = scheduler.upsert({
      botId: 'bot:host:dev-1',
      scope: { kind: 'device' },
      name: '旧 Host 设备巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 5 * * *' },
      action: { mode: 'report_only', engine: 'claude', promptTemplate: 'check device' },
    })

    const bots = [starhive, botAlpha, botOps]
    expect(resolveLegacyCronOwnerBotId(legacyProjectJob, 'dev-1', bots)).toBe('bot:scn_alpha')
    expect(resolveLegacyCronOwnerBotId(legacyUnmatchedJob, 'dev-1', bots)).toBe(STARHIVE_BOT_ID)
    expect(resolveLegacyCronOwnerBotId(legacyDeviceJob, 'dev-1', bots)).toBe(STARHIVE_BOT_ID)

    scheduler.attachBotResolver({
      selfDeviceId: 'dev-1',
      hostname: 'node-1',
      resolveBot: id => bots.find(b => b.id === id) ?? null,
      getBotRuntime: () => null,
      resolveLegacyOwnerBotId: job => resolveLegacyCronOwnerBotId(job, 'dev-1', bots),
    })

    expect(scheduler.get(legacyProjectJob.id)?.botId).toBe('bot:scn_alpha')
    expect(scheduler.get(legacyUnmatchedJob.id)?.botId).toBe(STARHIVE_BOT_ID)
    expect(scheduler.get(legacyDeviceJob.id)?.botId).toBe(STARHIVE_BOT_ID)

    // 幂等性验证
    const second = scheduler.migrateLegacyJobs()
    expect(second.migratedCount).toBe(0)
  })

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
          proposals:
            input.job.action.mode === 'proposal'
              ? [
                  {
                    title: '优化并发锁',
                    category: 'architecture',
                    severity: 'high',
                    fingerprint: 'arch:lock',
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
      resolveLegacyOwnerBotId: () => STARHIVE_BOT_ID,
      onBotCronsChanged: (botId, jobs) => {
        if (botId === 'bot:scn_alpha') scenarioHost.broadcastCrons({ kind: 'device' }, jobs)
      },
    })

    const botBridge = scheduler.forBot('bot:scn_alpha')
    const propJob = botBridge.upsert({
      scope: { kind: 'project', projectPath: '/repo/alpha' },
      name: '提案巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'inspect' },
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

    // 提案与汇报均路由至 Scenario Bot，而非 Host Device
    expect(scenarioHost.proposals).toHaveLength(1)
    expect(deviceHost.proposals).toHaveLength(0)
    expect(scenarioHost.events.some(e => e.source === 'cron.reported')).toBe(true)
    expect(deviceHost.events).toHaveLength(0)
    expect(botBridge.list().recentRuns).toHaveLength(2)
  })
})
