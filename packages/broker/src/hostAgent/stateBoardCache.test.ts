import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { BROKER_FEATURES, type BrokerReqOp, type DeviceSummary, type HostAgentStateBoard } from '@starhive/protocol'

import { writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger } from '../log.js'
import { createScmManager } from '../scm/manager.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { HostAgentManager } from './manager.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteCoordinator } from './remoteCoordinator.js'
import { CoalescedBroadcaster, ProjectVcsCache, SharedStateBoardCache } from './stateBoardCache.js'
import { HostTaskBridge } from './taskBridge.js'
import { inspectProjectVcsStatus } from './taskBridgeHelpers.js'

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

function makeDeviceSummary(deviceId: string, hostname: string): DeviceSummary {
  return {
    deviceId,
    hostname,
    os: 'linux',
    arch: 'x64',
    version: '0.71.2',
    status: 'online',
    lastSeenAt: new Date().toISOString(),
  }
}

describe('StateBoard cache, VCS dedup, broadcast coalesce & non-admin probe guard', () => {
  it('reuses inspected remotes in scm.isProjectScmBound without duplicate git.remoteInfo / resolveMainRepoRoot calls', async () => {
    const root = makeRoot('starhive-vcs-dedup-')
    const proj = join(root, 'repo-a')
    const remoteInfoSpy = vi.fn(async () => ({
      remotes: [
        {
          name: 'origin',
          url: 'https://github.com/org/repo-a.git',
          transport: 'https' as const,
          host: 'github.com',
          ownerRepo: 'org/repo-a',
          provider: 'github' as const,
        },
      ],
      defaultBranch: 'main',
    }))
    const resolveMainRepoRootSpy = vi.fn(async () => proj)
    const inspectDirectorySpy = vi.fn(async (projectPath: string) => ({
      projectPath,
      exists: true,
      gitInstalled: true,
      isGitRepo: true,
      vcsKind: 'git-remote' as const,
      repoRoot: projectPath,
      hasCommits: true,
      hasRemotes: true,
      remotes: [
        {
          name: 'origin',
          url: 'https://github.com/org/repo-a.git',
          transport: 'https' as const,
          host: 'github.com',
          ownerRepo: 'org/repo-a',
          provider: 'github' as const,
        },
      ],
      defaultBranch: 'main',
    }))
    const git = {
      inspectDirectory: inspectDirectorySpy,
      remoteInfo: remoteInfoSpy,
      resolveMainRepoRoot: resolveMainRepoRootSpy,
    } as unknown as GitManager

    const scm = createScmManager({ brokerRoot: root, getGit: () => git })
    await scm.accountPut({
      provider: 'github',
      host: 'github.com',
      name: 'gh',
      token: 'ghp_test_token',
    })

    const status = await inspectProjectVcsStatus(proj, git, scm)
    expect(status).toMatchObject({
      vcsKind: 'git-remote',
      remoteProvider: 'github',
      remoteRepo: 'org/repo-a',
      scmBound: true,
      defaultBranch: 'main',
    })
    expect(inspectDirectorySpy).toHaveBeenCalledTimes(1)
    expect(remoteInfoSpy).toHaveBeenCalledTimes(0)
    expect(resolveMainRepoRootSpy).toHaveBeenCalledTimes(0)
  })

  it('bounds ProjectVcsCache concurrency, merges singleflight, caches within TTL, and refreshes on invalidation', async () => {
    let nowMs = 1_000
    let active = 0
    let maxActive = 0
    let calls = 0
    const git = {
      inspectDirectory: vi.fn(async (p: string) => {
        calls += 1
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise(resolve => setTimeout(resolve, 15))
        active -= 1
        return {
          projectPath: p,
          exists: true,
          gitInstalled: true,
          isGitRepo: true,
          vcsKind: 'git-local' as const,
          hasCommits: true,
          hasRemotes: false,
          remotes: [],
          defaultBranch: 'main',
        }
      }),
    } as unknown as GitManager

    const cache = new ProjectVcsCache({
      ttlMs: 30_000,
      concurrency: 4,
      now: () => new Date(nowMs),
    })
    const projects = Array.from({ length: 10 }, (_, i) => `/workspace/proj-${i}`)

    // 并发 3 路探测同一批 10 个项目：singleflight 合并 + 峰值并发 <= 4
    const [r1, r2, r3] = await Promise.all([
      cache.inspectMany(projects, git, null),
      cache.inspectMany(projects, git, null),
      cache.inspectMany(projects, git, null),
    ])
    expect(r1.size).toBe(10)
    expect(r2.size).toBe(10)
    expect(r3.size).toBe(10)
    expect(calls).toBe(10)
    expect(maxActive).toBeLessThanOrEqual(4)

    // TTL 内再次探测直接命中缓存
    await cache.inspectMany(projects, git, null)
    expect(calls).toBe(10)

    // 单项目失效仅重探该项目
    cache.invalidate('/workspace/proj-2')
    await cache.inspectMany(projects, git, null)
    expect(calls).toBe(11)

    // TTL 过期后全量重探
    nowMs += 31_000
    await cache.inspectMany(projects, git, null)
    expect(calls).toBe(21)
  })

  it('merges concurrent buildStateBoard via singleflight, caches briefly, invalidates, and shares VCS/meta cache across bots', async () => {
    const root = makeRoot('starhive-board-cache-')
    const proj = join(root, 'app')
    await writeChatMeta(root, {
      chatId: 'task-bot-a',
      kind: 'task',
      engine: 'agy',
      mode: 'default',
      cwd: proj,
      projectPath: proj,
      title: 'Bot A Task',
      orchestrator: { deviceId: 'dev-1', hostId: 'bot:a', botId: 'bot:a', botName: 'Bot A', boundAt: '2026-12-10T00:00:00.000Z' },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    let nowMs = 10_000
    let vcsCalls = 0
    const git = {
      inspectDirectory: vi.fn(async (p: string) => {
        vcsCalls += 1
        await new Promise(resolve => setTimeout(resolve, 15))
        return {
          projectPath: p,
          exists: true,
          gitInstalled: true,
          isGitRepo: true,
          vcsKind: 'git-local' as const,
          hasCommits: true,
          hasRemotes: false,
          remotes: [],
          defaultBranch: 'main',
        }
      }),
    } as unknown as GitManager
    const sharedCache = new SharedStateBoardCache({
      boardTtlMs: 1_500,
      vcsTtlMs: 45_000,
      now: () => new Date(nowMs),
    })

    const makeBridge = (botId?: string) =>
      new HostTaskBridge({
        brokerRoot: root,
        getChat: () => null,
        getGit: () => git,
        getScm: () => null,
        listManagedProjects: () => [proj],
        countEnabledCrons: () => 0,
        sharedBoardCache: sharedCache,
        ...(botId !== undefined
          ? { botOwnership: { botId, botKind: 'scenario' as const, botName: botId, selfDeviceId: 'dev-1' } }
          : {}),
        now: () => new Date(nowMs),
      })

    const deviceBridge = makeBridge()
    const botABridge = makeBridge('bot:a')
    const botBBridge = makeBridge('bot:b')

    const spyDeviceUncached = vi.spyOn(
      deviceBridge as unknown as { buildStateBoardUncached: () => Promise<HostAgentStateBoard> },
      'buildStateBoardUncached',
    )

    // 4 路并发 device board + 2 个 Bot 同时构建：device 合并为 1 次，VCS 全局只探测 1 次，Bot 任务按归属隔离
    const [d1, d2, d3, d4, ba, bb] = await Promise.all([
      deviceBridge.buildStateBoard({ kind: 'device' }),
      deviceBridge.buildStateBoard({ kind: 'device' }),
      deviceBridge.buildStateBoard({ kind: 'device' }),
      deviceBridge.buildStateBoard({ kind: 'device' }),
      botABridge.buildStateBoard({ kind: 'device' }),
      botBBridge.buildStateBoard({ kind: 'device' }),
    ])
    expect(spyDeviceUncached).toHaveBeenCalledTimes(1)
    expect(vcsCalls).toBe(1)
    expect(d1).toBe(d2)
    expect(d3).toBe(d4)
    expect(ba.activeTasks.map(t => t.chatId)).toEqual(['task-bot-a'])
    expect(bb.activeTasks).toEqual([])

    // 短 TTL 内再次调用命中缓存
    await deviceBridge.buildStateBoard({ kind: 'device' })
    expect(spyDeviceUncached).toHaveBeenCalledTimes(1)

    // 主动失效后重新构建（仍复用 45s VCS 缓存）
    deviceBridge.invalidateStateBoardCache()
    await deviceBridge.buildStateBoard({ kind: 'device' })
    expect(spyDeviceUncached).toHaveBeenCalledTimes(2)
    expect(vcsCalls).toBe(1)

    // 超过 boardTtlMs 后重新构建
    nowMs += 2_000
    await deviceBridge.buildStateBoard({ kind: 'device' })
    expect(spyDeviceUncached).toHaveBeenCalledTimes(3)
    expect(vcsCalls).toBe(1)
  })

  it('does not invoke buildStateBoard twice inside HostRemoteCoordinator.buildEnrichedBoard', async () => {
    const root = makeRoot('starhive-enriched-dedup-')
    const proj = join(root, 'repo')
    const confirmations = new TaskConfirmationStore(root)
    const taskBridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => [proj],
      confirmations,
      countEnabledCrons: () => 0,
    })
    const buildSpy = vi.spyOn(taskBridge, 'buildStateBoard')

    const coordinator = new HostRemoteCoordinator({
      brokerRoot: root,
      hostname: 'self-host',
      taskBridge,
      confirmations,
      listManagedProjects: () => [proj],
      publishControlEvent: () => undefined,
      onBoardInvalidated: () => undefined,
      onRemoteArchived: () => undefined,
      remote: { selfDeviceId: 'dev-self', getSelfRole: () => 'root', getPeerPool: () => null },
      now: () => new Date('2026-12-10T00:00:00.000Z'),
      logger: silentLogger,
    })

    const board = await coordinator.buildEnrichedBoard({ kind: 'device' })
    expect(board.clusterDevices?.[0]?.deviceId).toBe('dev-self')
    expect(buildSpy).toHaveBeenCalledTimes(1)
    coordinator.stop()
  })

  it('coalesces burst broadcastDeviceState calls to at most 1 inflight + 1 trailing run', async () => {
    let active = 0
    let maxActive = 0
    let runs = 0
    const broadcaster = new CoalescedBroadcaster(async () => {
      runs += 1
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise(resolve => setTimeout(resolve, 25))
      active -= 1
    }, 60)

    // 毫秒级连续触发 10 次：第 1 次立即执行，其余 9 次合并为 1 次 trailing
    const promises = Array.from({ length: 10 }, () => broadcaster.schedule())
    await Promise.all(promises)
    expect(maxActive).toBe(1)
    expect(runs).toBe(2)

    // 同时验证 HostAgentManager.onBoardInvalidated 连续触发不产生风暴
    const root = makeRoot('starhive-broadcast-coalesce-')
    const events: string[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      hostname: 'self-host',
      getChat: () => ({ dispatch: async () => ({}) } as unknown as ChatManager),
      listManagedProjects: () => [],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'none' }),
      publishEvent: body => {
        if (body.event.type === 'state_board') events.push(body.event.type)
        return true
      },
      broadcastDebounceMs: 60,
      logger: silentLogger,
    })
    const enrichedSpy = vi.spyOn(manager.remote, 'buildEnrichedBoard')
    // 连续触发 8 次 state 变更广播
    for (let i = 0; i < 8; i++) {
      manager.onChatEvent({ chatId: `c-${i}`, event: { type: 'turn_end' } } as never)
      manager.remote.tracker.ensureAttached()
      // 模拟 tracker/rpcHandler 触发 onBoardInvalidated
      void (manager as unknown as { broadcastDeviceState: () => Promise<void> }).broadcastDeviceState()
    }
    await new Promise(resolve => setTimeout(resolve, 140))
    expect(enrichedSpy.mock.calls.length).toBeLessThanOrEqual(2)
    expect(events.length).toBeLessThanOrEqual(2)
    manager.stop()
    broadcaster.stop()
  })

  it.each(['unknown', 'revoked'] as const)(
    'skips lateral hostAgent.remote.board / projects.list probes when selfRole is %s',
    async role => {
      const requests: Array<{ deviceId: string; op: BrokerReqOp }> = []
      const peerA = makeDeviceSummary('peer-a', 'node-a')
      const peerB = makeDeviceSummary('peer-b', 'node-b')
      const pool: HostRemotePeerPool = {
        listSummaries: () => [peerA, peerB],
        getSummary: id => (id === 'peer-a' ? peerA : id === 'peer-b' ? peerB : undefined),
        isOnline: () => true,
        hasFeature: (_id, feat) => BROKER_FEATURES.includes(feat),
        ensureConnected: async () => true,
        request: async (deviceId, op) => {
          requests.push({ deviceId, op })
          throw new Error('should not be called for non-admin role')
        },
      }
      const emptyBoard: HostAgentStateBoard = {
        generatedAt: '2026-12-10T00:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingTaskConfirmations: [],
        enabledCronsCount: 0,
      }
      const cluster = new HostRemoteCluster({
        selfDeviceId: 'dev-untrusted',
        getSelfHostname: () => 'ivo-wsl',
        getSelfRole: () => role,
        listLocalManagedProjects: () => [],
        getLocalDeviceBoard: async () => emptyBoard,
        getPeerPool: () => pool,
        logger: silentLogger,
      })

      const devicesBg = await cluster.listDevices(true, { backgroundRefresh: true, localBoard: emptyBoard })
      const devicesSync = await cluster.listDevices(true, { backgroundRefresh: false, localBoard: emptyBoard })
      const projects = await cluster.listProjects('*')
      await new Promise(resolve => setTimeout(resolve, 20))

      expect(requests).toEqual([])
      expect(devicesBg).toHaveLength(3)
      expect(devicesSync).toHaveLength(3)
      expect(devicesSync.filter(d => !d.isSelf).every(d => d.canDispatch === false)).toBe(true)
      expect(projects).toEqual([])
    },
  )

  it('still probes online peers when selfRole is trusted or root', async () => {
    const requests: Array<{ deviceId: string; op: BrokerReqOp }> = []
    const peerA = makeDeviceSummary('peer-a', 'node-a')
    const pool: HostRemotePeerPool = {
      listSummaries: () => [peerA],
      getSummary: id => (id === 'peer-a' ? peerA : undefined),
      isOnline: () => true,
      hasFeature: (_id, feat) => BROKER_FEATURES.includes(feat),
      ensureConnected: async () => true,
      request: async (deviceId, op) => {
        requests.push({ deviceId, op })
        return {
          deviceId,
          hostname: 'node-a',
          managedProjects: ['/srv/app'],
          board: {
            generatedAt: '2026-12-10T00:00:00.000Z',
            scope: { kind: 'device' },
            activeTasks: [],
            pendingDecisions: [],
            pendingTaskConfirmations: [],
            enabledCronsCount: 0,
            projectOverviews: [],
          },
        } as never
      },
    }
    const emptyBoard: HostAgentStateBoard = {
      generatedAt: '2026-12-10T00:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      pendingTaskConfirmations: [],
      enabledCronsCount: 0,
    }
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-trusted',
      getSelfHostname: () => 'admin-node',
      getSelfRole: () => 'member',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => emptyBoard,
      getPeerPool: () => pool,
      logger: silentLogger,
    })

    const devices = await cluster.listDevices(true, { localBoard: emptyBoard })
    expect(requests).toEqual([{ deviceId: 'peer-a', op: 'hostAgent.remote.board' }])
    expect(devices.find(d => d.deviceId === 'peer-a')?.managedProjectsCount).toBe(1)
  })

  it.each(['notifyBoardMutated', 'onTaskArchived', 'onTaskCopyApplied'] as const)(
    'broadcasts state_board when %s is invoked',
    async method => {
      const root = makeRoot(`starhive-board-mut-${method}-`)
      const events: string[] = []
      const manager = new HostAgentManager({
        brokerRoot: root,
        hostname: 'self-host',
        getChat: () => ({ dispatch: async () => ({}) } as unknown as ChatManager),
        listManagedProjects: () => [],
        listLlmModels: () => [],
        resolveLlmRoute: () => ({ ok: false, reason: 'none' }),
        publishEvent: body => {
          events.push(body.event.type)
          return true
        },
        broadcastDebounceMs: 20,
        logger: silentLogger,
      })

      if (method === 'notifyBoardMutated') manager.notifyBoardMutated()
      else if (method === 'onTaskArchived') manager.onTaskArchived('chat-archived-1')
      else manager.onTaskCopyApplied('chat-copy-1')

      await new Promise(resolve => setTimeout(resolve, 60))
      expect(events).toContain('state_board')
      manager.stop()
    },
  )
})
