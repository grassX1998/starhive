import { describe, expect, it, vi } from 'vitest'

import { ENGINE_LOCK, type AgentConfig, type EngineName } from '@starhive/protocol'

import { EngineAutoUpdater } from './engineAutoUpdater.js'

function makeConfig(overrides?: Partial<AgentConfig>): AgentConfig {
  return {
    rev: 1,
    updatedAt: '2026-11-27T00:00:00.000Z',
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

describe('EngineAutoUpdater（四引擎统一托管版本自动热更新）', () => {
  it('四引擎均检查最新版本，严格 SemVer 仅向上升级，并遵循按插件覆盖开关', async () => {
    const config = makeConfig({
      engineAutoUpdate: {
        enabled: true,
        checkIntervalMin: 60,
        byEngine: {
          codex: { enabled: false },
        },
      },
    })

    const checkEngineUpdates = vi.fn(async () => ({
      checkedAt: '2026-11-27T01:00:00.000Z',
      engines: [
        {
          engine: 'claude' as const,
          lockedVersion: ENGINE_LOCK.claude['linux-x64'].version,
          configuredVersion: '2.1.332',
          latestVersion: '2.1.340',
        },
        {
          engine: 'codex' as const,
          lockedVersion: ENGINE_LOCK.codex['linux-x64'].version,
          configuredVersion: '0.172.0',
          latestVersion: '0.180.0',
        },
        {
          engine: 'opencode' as const,
          lockedVersion: ENGINE_LOCK.opencode['linux-x64'].version,
          configuredVersion: '2.4.2',
          // 低于当前版本：绝不自动降级
          latestVersion: '2.4.1',
        },
        {
          engine: 'agy' as const,
          lockedVersion: ENGINE_LOCK.agy['linux-x64'].version,
          configuredVersion: '1.5.18',
          latestVersion: '1.6.0',
        },
      ],
    }))

    const updateEngineVersions = vi.fn(async req => {
      const [engine, version] = Object.entries(req.targets)[0] as [EngineName, string]
      return {
        rev: 2,
        updatedAt: '2026-11-27T01:00:01.000Z',
        dispatched: [{ deviceId: 'dev-1', engine, version }],
      }
    })

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      checkEngineUpdates,
      updateEngineVersions,
      clock: () => Date.parse('2026-11-27T01:00:00.000Z'),
      logger: silentLogger,
      autoStart: false,
    })

    const res = await updater.runNow()
    expect(updateEngineVersions).toHaveBeenCalledWith({
      targets: { claude: '2.1.340' },
      applyOnline: true,
    })
    expect(updateEngineVersions).toHaveBeenCalledWith({
      targets: { agy: '1.6.0' },
      applyOnline: true,
    })
    expect(updateEngineVersions).not.toHaveBeenCalledWith(
      expect.objectContaining({ targets: { codex: expect.anything() } }),
    )
    expect(updateEngineVersions).not.toHaveBeenCalledWith(
      expect.objectContaining({ targets: { opencode: expect.anything() } }),
    )

    const byId = Object.fromEntries(res.items.map(item => [item.engine, item]))
    expect(byId.claude?.status).toBe('updated')
    expect(byId.codex?.status).toBe('skipped')
    expect(byId.opencode?.status).toBe('up-to-date')
    expect(byId.agy?.status).toBe('updated')
    updater.close()
  })

  it('记录失败版本并支持管理员通过 runNow 手动重试单个引擎', async () => {
    const config = makeConfig({
      engineAutoUpdate: { enabled: true },
    })

    let shouldFail = true
    const checkEngineUpdates = vi.fn(async () => ({
      checkedAt: '2026-11-27T01:00:00.000Z',
      engines: [
        {
          engine: 'agy' as const,
          lockedVersion: '1.5.18',
          configuredVersion: '1.5.18',
          latestVersion: '1.6.0',
        },
      ],
    }))
    const updateEngineVersions = vi.fn(async req => {
      if (shouldFail) throw new Error('network timeout')
      const [engine, version] = Object.entries(req.targets)[0] as [EngineName, string]
      return {
        rev: 2,
        updatedAt: '2026-11-27T01:00:01.000Z',
        dispatched: [{ deviceId: 'dev-1', engine, version }],
      }
    })

    const updater = new EngineAutoUpdater({
      getConfig: () => config,
      checkEngineUpdates,
      updateEngineVersions,
      clock: () => Date.parse('2026-11-27T01:00:00.000Z'),
      logger: silentLogger,
      autoStart: false,
    })

    const first = await updater.runNow('agy')
    expect(first.items.find(i => i.engine === 'agy')?.status).toBe('failed')

    shouldFail = false
    const second = await updater.runNow('agy')
    expect(second.items.find(i => i.engine === 'agy')?.status).toBe('updated')
    updater.close()
  })
})
