import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { PolicyService } from '../core/policy/index.js'
import { StoreService } from '../core/store/index.js'
import * as plugin from './index.js'
import { VaultService } from './service.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function fakeContext(services: Record<string, unknown>): {
  ctx: Context
  provided: Map<string, unknown>
  disposers: Array<() => unknown>
} {
  const provided = new Map<string, unknown>()
  const disposers: Array<() => unknown> = []
  const ctx = {
    get(key: string) {
      return services[key]
    },
    provide(key: string, value: unknown) {
      provided.set(key, value)
    },
    effect(factory: () => () => unknown) {
      disposers.push(factory())
    },
  } as unknown as Context
  return { ctx, provided, disposers }
}

function fakeTasks(): {
  sweepStalled(): string[]
  onTaskTerminal(): () => void
} {
  return {
    sweepStalled: () => [],
    onTaskTerminal: () => () => undefined,
  }
}

describe('@starhive/control vaultsvc plugin surface', () => {
  it('exposes the loader contract and default config', () => {
    expect(plugin.name).toBe('starhive-vaultsvc')
    expect(plugin.inject).toEqual([
      'starhive.store',
      'starhive.policy',
      'starhive.tasks',
    ])
    expect(plugin.provide).toBe('starhive.vault')
    expect(plugin.Config({})).toMatchObject({
      readProbeIntervalMs: 5_000,
      lockPolicy: 'wait',
    })
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('mounts the local provider and locks it when the plugin unloads', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'starhive-vaultsvc-plugin-'))
    const store = new StoreService({ home })
    const policy = new PolicyService({ store })
    cleanups.push(() => {
      store.close()
      rmSync(home, { recursive: true, force: true })
    })
    const { ctx, provided, disposers } = fakeContext({
      'starhive.store': store,
      'starhive.policy': policy,
      'starhive.tasks': fakeTasks(),
    })

    plugin.apply(ctx, { storePath: path.join(home, 'vault.enc'), readProbeIntervalMs: 0 })
    const service = provided.get('starhive.vault')
    expect(service).toBeInstanceOf(VaultService)
    const vault = service as VaultService
    expect(vault.status().unlocked).toBe(false)
    vault.unlock('pw')
    expect(vault.status().unlocked).toBe(true)
    expect(disposers).toHaveLength(1)

    await disposers[0]?.()
    expect(vault.provider.isUnlocked).toBe(false)
  })

  it('fails activation when a required service is missing', () => {
    const home = mkdtempSync(path.join(tmpdir(), 'starhive-vaultsvc-missing-'))
    const store = new StoreService({ home })
    cleanups.push(() => {
      store.close()
      rmSync(home, { recursive: true, force: true })
    })
    const policy = new PolicyService({ store })

    expect(() =>
      plugin.apply(
        fakeContext({ 'starhive.store': store, 'starhive.policy': policy }).ctx,
        { storePath: path.join(home, 'vault.enc'), readProbeIntervalMs: 0 },
      ),
    ).toThrow(/starhive\.tasks/)

    expect(() =>
      plugin.apply(
        fakeContext({ 'starhive.policy': policy, 'starhive.tasks': fakeTasks() }).ctx,
        { storePath: path.join(home, 'vault.enc'), readProbeIntervalMs: 0 },
      ),
    ).toThrow(/starhive\.store/)
  })
})
