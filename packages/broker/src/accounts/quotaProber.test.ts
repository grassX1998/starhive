import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SubscriptionAccountConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BrokerRequestError } from '../shared/errors.js'
import {
  parseAgyUsageOutput,
  parseCodexAppServerRateLimits,
  parseCodexWhamUsagePayload,
  parseRetryAfterMs,
} from './quotaParsers.js'
import {
  HostQuotaProber,
  QUOTA_BACKOFF_STEPS_MS,
  QUOTA_POLL_ACTIVE_BASE_MS,
  QUOTA_POLL_IDLE_BASE_MS,
} from './quotaProber.js'
import { AgyQuotaLane } from './quotaProberRunners.js'
import { accountAgyTokenPath, accountCodexAuthPath, prepareManagedAccountDirs } from './store.js'

const CREATED_AT = '2027-01-02T00:00:00.000Z'
const BASE_NOW_MS = Date.parse('2027-01-02T10:00:00.000Z')

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeAccount(
  id: string,
  engine: 'agy' | 'codex',
  hostDeviceId: string,
  extra: Partial<SubscriptionAccountConfig> = {},
): SubscriptionAccountConfig {
  return {
    id,
    engine,
    label: `${engine}-${id}`,
    hostDeviceId,
    storageKind: 'managed',
    sharedTo: 'all',
    enabled: true,
    createdAt: CREATED_AT,
    ...extra,
  }
}

async function seedCodexAuth(root: string, accountId: string, accessToken: string): Promise<void> {
  await prepareManagedAccountDirs(root, accountId, 'codex')
  await writeFile(
    accountCodexAuthPath(root, accountId),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: {
        access_token: accessToken,
        refresh_token: 'rt-secret-host-only',
        account_id: 'acct-123',
      },
    }),
    { mode: 0o600 },
  )
}

async function seedAgyToken(root: string, accountId: string): Promise<void> {
  await prepareManagedAccountDirs(root, accountId, 'agy')
  await writeFile(
    accountAgyTokenPath(root, accountId),
    JSON.stringify({
      id_token_email: 'user@example.com',
      token: {
        access_token: 'ya29.test-token',
        refresh_token: '1//host-refresh',
        expiry: new Date(BASE_NOW_MS + 3600_000).toISOString(),
      },
    }),
    { mode: 0o600 },
  )
}

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('quotaParsers', () => {
  it('解析 codex wham/usage primary/secondary 窗口、plan_type 与 credits', () => {
    const resetSec = Math.floor((BASE_NOW_MS + 2 * 3600_000) / 1000)
    const snap = parseCodexWhamUsagePayload(
      {
        plan_type: 'plus',
        credits: { has_credits: true, balance: '12.5' },
        rate_limit: {
          primary_window: {
            used_percent: 42.4,
            limit_window_seconds: 18000,
            reset_at: resetSec,
          },
          secondary_window: {
            used_percent: 77,
            limit_window_seconds: 604800,
            reset_after_seconds: 86400,
          },
        },
      },
      BASE_NOW_MS,
    )
    expect(snap).not.toBeNull()
    expect(snap!.state).toBe('ok')
    expect(snap!.plan).toBe('plus')
    expect(snap!.detail).toBe('credits: 12.5')
    expect(snap!.windows).toEqual([
      { key: '5h', label: '5h', usedPercent: 42, windowMinutes: 300, resetsAtMs: resetSec * 1000 },
      {
        key: 'weekly',
        label: '周额度',
        usedPercent: 77,
        windowMinutes: 10080,
        resetsAtMs: BASE_NOW_MS + 86400_000,
      },
    ])
  })

  it('解析 codex app-server account/rateLimits/read 兜底结构', () => {
    const snap = parseCodexAppServerRateLimits(
      {
        rateLimits: {
          planType: 'pro',
          primary: { usedPercent: 18, windowDurationMins: 300, resetsAt: BASE_NOW_MS + 3600_000 },
          secondary: { usedPercent: 60, windowDurationMins: 10080, resetsAt: BASE_NOW_MS + 5 * 86400_000 },
        },
      },
      BASE_NOW_MS,
    )
    expect(snap?.plan).toBe('pro')
    expect(snap?.windows.map(w => [w.key, w.usedPercent])).toEqual([
      ['5h', 18],
      ['weekly', 60],
    ])
  })

  it('解析 agy /usage 输出：归一化 gemini 与 3p 窗口并识别 validation_required', () => {
    const stdout = [
      'some diagnostic prefix line',
      JSON.stringify({
        plan: 'Google AI Pro',
        groups: [
          {
            name: 'Gemini',
            buckets: [
              { modelId: 'gemini-2.5-pro', remainingFraction: 0.72, resetTime: '2027-01-02T14:00:00Z' },
              { modelId: 'gemini-2.5-flash', remainingFraction: 0.9, resetTime: '2027-01-02T13:00:00Z' },
            ],
          },
          {
            name: 'Claude & GPT',
            buckets: [
              { modelId: 'claude-sonnet', remainingFraction: 0.2, resetTime: '2027-01-02T15:00:00Z' },
            ],
          },
        ],
      }),
    ].join('\n')

    const parsed = parseAgyUsageOutput(stdout, '', BASE_NOW_MS)
    expect(parsed.snapshot.state).toBe('ok')
    expect(parsed.snapshot.plan).toBe('Google AI Pro')
    expect(parsed.snapshot.windows).toEqual([
      {
        key: '5h:gemini',
        label: 'Gemini',
        scope: 'gemini',
        usedPercent: 28,
        windowMinutes: 300,
        resetsAtMs: Date.parse('2027-01-02T14:00:00Z'),
      },
      {
        key: '5h:3p',
        label: '3P',
        scope: '3p',
        usedPercent: 80,
        windowMinutes: 300,
        resetsAtMs: Date.parse('2027-01-02T15:00:00Z'),
      },
    ])

    const blocked = parseAgyUsageOutput('', 'Error: validation_required - please verify your account', BASE_NOW_MS)
    expect(blocked.snapshot.state).toBe('blocked')
    expect(blocked.snapshot.detail).toContain('validation_required')
  })

  it('解析 Retry-After 秒数与 HTTP-date 格式', () => {
    expect(parseRetryAfterMs('120', BASE_NOW_MS)).toBe(120_000)
    expect(parseRetryAfterMs(new Date(BASE_NOW_MS + 90_000).toUTCString(), BASE_NOW_MS)).toBe(90_000)
    expect(parseRetryAfterMs('invalid', BASE_NOW_MS)).toBeNull()
  })
})

