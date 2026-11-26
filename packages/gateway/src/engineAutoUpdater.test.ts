import { describe, expect, it, vi } from 'vitest'

import type { AgentConfig, EngineName } from '@starhive/protocol'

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

describe('EngineAutoUpdater（统一系统引擎自动热更新）', () => {
  it('全部四个引擎统一走 updateSystemAllOnline，并遵循按插件覆盖开关', async () => {
    const config = makeConfig({
      engineAutoUpdate: {
        enabled: true,
        checkIntervalMin: 60,
        byEngine: {
          codex: { enabled: false },
        },
      },
    })

    const updateSystemAllOnline = vi.fn(async (engine: EngineName) => ({
      engine,
      dispatched: engine === 'opencode' ? [] : ['dev-1'],
      results:
        engine === 'opencode'
          ? [{ deviceId: 'dev-1', hostname: 'h1', status: 'skipped' as const, reason: '未安装 opencode' }]
          : [{ deviceId: 'dev-1', hostname: 'h1', status: 'accepted' as const }],
    }))

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      updateSystemAllOnline,
      clock: () => Date.parse('2026-11-26T01:00:00.000Z'),
      logger: silentLogger,
      autoStart: false,
    })

    const res = await updater.runNow()
    expect(updateSystemAllOnline).toHaveBeenCalledWith('claude')
    expect(updateSystemAllOnline).toHaveBeenCalledWith('opencode')
    expect(updateSystemAllOnline).toHaveBeenCalledWith('agy')
    expect(updateSystemAllOnline).not.toHaveBeenCalledWith('codex')

    const byId = Object.fromEntries(res.items.map(item => [item.engine, item]))
    expect(byId.claude?.status).toBe('updated')
    expect(byId.codex?.status).toBe('skipped')
    expect(byId.opencode?.status).toBe('up-to-date')
    expect(byId.agy?.status).toBe('updated')
    updater.close()
  })

  it('记录失败状态并支持管理员通过 runNow 手动重试单个引擎', async () => {
    const config = makeConfig({
      engineAutoUpdate: { enabled: true },
    })

    let shouldFail = true
    const updateSystemAllOnline = vi.fn(async (engine: EngineName) => {
      if (shouldFail) throw new Error('network timeout')
      return {
        engine,
        dispatched: ['dev-1'],
        results: [{ deviceId: 'dev-1', hostname: 'h1', status: 'accepted' as const }],
      }
    })

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      updateSystemAllOnline,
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
