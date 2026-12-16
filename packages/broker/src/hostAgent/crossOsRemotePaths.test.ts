import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { writeChatMeta } from '../chat/log.js'
import { matchSafeDeviceWorkspacePath } from './deviceWorkspace.js'

import type {
  BrokerFeature,
  BrokerReqBody,
  BrokerReqOp,
  BrokerResBody,
  DeviceSummary,
  HostAgentStateBoard,
} from '@starhive/protocol'

import { TaskConfirmationStore } from './confirmationStore.js'
import { formatEventBatchSummary, HostEventBus, type HostEventBatch } from './eventBus.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteCoordinator } from './remoteCoordinator.js'
import { HostRemoteRpcHandler, canAccessRemoteDeviceWorkspace } from './remoteRpcHandler.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { normalizeProjectPath } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'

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

function makeEmptyBoard(overviews: HostAgentStateBoard['projectOverviews'] = []): HostAgentStateBoard {
  return {
    scope: { kind: 'device' },
    generatedAt: '2026-12-15T00:00:00.000Z',
    activeTasks: [],
    pendingDecisions: [],
    enabledCronsCount: 0,
    projectOverviews: overviews,
  }
}

function makeSummary(deviceId: string, hostname: string, os: string): DeviceSummary {
  return {
    deviceId,
    hostname,
    os,
    arch: 'x64',
    status: 'online',
    version: '1.0.0',
    lastSeenAt: '2026-12-15T00:00:00.000Z',
  }
}

function makeFakePool(input: {
  summaries: DeviceSummary[]
  features: Record<string, BrokerFeature[]>
  onRequest: <T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
  ) => Promise<BrokerResBody<T>>
}): HostRemotePeerPool {
  const byId = new Map(input.summaries.map(s => [s.deviceId, s]))
  return {
    listSummaries: () => input.summaries,
    getSummary: id => byId.get(id),
    isOnline: id => byId.has(id),
    hasFeature: (id, feat) => (input.features[id] ?? []).includes(feat),
    ensureConnected: async id => byId.has(id),
    request: (id, op, body) => input.onRequest(id, op, body),
  }
}

