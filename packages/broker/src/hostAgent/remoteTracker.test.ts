import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { BrokerEvtBody, HostAgentPendingDecision, HostAgentTaskDigest } from '@starhive/protocol'

import { PeerPoolEventHub, type PeerPoolEventListener } from '../mesh/peerPoolEvents.js'
import type { HostControlEvent } from './eventBus.js'
import type { HostRemoteCluster, HostRemotePeerPool } from './remoteCluster.js'
import { RemoteTaskTracker, type TrackedRemoteTask } from './remoteTracker.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeTaskDigest(overrides: Partial<HostAgentTaskDigest> = {}): HostAgentTaskDigest {
  return {
    chatId: 'rem-chat-1',
    title: '远端任务 1',
    engine: 'agy',
    projectPath: '/srv/app',
    turnState: 'idle',
    updatedAt: '2026-12-31T01:00:00.000Z',
    ...overrides,
  }
}

function makeDecision(overrides: Partial<HostAgentPendingDecision> = {}): HostAgentPendingDecision {
  return {
    chatId: 'rem-chat-1',
    taskTitle: '远端任务 1',
    projectPath: '/srv/app',
    kind: 'question',
    requestId: 'q-100',
    summary: '是否继续执行迁移？',
    createdAt: '2026-12-31T01:00:00.000Z',
    ...overrides,
  }
}

function createHarness(opts: {
  brokerRoot: string
  getRemoteBoard: (deviceId: string) => Promise<{
    deviceId: string
    hostname: string
    managedProjects: string[]
    board: {
      generatedAt: string
      scope: { kind: 'device' }
      activeTasks: HostAgentTaskDigest[]
      pendingDecisions: HostAgentPendingDecision[]
      enabledCronsCount: number
    }
  }>
}) {
  const hub = new PeerPoolEventHub()
  const events: HostControlEvent[] = []
  const pool: HostRemotePeerPool = {
    listSummaries: () => [],
    getSummary: () => undefined,
    isOnline: () => true,
    hasFeature: () => true,
    ensureConnected: async () => true,
    request: vi.fn(),
    addEventListener: (listener: PeerPoolEventListener) => hub.add(listener),
  }
  const cluster = {
    selfDeviceId: 'dev-self',
    resolveHostname: (id: string) => (id === 'dev-remote' ? 'worker-1' : id),
    invalidatePeerCache: vi.fn(),
    getRemoteBoard: vi.fn(async (deviceId: string) => opts.getRemoteBoard(deviceId)),
  } as unknown as HostRemoteCluster

  const tracker = new RemoteTaskTracker({
    brokerRoot: opts.brokerRoot,
    cluster,
    getPeerPool: () => pool,
    onControlEvent: ev => events.push(ev),
    now: () => new Date('2026-12-31T01:00:00.000Z'),
  })
  tracker.ensureAttached()
  return { tracker, hub, events, cluster }
}

