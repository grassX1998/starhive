import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { AgentConfigStore, emptyAgentConfig } from './agentConfigStore.js'
import { Store } from './store.js'
import { silentLogger } from './types.js'
import { UsageService } from './usageService.js'

const temps: string[] = []

function makeEnv(): { store: Store; agentConfigStore: AgentConfigStore; usage: UsageService } {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-gw-usage-'))
  temps.push(dir)
  const store = new Store(join(dir, 'gateway.db'))
  store.migrate()
  const agentConfigStore = new AgentConfigStore(dir, silentLogger)
  const nowMs = Date.parse('2026-11-23T12:00:00.000Z')
  const usage = new UsageService({
    store,
    agentConfigStore,
    clock: () => nowMs,
  })
  return { store, agentConfigStore, usage }
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('UsageService', () => {
  it('按最长前缀归属项目、严格区分 Provider 费用与官方订阅折算价值并支持自定义单价', () => {
    const { store, agentConfigStore, usage } = makeEnv()

    store.insertDevice({
      id: 'dev-1',
      secretHash: 'hash-1',
      hostname: 'glu-server',
      os: 'linux',
      arch: 'x64',
      version: '0.1.0',
      configRevApplied: null,
      createdAt: '2026-11-01T00:00:00.000Z',
      lastSeenAt: '2026-11-23T12:00:00.000Z',
    })
    store.addProject('dev-1', '/work', 1)
    store.addProject('dev-1', '/work/starhive', 2)

    const baseCfg = emptyAgentConfig()
    agentConfigStore.saveConfig({
      ...baseCfg,
      rev: 1,
      updatedAt: '2026-11-23T00:00:00.000Z',
      providers: [
        {
          id: 'magpie',
          name: 'magpie',
          baseUrl: 'https://magpie.example',
          keySecret: { secretId: 'magpie-key' },
          models: {
            claude: [
              {
                id: 'group/custom',
                pricing: {
                  inputPer1M: 2,
                  outputPer1M: 10,
                  cacheReadPer1M: 0.2,
                  cacheWritePer1M: 2.5,
                },
              },
            ],
          },
        },
      ],
    })

    // 1. Provider 模式（命中 /work/starhive 最长前缀 + 自定义单价：1M*2 + 500k*10 = $7.00）
    const inserted1 = store.insertUsageBatch('dev-1', [
      {
        chatId: 'chat00000001',
        seq: 1,
        ts: '2026-11-23T10:00:00.000Z',
        cwd: '/work/starhive/packages/web',
        engine: 'claude',
        authMode: 'provider',
        providerId: 'magpie',
        model: 'group/custom',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_500_000,
      },
      // 2. 官方订阅模式（命中参考价：claude-sonnet $3/$15 → 1M*3 + 100k*15 = $4.50，仅计入折算价值）
      {
        chatId: 'chat00000002',
        seq: 2,
        ts: '2026-11-23T11:00:00.000Z',
        cwd: '/work/other',
        engine: 'claude',
        authMode: 'subscription',
        model: 'claude-sonnet-4-6',
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_100_000,
      },
      // 3. 未登记目录（落入 其他目录，agy 为订阅折算）
      {
        chatId: 'chat00000003',
        seq: 3,
        ts: '2026-11-22T10:00:00.000Z',
        cwd: '/tmp/scratch',
        engine: 'agy',
        authMode: 'subscription',
        model: 'gemini-2.5-pro',
        inputTokens: 1_000_000,
        outputTokens: 0,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_000_000,
      },
    ])
    expect(inserted1).toBe(3)

    // 幂等重复上报返回 0 且不重复累加
    const insertedDup = store.insertUsageBatch('dev-1', [
      {
        chatId: 'chat00000001',
        seq: 1,
        ts: '2026-11-23T10:00:00.000Z',
        cwd: '/work/starhive/packages/web',
        engine: 'claude',
        authMode: 'provider',
        providerId: 'magpie',
        model: 'group/custom',
        inputTokens: 1_000_000,
        outputTokens: 500_000,
        reasoningTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 1_500_000,
      },
    ])
    expect(insertedDup).toBe(0)

    const report = usage.query({ range: '7d' })
    expect(report.totals.totalTokens).toBe(3_600_000)
    expect(report.totals.providerCostUsd).toBeCloseTo(7.0, 5)
    expect(report.totals.subscriptionValueUsd).toBeCloseTo(5.75, 5) // 4.50 + 1.25
    expect(report.totals.chats).toBe(3)
    expect(report.totals.turns).toBe(3)

    const dev = report.devices[0]!
    expect(dev.projects.find(p => p.projectPath === '/work/starhive')?.totalTokens).toBe(1_500_000)
    expect(dev.projects.find(p => p.projectPath === '/work')?.totalTokens).toBe(1_100_000)
    const unmatched = dev.projects.find(p => !p.matched)
    expect(unmatched?.projectName).toBe('其他目录')
    expect(unmatched?.totalTokens).toBe(1_000_000)

    const customModel = report.byModel.find(m => m.model === 'group/custom')
    expect(customModel?.pricingSource).toBe('custom')
    const refModel = report.byModel.find(m => m.model === 'claude-sonnet-4-6')
    expect(refModel?.pricingSource).toBe('reference')

    // 按 projectPath 过滤只看 /work/starhive
    const filtered = usage.query({ range: '30d', projectPath: '/work/starhive' })
    expect(filtered.totals.totalTokens).toBe(1_500_000)
    expect(filtered.totals.providerCostUsd).toBeCloseTo(7.0, 5)
    expect(filtered.totals.subscriptionValueUsd).toBe(0)
  })
})
