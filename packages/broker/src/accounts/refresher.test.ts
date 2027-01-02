import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { SubscriptionAccountConfig } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import { silentLogger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  AGY_MIN_VALID_MS,
  AGY_PRE_RENEW_MS,
  CODEX_PRE_RENEW_MS,
  HostAccountRefresher,
} from './refresher.js'
import {
  accountAgyDir,
  accountAgyTokenPath,
  accountCodexAuthPath,
  prepareManagedAccountDirs,
} from './store.js'
import { AGY_FORCE_EXPIRE_ISO, sha256Hex } from './tokenCodec.js'

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${header}.${body}.sig`
}

function makeAccount(
  id: string,
  engine: 'agy' | 'codex',
  overrides: Partial<SubscriptionAccountConfig> = {},
): SubscriptionAccountConfig {
  return {
    id,
    engine,
    label: `${engine}-${id}`,
    hostDeviceId: 'dev-host',
    storageKind: 'managed',
    sharedTo: 'all',
    enabled: true,
    createdAt: '2027-01-02T00:00:00.000Z',
    ...overrides,
  }
}

describe('HostAccountRefresher (AC-5)', () => {
  const dirs: string[] = []

  afterEach(async () => {
    for (const dir of dirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  async function makeTempRoot(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'starhive-refresher-'))
    dirs.push(dir)
    return dir
  }

  it('agy 副本过期刷新：单飞去重 + 仅副本改 expiry=1970 + 原子 merge 保留扩展字段 + 清理 .renewing', async () => {
    const root = await makeTempRoot()
    let nowMs = Date.parse('2027-01-02T10:00:00.000Z')
    const account = makeAccount('acc_agy00001', 'agy')
    await prepareManagedAccountDirs(root, account.id, 'agy')

    const tokenPath = accountAgyTokenPath(root, account.id)
    const soonExpiryIso = new Date(nowMs + 10 * 60 * 1000).toISOString() // < 42m
    const freshExpiryIso = new Date(nowMs + 3 * 60 * 60 * 1000).toISOString()
    await writeFile(
      tokenPath,
      JSON.stringify({
        id_token_email: 'host@example.com',
        project_id: 'proj-keep-1',
        user_tier: 'pro',
        token: {
          access_token: 'ya29.old-token-value',
          refresh_token: '1//host-only-secret-refresh',
          expiry: soonExpiryIso,
        },
      }),
      { mode: 0o600 },
    )

    const observedCopyExpiries: string[] = []
    let runCount = 0
    const refresher = new HostAccountRefresher({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [account],
      resolveBinPath: () => '/usr/bin/agy',
      now: () => nowMs,
      logger: silentLogger,
      runAgyRefresh: async input => {
        runCount += 1
        const copyPath = join(
          input.renewingGeminiDir,
          'antigravity-cli',
          'antigravity-oauth-token',
        )
        const copyObj = JSON.parse(await readFile(copyPath, 'utf8')) as {
          token: { expiry: string; refresh_token: string }
        }
        observedCopyExpiries.push(copyObj.token.expiry)
        expect(copyObj.token.refresh_token).toBe('1//host-only-secret-refresh')
        await new Promise(resolve => setTimeout(resolve, 40))
        await writeFile(
          copyPath,
          JSON.stringify({
            id_token_email: 'host@example.com',
            token: {
              access_token: 'ya29.fresh-token-value',
              expiry: freshExpiryIso,
            },
          }),
          { mode: 0o600 },
        )
        return { exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', logTail: '' }
      },
    })

    // 并发 5 路借用：验证单飞去重仅触发 1 次刷新
    const results = await Promise.all(
      Array.from({ length: 5 }, () => refresher.lendAccount(account)),
    )
    expect(runCount).toBe(1)
    expect(observedCopyExpiries).toEqual([AGY_FORCE_EXPIRE_ISO])

    for (const res of results) {
      expect(res.engine).toBe('agy')
      if (res.engine === 'agy') {
        expect(res.expiresAtMs).toBe(Date.parse(freshExpiryIso))
        expect(res.tokenPayloadJson).not.toContain('refresh_token')
        expect(res.tokenPayloadJson).not.toContain('1//host-only-secret-refresh')
        expect(res.tokenPayloadJson).toContain('ya29.fresh-token-value')
      }
    }

    // 正式文件合并保留 project_id / user_tier 与 refresh_token，且 0600，.renewing 已彻底清理
    const formalAfter = JSON.parse(await readFile(tokenPath, 'utf8')) as {
      project_id: string
      user_tier: string
      token: { access_token: string; refresh_token: string; expiry: string }
    }
    expect(formalAfter.project_id).toBe('proj-keep-1')
    expect(formalAfter.user_tier).toBe('pro')
    expect(formalAfter.token.access_token).toBe('ya29.fresh-token-value')
    expect(formalAfter.token.refresh_token).toBe('1//host-only-secret-refresh')
    if (process.platform !== 'win32') {
      expect((await stat(tokenPath)).mode & 0o777).toBe(0o600)
    }
    await expect(stat(join(accountAgyDir(root, account.id), '.renewing'))).rejects.toThrow()

    // 有效期内再次借用不触发刷新
    nowMs += 60_000
    const cachedRes = await refresher.lendAccount(account)
    expect(runCount).toBe(1)
    expect(cachedRes.waitedMs).toBe(0)
  })

  it('agy 日志命中 saved token invalid / invalid_grant 后永久熔断，重登更新凭据后自动复位', async () => {
    const root = await makeTempRoot()
    const nowMs = Date.parse('2027-01-02T10:00:00.000Z')
    const account = makeAccount('acc_agy00002', 'agy')
    await prepareManagedAccountDirs(root, account.id, 'agy')

    const tokenPath = accountAgyTokenPath(root, account.id)
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.stale',
          refresh_token: '1//revoked-refresh',
          expiry: new Date(nowMs + 5 * 60 * 1000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )

    let runCount = 0
    const refresher = new HostAccountRefresher({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [account],
      resolveBinPath: () => '/usr/bin/agy',
      now: () => nowMs,
      runAgyRefresh: async input => {
        runCount += 1
        const logDir = join(input.renewingGeminiDir, 'antigravity-cli', 'log')
        await mkdir(logDir, { recursive: true })
        await writeFile(
          join(logDir, 'agy.log'),
          'ERROR saved token invalid: oauth2: "invalid_grant"\n',
        )
        return {
          exitCode: 1,
          timedOut: false,
          stdoutTail: '',
          stderrTail: '',
          logTail: 'ERROR saved token invalid: oauth2: "invalid_grant"',
        }
      },
    })

    await expect(refresher.lendAccount(account)).rejects.toMatchObject({
      code: 'HOST_AUTH_EXPIRED',
    })
    expect(runCount).toBe(1)
    expect(refresher.isCircuitBroken(account.id)).toBe(true)

    // 再次借用直接短路，绝不重复调起 agy 刷新
    await expect(refresher.lendAccount(account)).rejects.toMatchObject({
      code: 'HOST_AUTH_EXPIRED',
    })
    expect(runCount).toBe(1)

    const status = await refresher.getHostAccountStatus(account)
    expect(status.authState).toBe('expired')

    // 宿主机重登写入新凭据后，熔断自动解除
    await writeFile(
      tokenPath,
      JSON.stringify({
        token: {
          access_token: 'ya29.relogged-fresh',
          refresh_token: '1//new-refresh',
          expiry: new Date(nowMs + AGY_MIN_VALID_MS + 3_600_000).toISOString(),
        },
      }),
      { mode: 0o600 },
    )
    const afterRelogin = await refresher.lendAccount(account)
    expect(afterRelogin.engine).toBe('agy')
    expect(refresher.isCircuitBroken(account.id)).toBe(false)
  })

  it('codex 受锁刷新支持 rejectedTokenHash 强制刷新，命中 401/refresh_token_expired 永久熔断', async () => {
    const root = await makeTempRoot()
    const nowMs = Date.parse('2027-01-02T10:00:00.000Z')
    const account = makeAccount('acc_cdx00001', 'codex')
    await prepareManagedAccountDirs(root, account.id, 'codex')

    const authPath = accountCodexAuthPath(root, account.id)
    const oldAccess = makeJwt({ exp: Math.floor((nowMs + 4 * 3600_000) / 1000) })
    const newAccess = makeJwt({ exp: Math.floor((nowMs + 24 * 3600_000) / 1000) })
    const idToken = makeJwt({ email: 'codex@example.com', sub: 'user_sub_1' })

    await writeFile(
      authPath,
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: oldAccess,
          refresh_token: 'rt_codex_host_secret',
          id_token: idToken,
          account_id: 'acct_123',
        },
      }),
      { mode: 0o600 },
    )

    let mode: 'refresh' | 'expired' = 'refresh'
    let calls = 0
    const refresher = new HostAccountRefresher({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [account],
      resolveBinPath: () => '/usr/bin/codex',
      now: () => nowMs,
      runCodexRefresh: async input => {
        calls += 1
        if (mode === 'expired') {
          return {
            ok: false,
            timedOut: false,
            errorMessage: '401 Unauthorized: refresh_token_expired',
            stderrTail: '',
          }
        }
        await writeFile(
          join(input.codexHomeDir, 'auth.json'),
          JSON.stringify({
            auth_mode: 'chatgpt',
            tokens: {
              access_token: newAccess,
              refresh_token: 'rt_codex_rotated',
              id_token: idToken,
              account_id: 'acct_123',
            },
          }),
          { mode: 0o600 },
        )
        return { ok: true, timedOut: false, stderrTail: '' }
      },
    })

    // 传入 rejectedTokenHash 即使旧 token 仍有 4h 也会强制刷新，且不泄露 refresh_token
    const res = await refresher.lendAccount(account, {
      rejectedTokenHash: sha256Hex(oldAccess),
    })
    expect(calls).toBe(1)
    expect(res.engine).toBe('codex')
    if (res.engine === 'codex') {
      expect(res.tokens.access_token).toBe(newAccess)
      expect('refresh_token' in res.tokens).toBe(false)
    }

    // 触发 401 refresh_token_expired 后永久熔断
    mode = 'expired'
    await expect(
      refresher.lendAccount(account, { rejectedTokenHash: sha256Hex(newAccess) }),
    ).rejects.toBeInstanceOf(BrokerRequestError)
    expect(calls).toBe(2)
    expect(refresher.isCircuitBroken(account.id)).toBe(true)

    await expect(refresher.lendAccount(account)).rejects.toMatchObject({
      code: 'HOST_AUTH_EXPIRED',
    })
    expect(calls).toBe(2)
  })

  it('活跃预续期仅针对近 4h 被借用账号，最大并发 2，失败退避 5m±1m，无活跃共享零唤醒', async () => {
    const root = await makeTempRoot()
    let nowMs = Date.parse('2027-01-02T10:00:00.000Z')
    const agy1 = makeAccount('acc_preagy01', 'agy')
    const agy2 = makeAccount('acc_preagy02', 'agy')
    const cdx1 = makeAccount('acc_precdx01', 'codex')
    const idleAgy = makeAccount('acc_preidle1', 'agy')

    for (const acc of [agy1, agy2, idleAgy]) {
      await prepareManagedAccountDirs(root, acc.id, 'agy')
      await writeFile(
        accountAgyTokenPath(root, acc.id),
        JSON.stringify({
          token: {
            access_token: `ya29.old-${acc.id}`,
            refresh_token: `1//rt-${acc.id}`,
            expiry: new Date(nowMs + AGY_PRE_RENEW_MS - 60_000).toISOString(),
          },
        }),
        { mode: 0o600 },
      )
    }
    await prepareManagedAccountDirs(root, cdx1.id, 'codex')
    await writeFile(
      accountCodexAuthPath(root, cdx1.id),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          access_token: makeJwt({ exp: Math.floor((nowMs + CODEX_PRE_RENEW_MS - 60_000) / 1000) }),
          refresh_token: 'rt_cdx1',
        },
      }),
      { mode: 0o600 },
    )

    let activeConcurrency = 0
    let maxObservedConcurrency = 0
    let agy2ShouldFail = true
    const refreshedIds: string[] = []

    const refresher = new HostAccountRefresher({
      root,
      selfDeviceId: 'dev-host',
      getAccounts: () => [agy1, agy2, cdx1, idleAgy],
      resolveBinPath: engine => `/usr/bin/${engine}`,
      now: () => nowMs,
      random: () => 0.5, // 精确 5min 退避
      runAgyRefresh: async input => {
        activeConcurrency += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeConcurrency)
        try {
          await new Promise(resolve => setTimeout(resolve, 30))
          const isAgy2 = input.renewingGeminiDir.includes(agy2.id)
          if (isAgy2 && agy2ShouldFail) {
            return { exitCode: 1, timedOut: false, stdoutTail: '', stderrTail: '503 temp', logTail: '' }
          }
          const copyPath = join(
            input.renewingGeminiDir,
            'antigravity-cli',
            'antigravity-oauth-token',
          )
          await writeFile(
            copyPath,
            JSON.stringify({
              token: {
                access_token: 'ya29.renewed',
                expiry: new Date(nowMs + 4 * 3600_000).toISOString(),
              },
            }),
            { mode: 0o600 },
          )
          refreshedIds.push(isAgy2 ? agy2.id : agy1.id)
          return { exitCode: 0, timedOut: false, stdoutTail: '', stderrTail: '', logTail: '' }
        } finally {
          activeConcurrency -= 1
        }
      },
      runCodexRefresh: async input => {
        activeConcurrency += 1
        maxObservedConcurrency = Math.max(maxObservedConcurrency, activeConcurrency)
        try {
          await new Promise(resolve => setTimeout(resolve, 30))
          await writeFile(
            join(input.codexHomeDir, 'auth.json'),
            JSON.stringify({
              auth_mode: 'chatgpt',
              tokens: {
                access_token: makeJwt({ exp: Math.floor((nowMs + 48 * 3600_000) / 1000) }),
                refresh_token: 'rt_cdx1_new',
              },
            }),
            { mode: 0o600 },
          )
          refreshedIds.push(cdx1.id)
          return { ok: true, timedOut: false, stderrTail: '' }
        } finally {
          activeConcurrency -= 1
        }
      },
    })

    // 无活跃借用记录：零唤醒
    expect(await refresher.runPreRenewTick()).toBe(0)
    expect(refreshedIds).toEqual([])

    // 标记 agy1 / agy2 / cdx1 为近 4h 活跃（idleAgy 未被借用）
    refresher.markRecentlyLent(agy1.id, nowMs)
    refresher.markRecentlyLent(agy2.id, nowMs)
    refresher.markRecentlyLent(cdx1.id, nowMs)

    const count1 = await refresher.runPreRenewTick()
    expect(count1).toBe(2) // agy1 + cdx1 成功，agy2 失败退避 5m
    expect(maxObservedConcurrency).toBeLessThanOrEqual(2)
    expect(refreshedIds).not.toContain(idleAgy.id)

    // 2min 后 agy2 仍在退避期，不重试
    agy2ShouldFail = false
    nowMs += 2 * 60 * 1000
    expect(await refresher.runPreRenewTick()).toBe(0)

    // 6min 后退避到期，agy2 成功预续期
    nowMs += 4 * 60 * 1000
    expect(await refresher.runPreRenewTick()).toBe(1)
    expect(refreshedIds).toContain(agy2.id)
  })
})