describe('RemoteTaskTracker decision_needed deduplication & persistence', () => {
  it('suppresses duplicate task.decision_needed across reconnects and Broker restarts, and notifies on new or re-blocked decisions', async () => {
    const root = makeTempDir('starhive-remote-tracker-dedupe-')
    let remoteDecisions: HostAgentPendingDecision[] = [makeDecision({ kind: 'question', requestId: 'q-1' })]
    const getRemoteBoard = async (deviceId: string) => ({
      deviceId,
      hostname: 'worker-1',
      managedProjects: ['/srv/app'],
      board: {
        generatedAt: '2026-12-31T01:00:00.000Z',
        scope: { kind: 'device' as const },
        activeTasks: [makeTaskDigest({ blockedKind: remoteDecisions[0]?.kind })],
        pendingDecisions: remoteDecisions,
        enabledCronsCount: 0,
      },
    })

    // 1. 实时收到 question_req 后持久化 reportedDecisionKeys；重复同 req 与多次重连对账均静默跳过
    const h1 = createHarness({ brokerRoot: root, getRemoteBoard })
    h1.tracker.track({
      deviceId: 'dev-remote',
      chatId: 'rem-chat-1',
      projectPath: '/srv/app',
      title: '远端任务 1',
      relation: 'owner',
    })
    const qReq: BrokerEvtBody<'chat.event'> = {
      chatId: 'rem-chat-1',
      seq: 10,
      event: {
        type: 'question_req',
        requestId: 'q-1',
        ownerRef: 'main',
        questions: [{ key: 'k1', question: '确认执行？', multiSelect: false, allowOther: true, required: true, options: [] }],
      },
    }
    h1.hub.emit('onChatEvent', 'dev-remote', qReq)
    h1.hub.emit('onChatEvent', 'dev-remote', qReq)
    expect(h1.events.filter(e => e.source === 'task.decision_needed')).toHaveLength(1)

    await h1.tracker.reconcilePeer('dev-remote')
    await h1.tracker.reconcilePeer('dev-remote')
    expect(h1.events.filter(e => e.source === 'task.decision_needed')).toHaveLength(1)

    const storePath = join(root, 'state', 'host-agents', 'device-self', 'tracked-remote-tasks.json')
    const persisted = JSON.parse(readFileSync(storePath, 'utf8')) as TrackedRemoteTask[]
    expect(persisted[0]?.reportedDecisionKeys).toEqual(['question:q-1'])
    h1.tracker.stop()

    // 2. 模拟 Broker 热重启：从磁盘恢复追踪表后触发 onPeerConnected / reconcilePeer，同一未决决策不重复推送
    const h2 = createHarness({ brokerRoot: root, getRemoteBoard })
    await h2.tracker.reconcilePeer('dev-remote')
    expect(h2.events.filter(e => e.source === 'task.decision_needed')).toHaveLength(0)

    // 3. 新 requestId（含 approval）出现时正常推送，旧 q-1 不重推，且再次重连后两者均不重推
    remoteDecisions = [
      makeDecision({ kind: 'question', requestId: 'q-1' }),
      makeDecision({ kind: 'approval', requestId: 'ap-2', summary: '允许写入配置' }),
    ]
    await h2.tracker.reconcilePeer('dev-remote')
    const afterNew = h2.events.filter(e => e.source === 'task.decision_needed')
    expect(afterNew).toHaveLength(1)
    expect(afterNew[0]?.requestId).toBe('ap-2')
    expect(h2.tracker.list()[0]?.reportedDecisionKeys).toEqual(['question:q-1', 'approval:ap-2'])

    await h2.tracker.reconcilePeer('dev-remote')
    expect(h2.events.filter(e => e.source === 'task.decision_needed')).toHaveLength(1)

    // 4. 实时 question_res 清理已解决键；随后再次阻塞（新 req 或复用 req）均可正常推送
    h2.hub.emit('onChatEvent', 'dev-remote', {
      chatId: 'rem-chat-1',
      seq: 11,
      event: { type: 'question_res', requestId: 'q-1', status: 'answered', by: 'user' },
    })
    expect(h2.tracker.list()[0]?.reportedDecisionKeys).toEqual(['approval:ap-2'])

    // 5. 断线期间决策全部解决后，reconcilePeer 自动裁剪清空 reportedDecisionKeys，防状态膨胀
    remoteDecisions = []
    await h2.tracker.reconcilePeer('dev-remote')
    expect(h2.tracker.list()[0]?.reportedDecisionKeys).toBeUndefined()

    // 决策解除后再次阻塞（即使复用同 requestId）也会正常推送一次
    remoteDecisions = [makeDecision({ kind: 'question', requestId: 'q-1' })]
    await h2.tracker.reconcilePeer('dev-remote')
    const afterReblock = h2.events.filter(e => e.source === 'task.decision_needed')
    expect(afterReblock).toHaveLength(2)
    expect(afterReblock[1]?.requestId).toBe('q-1')
    h2.tracker.stop()
  })

  it('loads legacy tracked-remote-tasks.json without reportedDecisionKeys smoothly and prunes resolved keys via collectBoardOverlay', async () => {
    const root = makeTempDir('starhive-remote-tracker-legacy-')
    let remoteDecisions: HostAgentPendingDecision[] = [makeDecision({ kind: 'approval', requestId: 'ap-legacy' })]
    const getRemoteBoard = async (deviceId: string) => ({
      deviceId,
      hostname: 'worker-1',
      managedProjects: ['/srv/app'],
      board: {
        generatedAt: '2026-12-31T01:00:00.000Z',
        scope: { kind: 'device' as const },
        activeTasks: [makeTaskDigest()],
        pendingDecisions: remoteDecisions,
        enabledCronsCount: 0,
      },
    })

    // 写入旧版（无 reportedDecisionKeys）持久化文件，验证升级平滑兼容
    const legacyHarness = createHarness({ brokerRoot: root, getRemoteBoard })
    legacyHarness.tracker.track({
      deviceId: 'dev-remote',
      chatId: 'rem-chat-1',
      projectPath: '/srv/app',
      title: '旧版任务',
      relation: 'owner',
    })
    legacyHarness.tracker.stop()

    const storePath = join(root, 'state', 'host-agents', 'device-self', 'tracked-remote-tasks.json')
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as Array<Record<string, unknown>>
    delete raw[0]!.reportedDecisionKeys
    writeFileSync(storePath, JSON.stringify(raw), 'utf8')

    // 重载后首次对账推送一次并落盘，再次对账静默跳过
    const h = createHarness({ brokerRoot: root, getRemoteBoard })
    expect(h.tracker.list()[0]?.reportedDecisionKeys).toBeUndefined()
    await h.tracker.reconcilePeer('dev-remote')
    await h.tracker.reconcilePeer('dev-remote')
    expect(h.events.filter(e => e.source === 'task.decision_needed')).toHaveLength(1)
    expect(h.tracker.list()[0]?.reportedDecisionKeys).toEqual(['approval:ap-legacy'])

    // collectBoardOverlay 发现远端决策已解除时同步裁剪清理
    remoteDecisions = []
    await h.tracker.collectBoardOverlay()
    expect(h.tracker.list()[0]?.reportedDecisionKeys).toBeUndefined()
    h.tracker.stop()
  })
})
