import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  AccountRuntimeSnapshot,
  EffectiveAgentConfig,
  SubscriptionAccountConfig,
} from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { createAgentConfigManager } from '../agentConfig/manager.js'
import {
  ACCOUNT_RATE_LIMIT_COOLDOWN_MS,
  AccountScheduler,
  computeAccountScheduleScore,
} from './scheduler.js'
import { AccountService } from './service.js'
import { accountAgyTokenPath, accountCodexAuthPath, prepareManagedAccountDirs } from './store.js'

const CREATED_AT = '2027-01-02T00:00:00.000Z'
const BASE_NOW_MS = Date.parse('2027-01-02T12:00:00.000Z')

function makeAccount(
  id: string,
  engine: 'agy' | 'codex',
  hostDeviceId: string,
  extra: Partial<SubscriptionAccountConfig> = {},
): SubscriptionAccountConfig {
  return {
    id,
    engine,
    label: extra.label ?? `${engine}-${id}`,
    hostDeviceId,
    storageKind: 'managed',
    sharedTo: 'all',
    enabled: true,
    createdAt: CREATED_AT,
    ...extra,
  }
}

function makeSnapshotMap(
  entries: Array<[string, AccountRuntimeSnapshot[]]>,
): Map<string, Map<string, AccountRuntimeSnapshot>> {
  const out = new Map<string, Map<string, AccountRuntimeSnapshot>>()
  for (const [devId, list] of entries) {
    out.set(devId, new Map(list.map(s => [s.accountId, s])))
  }
  return out
}

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('AccountScheduler', () => {
  it('落实 3 条选号铁律：健康未耗尽 -> 短窗口 <80% 非拥挤且未达软并发上限 -> Pace 紧迫度加权 + 心跳软并发避让', () => {
    const accExhausted = makeAccount('acc_cdx00001', 'codex', 'dev-a')
    const accCrowded = makeAccount('acc_cdx00002', 'codex', 'dev-a')
    const accSoftCapped = makeAccount('acc_cdx00003', 'codex', 'dev-a', { maxConcurrent: 2 })
    const accSlowPace = makeAccount('acc_cdx00004', 'codex', 'dev-b')
    const accUrgentPace = makeAccount('acc_cdx00005', 'codex', 'dev-b')

    const snapshots = makeSnapshotMap([
      [
        'dev-a',
        [
          {
            accountId: accExhausted.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 0,
            updatedAtMs: BASE_NOW_MS,
            quota: {
              state: 'ok',
              checkedAtMs: BASE_NOW_MS,
              windows: [{ key: '5h', label: '5h', usedPercent: 100, windowMinutes: 300, resetsAtMs: BASE_NOW_MS + 3600_000 }],
            },
          },
          {
            accountId: accCrowded.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 0,
            updatedAtMs: BASE_NOW_MS,
            quota: {
              state: 'ok',
              checkedAtMs: BASE_NOW_MS,
              windows: [{ key: '5h', label: '5h', usedPercent: 85, windowMinutes: 300, resetsAtMs: BASE_NOW_MS + 3600_000 }],
            },
          },
          {
            accountId: accSoftCapped.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 1,
            updatedAtMs: BASE_NOW_MS,
            quota: {
              state: 'ok',
              checkedAtMs: BASE_NOW_MS,
              windows: [{ key: '5h', label: '5h', usedPercent: 10, windowMinutes: 300, resetsAtMs: BASE_NOW_MS + 3600_000 }],
            },
          },
        ],
      ],
      [
        'dev-b',
        [
          // dev-b 也为 accSoftCapped 上报 1 个活跃会话 -> 全集群共 2 >= maxConcurrent(2)，降入 Tier 2
          {
            accountId: accSoftCapped.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 1,
            updatedAtMs: BASE_NOW_MS,
          },
          {
            accountId: accSlowPace.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 0,
            updatedAtMs: BASE_NOW_MS,
            quota: {
              state: 'ok',
              checkedAtMs: BASE_NOW_MS,
              windows: [
                { key: '5h', label: '5h', usedPercent: 20, windowMinutes: 300, resetsAtMs: BASE_NOW_MS + 3 * 3600_000 },
                // 还有 6 天才重置
                { key: 'weekly', label: '周额度', usedPercent: 20, windowMinutes: 10080, resetsAtMs: BASE_NOW_MS + 6 * 86400_000 },
              ],
            },
          },
          {
            accountId: accUrgentPace.id,
            engine: 'codex',
            authState: 'ok',
            activeSessions: 0,
            updatedAtMs: BASE_NOW_MS,
            quota: {
              state: 'ok',
              checkedAtMs: BASE_NOW_MS,
              windows: [
                { key: '5h', label: '5h', usedPercent: 20, windowMinutes: 300, resetsAtMs: BASE_NOW_MS + 3 * 3600_000 },
                // 仅剩 1 天就要重置且余量 80% -> Pace 紧迫度远高，优先消耗
                { key: 'weekly', label: '周额度', usedPercent: 20, windowMinutes: 10080, resetsAtMs: BASE_NOW_MS + 1 * 86400_000 },
              ],
            },
          },
        ],
      ],
    ])

    const scheduler = new AccountScheduler({
      selfDeviceId: 'dev-a',
      getAccounts: () => [accExhausted, accCrowded, accSoftCapped, accSlowPace, accUrgentPace],
      getClusterSnapshots: () => snapshots,
      isDeviceOnline: () => true,
      now: () => BASE_NOW_MS,
    })

    const picked = scheduler.pickAccount({ engine: 'codex' })
    expect(picked.ok).toBe(true)
    if (picked.ok) {
      expect(picked.account.id).toBe(accUrgentPace.id)
      expect(picked.tier).toBe(1)
    }

    // 当所有 Tier 1 被排除后，从 Tier 2 中选择（仍绝不选 100% 耗尽账号）
    const tier2 = scheduler.pickAccount({
      engine: 'codex',
      excludeAccountIds: [accUrgentPace.id, accSlowPace.id],
    })
    expect(tier2.ok).toBe(true)
    if (tier2.ok) {
      expect([accCrowded.id, accSoftCapped.id]).toContain(tier2.account.id)
      expect(tier2.tier).toBe(2)
    }
  })

  it('本机宿主机账号在分数接近（<=5%）时优先，并支持跨机 identityFingerprint 去重合并冷却与活跃计数', () => {
    const fpShared = 'abcdef0123456789'
    const accLocal = makeAccount('acc_agyloc001', 'agy', 'dev-self')
    const accRemote = makeAccount('acc_agyrem001', 'agy', 'dev-peer')
    const accDupHostA = makeAccount('acc_agydupa01', 'agy', 'dev-peer', { identityFingerprint: fpShared })
    const accDupHostB = makeAccount('acc_agydupb01', 'agy', 'dev-peer2', { identityFingerprint: fpShared })

    const sLocal = computeAccountScheduleScore({ clusterActiveSessions: 0, isLocalHost: true, nowMs: BASE_NOW_MS })
    const sRemote = computeAccountScheduleScore({ clusterActiveSessions: 0, isLocalHost: false, nowMs: BASE_NOW_MS })
    expect(sLocal.effectiveScore).toBeLessThan(sRemote.effectiveScore)

    const snapshots = makeSnapshotMap([
      ['dev-self', [{ accountId: accLocal.id, engine: 'agy', authState: 'ok', activeSessions: 0, updatedAtMs: BASE_NOW_MS }]],
      ['dev-peer', [{ accountId: accRemote.id, engine: 'agy', authState: 'ok', activeSessions: 0, updatedAtMs: BASE_NOW_MS }, { accountId: accDupHostA.id, engine: 'agy', authState: 'ok', activeSessions: 2, updatedAtMs: BASE_NOW_MS, identityFingerprint: fpShared }]],
      ['dev-peer2', [{ accountId: accDupHostB.id, engine: 'agy', authState: 'ok', activeSessions: 3, updatedAtMs: BASE_NOW_MS, identityFingerprint: fpShared }]],
    ])

    const scheduler = new AccountScheduler({
      selfDeviceId: 'dev-self',
      getAccounts: () => [accRemote, accLocal, accDupHostA, accDupHostB],
      getClusterSnapshots: () => snapshots,
      isDeviceOnline: () => true,
      now: () => BASE_NOW_MS,
    })

    // 本机轻微加权优先
    const first = scheduler.pickAccount({ engine: 'agy' })
    expect(first.ok && first.account.id).toBe(accLocal.id)

    // 指纹去重：合并活跃会话数 2 + 3 = 5，且标记 accDupHostA 冷却会同步冷却 accDupHostB
    const views = scheduler.buildEngineViews('agy', BASE_NOW_MS)
    expect(views.find(v => v.account.id === accDupHostA.id)?.clusterActiveSessions).toBe(5)
    expect(views.find(v => v.account.id === accDupHostB.id)?.clusterActiveSessions).toBe(5)

    scheduler.markRateLimited(accDupHostA.id, '429', BASE_NOW_MS)
    expect(scheduler.getCooldownUntilMs(accDupHostB.id, BASE_NOW_MS)).toBe(BASE_NOW_MS + ACCOUNT_RATE_LIMIT_COOLDOWN_MS)

    const afterExclude = scheduler.pickAccount({
      engine: 'agy',
      excludeAccountIds: [accLocal.id, accRemote.id],
    })
    expect(afterExclude.ok).toBe(false)
  })

  it('会话默认粘性、accountPinned 严格锁定，以及 429 冷却与新 Quota <96% 提前解冻', () => {
    let nowMs = BASE_NOW_MS
    const accA = makeAccount('acc_cdxstka01', 'codex', 'dev-self', { label: '账号A' })
    const accB = makeAccount('acc_cdxstkb01', 'codex', 'dev-self', { label: '账号B' })
    const snapshots = makeSnapshotMap([
      [
        'dev-self',
        [
          { accountId: accA.id, engine: 'codex', authState: 'ok', activeSessions: 3, updatedAtMs: nowMs },
          { accountId: accB.id, engine: 'codex', authState: 'ok', activeSessions: 0, updatedAtMs: nowMs },
        ],
      ],
    ])
    const scheduler = new AccountScheduler({
      selfDeviceId: 'dev-self',
      getAccounts: () => [accA, accB],
      getClusterSnapshots: () => snapshots,
      isDeviceOnline: () => true,
      now: () => nowMs,
    })

    // 即使 accA 活跃会话数高于 accB，只要未耗尽/未冷却，会话粘性仍沿用 accA 保护 Prompt Cache
    const sticky = scheduler.pickAccount({ engine: 'codex', preferredAccountId: accA.id })
    expect(sticky.ok && sticky.sticky && sticky.account.id === accA.id).toBe(true)

    // 429 冷却 5min：非锁定会话自动切换 accB；accountPinned 锁定会话报错绝不切号
    scheduler.markRateLimited(accA.id, '429', nowMs)
    const switched = scheduler.pickAccount({ engine: 'codex', preferredAccountId: accA.id })
    expect(switched.ok && !switched.sticky && switched.account.id === accB.id).toBe(true)
    const pinnedBlocked = scheduler.pickAccount({
      engine: 'codex',
      preferredAccountId: accA.id,
      accountPinned: true,
    })
    expect(pinnedBlocked.ok).toBe(false)

    // 刷新回来仍 >=96% 不提前解冻
    nowMs += 5_000
    expect(
      scheduler.onQuotaRefreshed(
        accA.id,
        { state: 'ok', checkedAtMs: nowMs, windows: [{ key: '5h', label: '5h', usedPercent: 98, windowMinutes: 300 }] },
        undefined,
        nowMs,
      ),
    ).toBe(false)
    expect(scheduler.getCooldownUntilMs(accA.id, nowMs)).toBeDefined()

    // 刷新回来新 Quota <96% 立即提前解冻
    nowMs += 5_000
    expect(
      scheduler.onQuotaRefreshed(
        accA.id,
        { state: 'ok', checkedAtMs: nowMs, windows: [{ key: '5h', label: '5h', usedPercent: 72, windowMinutes: 300 }] },
        undefined,
        nowMs,
      ),
    ).toBe(true)
    expect(scheduler.getCooldownUntilMs(accA.id, nowMs)).toBeUndefined()
  })

  it('AgentConfigManager.resolveTuiEnv 统一接入 AccountScheduler 注入最优账号隔离目录', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-tui-sched-'))
    tempDirs.push(root)
    const accAgyLow = makeAccount('acc_agylow001', 'agy', 'dev-self')
    const accAgyBest = makeAccount('acc_agybst001', 'agy', 'dev-self')
    const accCdxBest = makeAccount('acc_cdxbst001', 'codex', 'dev-self')

    await prepareManagedAccountDirs(root, accAgyLow.id, 'agy')
    await prepareManagedAccountDirs(root, accAgyBest.id, 'agy')
    await prepareManagedAccountDirs(root, accCdxBest.id, 'codex')
    await writeFile(accountAgyTokenPath(root, accAgyLow.id), JSON.stringify({ token: { access_token: 'a' } }))
    await writeFile(accountAgyTokenPath(root, accAgyBest.id), JSON.stringify({ token: { access_token: 'b' } }))
    await writeFile(accountCodexAuthPath(root, accCdxBest.id), JSON.stringify({ tokens: { access_token: 'c' } }))

    const accounts = [accAgyLow, accAgyBest, accCdxBest]
    const accountService = new AccountService({
      root,
      home: root,
      selfDeviceId: 'dev-self',
      getAccounts: () => accounts,
      resolveBinPath: () => null,
      getPeerTransport: () => null,
      now: () => BASE_NOW_MS,
    })
    // 让 accAgyLow 进入冷却，验证 resolveTuiEnv 自动避开冷却账号选中 accAgyBest
    accountService.scheduler.markRateLimited(accAgyLow.id, '429', BASE_NOW_MS)

    const effective: EffectiveAgentConfig = {
      rev: 1,
      deviceId: 'dev-self',
      updatedAt: CREATED_AT,
      providers: [],
      engines: {
        codex: { enabled: true, authMode: 'subscription' },
        agy: { enabled: true, authMode: 'subscription' },
        dsh: { enabled: false, authMode: 'provider' },
      },
      skills: [],
      mcp: [],
      instructions: { text: '' },
      accounts,
    }
    const mgr = createAgentConfigManager({
      root,
      home: root,
      engines: {
        statusOf: () => ({ status: 'ready', version: '1.0.0' }),
        installed: engine => ({ version: '1.0.0', binPath: `/usr/bin/${engine}` }),
      },
      requestBlob: async () => {
        throw new Error('no blobs')
      },
      selectSubscriptionAccount: input => accountService.selectAccountForRuntime(input),
    })
    const applied = await mgr.apply({ deliveryId: 'd1', config: effective, secrets: {} })
    expect(applied.ok).toBe(true)

    const agyEnv = await mgr.resolveTuiEnv('agy')
    expect(agyEnv.ANTIGRAVITY_GEMINI_DIR).toContain(accAgyBest.id)
    expect(agyEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe('1')

    const codexEnv = await mgr.resolveTuiEnv('codex')
    expect(codexEnv.CODEX_HOME).toContain(accCdxBest.id)
  })
})
