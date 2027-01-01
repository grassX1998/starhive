import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  foldPlanMissionTasks,
  type HostAgentPendingDecision,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
} from '@starhive/protocol'

import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { RemoteTaskTracker } from './remoteTracker.js'
import type { HostRemoteCluster, HostRemotePeerPool } from './remoteCluster.js'

const GLU_PROJECT = '/srv/glu-research'
const REMOTE_DEVICE_ID = 'dev-glu-gpu'
const REMOTE_HOST = 'glu-worker-01'
const NOW_ISO = '2026-12-30T10:00:00.000Z'

const tempDirs: string[] = []
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-remote-plan-mission-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeBoard(
  activeTasks: HostAgentTaskDigest[],
  pendingDecisions: HostAgentPendingDecision[] = [],
): HostAgentStateBoard {
  return {
    generatedAt: NOW_ISO,
    scope: { kind: 'device' },
    activeTasks,
    pendingDecisions,
    enabledCronsCount: 0,
  }
}

function makeOnlinePool(onlineRef: { online: boolean }): HostRemotePeerPool {
  return {
    isOnline: () => onlineRef.online,
    addEventListener: () => () => undefined,
    acquireKeepAlive: vi.fn(),
    releaseKeepAlive: vi.fn(),
  } as unknown as HostRemotePeerPool
}

