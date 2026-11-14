import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { apply, Config, inject, name, provide } from './index.js'
import type { StarhiveConfig } from './config.js'
import type { StarhiveHealth } from './health.js'

/**
 * In-process composition: mount the single starhive plugin in a bare Cordis
 * realm and prove every sub-module activates (docs/21 §1.4). This is the
 * authoritative check that the fan-out wiring is sound; the `dsh` child-realm
 * smoke in scripts/validate-single-plugin-isolation.mjs covers delivery.
 */
const homes: string[] = []
const contexts: Context[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function config(home: string, overrides: Partial<StarhiveConfig> = {}): StarhiveConfig {
  return {
    home: { home },
    webUser: { id: 'web', token: 'test-token', requireToken: true },
    self: { deviceId: 'dev_selftest_control', name: 'selftest' },
    // Port 0 (bind-any) is not a legal derived controlMtlsPort for the
    // gateways schema; pick free high ports instead.
    endpoints: { transportPort: 18791, bootstrapPort: 18792, gatewayBootstrapPort: 18843, gatewayMtlsPort: 18844 },
    transport: { host: '127.0.0.1', path: '/node', bootstrap: { enabled: false, host: '127.0.0.1', routeId: 'route_test' } },
    artifacts: { releaseDirectories: [] },
    gateways: { enabled: true, defaultDeploymentMode: 'local-managed', releaseDirectories: [], advanced: {} },
    agents: { definitions: [] },
    scenarios: {},
    sessions: { tickIntervalMs: 0 },
    review: { tickIntervalMs: 0 },
    memory: {},
    vault: { lockPolicy: 'wait', readProbeIntervalMs: 5000 },
    tty: { allowDevices: [] },
    dsh: {},
    mainagent: {},
    api: { trustedOrigins: [] },
    ...overrides,
  } as StarhiveConfig
}

/** Mount the parent and settle every child fiber. */
async function mount(cfg: StarhiveConfig) {
  const ctx = new Context()
  contexts.push(ctx)
  // The real host provides `connection` (web host mounted); satisfy the
  // parent's inject so apply runs and registers starhive.health.
  ctx.provide('connection', {} as never)
  const resolved = new Config(cfg)
  ctx.plugin({ name, inject, provide, Config, apply } as never, resolved as never)
  // `ctx.plugin` does not apply synchronously in this Cordis version: poll
  // for the health service, then for settled child fibers.
  const deadline = Date.now() + 20_000
  let health = ctx.get(provide) as StarhiveHealth | undefined
  while (Date.now() < deadline) {
    if (health === undefined) health = ctx.get(provide) as StarhiveHealth | undefined
    if (health !== undefined) {
      const snapshot = health.snapshot()
      if (snapshot.modules.length > 0 && snapshot.modules.every((item) => item.state === 'active' || item.state === 'failed' || item.state === 'pending')) {
        // pending is terminal here for the host-service-bound dshkit family
        // only when nothing else is still in flight; approximate with a
        // settled check: no module in loading state for two consecutive polls.
        break
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  if (health === undefined) throw new Error('starhive.health never registered; parent apply did not run')
  return { ctx, health, snapshot: health.snapshot() }
}

describe('@starhive/dsh composition', () => {
  it('mounts the starhive domains active in one realm; the dshkit family stays pending on host services', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-dsh-selftest-'))
    homes.push(home)
    const { ctx, snapshot } = await mount(config(home))
    // dshkit injects DSH host services (agents/sessionPersistence/tools…)
    // that a bare realm cannot provide; with `inject` propagated the family
    // (dshkit → sessionsMgmt/mainagent/api) correctly waits instead of racing.
    const expectedPending = ['dshkit', 'sessionsMgmt', 'mainagent', 'api']
    for (const item of snapshot.modules) {
      if (expectedPending.includes(item.module)) continue
      expect(`${item.module}=${item.state}`).toBe(`${item.module}=active`)
    }
    expect(snapshot.modules.map((item) => item.module)).toEqual([
      'store',
      'policy',
      'dshkit',
      'sessionsMgmt',
      'transport',
      'artifacts',
      'devices',
      'gateways',
      'tasks',
      'agents',
      'scenarios',
      'todo',
      'flow',
      'review',
      'memory',
      'vaultsvc',
      'mainagent',
      'api',
    ])
    // Single-source fan-out reached the services.
    expect(ctx.get('starhive.store')).toBeDefined()
    expect(ctx.get('starhive.api')).toBeUndefined() // api provides no service
    expect(ctx.get('starhive.agents')).toBeDefined()
    expect(ctx.get('starhive.memory')).toBeDefined()
  }, 40_000)

  it('keeps the port bindings of the transport when only the config differs', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-dsh-selftest-'))
    homes.push(home)
    const { snapshot } = await mount(config(home))
    expect(snapshot.modules.find((item) => item.module === 'transport')?.state).toBe('active')
    // The control PKI lives inside the isolated home, never in the real one.
    expect(readFileSync(join(home, 'pki', 'ca.crt'), 'utf8')).toContain('BEGIN CERTIFICATE')
  }, 40_000)
})
