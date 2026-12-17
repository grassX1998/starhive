import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Logger } from '../log.js'
import { createScmStore } from '../scm/store.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  BrokerDirectReleaseService,
  WORKSPACE_RELEASE_PROXY_SECRET,
  WORKSPACE_RELEASE_SOURCE_KEY,
} from './directReleaseService.js'
import { formatReleaseSyncHttpStatusError } from './errorDiagnosis.js'

describe('BrokerDirectReleaseService NS2 authoritative clearing', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('does not backfill cleared proxyUrl or token from stale localSource and keeps proxy credentials encrypted in NS2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-ns2-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const { runtime: ws } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'test-passphrase-1234',
    })

    // First write proxyUrl + token (persists to both localSource and NS2)
    const svc1 = new BrokerDirectReleaseService({ root, workspace: ws })
    await svc1.updateSource({
      proxyUrl: 'http://user:pass@127.0.0.1:8888',
      token: 'ghp_initial_secret_token_123456',
    })
    // Public state & NS2 plaintext must redact proxy password while keeping full proxyUrl in encrypted NS2 secret
    expect(svc1.getState().source.proxyUrl).toBe('http://user:***@127.0.0.1:8888')
    expect(svc1.getState().source.hasToken).toBe(true)
    expect(svc1.getDirectToken()).toBe('ghp_initial_secret_token_123456')
    const publicNs2 = ws.getConfig<{ proxyUrl?: string }>(WORKSPACE_RELEASE_SOURCE_KEY)
    expect(publicNs2?.proxyUrl).toBe('http://user:***@127.0.0.1:8888')
    expect(ws.store.readSecret(WORKSPACE_RELEASE_PROXY_SECRET)).toBe('http://user:pass@127.0.0.1:8888')

    // Re-saving other fields with echoed redacted proxyUrl preserves real credentials
    await svc1.updateSource({
      pollIntervalMs: 120_000,
      proxyUrl: 'http://user:***@127.0.0.1:8888',
    })
    expect(ws.store.readSecret(WORKSPACE_RELEASE_PROXY_SECRET)).toBe('http://user:pass@127.0.0.1:8888')

    // Simulate another node holding stale localSource while NS2 clears proxyUrl & token
    const svc2 = new BrokerDirectReleaseService({ root, workspace: ws })
    expect(svc2.getDirectToken()).toBe('ghp_initial_secret_token_123456')

    await svc1.updateSource({ proxyUrl: '', token: '' })

    // svc2 still had old proxyUrl/token in its in-memory this.localSource,
    // but NS2 is authoritative so cleared fields must stay cleared.
    expect(svc2.getState().source.proxyUrl).toBeUndefined()
    expect(svc2.getState().source.hasToken).toBe(false)
    expect(svc2.getDirectToken()).toBeUndefined()
    expect(ws.store.readSecret(WORKSPACE_RELEASE_PROXY_SECRET)).toBeUndefined()
  })

  it('records Chinese diagnostic error with route hint and secret redaction on sync timeout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-diag-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const svc = new BrokerDirectReleaseService({
      root,
      fetchImpl: async () => {
        const err = new Error('The operation timed out after 25000ms')
        err.name = 'TimeoutError'
        throw err
      },
    })
    await svc.updateSource({
      token: 'ghp_super_secret_token_999',
      proxyUrl: 'socks5://alice:MyProxyPass88@127.0.0.1:7891',
    })

    const res = await svc.sync({ force: true })
    expect(res.importedCount).toBe(0)
    expect(res.state.syncing).toBe(false)
    expect(res.state.lastError).toContain('请求 GitHub 发布源超时')
    expect(res.state.lastError).toContain('发布源代理 socks5://127.0.0.1:7891')
    expect(res.state.lastError).not.toContain('ghp_super_secret_token_999')
    expect(res.state.lastError).not.toContain('MyProxyPass88')
  })

  it('deduplicates concurrent sync() calls via single-flight syncPromise', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-sf-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    let fetchCount = 0
    let releaseFetch!: () => void
    const fetchGate = new Promise<void>(resolve => {
      releaseFetch = resolve
    })

    const svc = new BrokerDirectReleaseService({
      root,
      fetchImpl: async () => {
        fetchCount += 1
        await fetchGate
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"v1"' },
        })
      },
    })

    const p1 = svc.sync()
    const p2 = svc.sync()
    const p3 = svc.sync()
    expect(p1).toBe(p2)
    expect(p2).toBe(p3)
    expect(svc.getState().syncing).toBe(true)

    releaseFetch()
    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect(fetchCount).toBe(1)
    expect(r1).toBe(r2)
    expect(r2).toBe(r3)
    expect(svc.getState().syncing).toBe(false)

    // 完成后再次 sync 应发起新一轮请求
    await svc.sync()
    expect(fetchCount).toBe(2)
  })
})

