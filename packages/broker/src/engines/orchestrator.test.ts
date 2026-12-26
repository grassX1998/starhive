import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  ENGINE_LOCK,
  type AgentConfig,
  type DeviceSummary,
  type EngineVersionTarget,
} from '@starhive/protocol'
import type { MeshUiHub, PeerRouter } from '@starhive/web-server'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { silentLogger } from '../log.js'
import {
  createDelegatingZeroHubWebController,
  createZeroHubWebController,
} from '../mesh/zeroHubWebController.js'
import { WorkspaceRuntime } from '../workspace/runtime.js'
import { ZeroHubEngineAutoUpdater, compareEngineVersions } from './autoUpdater.js'
import { ZeroHubEngineOrchestrator } from './orchestrator.js'
import type { EngineRegistryService } from './registry.js'

function makeDevice(overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  return {
    deviceId: 'dev-ubuntu',
    hostname: 'VM-0-5-ubuntu',
    os: 'linux',
    arch: 'x64',
    version: '0.43.0',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
    engines: {
      claude: { status: 'missing' },
      codex: { status: 'missing' },
      opencode: { status: 'missing' },
      agy: { status: 'missing' },
    },
    ...overrides,
  }
}

function makeFakeRouter(
  devices: DeviceSummary[],
  opts?: {
    features?: Record<string, Set<string>>
    requestImpl?: PeerRouter['request']
  },
): PeerRouter {
  const byId = new Map(devices.map(d => [d.deviceId, d]))
  const hasFeat = (id: string, feat: string): boolean => {
    const custom = opts?.features?.[id]
    return custom !== undefined ? custom.has(feat) : true
  }
  return {
    selfDeviceId: devices[0]?.deviceId ?? 'dev-self',
    isOnline: id => byId.get(id)?.status === 'online',
    hasCap: () => true,
    hasFeature: (id, feat) => hasFeat(id, feat),
    hasEnginesV2: id => hasFeat(id, 'engines.v1') && hasFeat(id, 'engines.v2'),
    currentGen: () => 1,
    getSummary: id => byId.get(id),
    listSummaries: () => [...byId.values()],
    getLinkMode: id => (byId.get(id)?.status === 'online' ? 'direct' : 'offline'),
    request: opts?.requestImpl ?? (vi.fn(async () => ({}) as never) as PeerRouter['request']),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
  }
}

function makeCustomTarget(version: string): EngineVersionTarget {
  return {
    version,
    entries: {
      'linux-x64': { ...ENGINE_LOCK.agy['linux-x64'], version },
      'darwin-arm64': { ...ENGINE_LOCK.agy['darwin-arm64'], version },
      'darwin-x64': { ...ENGINE_LOCK.agy['darwin-x64'], version },
    },
  }
}

