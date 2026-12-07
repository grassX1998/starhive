import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  BrokerDirectReleaseService,
  WORKSPACE_RELEASE_PROXY_SECRET,
  WORKSPACE_RELEASE_SOURCE_KEY,
} from './directReleaseService.js'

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
})