describe('cross-OS remote projectPath handling', () => {
  it('preserves remote Windows drive/UNC and POSIX paths in listProjects and extracts projectName accurately', async () => {
    const winDeviceId = 'b8cb71b4-596c-41b5-b9eb-1305bee5a459'
    const winMeshOnlyId = 'win-mesh-only'
    const linuxDeviceId = 'linux-node-1'

    const pool = makeFakePool({
      summaries: [
        makeSummary(winDeviceId, 'win-vm1', 'win32'),
        makeSummary(winMeshOnlyId, 'win-legacy', 'win32'),
        makeSummary(linuxDeviceId, 'linux-box', 'linux'),
      ],
      features: {
        [winDeviceId]: ['hostAgent.remote.v1', 'mesh.v1'],
        [winMeshOnlyId]: ['mesh.v1'],
        [linuxDeviceId]: ['hostAgent.remote.v1', 'mesh.v1'],
      },
      onRequest: async (deviceId, op) => {
        if (deviceId === winDeviceId && op === 'hostAgent.remote.board') {
          return {
            deviceId: winDeviceId,
            hostname: 'win-vm1',
            managedProjects: [
              'C:\\Users\\alice\\qmt-diag',
              'C:/Users/alice/demo/',
              '\\\\filesrv\\code\\shared-repo\\',
            ],
            board: makeEmptyBoard([
              {
                hostId: 'device:self',
                projectPath: 'C:\\Users\\alice\\qmt-diag',
                activeTasks: 2,
                blockedDecisions: 1,
                enabledCrons: 0,
              },
            ]),
          } as never
        }
        if (deviceId === winMeshOnlyId && op === 'projects.list') {
          return {
            projects: [
              { path: 'D:\\Work\\quant-core\\', addedAt: '2026-12-15T00:00:00.000Z' },
            ],
          } as never
        }
        if (deviceId === linuxDeviceId && op === 'hostAgent.remote.board') {
          return {
            deviceId: linuxDeviceId,
            hostname: 'linux-box',
            managedProjects: ['/home/user/starhive/'],
            board: makeEmptyBoard(),
          } as never
        }
        throw new Error(`unexpected rpc ${deviceId}:${op}`)
      },
    })

    const cluster = new HostRemoteCluster({
      selfDeviceId: 'self-linux',
      getSelfHostname: () => 'dev-linux',
      listLocalManagedProjects: () => ['/srv/local-repo'],
      getLocalDeviceBoard: async () => makeEmptyBoard(),
      getPeerPool: () => pool,
    })

    const winProjects = await cluster.listProjects(winDeviceId)
    expect(winProjects).toEqual([
      expect.objectContaining({
        deviceId: winDeviceId,
        projectPath: '\\\\filesrv\\code\\shared-repo',
        projectName: 'shared-repo',
      }),
      expect.objectContaining({
        deviceId: winDeviceId,
        projectPath: 'C:\\Users\\alice\\demo',
        projectName: 'demo',
      }),
      expect.objectContaining({
        deviceId: winDeviceId,
        projectPath: 'C:\\Users\\alice\\qmt-diag',
        projectName: 'qmt-diag',
        activeTasks: 2,
        blockedDecisions: 1,
      }),
    ])
    for (const p of winProjects) {
      expect(p.projectPath).not.toContain(process.cwd())
    }

    const legacyProjects = await cluster.listProjects(winMeshOnlyId)
    expect(legacyProjects).toEqual([
      expect.objectContaining({
        projectPath: 'D:\\Work\\quant-core',
        projectName: 'quant-core',
      }),
    ])

    const linuxProjects = await cluster.listProjects(linuxDeviceId)
    expect(linuxProjects).toEqual([
      expect.objectContaining({
        projectPath: '/home/user/starhive',
        projectName: 'starhive',
      }),
    ])
  })

  it('passes remote Windows/POSIX projectPath through create_task and enforces whitelist strictly', async () => {
    const targetRoot = makeRoot('starhive-win-target-')
    const createdCalls: Array<{ projectPath: string; title: string }> = []
    const fakeBridge = {
      buildStateBoard: async () => makeEmptyBoard(),
      createTask: async (input: { projectPath: string; title: string }) => {
        createdCalls.push({ projectPath: input.projectPath, title: input.title })
        return { chatId: 'task00000001', projectPath: input.projectPath }
      },
    } as unknown as HostTaskBridge

    const rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: targetRoot,
      selfDeviceId: 'win-vm1-id',
      hostname: 'win-vm1',
      taskBridge: fakeBridge,
      confirmations: new TaskConfirmationStore(targetRoot),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'win-vm1-id', hasActivePeer: () => true }),
      listManagedProjects: () => ['C:\\Users\\alice\\qmt-diag', '/home/user/repo'],
      delegateLocalHost: async () => ({ ok: true, text: 'ok' }),
    })

    const caller = { peer: { deviceId: 'linux-caller', role: 'root' as const } }
    const createdWin = (await rpcHandler.dispatch(
      'hostAgent.remote.taskCreate',
      {
        projectPath: 'C:/Users/alice/qmt-diag/',
        title: '诊断 Windows 项目',
        prompt: '检查日志',
      },
      caller,
    )) as { chatId: string; projectPath: string }
    expect(createdWin.projectPath).toBe('C:\\Users\\alice\\qmt-diag')
    expect(createdCalls[0]?.projectPath).toBe('C:\\Users\\alice\\qmt-diag')

    const createdPosix = (await rpcHandler.dispatch(
      'hostAgent.remote.taskCreate',
      {
        projectPath: '/home/user/repo/',
        title: '诊断 POSIX 项目',
        prompt: '检查日志',
      },
      caller,
    )) as { chatId: string; projectPath: string }
    expect(createdPosix.projectPath).toBe('/home/user/repo')

    await expect(
      rpcHandler.dispatch(
        'hostAgent.remote.taskCreate',
        {
          projectPath: 'C:\\Users\\alice\\qmt-diag\\..\\secret',
          title: '越权路径穿越',
          prompt: '应被拒绝',
        },
        caller,
      ),
    ).rejects.toThrow('不在目标节点已托管项目白名单中')
  })

  it('filters remote tasks/decisions/confirmations and formats state board & events with cross-OS basenames', async () => {
    const root = makeRoot('starhive-coord-crossos-')
    const winDeviceId = 'win-vm1-id'
    const winProject = 'C:\\Users\\alice\\qmt-diag'
    const confirmations = new TaskConfirmationStore(root)

    const pool = makeFakePool({
      summaries: [makeSummary(winDeviceId, 'win-vm1', 'win32')],
      features: { [winDeviceId]: ['hostAgent.remote.v1', 'mesh.v1'] },
      onRequest: async (_id, op) => {
        if (op === 'hostAgent.remote.board') {
          return {
            deviceId: winDeviceId,
            hostname: 'win-vm1',
            managedProjects: [winProject],
            board: {
              ...makeEmptyBoard(),
              activeTasks: [
                {
                  chatId: 'remtask00001',
                  title: '修复 Windows 诊断脚本',
                  engine: 'claude',
                  projectPath: winProject,
                  turnState: 'idle',
                  updatedAt: '2026-12-15T01:00:00.000Z',
                },
              ],
              pendingDecisions: [
                {
                  chatId: 'remtask00001',
                  taskTitle: '修复 Windows 诊断脚本',
                  projectPath: winProject,
                  kind: 'question',
                  requestId: 'req-1',
                  summary: '是否重启服务？',
                  createdAt: '2026-12-15T01:00:00.000Z',
                },
              ],
            },
          } as never
        }
        throw new Error(`unexpected op ${op}`)
      },
    })

    const coord = new HostRemoteCoordinator({
      brokerRoot: root,
      hostname: 'linux-host',
      taskBridge: {
        buildStateBoard: async () => makeEmptyBoard(),
      } as unknown as HostTaskBridge,
      confirmations,
      listManagedProjects: () => [],
      publishControlEvent: () => undefined,
      onBoardInvalidated: () => undefined,
      onRemoteArchived: () => undefined,
      delegateLocalHost: async () => ({ ok: true, text: 'ok' }),
      remote: {
        selfDeviceId: 'linux-self',
        getSelfHostname: () => 'linux-host',
        getPeerPool: () => pool,
      },
      now: () => new Date('2026-12-15T01:05:00.000Z'),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    })

    coord.tracker.track({
      deviceId: winDeviceId,
      deviceHostname: 'win-vm1',
      chatId: 'remtask00001',
      projectPath: winProject,
      title: '修复 Windows 诊断脚本',
      relation: 'owner',
    })

    // 使用斜杠与大小写变体过滤远端任务与待决策
    const board = await coord.buildEnrichedBoard({ kind: 'device' }, 'c:/Users/alice/qmt-diag/')
    expect(board.activeTasks).toHaveLength(1)
    expect(board.activeTasks[0]?.projectPath).toBe(winProject)
    expect(board.pendingDecisions).toHaveLength(1)
    expect(board.pendingDecisions[0]?.projectPath).toBe(winProject)

    const rendered = renderLayer2LiveStateBoard({
      board,
      crons: [],
    })
    expect(rendered).toContain('[远端:win-vm1|win-vm1-id] [qmt-diag]')
    expect(rendered).not.toContain('[C:\\Users\\alice\\qmt-diag]')

    // EventBus 接收远端 Windows 路径事件不拼 CWD 且正确提取 basename
    const flushed: HostEventBatch[] = []
    const bus = new HostEventBus({
      coalesceWindowMs: 0,
      onFlush: batch => {
        flushed.push(batch)
      },
    })
    bus.publish({
      scope: { kind: 'device' },
      source: 'task.completed',
      deviceId: winDeviceId,
      deviceHostname: 'win-vm1',
      projectPath: 'C:/Users/alice/qmt-diag/',
      chatId: 'remtask00001',
      summary: '远端任务完成',
      at: '2026-12-15T01:05:00.000Z',
    })
    bus.flushNow()
    expect(flushed).toHaveLength(1)
    expect(flushed[0]?.events[0]?.projectPath).toBe(winProject)
    expect(formatEventBatchSummary(flushed[0]!.events)).toBe(
      '[task.completed] [qmt-diag] 远端任务完成',
    )

    // normalizeProjectPath 对跨 OS 绝对路径绝不拼 CWD
    expect(normalizeProjectPath('C:\\Users\\alice\\qmt-diag')).toBe('C:\\Users\\alice\\qmt-diag')
    expect(normalizeProjectPath('/home/user/repo/')).toBe('/home/user/repo')

    coord.stop()
    bus.stop()
  })

  it('allows controlled device-workspace (including Windows paths) only for root/trusted peers and blocks untrusted, traversal, and symlink escape', async () => {
    const root = makeRoot('starhive-dw-rpc-')
    const dwDir = join(root, 'state', 'device-workspace')
    mkdirSync(dwDir, { recursive: true })
    await writeChatMeta(root, {
      chatId: 'dwtask0001',
      title: '设备巡检',
      kind: 'task',
      engine: 'claude',
      mode: 'bypassPermissions',
      cwd: dwDir,
      projectPath: dwDir,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
    })

    const calledOps: string[] = []
    const fakeBridge = {
      buildStateBoard: async () => makeEmptyBoard(),
      getTaskDetail: async (chatId: string) => { calledOps.push(`detail:${chatId}`); return { chatId, title: '设备巡检', projectPath: dwDir } },
      createTask: async (input: { projectPath: string }) => { calledOps.push(`create:${input.projectPath}`); return { chatId: 'dw-new', projectPath: input.projectPath } },
      sendToTask: async (input: { chatId: string }) => { calledOps.push(`send:${input.chatId}`); return { ok: true } },
      stopTask: async (chatId: string) => { calledOps.push(`stop:${chatId}`); return { ok: true } },
      archiveTask: async (chatId: string) => { calledOps.push(`archive:${chatId}`); return { ok: true } },
      answerDecision: async (input: { chatId: string }) => { calledOps.push(`answer:${input.chatId}`); return { ok: true } },
      resumeTaskDelivery: async (input: { chatId: string }) => { calledOps.push(`resume:${input.chatId}`); return { ok: true, resumed: true, chatId: input.chatId } },
    } as unknown as HostTaskBridge

    const rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: root,
      selfDeviceId: 'win-self',
      hostname: 'ivo-win',
      taskBridge: fakeBridge,
      confirmations: new TaskConfirmationStore(root),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'win-self', hasActivePeer: () => true }),
      listManagedProjects: () => ['C:\\Users\\alice\\repo'],
      delegateLocalHost: async () => ({ ok: true, text: 'ok' }),
      isAuthorizedBotCaller: () => true,
    })

    const trustedCaller = {
      peer: { deviceId: 'dev-root', role: 'trusted' as const },
    }
    const untrustedCaller = {
      peer: { deviceId: 'dev-edge', role: 'untrusted' as const },
    }

    // root/trusted 放行 device-workspace 全套跨节点操作
    await expect(rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwtask0001' }, trustedCaller)).resolves.toMatchObject({ detail: { chatId: 'dwtask0001' } })
    await expect(rpcHandler.dispatch('hostAgent.remote.taskSend', { chatId: 'dwtask0001', text: 'ping' }, trustedCaller)).resolves.toEqual({ ok: true })
    await expect(rpcHandler.dispatch('hostAgent.remote.taskStop', { chatId: 'dwtask0001' }, trustedCaller)).resolves.toEqual({ ok: true })
    await expect(rpcHandler.dispatch('hostAgent.remote.taskArchive', { chatId: 'dwtask0001' }, trustedCaller)).resolves.toEqual({ ok: true })
    await expect(rpcHandler.dispatch('hostAgent.remote.taskAnswer', { chatId: 'dwtask0001', kind: 'approval', requestId: 'r1', decision: 'once' }, trustedCaller)).resolves.toEqual({ ok: true })
    await expect(rpcHandler.dispatch('hostAgent.remote.taskResumeDelivery', { chatId: 'dwtask0001' }, trustedCaller)).resolves.toMatchObject({ ok: true, resumed: true })
    expect(calledOps).toEqual(expect.arrayContaining(['detail:dwtask0001', 'send:dwtask0001', 'stop:dwtask0001', 'archive:dwtask0001', 'answer:dwtask0001', 'resume:dwtask0001']))

    // untrusted 即使带 callerBotId 也严格拒绝访问 device-workspace 任务
    await expect(
      rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwtask0001', callerBotId: 'bot:scn_edge' }, untrustedCaller),
    ).rejects.toThrow('不在目标节点已托管项目白名单中')

    // 统一鉴权函数契约：当前仅 root/trusted 放行，完整接收 peerDeviceId / callerBotId / taskOrchestrator 便于后续扩展委托授权
    expect(canAccessRemoteDeviceWorkspace({ peerDeviceId: 'dev-root', peerRole: 'root', callerBotId: 'bot:scn_infra', op: 'hostAgent.remote.taskDetail' })).toBe(true)
    expect(canAccessRemoteDeviceWorkspace({ peerDeviceId: 'dev-trusted', peerRole: 'trusted', callerBotId: 'bot:scn_infra', op: 'hostAgent.remote.taskDetail' })).toBe(true)
    expect(canAccessRemoteDeviceWorkspace({ peerDeviceId: 'dev-edge', peerRole: 'untrusted', callerBotId: 'bot:scn_edge', op: 'hostAgent.remote.taskDetail' })).toBe(false)

    // Windows 路径变体放行 & 路径穿越/软链逃逸拦截
    const winRoot = 'C:\\Users\\alice\\.local\\share\\starhive-broker2'
    expect(matchSafeDeviceWorkspacePath(winRoot, 'c:/Users/alice/.local/share/starhive-broker2/state/device-workspace/')).not.toBeNull()
    expect(matchSafeDeviceWorkspacePath(winRoot, 'C:\\Users\\alice\\.local\\share\\starhive-broker2\\state\\device-workspace\\..\\secrets')).toBeNull()

    const escapeRoot = makeRoot('starhive-dw-symlink-')
    mkdirSync(join(escapeRoot, 'state'), { recursive: true })
    symlinkSync(join(escapeRoot, 'state'), join(escapeRoot, 'state', 'device-workspace'))
    expect(matchSafeDeviceWorkspacePath(escapeRoot, join(escapeRoot, 'state', 'device-workspace'))).toBeNull()
  })
})