describe('ZeroHubEngineOrchestrator & ZeroHubWebController bridge', () => {
  const cleanups: Array<() => void> = []

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!()
  })

  function createWorkspace(role: 'root' | 'untrusted' = 'root') {
    const root = mkdtempSync(join(tmpdir(), 'starhive-engine-orch-'))
    cleanups.push(() => rmSync(root, { recursive: true, force: true }))
    const { runtime: rootWs } = WorkspaceRuntime.initRoot({
      root,
      label: 'root-node',
      webPassphrase: 'test-passphrase-1234',
      logger: silentLogger,
    })
    cleanups.push(() => rootWs.close())
    if (role === 'root') return rootWs

    const workerRoot = mkdtempSync(join(tmpdir(), 'starhive-engine-worker-'))
    cleanups.push(() => rmSync(workerRoot, { recursive: true, force: true }))
    const { runtime: workerWs } = WorkspaceRuntime.initRoot({
      root: workerRoot,
      label: 'worker-temp',
      webPassphrase: 'test-passphrase-1234',
      logger: silentLogger,
    })
    const workerIdentity = workerWs.identity
    workerWs.close()
    void rootWs.approveDevice({
      deviceId: workerIdentity.deviceId,
      signPubKey: workerIdentity.sign.pubKey,
      boxPubKey: workerIdentity.box.pubKey,
      role: 'untrusted',
      label: 'worker-node',
    })
    const joined = WorkspaceRuntime.importSnapshot({
      root: workerRoot,
      identity: workerIdentity,
      snapshot: rootWs.store.getSnapshot(),
      logger: silentLogger,
    })
    cleanups.push(() => joined.close())
    return joined
  }

  it('persists device policy in NS2, deduplicates concurrent ensure calls, and dispatches custom versions', async () => {
    const ws = createWorkspace('root')
    const agentConfig = new WorkspaceAgentConfigService({
      workspace: ws,
      agentConfigManager: null,
      logger: silentLogger,
    })

    let resolveRpc: (() => void) | undefined
    const requestMock = vi.fn(
      async (_deviceId: string, op: string) => {
        if (op === 'engines.ensure' && resolveRpc === undefined) {
          await new Promise<void>(resolve => {
            resolveRpc = resolve
          })
        }
        return {} as never
      },
    )
    const dev = makeDevice()
    const router = makeFakeRouter([dev], { requestImpl: requestMock as PeerRouter['request'] })
    const customVersion = '1.9.9'
    const registry: EngineRegistryService = {
      checkLatestVersions: vi.fn(async () => ({
        checkedAt: new Date().toISOString(),
        engines: [
          {
            engine: 'agy' as const,
            lockedVersion: ENGINE_LOCK.agy['linux-x64'].version,
            configuredVersion: ENGINE_LOCK.agy['linux-x64'].version,
            latestVersion: customVersion,
          },
        ],
      })),
      resolveEngineVersionTarget: vi.fn(async (_engine, version) => makeCustomTarget(version)),
    }

    const orch = new ZeroHubEngineOrchestrator({
      workspace: ws,
      router,
      agentConfig,
      registry,
      logger: silentLogger,
    })

    // 1. Default policy is auto; updating to manual persists to Workspace NS2
    expect(orch.getDeviceEngines('dev-ubuntu').policy).toBe('auto')
    await orch.setDevicePolicy('dev-ubuntu', 'manual')
    expect(orch.getDeviceEngines('dev-ubuntu').policy).toBe('manual')

    // 2. Concurrent ensure calls for same (device, engine, version) coalesce into 1 RPC
    const p1 = orch.ensure('dev-ubuntu', 'agy')
    const p2 = orch.ensure('dev-ubuntu', 'agy')
    resolveRpc!()
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1).toEqual({ engine: 'agy', version: ENGINE_LOCK.agy['linux-x64'].version })
    expect(r2).toEqual(r1)
    expect(requestMock).toHaveBeenCalledTimes(1)
    expect(requestMock).toHaveBeenCalledWith('dev-ubuntu', 'engines.ensure', {
      engine: 'agy',
      version: ENGINE_LOCK.agy['linux-x64'].version,
    })

    // 3. updateEngineVersions writes NS2, bumps rev, and sends lockEntry to online devices
    requestMock.mockClear()
    const putRes = await orch.updateEngineVersions({
      targets: { agy: customVersion },
      applyOnline: true,
    })
    expect(putRes.rev).toBe(1)
    expect(putRes.engineVersions?.agy?.version).toBe(customVersion)
    expect(putRes.dispatched).toEqual([
      { deviceId: 'dev-ubuntu', engine: 'agy', version: customVersion },
    ])
    expect(requestMock).toHaveBeenCalledWith('dev-ubuntu', 'engines.ensure', {
      engine: 'agy',
      version: customVersion,
      lockEntry: expect.objectContaining({ version: customVersion }),
    })

    // 4. Resetting target version with null removes custom override
    const resetRes = await orch.updateEngineVersions({
      targets: { agy: null },
      applyOnline: false,
    })
    expect(resetRes.rev).toBe(2)
    expect(resetRes.engineVersions).toBeUndefined()
    expect(resetRes.dispatched).toEqual([])
  })

  it('classifies devices cleanly in updateSystemAllOnline and blocks untrusted writes', async () => {
    const ws = createWorkspace('root')
    const agentConfig = new WorkspaceAgentConfigService({
      workspace: ws,
      agentConfigManager: null,
      logger: silentLogger,
    })
    const readyVer = ENGINE_LOCK.agy['linux-x64'].version
    const devices = [
      makeDevice({ deviceId: 'dev-ok', hostname: 'ok-node' }),
      makeDevice({ deviceId: 'dev-off', hostname: 'off-node', status: 'offline' }),
      makeDevice({ deviceId: 'dev-policy-off', hostname: 'policy-off-node' }),
      makeDevice({ deviceId: 'dev-win', hostname: 'win-node', os: 'win32', arch: 'x64' }),
      makeDevice({
        deviceId: 'dev-aligned',
        hostname: 'aligned-node',
        engines: {
          claude: { status: 'missing' },
          codex: { status: 'missing' },
          opencode: { status: 'missing' },
          agy: { status: 'ready', activeVersion: readyVer },
        },
      }),
      makeDevice({ deviceId: 'dev-fail', hostname: 'fail-node' }),
    ]
    const router = makeFakeRouter(devices, {
      requestImpl: (async (deviceId: string) => {
        if (deviceId === 'dev-fail') throw new Error('disk full')
        return {} as never
      }) as PeerRouter['request'],
    })

    const orch = new ZeroHubEngineOrchestrator({ workspace: ws, router, agentConfig })
    await orch.setDevicePolicy('dev-policy-off', 'off')

    const bulk = await orch.updateSystemAllOnline('agy')
    expect(bulk.dispatched).toEqual(['dev-ok', 'dev-win'])
    const byId = new Map(bulk.results.map(item => [item.deviceId, item]))
    expect(byId.get('dev-ok')?.status).toBe('accepted')
    expect(byId.get('dev-off')?.status).toBe('skipped')
    expect(byId.get('dev-policy-off')?.status).toBe('skipped')
    expect(byId.get('dev-win')?.status).toBe('accepted')
    expect(byId.get('dev-aligned')?.status).toBe('skipped')
    expect(byId.get('dev-fail')).toMatchObject({ status: 'failed', reason: 'disk full' })

    // claude 尚未配置 win32-x64 锁表时仍跳过 Windows 节点
    const claudeBulk = await orch.updateSystemAllOnline('claude')
    const claudeById = new Map(claudeBulk.results.map(item => [item.deviceId, item]))
    expect(claudeById.get('dev-win')?.status).toBe('skipped')

    // Active member workspace can write; revoked workspace cannot write
    const memberWs = createWorkspace('untrusted')
    const memberOrch = new ZeroHubEngineOrchestrator({ workspace: memberWs, router })
    await expect(memberOrch.ensure('dev-ok', 'agy')).resolves.toBeDefined()

    const revokedWs = { ...memberWs, canWrite: false, isTrusted: false } as unknown as WorkspaceRuntime
    const revokedOrch = new ZeroHubEngineOrchestrator({ workspace: revokedWs, router })
    await expect(revokedOrch.ensure('dev-ok', 'agy')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
    await expect(revokedOrch.setDevicePolicy('dev-ok', 'off')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    })
  })

  it('autoUpdater upgrades strictly upward, avoids downgrade, and bridges via ZeroHubWebController', async () => {
    expect(compareEngineVersions('1.6.0', '1.5.18')).toBe(1)
    expect(compareEngineVersions('1.5.18', '1.6.0')).toBe(-1)
    expect(compareEngineVersions('1.6.0', '1.6.0-rc.1')).toBe(1)

    const ws = createWorkspace('root')
    const agentConfig = new WorkspaceAgentConfigService({
      workspace: ws,
      agentConfigManager: null,
      logger: silentLogger,
    })
    const dev = makeDevice()
    const router = makeFakeRouter([dev])
    const uiHub = {
      agentConfigChanged: vi.fn(),
      deviceStatus: vi.fn(),
      updateStatus: vi.fn(),
    } as unknown as MeshUiHub

    const registry: EngineRegistryService = {
      checkLatestVersions: vi.fn(async current => ({
        checkedAt: new Date().toISOString(),
        engines: [
          {
            engine: 'agy' as const,
            lockedVersion: ENGINE_LOCK.agy['linux-x64'].version,
            configuredVersion: current?.agy?.version ?? ENGINE_LOCK.agy['linux-x64'].version,
            latestVersion: '9.9.9',
          },
          {
            engine: 'claude' as const,
            lockedVersion: ENGINE_LOCK.claude['linux-x64'].version,
            configuredVersion: ENGINE_LOCK.claude['linux-x64'].version,
            latestVersion: '0.0.1', // older -> must not downgrade
          },
          {
            engine: 'codex' as const,
            lockedVersion: ENGINE_LOCK.codex['linux-x64'].version,
            configuredVersion: ENGINE_LOCK.codex['linux-x64'].version,
            latestVersion: ENGINE_LOCK.codex['linux-x64'].version,
          },
          {
            engine: 'opencode' as const,
            lockedVersion: ENGINE_LOCK.opencode['linux-x64'].version,
            configuredVersion: ENGINE_LOCK.opencode['linux-x64'].version,
            latestVersion: ENGINE_LOCK.opencode['linux-x64'].version,
          },
        ],
      })),
      resolveEngineVersionTarget: vi.fn(async (_engine, version) => makeCustomTarget(version)),
    }

    const ctrl = createZeroHubWebController({
      workspace: ws,
      agentConfig,
      directReleases: null,
      router,
      uiHub,
      engineRegistry: registry,
    })

    // Delegating controller forwards all engine methods cleanly
    const delegating = createDelegatingZeroHubWebController(() => ctrl)
    expect(delegating.getDeviceEngines!('dev-ubuntu').policy).toBe('auto')
    expect((await delegating.ensureDeviceEngine!('dev-ubuntu', 'agy')).engine).toBe('agy')
    expect((await delegating.updateDeviceSystemEngine!('dev-ubuntu', 'agy')).accepted).toBe(true)

    const autoRes = await delegating.runEngineAutoUpdate!()
    const agyItem = autoRes.items.find(i => i.engine === 'agy')
    const claudeItem = autoRes.items.find(i => i.engine === 'claude')
    expect(agyItem).toMatchObject({ status: 'updated', toVersion: '9.9.9', dispatchedDevices: 1 })
    expect(claudeItem).toMatchObject({ status: 'up-to-date' })
    expect(delegating.getEngineAutoUpdateStatus!().items.find(i => i.engine === 'agy')?.status).toBe(
      'updated',
    )

    // Unpaired delegating controller raises CONFLICT
    const unpaired = createDelegatingZeroHubWebController(() => undefined)
    expect(() => unpaired.getDeviceEngines!('dev-ubuntu')).toThrow('workspace not paired')

    // Standalone autoUpdater close() clears resources safely
    const updater = new ZeroHubEngineAutoUpdater({
      getConfig: () => agentConfig.getConfig(),
      canWrite: () => true,
      checkEngineUpdates: () => ctrl.checkEngineUpdates!(),
      updateEngineVersions: req => ctrl.updateEngineVersions!(req),
      autoStart: false,
    })
    expect(updater.getStatus().running).toBe(false)
    updater.close()
  })

  it('autoUpdater compares prereleases, defaults to agy/omo/dsh, and backs off failed versions', async () => {
    expect(compareEngineVersions('0.3.0-rc.4', '0.2.2-alpha.2')).toBe(1)
    expect(compareEngineVersions('0.3.0-rc.5', '0.3.0-rc.4')).toBe(1)
    expect(compareEngineVersions('0.4.0-alpha.1', '0.3.0-rc.5')).toBe(1)
    expect(compareEngineVersions('0.3.0', '0.3.0-rc.5')).toBe(1)

    let now = Date.parse('2026-12-26T10:00:00.000Z')
    const cfg: AgentConfig = {
      rev: 1,
      updatedAt: new Date(now).toISOString(),
      model: {
        name: 'test',
        baseUrl: 'https://example.invalid/v1',
        keySecret: { secretId: 'provider.test' },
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
      engineAutoUpdate: { enabled: true },
    }

    let failDsh = true
    const attempted: string[] = []
    const updater = new ZeroHubEngineAutoUpdater({
      getConfig: () => cfg,
      canWrite: () => true,
      clock: () => now,
      autoStart: false,
      checkEngineUpdates: async () => ({
        checkedAt: new Date(now).toISOString(),
        engines: [
          { engine: 'agy', lockedVersion: '1.5.18', configuredVersion: '1.5.18', latestVersion: '1.5.18' },
          { engine: 'omo', lockedVersion: '5.1.193', configuredVersion: '5.1.193', latestVersion: '5.1.193' },
          { engine: 'dsh', lockedVersion: 'system', configuredVersion: '0.2.2-alpha.2', latestVersion: '0.3.0-rc.4' },
        ],
      }),
      updateEngineVersions: async req => {
        const key = Object.keys(req.targets)[0] ?? ''
        attempted.push(key)
        if (key === 'dsh' && failDsh) throw new Error('npm transient 503')
        return { rev: 2, updatedAt: new Date(now).toISOString(), dispatched: [] }
      },
    })

    // First manual run fails dsh and records backoff
    const r1 = await updater.runNow('dsh')
    expect(r1.items.find(i => i.engine === 'dsh')?.status).toBe('failed')
    expect(attempted).toEqual(['dsh'])

    // Trigger private scheduled path via timer-free check: backoff skips within 15m, retries after 15m
    const runScheduled = (updater as unknown as {
      runOnce: (opts: { manual: boolean; engine?: 'dsh' }) => Promise<{ items: Array<{ engine: string; status: string; reason?: string }> }>
    }).runOnce.bind(updater)
    const r2 = await runScheduled({ manual: false, engine: 'dsh' })
    expect(r2.items.find(i => i.engine === 'dsh')?.status).toBe('skipped')
    expect(r2.items.find(i => i.engine === 'dsh')?.reason).toContain('冷却退避')
    expect(attempted).toEqual(['dsh'])

    // Advance 16 minutes -> backoff expires and retries cleanly
    now += 16 * 60_000
    failDsh = false
    const r3 = await runScheduled({ manual: false, engine: 'dsh' })
    expect(r3.items.find(i => i.engine === 'dsh')?.status).toBe('updated')
    expect(attempted).toEqual(['dsh', 'dsh'])

    updater.close()
  })
})
