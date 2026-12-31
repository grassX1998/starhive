import {
  BROKER_FEATURES,
  HANDSHAKE_ONLY_FEATURES,
  hasTelemetryPullV1,
  toAnnouncedFeatures,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'

import { HostRemoteCluster } from '../hostAgent/remoteCluster.js'
import { renderLayer2LiveStateBoard } from '../hostAgent/stateProjection.js'
import { compactDeviceForOverviewSnapshot } from '../hostAgent/tools.js'
import { silentLogger } from '../log.js'
import { sanitizeControlPeerDevice } from '../mesh/controlSocket.js'
import {
  HeartbeatController,
  buildBrokerLocalSummary,
  buildBrokerRequestedFeatures,
  collectBrokerHelloBody,
  createTerminalReadyProbe,
} from './helloAndHeartbeat.js'

describe('buildBrokerRequestedFeatures', () => {
  it('covers 100% of BROKER_FEATURES with no duplicates when all capability flags are enabled', () => {
    const features = buildBrokerRequestedFeatures({
      hasAgentConfig: true,
      hasEngines: true,
      hasChat: true,
      hasScm: true,
      hasUsage: true,
      hasRoot: true,
      hasWorkspace: true,
    })

    expect(new Set(features).size).toBe(features.length)
    expect([...features].sort()).toEqual([...BROKER_FEATURES].sort())
  })

  it('gates mesh.v1 and telemetry.pull.v1 behind hasRoot and keeps handshake-only features out of announcements', () => {
    const withoutRoot = buildBrokerRequestedFeatures({
      hasAgentConfig: true,
      hasEngines: true,
      hasChat: true,
      hasScm: true,
      hasUsage: true,
      hasRoot: false,
      hasWorkspace: true,
    })
    expect(withoutRoot).not.toContain('mesh.v1')
    expect(withoutRoot).not.toContain('telemetry.pull.v1')
    expect(hasTelemetryPullV1(withoutRoot)).toBe(false)

    const withRoot = buildBrokerRequestedFeatures({
      hasAgentConfig: false,
      hasEngines: false,
      hasChat: false,
      hasScm: false,
      hasUsage: false,
      hasRoot: true,
      hasWorkspace: false,
    })
    expect(withRoot).toEqual(['mesh.v1', 'telemetry.pull.v1'])
    expect(hasTelemetryPullV1(withRoot)).toBe(true)

    const announced = toAnnouncedFeatures(withRoot)
    expect(announced).toContain('mesh.v1')
    for (const handshakeOnly of HANDSHAKE_ONLY_FEATURES) {
      expect(announced).not.toContain(handshakeOnly)
    }
  })
})

describe('terminalReady observability & backward compatibility', () => {
  it('createTerminalReadyProbe gates on managed/Windows mode and degrades to undefined on probe errors', async () => {
    expect(createTerminalReadyProbe({ hasServer: async () => false }, false)).toBeUndefined()

    const seen: boolean[] = []
    const okProbe = createTerminalReadyProbe({ hasServer: async () => false }, true, v => seen.push(v))!
    expect(await okProbe()).toBe(false)
    expect(seen).toEqual([false])

    const failingProbe = createTerminalReadyProbe(
      {
        hasServer: async () => {
          throw new Error('tmux not installed')
        },
      },
      true,
    )!
    expect(await failingProbe()).toBeUndefined()
  })

  it('propagates optional terminalReady through hello, local summary, controlSocket, remoteCluster, and stateProjection', async () => {
    const helloWithReady = await collectBrokerHelloBody({
      negotiated: ['chat.v2', 'mesh.v1'],
      version: '0.203.0',
      hostname: 'win-node',
      os: 'win32',
      arch: 'x64',
      home: 'C:\\Users\\dev',
      toolsEnv: {},
      toolsTimeoutMs: 1_000,
      tailnetTimeoutMs: 1_000,
      toolsDetector: async () => ({ codex: true, agy: true }),
      tailnetDetector: async () => null,
      probeTerminalReady: async () => false,
      engines: null,
      pendingUpdateReceipt: null,
      logger: silentLogger,
    })
    expect(helloWithReady.terminalReady).toBe(false)

    const selfSummary = buildBrokerLocalSummary({
      deviceId: 'dev-self',
      hostname: 'linux-root',
      os: 'linux',
      arch: 'x64',
      version: '0.203.0',
      home: '/home/dev',
      hasChat: true,
      hasTailnetPolicy: false,
      tailnet: null,
      engines: null,
      terminalReady: true,
      peerPort: 8445,
    })
    expect(selfSummary.terminalReady).toBe(true)
    expect(sanitizeControlPeerDevice(selfSummary, 'dev-self').terminalReady).toBe(true)

    const winPeerSummary = {
      deviceId: 'dev-win',
      hostname: 'grass-fam',
      os: 'win32',
      arch: 'x64',
      version: '0.203.0',
      status: 'online' as const,
      lastSeenAt: '2026-12-31T05:00:00.000Z',
      terminalReady: false,
    }
    const legacyPeerSummary = {
      deviceId: 'dev-legacy',
      hostname: 'legacy-node',
      os: 'linux',
      arch: 'x64',
      version: '0.190.0',
      status: 'online' as const,
      lastSeenAt: '2026-12-31T05:00:00.000Z',
    }
    expect(sanitizeControlPeerDevice(winPeerSummary, 'dev-self').terminalReady).toBe(false)
    expect(sanitizeControlPeerDevice(legacyPeerSummary, 'dev-self').terminalReady).toBeUndefined()

    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-self',
      getSelfHostname: () => 'linux-root',
      getSelfSummary: () => selfSummary,
      getPeerPool: () => ({
        listSummaries: () => [winPeerSummary, legacyPeerSummary],
        getSummary: id => (id === 'dev-win' ? winPeerSummary : legacyPeerSummary),
        isOnline: () => true,
        hasFeature: () => true,
        ensureConnected: async () => true,
        request: vi.fn(async () => ({
          hostname: 'peer',
          managedProjects: [],
          board: {
            generatedAt: '2026-12-31T05:00:00.000Z',
            scope: { kind: 'device' as const },
            activeTasks: [],
            pendingDecisions: [],
            enabledCronsCount: 0,
            projectOverviews: [],
          },
        })) as never,
      }),
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        generatedAt: '2026-12-31T05:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
        projectOverviews: [],
      }),
    })

    const devices = await cluster.listDevices(true)
    const selfDev = devices.find(d => d.deviceId === 'dev-self')!
    const winDev = devices.find(d => d.deviceId === 'dev-win')!
    const legacyDev = devices.find(d => d.deviceId === 'dev-legacy')!
    expect(selfDev.terminalReady).toBe(true)
    expect(winDev.terminalReady).toBe(false)
    expect(winDev.canDispatch).toBe(true)
    expect(legacyDev.terminalReady).toBeUndefined()
    expect(legacyDev.canDispatch).toBe(true)
    expect(compactDeviceForOverviewSnapshot(winDev).terminalReady).toBe(false)

    const md = renderLayer2LiveStateBoard({
      board: {
        generatedAt: '2026-12-31T05:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
        projectOverviews: [],
        clusterDevices: devices,
      },
      crons: [],
    })
    expect(md).toContain('grass-fam')
    expect(md).toContain('终端服务未就绪')

    const heartbeats: Array<{ terminalReady?: boolean }> = []
    const hb = new HeartbeatController({
      intervalMs: 10,
      isOpen: () => true,
      isStopping: () => false,
      getNegotiated: () => ['mesh.v1'],
      engines: null,
      probeTerminalReady: async () => false,
      logger: silentLogger,
      sendHeartbeat: async body => {
        heartbeats.push(body)
      },
    })
    hb.reschedule()
    await new Promise(r => setTimeout(r, 80))
    hb.clear()
    expect(heartbeats.length).toBeGreaterThanOrEqual(1)
    expect(heartbeats[0]?.terminalReady).toBe(false)
  })
})
