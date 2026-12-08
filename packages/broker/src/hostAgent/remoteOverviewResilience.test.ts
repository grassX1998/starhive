import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceSummary,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { silentLogger } from '../log.js'
import { PeerPoolEventHub, type PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
import { defaultTimeoutForMeshOp } from '../mesh/peerRouter.js'
import { HostAgentManager } from './manager.js'
import type { HostRemotePeerPool } from './remoteCluster.js'

const tempDirs: string[] = []
function makeRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'test',
  providerName: 'test',
  model: 'test/main',
  protocol: 'anthropic-messages',
  endpointUrl: 'https://test.invalid/v1/messages',
  apiKey: 'sk-test',
}

interface MockPeerConfig {
  summary: DeviceSummary
  features: BrokerFeature[]
  online?: boolean
  handler: (op: BrokerReqOp, body: unknown, timeoutMs?: number) => Promise<unknown>
}

function createMockPeerPool(peers: Map<string, MockPeerConfig>): {
  pool: HostRemotePeerPool
  hub: PeerPoolEventHub
  requests: Array<{ deviceId: string; op: BrokerReqOp; timeoutMs: number | undefined }>
  ensureConnectedCalls: string[]
  setOnline: (deviceId: string, online: boolean) => void
} {
  const hub = new PeerPoolEventHub()
  const requests: Array<{ deviceId: string; op: BrokerReqOp; timeoutMs: number | undefined }> = []
  const ensureConnectedCalls: string[] = []
  const onlineMap = new Map<string, boolean>()
  for (const [id, p] of peers.entries()) {
    onlineMap.set(id, p.online ?? true)
  }

  const pool: HostRemotePeerPool = {
    listSummaries: () =>
      [...peers.entries()].map(([id, p]) => ({
        ...p.summary,
        status: onlineMap.get(id) === true ? 'online' : 'offline',
      })),
    getSummary: id => {
      const p = peers.get(id)
      if (p === undefined) return undefined
      return { ...p.summary, status: onlineMap.get(id) === true ? 'online' : 'offline' }
    },
    isOnline: id => onlineMap.get(id) === true,
    hasFeature: (id, feature) => {
      const p = peers.get(id)
      if (p === undefined || onlineMap.get(id) !== true) return false
      return p.features.includes(feature)
    },
    ensureConnected: async id => {
      ensureConnectedCalls.push(id)
      return onlineMap.get(id) === true
    },
    request: async <T extends BrokerReqOp>(
      deviceId: string,
      op: T,
      body: BrokerReqBody<T>,
      timeoutMs?: number,
    ): Promise<BrokerResBody<T>> => {
      requests.push({ deviceId, op, timeoutMs })
      const p = peers.get(deviceId)
      if (p === undefined || onlineMap.get(deviceId) !== true) {
        throw new Error(`peer ${deviceId} offline`)
      }
      return (await p.handler(op, body, timeoutMs)) as BrokerResBody<T>
    },
    addEventListener: (listener: PeerPoolEventListener) => hub.add(listener),
  }

  return {
    pool,
    hub,
    requests,
    ensureConnectedCalls,
    setOnline: (deviceId, online) => {
      onlineMap.set(deviceId, online)
      if (online) hub.emit('onPeerConnected', deviceId)
      else hub.emit('onPeerDisconnected', deviceId, 1)
    },
  }
}

function makeSummary(deviceId: string, hostname: string, version = '0.51.0'): DeviceSummary {
  return {
    deviceId,
    hostname,
    os: 'linux',
    arch: 'x64',
    version,
    status: 'online',
    lastSeenAt: new Date().toISOString(),
  }
}

