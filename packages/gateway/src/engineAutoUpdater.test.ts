import { describe, expect, it, vi } from 'vitest'

import type { AgentConfig } from '@starhive/protocol'

import { EngineAutoUpdater } from './engineAutoUpdater.js'

function makeConfig(overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-26T00:00:00.000Z',
    model: {
      name: 'magpie',
      baseUrl: 'https://example.invalid',
      keySecret: { secretId: 'model.key' },
      defaultModels: {},
    },
    instructions: { text: '' },
    skills: [],
    mcp: [],
    agents: [],
    engines: {
      claude: { enabled: true },
      codex: { enabled: true },
      opencode: { enabled: true },
    },
    deviceOverrides: {},
    ...overrides,
  }
}

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

describe('EngineAutoUpdater', () => {
  it('auto hot-updates newer managed engines, skips older versions, and respects per-engine overrides', async () => {
    const config = makeConfig({
      engineAutoUpdate: {
        enabled: true,
        checkIntervalMin: 60,
        byEngine: {
          codex: { enabled: false },
        },
      },
    })

    const updateEngineVersions = vi.fn(async req => ({
      rev: 2,
      updatedAt: '2026-11-26T01:00:00.000Z',
      dispatched: [{ deviceId: 'dev-1', engine: 'claude' as const, version: req.targets.claude ?? '2.1.335' }],
    }))
    const updateSystemAllOnline = vi.fn(async () => ({
      engine: 'agy' as const,
      dispatched: ['dev-1'],
      results: [{ deviceId: 'dev-1', hostname: 'h1', status: 'accepted' as const }],
    }))

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      checkEngineUpdates: async () => ({
        checkedAt: '2026-11-26T01:00:00.000Z',
        engines: [
          {
            engine: 'claude',
            lockedVersion: '2.1.330',
            configuredVersion: '2.1.332',
            latestVersion: '2.1.335',
          },
          {
            engine: 'codex',
            lockedVersion: '0.162.1',
            configuredVersion: '0.162.1',
            latestVersion: '0.171.0',
          },
          {
            engine: 'opencode',
            lockedVersion: '2.2.1',
            configuredVersion: '2.4.0',
            latestVersion: '2.3.0', // older -> must not downgrade
          },
        ],
      }),
      updateEngineVersions,
      updateSystemAllOnline,
      clock: () => Date.parse('2026-11-26T01:00:00.000Z'),
      logger: silentLogger,
      autoStart: false,
    })

    const res = await updater.runNow()
    expect(updateEngineVersions).toHaveBeenCalledTimes(1)
    expect(updateEngineVersions).toHaveBeenCalledWith({
      targets: { claude: '2.1.335' },
      applyOnline: true,
    })
    expect(updateSystemAllOnline).toHaveBeenCalledWith('agy')

    const byId = Object.fromEntries(res.items.map(item => [item.engine, item]))
    expect(byId.claude?.status).toBe('updated')
    expect(byId.claude?.toVersion).toBe('2.1.335')
    expect(byId.codex?.status).toBe('skipped')
    expect(byId.opencode?.status).toBe('up-to-date')
    expect(byId.agy?.status).toBe('updated')
    updater.close()
  })

  it('records failed versions and allows manual retry via runNow', async () => {
    const config = makeConfig({
      engineAutoUpdate: { enabled: true },
    })

    let shouldFail = true
    const updateEngineVersions = vi.fn(async () => {
      if (shouldFail) throw new Error('npm checksum mismatch')
      return {
        rev: 2,
        updatedAt: '2026-11-26T01:05:00.000Z',
        dispatched: [],
      }
    })

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      checkEngineUpdates: async () => ({
        checkedAt: '2026-11-26T01:00:00.000Z',
        engines: [
          {
            engine: 'claude',
            lockedVersion: '2.1.330',
            configuredVersion: '2.1.330',
            latestVersion: '2.1.335',
          },
        ],
      }),
      updateEngineVersions,
      updateSystemAllOnline: async () => ({ engine: 'agy', dispatched: [], results: [] }),
      clock: () => Date.parse('2026-11-26T01:00:00.000Z'),
      logger: silentLogger,
      autoStart: false,
    })

    const first = await updater.runNow('claude')
    expect(first.items.find(i => i.engine === 'claude')?.status).toBe('failed')

    shouldFail = false
    const second = await updater.runNow('claude')
    expect(second.items.find(i => i.engine === 'claude')?.status).toBe('updated')
    updater.close()
  })
})
