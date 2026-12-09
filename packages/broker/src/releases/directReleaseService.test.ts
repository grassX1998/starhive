import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { WorkspaceRuntime } from '../workspace/runtime.js'
import { BrokerDirectReleaseService } from './directReleaseService.js'

describe('BrokerDirectReleaseService NS2 authoritative clearing', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.()
  })

  it('does not backfill cleared proxyUrl or token from stale localSource when NS2 config is authoritative', async () => {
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
    expect(svc1.getState().source.proxyUrl).toBe('http://user:pass@127.0.0.1:8888')
    expect(svc1.getState().source.hasToken).toBe(true)
    expect(svc1.getDirectToken()).toBe('ghp_initial_secret_token_123456')

    // Simulate another node holding stale localSource while NS2 clears proxyUrl & token
    const svc2 = new BrokerDirectReleaseService({ root, workspace: ws })
    expect(svc2.getDirectToken()).toBe('ghp_initial_secret_token_123456')

    await svc1.updateSource({ proxyUrl: '', token: '' })

    // svc2 still had old proxyUrl/token in its in-memory this.localSource,
    // but NS2 is authoritative so cleared fields must stay cleared.
    expect(svc2.getState().source.proxyUrl).toBeUndefined()
    expect(svc2.getState().source.hasToken).toBe(false)
    expect(svc2.getDirectToken()).toBeUndefined()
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