describe('BrokerDirectReleaseService SCM token fallback and 403/401 diagnostics', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  function createSpyLogger(): {
    logger: Logger
    warns: Array<{ message: string; args: unknown[] }>
  } {
    const warns: Array<{ message: string; args: unknown[] }> = []
    return {
      warns,
      logger: {
        debug: vi.fn(),
        info: vi.fn(),
        warn: (message: string, ...args: unknown[]) => {
          warns.push({ message, args })
        },
        error: vi.fn(),
      },
    }
  }

  function readAuthHeader(init?: RequestInit): string | undefined {
    const headers = init?.headers
    if (headers === undefined) return undefined
    if (headers instanceof Headers) return headers.get('authorization') ?? undefined
    if (Array.isArray(headers)) {
      const hit = headers.find(([k]) => k?.toLowerCase() === 'authorization')
      return hit?.[1]
    }
    const record = headers as Record<string, string>
    const key = Object.keys(record).find(k => k.toLowerCase() === 'authorization')
    return key !== undefined ? record[key] : undefined
  }

  it('falls back to matching SCM GitHub token by apiBaseUrl, prioritizes explicit release token, and sends anonymous request when none exist', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-scm-fallback-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const seenAuth: Array<string | undefined> = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      seenAuth.push(readAuthHeader(init))
      return new Response(JSON.stringify([]), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }

    const svc = new BrokerDirectReleaseService({ root, fetchImpl })

    // 1. 无任何 Token 时走匿名请求
    await svc.sync({ force: true })
    expect(seenAuth.at(-1)).toBeUndefined()
    expect(svc.getDirectToken()).toBeUndefined()
    expect(svc.getState().source.hasToken).toBe(false)

    // 2. 绑定不同 provider（gitlab）与不同 apiBaseUrl 的账号时不应误用
    const scmStore = createScmStore(root, () => new Date('2026-12-09T08:00:00.000Z'))
    await scmStore.putAccount({
      provider: 'gitlab',
      name: 'gl-main',
      host: 'gitlab.com',
      apiBaseUrl: 'https://api.github.com',
      token: 'glpat_should_not_use',
    })
    await scmStore.putAccount({
      provider: 'github',
      name: 'ghe-corp',
      host: 'github.corp.example',
      apiBaseUrl: 'https://github.corp.example/api/v3/',
      token: 'ghp_ghe_enterprise_token_777',
    })
    await svc.sync({ force: true })
    expect(seenAuth.at(-1)).toBeUndefined()

    // 3. 绑定同源 https://api.github.com 的 SCM GitHub 账号后自动回退复用，且不污染 hasToken / release-source.json
    await scmStore.putAccount({
      provider: 'github',
      name: 'gh-public',
      host: 'github.com',
      apiBaseUrl: 'https://API.GITHUB.COM/',
      token: 'ghp_scm_fallback_token_123',
    })
    await svc.sync({ force: true })
    expect(seenAuth.at(-1)).toBe('Bearer ghp_scm_fallback_token_123')
    expect(svc.getDirectToken()).toBe('ghp_scm_fallback_token_123')
    expect(svc.getState().source.hasToken).toBe(false)

    // 修改其他发布源字段不会把回退的 SCM Token 写入 release-source.json
    await svc.updateSource({ pollIntervalMs: 180_000 })
    const savedRaw = readFileSync(join(root, 'state', 'release-source.json'), 'utf8')
    expect(savedRaw).not.toContain('ghp_scm_fallback_token_123')

    // 4. 切换到 GitHub Enterprise apiBaseUrl 时自动匹配对应 GHE SCM Token
    await svc.updateSource({ apiBaseUrl: 'https://github.corp.example/api/v3' })
    await svc.sync({ force: true })
    expect(seenAuth.at(-1)).toBe('Bearer ghp_ghe_enterprise_token_777')

    // 5. 显式配置 release.github_token 时始终优先使用显式令牌
    await svc.updateSource({
      apiBaseUrl: 'https://api.github.com',
      token: 'ghp_explicit_release_token_999',
    })
    await svc.sync({ force: true })
    expect(seenAuth.at(-1)).toBe('Bearer ghp_explicit_release_token_999')
    expect(svc.getDirectToken()).toBe('ghp_explicit_release_token_999')
    expect(svc.getState().source.hasToken).toBe(true)
  })

  it('logs structured warn and reports anonymous rate-limit diagnostics with reset time and token hint on HTTP 403', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-403-anon-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const fixedNow = new Date('2026-12-09T08:00:00.000Z')
    const resetEpochSec = Math.floor(fixedNow.getTime() / 1000) + 25 * 60
    const { logger, warns } = createSpyLogger()

    const svc = new BrokerDirectReleaseService({
      root,
      logger,
      now: () => fixedNow,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            message: 'API rate limit exceeded for 203.0.113.10.',
          }),
          {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-limit': '60',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(resetEpochSec),
            },
          },
        ),
    })

    const res = await svc.sync({ force: true })
    expect(res.state.lastError).toContain('匿名请求触发限流')
    expect(res.state.lastError).toContain('配额 0/60')
    expect(res.state.lastError).toContain('预计约 25 分钟后重置')
    expect(res.state.lastError).toContain('GitHub Token')
    expect(warns).toHaveLength(1)
    expect(warns[0]?.message).toContain('HTTP 403')
    expect(warns[0]?.args[0]).toMatchObject({
      status: 403,
      authSource: 'none',
      rateLimit: { limit: 60, remaining: 0, resetEpochSec },
      apiMessage: 'API rate limit exceeded for 203.0.113.10.',
    })
  })

  it('distinguishes authenticated rate-limit and invalid/insufficient token without leaking plaintext secrets', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-403-auth-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))

    const fixedNow = new Date('2026-12-09T08:00:00.000Z')
    const resetEpochSec = Math.floor(fixedNow.getTime() / 1000) + 12 * 60
    const secretToken = 'ghp_secret_must_never_leak_4242'
    const scmStore = createScmStore(root, () => fixedNow)
    await scmStore.putAccount({
      provider: 'github',
      name: 'gh-main',
      host: 'github.com',
      apiBaseUrl: 'https://api.github.com',
      token: secretToken,
    })

    const { logger, warns } = createSpyLogger()
    let mode: 'rate_limit' | 'bad_token' | 'forbidden' = 'rate_limit'
    const svc = new BrokerDirectReleaseService({
      root,
      logger,
      now: () => fixedNow,
      fetchImpl: async () => {
        if (mode === 'rate_limit') {
          return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers: {
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(resetEpochSec),
            },
          })
        }
        if (mode === 'bad_token') {
          return new Response(
            JSON.stringify({ message: `Bad credentials for ${secretToken}` }),
            { status: 401 },
          )
        }
        return new Response(
          JSON.stringify({ message: `Resource not accessible by integration (${secretToken})` }),
          {
            status: 403,
            headers: {
              'x-ratelimit-limit': '5000',
              'x-ratelimit-remaining': '4999',
            },
          },
        )
      },
    })

    // 1. 已鉴权限流（经 SCM 回退 Token）
    const r1 = await svc.sync({ force: true })
    expect(r1.state.lastError).toContain('已鉴权请求触发限流')
    expect(r1.state.lastError).toContain('配额 0/5000')
    expect(r1.state.lastError).toContain('预计约 12 分钟后重置')
    expect(r1.state.lastError).not.toContain(secretToken)
    expect(JSON.stringify(warns.at(-1))).not.toContain(secretToken)
    expect(warns.at(-1)?.args[0]).toMatchObject({ status: 403, authSource: 'scm' })

    // 2. HTTP 401 访问令牌无效（脱敏保护）
    mode = 'bad_token'
    const r2 = await svc.sync({ force: true })
    expect(r2.state.lastError).toContain('访问令牌无效或已过期')
    expect(r2.state.lastError).toContain('HTTP 401')
    expect(r2.state.lastError).not.toContain(secretToken)
    expect(JSON.stringify(warns.at(-1))).not.toContain(secretToken)

    // 3. HTTP 403 非限流（令牌权限不足 + 脱敏保护）
    mode = 'forbidden'
    const r3 = await svc.sync({ force: true })
    expect(r3.state.lastError).toContain('访问令牌无效或权限不足')
    expect(r3.state.lastError).toContain('HTTP 403')
    expect(r3.state.lastError).not.toContain(secretToken)
    expect(JSON.stringify(warns.at(-1))).not.toContain(secretToken)

    // 4. 直接调用 formatReleaseSyncHttpStatusError 兼容无 detail 的历史调用
    expect(formatReleaseSyncHttpStatusError(403)).toContain('HTTP 403')
  })

  it('persists fallbackProxyUrls with credential redaction on public state and preserves secrets on redacted patch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-rel-fallbacks-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const svc = new BrokerDirectReleaseService({ root })

    const updated = await svc.updateSource({
      proxyUrl: 'http://user:primary_secret@127.0.0.1:10808',
      fallbackProxyUrls: [
        'http://bob:fallback_secret@127.0.0.1:10809',
        'socks5://127.0.0.1:10810',
      ],
    })
    expect(updated.proxyUrl).toBe('http://user:***@127.0.0.1:10808')
    expect(updated.fallbackProxyUrls).toEqual([
      'http://bob:***@127.0.0.1:10809',
      'socks5://127.0.0.1:10810',
    ])
    expect(svc.getDirectFallbackProxyUrls()).toEqual([
      'http://bob:fallback_secret@127.0.0.1:10809',
      'socks5://127.0.0.1:10810',
    ])

    // 回传脱敏值不应覆盖底层真实凭据
    await svc.updateSource({
      fallbackProxyUrls: ['http://bob:***@127.0.0.1:10809', 'socks5://127.0.0.1:10810'],
    })
    expect(svc.getDirectFallbackProxyUrls()).toEqual([
      'http://bob:fallback_secret@127.0.0.1:10809',
      'socks5://127.0.0.1:10810',
    ])
  })
})