describe('AgyQuotaLane', () => {
  it('严格单通道串行且 urgent 人工刷新优先于 waiting 后台轮询插队', async () => {
    const lane = new AgyQuotaLane()
    const order: string[] = []
    let active = 0
    let maxActive = 0

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })

    const p1 = lane.enqueue('waiting', async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push('first-start')
      await firstGate
      order.push('first-end')
      active -= 1
      return 'first'
    })
    const p2 = lane.enqueue('waiting', async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push('waiting-2')
      active -= 1
      return 'waiting-2'
    })
    const p3 = lane.enqueue('urgent', async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      order.push('urgent-1')
      active -= 1
      return 'urgent-1'
    })

    releaseFirst()
    expect(await Promise.all([p1, p2, p3])).toEqual(['first', 'waiting-2', 'urgent-1'])
    expect(maxActive).toBe(1)
    expect(order).toEqual(['first-start', 'first-end', 'urgent-1', 'waiting-2'])
  })
})

describe('HostQuotaProber', () => {
  it('仅在 hostDeviceId 本机采集，远端 Borrower 账号零上游请求，且支持内存过 resetsAtMs 无感归零', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-quota-'))
    tempDirs.push(root)
    let nowMs = BASE_NOW_MS

    const localAcc = makeAccount('acc_codex0001', 'codex', 'dev-host')
    const remoteAcc = makeAccount('acc_codex0002', 'codex', 'dev-other')
    const jwt = makeJwt({ exp: Math.floor((nowMs + 7200_000) / 1000) })
    await seedCodexAuth(root, localAcc.id, jwt)

    const whamSpy = vi.fn(async () => ({
      status: 200,
      headers: {},
      bodyText: JSON.stringify({
        plan_type: 'plus',
        rate_limit: {
          primary_window: {
            used_percent: 85,
            limit_window_seconds: 18000,
            reset_at: Math.floor((nowMs + 10_000) / 1000),
          },
        },
      }),
    }))

    const prober = new HostQuotaProber({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [localAcc, remoteAcc],
      resolveBinPath: () => '/usr/bin/codex',
      fetchCodexWham: whamSpy,
      now: () => nowMs,
      random: () => 0.5,
    })

    expect(await prober.refreshQuota(remoteAcc, { force: true })).toBeUndefined()
    expect(whamSpy).toHaveBeenCalledTimes(0)

    const snap = await prober.refreshQuota(localAcc, { force: true })
    expect(whamSpy).toHaveBeenCalledTimes(1)
    expect(snap?.windows[0]?.usedPercent).toBe(85)
    // 空闲账号下轮默认 30m
    expect(prober.getNextPollAtMs(localAcc.id)).toBe(nowMs + QUOTA_POLL_IDLE_BASE_MS)

    // 推进时钟越过 resetsAtMs -> 内存读取自动无感归零为 0%，不触发上游请求
    nowMs += 15_000
    const zeroed = prober.getQuotaSnapshot(localAcc.id)
    expect(zeroed?.windows[0]?.usedPercent).toBe(0)
    expect(whamSpy).toHaveBeenCalledTimes(1)
  })

  it('codex wham/usage 401 时走 Refresher 刷新重试一次；wham 异常时兜底 app-server', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-quota-401-'))
    tempDirs.push(root)
    const nowMs = BASE_NOW_MS
    const acc = makeAccount('acc_codex4011', 'codex', 'dev-host')
    const oldJwt = makeJwt({ exp: Math.floor((nowMs + 3600_000) / 1000), ver: 1 })
    const newJwt = makeJwt({ exp: Math.floor((nowMs + 7200_000) / 1000), ver: 2 })
    await seedCodexAuth(root, acc.id, oldJwt)

    const refreshSpy = vi.fn(async () => {
      await seedCodexAuth(root, acc.id, newJwt)
      return { ok: true as const, expiresAtMs: nowMs + 7200_000 }
    })

    let call = 0
    const whamSpy = vi.fn(async (input: { accessToken: string }) => {
      call += 1
      if (call === 1) {
        expect(input.accessToken).toBe(oldJwt)
        return { status: 401, headers: {}, bodyText: 'unauthorized' }
      }
      expect(input.accessToken).toBe(newJwt)
      return {
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          rate_limit: { primary_window: { used_percent: 25, limit_window_seconds: 18000 } },
        }),
      }
    })

    const prober = new HostQuotaProber({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [acc],
      resolveBinPath: () => '/usr/bin/codex',
      refresher: { triggerSingleFlightRefresh: refreshSpy, isCircuitBroken: () => false },
      getActiveSessionCount: () => 1,
      fetchCodexWham: whamSpy,
      now: () => nowMs,
      random: () => 0.5,
    })

    const snap = await prober.refreshQuota(acc)
    expect(refreshSpy).toHaveBeenCalledTimes(1)
    expect(whamSpy).toHaveBeenCalledTimes(2)
    expect(snap?.windows[0]?.usedPercent).toBe(25)
    // 有活跃会话时保持 10m 活跃档
    expect(prober.getNextPollAtMs(acc.id)).toBe(nowMs + QUOTA_POLL_ACTIVE_BASE_MS)

    // 兜底 app-server 测试
    const fallbackProber = new HostQuotaProber({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [acc],
      resolveBinPath: () => '/usr/bin/codex',
      fetchCodexWham: async () => ({ status: 404, headers: {}, bodyText: 'not found' }),
      fetchCodexAppServerRateLimits: async () => ({
        ok: true,
        timedOut: false,
        stderrTail: '',
        payload: {
          rateLimits: {
            planType: 'team',
            primary: { usedPercent: 33, windowDurationMins: 300 },
          },
        },
      }),
      now: () => nowMs,
      random: () => 0.5,
    })
    const fbSnap = await fallbackProber.refreshQuota(acc)
    expect(fbSnap?.state).toBe('ok')
    expect(fbSnap?.plan).toBe('team')
    expect(fbSnap?.windows[0]?.usedPercent).toBe(33)
  })

  it('429/5xx 解析 Retry-After 指数退避（10m->20m->40m->60m），401 永久失效暂停轮询，单飞+30s 防抖生效', async () => {
    const root = await mkdtemp(join(tmpdir(), 'starhive-quota-bo-'))
    tempDirs.push(root)
    let nowMs = BASE_NOW_MS
    const fp = '0123456789abcdef'
    const acc1 = makeAccount('acc_agy00001', 'agy', 'dev-host', { identityFingerprint: fp })
    const acc2 = makeAccount('acc_agy00002', 'agy', 'dev-host', { identityFingerprint: fp })
    const acc429 = makeAccount('acc_codex4291', 'codex', 'dev-host')
    const accPerm = makeAccount('acc_codex401p', 'codex', 'dev-host')
    await seedAgyToken(root, acc1.id)
    await seedAgyToken(root, acc2.id)
    await seedCodexAuth(root, acc429.id, makeJwt({ exp: Math.floor((nowMs + 3600_000) / 1000) }))
    await seedCodexAuth(root, accPerm.id, makeJwt({ exp: Math.floor((nowMs + 3600_000) / 1000) }))

    let agyRuns = 0
    const agySpy = vi.fn(async () => {
      agyRuns += 1
      await new Promise(r => setTimeout(r, 15))
      return {
        exitCode: 0,
        timedOut: false,
        stderrTail: '',
        stdout: JSON.stringify({
          groups: [{ name: 'Gemini', buckets: [{ modelId: 'gemini-pro', remainingFraction: 0.5 }] }],
        }),
      }
    })

    const prober = new HostQuotaProber({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [acc1, acc2, acc429, accPerm],
      resolveBinPath: () => '/usr/bin/fake',
      runAgyQuota: agySpy,
      fetchCodexWham: async () => ({
        status: 429,
        headers: { 'retry-after': '900' }, // 15m > 第1次 10m 阶梯
        bodyText: 'rate limited',
      }),
      now: () => nowMs,
      random: () => 0.5, // 抖动系数 1.0
    })

    // 同一 identityFingerprint 并发刷新 -> 单飞去重只执行 1 次并同步两账号快照
    const [r1, r2] = await Promise.all([
      prober.refreshQuota(acc1, { force: true }),
      prober.refreshQuota(acc2, { force: true }),
    ])
    expect(agyRuns).toBe(1)
    expect(r1?.windows[0]?.usedPercent).toBe(50)
    expect(r2?.windows[0]?.usedPercent).toBe(50)

    // 30s 内再次 force 刷新 -> 防抖命中缓存
    nowMs += 10_000
    await prober.refreshQuota(acc1, { force: true })
    expect(agyRuns).toBe(1)

    // 超过 30s 后允许再次 force 刷新
    nowMs += 25_000
    await prober.refreshQuota(acc1, { force: true })
    expect(agyRuns).toBe(2)

    // 429 指数退避 + Retry-After（第 1 次 max(10m, 15m)=15m；第 2 次 20m；第 3 次 40m；第 4 次 60m）
    await prober.refreshQuota(acc429)
    expect(prober.getNextPollAtMs(acc429.id)).toBe(nowMs + 900_000)
    await prober.refreshQuota(acc429)
    expect(prober.getNextPollAtMs(acc429.id)).toBe(nowMs + QUOTA_BACKOFF_STEPS_MS[1])
    await prober.refreshQuota(acc429)
    expect(prober.getNextPollAtMs(acc429.id)).toBe(nowMs + QUOTA_BACKOFF_STEPS_MS[2])
    await prober.refreshQuota(acc429)
    expect(prober.getNextPollAtMs(acc429.id)).toBe(nowMs + QUOTA_BACKOFF_STEPS_MS[3])

    // 401 永久失效暂停轮询
    const permProber = new HostQuotaProber({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [accPerm],
      resolveBinPath: () => '/usr/bin/codex',
      refresher: {
        triggerSingleFlightRefresh: async () => {
          throw new BrokerRequestError('HOST_AUTH_EXPIRED', 'refresh_token_expired')
        },
        isCircuitBroken: () => false,
      },
      fetchCodexWham: async () => ({ status: 401, headers: {}, bodyText: '401' }),
      now: () => nowMs,
      random: () => 0.5,
    })
    await permProber.refreshQuota(accPerm)
    expect(permProber.isAuthPaused(accPerm.id)).toBe(true)
    expect(await permProber.runScheduledTick()).toBe(0)
  })
})