describe('RemoteTaskTracker & RemoteRpcHandler: cross-node Plan↔Mission tracking (glu-research)', () => {
  it('auto-expands linked Mission in RemoteRpcHandler.handleBoard and folds Plan↔Mission on overlay + offline fallback', async () => {
    const brokerRoot = makeTempDir()
    const planDigest: HostAgentTaskDigest = {
      chatId: 'planglu00001',
      title: 'glu-research 9 阶段联合方案',
      engine: 'agy',
      projectPath: GLU_PROJECT,
      turnState: 'idle',
      taskIntent: 'plan',
      managedMissionId: 'missglu00001',
      updatedAt: NOW_ISO,
    }
    const missionDigest: HostAgentTaskDigest = {
      chatId: 'missglu00001',
      title: 'glu-research 9 阶段 Mission',
      engine: 'agy',
      projectPath: GLU_PROJECT,
      turnState: 'idle',
      taskKind: 'orchestrator',
      ownerPlanChatId: 'planglu00001',
      missionProgress: {
        phase: 'running',
        doneMilestones: 0,
        totalMilestones: 0,
        activeChildCount: 1,
        autoAdvanceEnabled: true,
        doneStages: 2,
        totalStages: 9,
        runningStages: 1,
      },
      updatedAt: NOW_ISO,
    }
    const unrelatedTask: HostAgentTaskDigest = {
      chatId: 'other0000001',
      title: '其他无关任务',
      engine: 'agy',
      projectPath: GLU_PROJECT,
      turnState: 'idle',
      updatedAt: NOW_ISO,
    }

    // 真实 HostRemoteRpcHandler（模拟远端 glu-worker-01 节点）
    const remoteHandler = new HostRemoteRpcHandler({
      brokerRoot,
      selfDeviceId: REMOTE_DEVICE_ID,
      hostname: REMOTE_HOST,
      taskBridge: {
        buildStateBoard: vi.fn(async () => makeBoard([planDigest, missionDigest, unrelatedTask])),
      } as never,
      confirmations: {} as never,
      listManagedProjects: () => [GLU_PROJECT],
      ownerGuard: { markOwnerSeen: vi.fn() } as never,
    })

    const requestedChatIdBatches: Array<string[] | undefined> = []
    const onlineState = { online: true }
    const cluster = {
      selfDeviceId: 'dev-local',
      resolveHostname: () => REMOTE_HOST,
      invalidatePeerCache: vi.fn(),
      getRemoteBoard: vi.fn(async (_deviceId: string, opts?: { chatIds?: string[] }) => {
        requestedChatIdBatches.push(opts?.chatIds)
        return remoteHandler.dispatch(
          'hostAgent.remote.board',
          { ...(opts?.chatIds !== undefined ? { chatIds: opts.chatIds } : {}) },
          { peer: { deviceId: 'dev-local', role: 'member' } },
        )
      }),
    } as unknown as HostRemoteCluster

    const tracker = new RemoteTaskTracker({
      brokerRoot,
      cluster,
      getPeerPool: () => makeOnlinePool(onlineState),
      onControlEvent: vi.fn(),
      now: () => new Date(NOW_ISO),
    })

    // 1. 仅追踪远端 Plan（模拟在远端创建 Plan 后，Plan 在远端本地 propose_mission 孵化出 missglu00001）
    tracker.track({
      deviceId: REMOTE_DEVICE_ID,
      deviceHostname: REMOTE_HOST,
      chatId: 'planglu00001',
      projectPath: GLU_PROJECT,
      title: 'glu-research 9 阶段联合方案',
      engine: 'agy',
      relation: 'owner',
    })

    const overlay = await tracker.collectBoardOverlay()
    // 新版远端 handleBoard 1 RTT 即同时带回关联 Mission，无关任务不泄露
    expect(requestedChatIdBatches).toEqual([['planglu00001']])
    expect(overlay.activeTasks.map(t => t.chatId).sort()).toEqual(['missglu00001', 'planglu00001'])

    // 2. 自动以 relation='owner' 纳入追踪并持久化绑定字段
    expect(tracker.isOwner(REMOTE_DEVICE_ID, 'missglu00001')).toBe(true)
    const foldedOnline = foldPlanMissionTasks(overlay.activeTasks)
    expect(foldedOnline.items).toHaveLength(1)
    expect(foldedOnline.items[0]?.kind).toBe('composite')
    expect(foldedOnline.items[0]?.plan?.chatId).toBe('planglu00001')
    expect(foldedOnline.items[0]?.mission?.chatId).toBe('missglu00001')
    expect(foldedOnline.items[0]?.defaultFace).toBe('mission')

    // 3. 模拟重启从 tracked-remote-tasks.json 重载，且远端节点临时离线 -> 离线兜底仍完整保真配对不裂卡
    onlineState.online = false
    const reloaded = new RemoteTaskTracker({
      brokerRoot,
      cluster,
      getPeerPool: () => makeOnlinePool(onlineState),
      onControlEvent: vi.fn(),
      now: () => new Date(NOW_ISO),
    })
    const offlineOverlay = await reloaded.collectBoardOverlay()
    expect(offlineOverlay.activeTasks).toHaveLength(2)
    expect(offlineOverlay.activeTasks.every(t => t.turnState === 'offline')).toBe(true)
    const foldedOffline = foldPlanMissionTasks(offlineOverlay.activeTasks)
    expect(foldedOffline.items).toHaveLength(1)
    expect(foldedOffline.items[0]?.kind).toBe('composite')
    expect(foldedOffline.items[0]?.plan?.managedMissionId).toBe('missglu00001')
    expect(foldedOffline.items[0]?.mission?.ownerPlanChatId).toBe('planglu00001')
    expect(foldedOffline.items[0]?.mission?.taskKind).toBe('orchestrator')
  })

  it('auto-fetches missing linked Mission in same batch for legacy peers, supports reverse discovery on reconcilePeer, and avoids repeated polls for archived links', async () => {
    const brokerRoot = makeTempDir()
    const onlineState = { online: true }

    const remoteTasks = new Map<string, HostAgentTaskDigest>([
      [
        'planlegacy01',
        {
          chatId: 'planlegacy01',
          title: 'Plan 方案',
          engine: 'agy',
          projectPath: GLU_PROJECT,
          turnState: 'idle',
          taskIntent: 'plan',
          managedMissionId: 'misslegacy01',
          updatedAt: NOW_ISO,
        },
      ],
      [
        'misslegacy01',
        {
          chatId: 'misslegacy01',
          title: '远端孵化 Mission',
          engine: 'agy',
          projectPath: GLU_PROJECT,
          turnState: 'idle',
          taskKind: 'orchestrator',
          ownerPlanChatId: 'planlegacy01',
          missionProgress: {
            phase: 'waiting_decision',
            doneMilestones: 0,
            totalMilestones: 0,
            activeChildCount: 0,
            autoAdvanceEnabled: true,
            doneStages: 1,
            totalStages: 4,
          },
          updatedAt: NOW_ISO,
        },
      ],
      [
        'planstale001',
        {
          chatId: 'planstale001',
          title: '指向已归档旧 Mission 的 Plan',
          engine: 'agy',
          projectPath: GLU_PROJECT,
          turnState: 'idle',
          taskIntent: 'plan',
          managedMissionId: 'missarchived',
          updatedAt: NOW_ISO,
        },
      ],
    ])
    const remoteDecisions: HostAgentPendingDecision[] = [
      {
        chatId: 'misslegacy01',
        taskTitle: '远端孵化 Mission',
        projectPath: GLU_PROJECT,
        kind: 'question',
        requestId: 'req-m1',
        summary: '确认阶段 2 参数',
        createdAt: NOW_ISO,
      },
    ]

    // 模拟旧版远端（严格只返回请求 chatIds 中的条目，不自动扩展）
    const getRemoteBoard = vi.fn(async (_deviceId: string, opts?: { chatIds?: string[] }) => {
      const wanted = new Set(opts?.chatIds ?? [])
      const activeTasks = [...remoteTasks.values()].filter(t => wanted.has(t.chatId))
      const pendingDecisions = remoteDecisions.filter(d => wanted.has(d.chatId))
      return {
        deviceId: REMOTE_DEVICE_ID,
        hostname: REMOTE_HOST,
        board: makeBoard(activeTasks, pendingDecisions),
        managedProjects: [GLU_PROJECT],
      }
    })

    const cluster = {
      selfDeviceId: 'dev-local',
      resolveHostname: () => REMOTE_HOST,
      invalidatePeerCache: vi.fn(),
      getRemoteBoard,
    } as unknown as HostRemoteCluster

    const tracker = new RemoteTaskTracker({
      brokerRoot,
      cluster,
      getPeerPool: () => makeOnlinePool(onlineState),
      onControlEvent: vi.fn(),
      now: () => new Date(NOW_ISO),
    })

    tracker.track({
      deviceId: REMOTE_DEVICE_ID,
      chatId: 'planlegacy01',
      projectPath: GLU_PROJECT,
      relation: 'owner',
    })
    tracker.track({
      deviceId: REMOTE_DEVICE_ID,
      chatId: 'planstale001',
      projectPath: GLU_PROJECT,
      relation: 'owner',
    })

    // 首次 overlay：首轮仅拉回两个 Plan -> 自动单次同批补拉 ['misslegacy01', 'missarchived']
    const first = await tracker.collectBoardOverlay()
    expect(getRemoteBoard).toHaveBeenCalledTimes(2)
    expect(first.activeTasks.map(t => t.chatId).sort()).toEqual([
      'misslegacy01',
      'planlegacy01',
      'planstale001',
    ])
    expect(first.pendingDecisions.map(d => d.chatId)).toEqual(['misslegacy01'])
    expect(tracker.isOwner(REMOTE_DEVICE_ID, 'misslegacy01')).toBe(true)
    expect(tracker.isOwner(REMOTE_DEVICE_ID, 'missarchived')).toBe(false)

    // 经折叠器配对，planlegacy01 与 misslegacy01 合并为 1 条复合条目
    const folded = foldPlanMissionTasks(first.activeTasks)
    expect(folded.items).toHaveLength(2)
    expect(folded.boundMissionByPlanId.get('planlegacy01')?.chatId).toBe('misslegacy01')

    // 第二次 overlay：misslegacy01 已入追踪表，missarchived 已记入已归档缓存 -> 仅 1 次 RPC 无无效补拉
    getRemoteBoard.mockClear()
    const second = await tracker.collectBoardOverlay()
    expect(getRemoteBoard).toHaveBeenCalledTimes(1)
    expect(second.activeTasks.map(t => t.chatId).sort()).toEqual([
      'misslegacy01',
      'planlegacy01',
      'planstale001',
    ])

    // 反向发现：仅追踪远端 Mission 时，reconcilePeer 自动发现并追踪 ownerPlanChatId
    const reverseTracker = new RemoteTaskTracker({
      brokerRoot: makeTempDir(),
      cluster,
      getPeerPool: () => makeOnlinePool(onlineState),
      onControlEvent: vi.fn(),
      now: () => new Date(NOW_ISO),
    })
    reverseTracker.track({
      deviceId: REMOTE_DEVICE_ID,
      chatId: 'misslegacy01',
      projectPath: GLU_PROJECT,
      taskKind: 'orchestrator',
      relation: 'owner',
    })
    await reverseTracker.reconcilePeer(REMOTE_DEVICE_ID)
    expect(reverseTracker.isOwner(REMOTE_DEVICE_ID, 'planlegacy01')).toBe(true)
  })
})