describe('HostAgent remote overview & overlay resilience', () => {
  it('returns subscribeAgent/getAgent/buildEnrichedBoard immediately when peers hang on projects.list and hostAgent.remote.board', async () => {
    const root = makeRoot('starhive-ha-resilience-fast-')
    const events: BrokerEvtBody<'hostAgent.event'>[] = []

    const neverResolve = <T>(): Promise<T> => new Promise<T>(() => undefined)
    const peers = new Map<string, MockPeerConfig>([
      [
        'legacy-hung',
        {
          summary: makeSummary('legacy-hung', 'legacy-040', '0.40.3'),
          features: ['mesh.v1'],
          handler: async () => neverResolve(),
        },
      ],
      [
        'remote-hung',
        {
          summary: makeSummary('remote-hung', 'remote-stuck', '0.51.0'),
          features: [...BROKER_FEATURES],
          handler: async () => neverResolve(),
        },
      ],
      [
        'healthy-peer',
        {
          summary: makeSummary('healthy-peer', 'healthy-node', '0.51.0'),
          features: [...BROKER_FEATURES],
          handler: async op => {
            if (op === 'hostAgent.remote.board') {
              return {
                deviceId: 'healthy-peer',
                hostname: 'healthy-node',
                managedProjects: ['/srv/healthy-app'],
                board: {
                  activeTasks: [],
                  pendingDecisions: [],
                  pendingProposals: 0,
                  enabledCrons: 0,
                  projectOverviews: [
                    {
                      projectPath: '/srv/healthy-app',
                      activeTasks: 2,
                      blockedDecisions: 0,
                      pendingProposals: 0,
                    },
                  ],
                },
              }
            }
            throw new Error(`unexpected op ${op}`)
          },
        },
      ],
    ])
    const mock = createMockPeerPool(peers)
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'glu-server',
      getChat: () => null,
      listManagedProjects: () => ['/srv/local'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: ev => {
        events.push(ev)
        return true
      },
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-root',
        getSelfHostname: () => 'glu-server',
        getPeerPool: () => mock.pool,
        overviewRpcTimeoutMs: 60,
        overviewFailureCooldownMs: 30_000,
      },
    })

    try {
      const startMs = Date.now()
      const [subRes, getRes, boardRes] = await Promise.all([
        manager.subscribeAgent({ kind: 'device' }),
        manager.getAgent({ kind: 'device' }),
        manager.remote.buildEnrichedBoard({ kind: 'device' }),
      ])
      const elapsedMs = Date.now() - startMs

      // 非阻塞首屏返回：远低于 10s，且不阻塞等待 60ms 的挂起探测
      expect(elapsedMs).toBeLessThan(150)
      expect(subRes.board.clusterDevices?.some(d => d.deviceId === 'dev-root')).toBe(true)
      expect(getRes.board.clusterDevices?.some(d => d.deviceId === 'legacy-hung')).toBe(true)
      expect(boardRes.clusterDevices?.some(d => d.deviceId === 'remote-hung')).toBe(true)

      // 等待后台刷新完成（健康节点返回，挂起节点在 60ms 短超时后失败）
      await new Promise(resolve => setTimeout(resolve, 120))

      // 确认所有单节点探测均使用短超时（60ms），且 in-flight 去重避免重复并发请求
      const legacyReqs = mock.requests.filter(r => r.deviceId === 'legacy-hung')
      const remoteHungReqs = mock.requests.filter(r => r.deviceId === 'remote-hung')
      expect(legacyReqs.length).toBe(1)
      expect(legacyReqs[0]?.op).toBe('projects.list')
      expect(legacyReqs[0]?.timeoutMs).toBe(60)
      expect(remoteHungReqs.length).toBe(1)
      expect(remoteHungReqs[0]?.op).toBe('hostAgent.remote.board')
      expect(remoteHungReqs[0]?.timeoutMs).toBe(60)

      // 健康节点后台刷新完成后广播 state_board，后续 getAgent 直接命中缓存
      expect(events.some(e => e.event.type === 'state_board')).toBe(true)
      const refreshed = await manager.getAgent({ kind: 'device' })
      const healthyItem = refreshed.board.clusterDevices?.find(d => d.deviceId === 'healthy-peer')
      expect(healthyItem?.managedProjectsCount).toBe(1)
    } finally {
      manager.stop()
    }
  })

  it('enforces negative cache cooldown on overview failures and recovers on invalidate, reconnect, or cooldown expiry', async () => {
    const root = makeRoot('starhive-ha-resilience-negcache-')
    let clockMs = 1_000_000
    let legacyHealthy = false
    let remoteHealthy = false

    const peers = new Map<string, MockPeerConfig>([
      [
        'legacy-peer',
        {
          summary: makeSummary('legacy-peer', 'legacy-040', '0.40.3'),
          features: ['mesh.v1'],
          handler: async op => {
            if (!legacyHealthy) return new Promise(() => undefined)
            if (op === 'projects.list') {
              return { projects: [{ path: '/srv/legacy-proj', addedAt: '2026-01-01T00:00:00.000Z' }] }
            }
            throw new Error(`unexpected op ${op}`)
          },
        },
      ],
      [
        'remote-peer',
        {
          summary: makeSummary('remote-peer', 'remote-node', '0.51.0'),
          features: [...BROKER_FEATURES],
          handler: async op => {
            if (!remoteHealthy) return new Promise(() => undefined)
            if (op === 'hostAgent.remote.board') {
              return {
                deviceId: 'remote-peer',
                hostname: 'remote-node',
                managedProjects: ['/srv/rem-a', '/srv/rem-b'],
                board: { activeTasks: [], pendingDecisions: [], pendingProposals: 0, enabledCrons: 0 },
              }
            }
            throw new Error(`unexpected op ${op}`)
          },
        },
      ],
    ])
    const mock = createMockPeerPool(peers)
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'glu-server',
      getChat: () => null,
      listManagedProjects: () => ['/srv/local'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      now: () => new Date(clockMs),
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-root',
        getSelfHostname: () => 'glu-server',
        getPeerPool: () => mock.pool,
        overviewRpcTimeoutMs: 50,
        overviewFailureCooldownMs: 30_000,
      },
    })

    try {
      // 1. 首次同步 listDevices：在短超时（50ms）后快速返回，写入负缓存
      const t0 = Date.now()
      const first = await manager.remote.cluster.listDevices(true)
      expect(Date.now() - t0).toBeLessThan(300)
      expect(first.find(d => d.deviceId === 'legacy-peer')?.managedProjectsCount).toBe(0)
      expect(first.find(d => d.deviceId === 'remote-peer')?.managedProjectsCount).toBe(0)
      expect(mock.requests.filter(r => r.deviceId === 'legacy-peer').length).toBe(1)
      expect(mock.requests.filter(r => r.deviceId === 'remote-peer').length).toBe(1)

      // 2. 冷却期内（推进 10s < 30s）连续调用不会再次发起超时探测
      clockMs += 10_000
      const t1 = Date.now()
      await manager.remote.cluster.listDevices(true)
      await manager.remote.buildEnrichedBoard({ kind: 'device' })
      expect(Date.now() - t1).toBeLessThan(50)
      expect(mock.requests.filter(r => r.deviceId === 'legacy-peer').length).toBe(1)
      expect(mock.requests.filter(r => r.deviceId === 'remote-peer').length).toBe(1)

      // 3. invalidatePeerCache 清理冷却后，恢复正常的 legacy-peer 可以立即重新拉取
      legacyHealthy = true
      manager.remote.cluster.invalidatePeerCache('legacy-peer')
      const afterInvalidate = await manager.remote.cluster.listDevices(true)
      expect(afterInvalidate.find(d => d.deviceId === 'legacy-peer')?.managedProjectsCount).toBe(1)
      expect(mock.requests.filter(r => r.deviceId === 'legacy-peer').length).toBe(2)
      // remote-peer 仍在冷却期内，不被重复探测
      expect(mock.requests.filter(r => r.deviceId === 'remote-peer').length).toBe(1)

      // 4. peer 重新上线事件清理冷却后，remote-peer 恢复拉取
      remoteHealthy = true
      mock.setOnline('remote-peer', false)
      mock.setOnline('remote-peer', true)
      const afterReconnect = await manager.remote.cluster.listDevices(true)
      expect(afterReconnect.find(d => d.deviceId === 'remote-peer')?.managedProjectsCount).toBe(2)
      expect(mock.requests.filter(r => r.deviceId === 'remote-peer').length).toBe(2)
    } finally {
      manager.stop()
    }
  })

  it('protects collectBoardOverlay with short timeout, offline fast-fallback, and failure cooldown', async () => {
    const root = makeRoot('starhive-ha-resilience-overlay-')
    let clockMs = 2_000_000
    let peerHealthy = false

    const peers = new Map<string, MockPeerConfig>([
      [
        'tracked-peer',
        {
          summary: makeSummary('tracked-peer', 'worker-1', '0.51.0'),
          features: [...BROKER_FEATURES],
          handler: async op => {
            if (!peerHealthy) return new Promise(() => undefined)
            if (op === 'hostAgent.remote.board') {
              return {
                deviceId: 'tracked-peer',
                hostname: 'worker-1',
                managedProjects: ['/srv/app'],
                board: {
                  activeTasks: [
                    {
                      chatId: 'rem-task-1',
                      title: '远端任务 1',
                      engine: 'claude',
                      projectPath: '/srv/app',
                      turnState: 'running',
                      updatedAt: '2026-01-01T00:00:00.000Z',
                    },
                  ],
                  pendingDecisions: [],
                  pendingProposals: 0,
                  enabledCrons: 0,
                },
              }
            }
            throw new Error(`unexpected op ${op}`)
          },
        },
      ],
    ])
    const mock = createMockPeerPool(peers)
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'glu-server',
      getChat: () => null,
      listManagedProjects: () => ['/srv/local'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      now: () => new Date(clockMs),
      logger: silentLogger,
      remote: {
        selfDeviceId: 'dev-root',
        getSelfHostname: () => 'glu-server',
        getPeerPool: () => mock.pool,
        overviewRpcTimeoutMs: 50,
        overviewFailureCooldownMs: 30_000,
        overlayRpcTimeoutMs: 50,
        overlayFailureCooldownMs: 30_000,
      },
    })

    try {
      manager.remote.tracker.track({
        deviceId: 'tracked-peer',
        deviceHostname: 'worker-1',
        chatId: 'rem-task-1',
        projectPath: '/srv/app',
        title: '远端任务 1',
        relation: 'owner',
      })

      // 1. 在线但卡死：在 50ms 短超时后降级返回 offline 缓存条目，不会被拖满 10s
      const t0 = Date.now()
      const overlay1 = await manager.remote.tracker.collectBoardOverlay()
      expect(Date.now() - t0).toBeLessThan(300)
      expect(overlay1.activeTasks).toHaveLength(1)
      expect(overlay1.activeTasks[0]?.turnState).toBe('offline')
      const boardReqs1 = mock.requests.filter(r => r.op === 'hostAgent.remote.board')
      expect(boardReqs1.length).toBe(1)
      expect(boardReqs1[0]?.timeoutMs).toBe(50)

      // 2. 冷却期内再次调用：0ms 立即兜底，不重复发超时 RPC
      clockMs += 5_000
      const t1 = Date.now()
      const overlay2 = await manager.remote.tracker.collectBoardOverlay()
      expect(Date.now() - t1).toBeLessThan(50)
      expect(overlay2.activeTasks[0]?.turnState).toBe('offline')
      expect(mock.requests.filter(r => r.op === 'hostAgent.remote.board').length).toBe(1)

      // 3. 离线时不触发 ensureConnected，直接兜底
      mock.setOnline('tracked-peer', false)
      const overlayOffline = await manager.remote.tracker.collectBoardOverlay()
      expect(overlayOffline.activeTasks[0]?.turnState).toBe('offline')
      expect(mock.ensureConnectedCalls).toHaveLength(0)

      // 4. peer 重新上线并恢复正常响应后，冷却被清理，能拉取到真实 running 状态
      peerHealthy = true
      mock.setOnline('tracked-peer', true)
      const overlayRecovered = await manager.remote.tracker.collectBoardOverlay()
      expect(overlayRecovered.activeTasks[0]?.turnState).toBe('running')
    } finally {
      manager.stop()
    }
  })

  it('gives aggregate hostAgent read ops higher mesh timeout than inner per-peer probe timeouts', () => {
    expect(defaultTimeoutForMeshOp('hostAgent.subscribe')).toBeGreaterThanOrEqual(20_000)
    expect(defaultTimeoutForMeshOp('hostAgent.get')).toBeGreaterThanOrEqual(20_000)
    expect(defaultTimeoutForMeshOp('hostAgent.list')).toBeGreaterThanOrEqual(20_000)
    expect(defaultTimeoutForMeshOp('hostAgent.remote.board')).toBeGreaterThanOrEqual(20_000)
  })

  it('gives hostAgent.compress a long mesh timeout to cover LLM summarization and turn lock queueing', () => {
    expect(defaultTimeoutForMeshOp('hostAgent.compress')).toBe(180_000)
    expect(defaultTimeoutForMeshOp('hostAgent.compress', 240_000)).toBe(240_000)
    expect(defaultTimeoutForMeshOp('hostAgent.compress', 2_000)).toBe(2_000)
  })
})
