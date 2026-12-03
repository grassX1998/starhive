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
})
