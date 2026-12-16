import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DELEGATION_TASK_GRANT_DEFAULT_TTL_MS,
  isDelegationTaskGrantValid,
  type BrokerRequestFrame,
  type DelegationTaskGrant,
  type DeviceSummary,
  type HostAgentStateBoard,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { persistHostChatMeta, readChatMeta, writeChatMeta } from '../chat/log.js'
import { assertPeerRequestAuthorized, createLocalChatMetaResolver } from '../mesh/peerAuthz.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { canAccessRemoteDeviceWorkspace } from './deviceWorkspace.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import type { HostTaskBridge } from './taskBridge.js'
import { bindTaskBotOrchestrator, buildDelegationTaskGrant } from './taskBridgeHelpers.js'

const tempDirs: string[] = []
function makeRoot(prefix = 'starhive-grant-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const GRANTED_AT = '2026-12-16T00:00:00.000Z'
const EXPIRES_AT = new Date(Date.parse(GRANTED_AT) + DELEGATION_TASK_GRANT_DEFAULT_TTL_MS).toISOString()

function makeGrant(overrides: Partial<DelegationTaskGrant> = {}): DelegationTaskGrant {
  return {
    delegationId: 'dlg_abc123',
    granteeDeviceId: 'dev-untrusted',
    granteeBotId: 'bot:host:dev-untrusted',
    scope: 'readonly',
    grantedAt: GRANTED_AT,
    expiresAt: EXPIRES_AT,
    ...overrides,
  }
}

function makeFakeWorkspace(roles: Record<string, 'root' | 'trusted' | 'untrusted' | 'revoked' | 'unknown'>): WorkspaceRuntime {
  return {
    getRoleOf: (id: string) => roles[id] ?? 'unknown',
    isTrustedRole: (id: string) => roles[id] === 'root' || roles[id] === 'trusted',
    getConfig: () => undefined,
    getActiveMemberInfo: (id: string) =>
      roles[id] === 'root' || roles[id] === 'trusted' || roles[id] === 'untrusted'
        ? { deviceId: id, label: id }
        : undefined,
  } as unknown as WorkspaceRuntime
}

function makeFrame(op: string, body: Record<string, unknown>): BrokerRequestFrame {
  return { type: 'req', id: 'req-1', op, body } as unknown as BrokerRequestFrame
}

describe('DelegationTaskGrant issuance, persistence, and validation', () => {
  it('deterministically issues 7d readonly grant for remote delegation and protects it from AgentHost overwrite', async () => {
    const root = makeRoot()
    const dwDir = join(root, 'state', 'device-workspace')
    mkdirSync(dwDir, { recursive: true })
    await writeChatMeta(root, {
      chatId: 'taskgrant01',
      title: '远程委托任务',
      kind: 'task',
      engine: 'claude',
      mode: 'bypassPermissions',
      cwd: dwDir,
      projectPath: dwDir,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
      createdAt: GRANTED_AT,
      updatedAt: GRANTED_AT,
    })

    await bindTaskBotOrchestrator({
      brokerRoot: root,
      chatId: 'taskgrant01',
      selfDeviceId: 'dev-exec',
      hostname: 'exec-node',
      botId: 'bot:host:dev-exec',
      botName: 'exec-node',
      boundAt: GRANTED_AT,
      delegation: {
        delegationId: 'dlg_remote_1',
        callerBotId: 'bot:host:dev-untrusted',
        callerBotName: 'edge-node',
        callerDeviceId: 'dev-untrusted',
      },
    })

    const saved = await readChatMeta(root, 'taskgrant01')
    expect(saved?.delegationGrant).toEqual({
      delegationId: 'dlg_remote_1',
      granteeDeviceId: 'dev-untrusted',
      granteeBotId: 'bot:host:dev-untrusted',
      scope: 'readonly',
      grantedAt: GRANTED_AT,
      expiresAt: EXPIRES_AT,
    })

    // AgentHost 写盘绝不覆写 Broker 托管的 delegationGrant
    const staleHostMeta = { ...saved!, delegationGrant: undefined, updatedAt: '2026-12-16T00:05:00.000Z' }
    delete staleHostMeta.delegationGrant
    const afterHostWrite = await persistHostChatMeta(root, staleHostMeta)
    expect(afterHostWrite.delegationGrant).toEqual(saved?.delegationGrant)

    // 同机委托或未知 callerBotId 不签发 grant
    expect(
      buildDelegationTaskGrant(
        { delegationId: 'dlg_local', callerBotId: 'bot:scn_a', callerBotName: 'A', callerDeviceId: 'dev-exec' },
        'dev-exec',
        GRANTED_AT,
      ),
    ).toBeUndefined()
    expect(
      buildDelegationTaskGrant(
        { delegationId: 'dlg_unk', callerBotId: 'unknown', callerBotName: 'U', callerDeviceId: 'dev-untrusted' },
        'dev-exec',
        GRANTED_AT,
      ),
    ).toBeUndefined()
  })

  it('enforces exact TTL boundary, archived/closed invalidation, and identity matching in isDelegationTaskGrantValid & canAccessRemoteDeviceWorkspace', () => {
    const grant = makeGrant()
    const expiresMs = Date.parse(EXPIRES_AT)

    // 边界：expiresAt - 1ms 放行，expiresAt 立即失效
    expect(
      isDelegationTaskGrantValid({
        grant,
        peerDeviceId: 'dev-untrusted',
        callerBotId: 'bot:host:dev-untrusted',
        op: 'hostAgent.remote.taskDetail',
        nowMs: expiresMs - 1,
      }),
    ).toBe(true)
    expect(
      isDelegationTaskGrantValid({
        grant,
        peerDeviceId: 'dev-untrusted',
        callerBotId: 'bot:host:dev-untrusted',
        op: 'hostAgent.remote.taskDetail',
        nowMs: expiresMs,
      }),
    ).toBe(false)

    // 归档 / 关闭立即失效
    expect(
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: 'dev-untrusted',
        peerRole: 'untrusted',
        callerBotId: 'bot:host:dev-untrusted',
        op: 'hostAgent.remote.taskDetail',
        delegationGrant: grant,
        taskArchived: true,
        nowMs: Date.parse(GRANTED_AT) + 1000,
      }),
    ).toBe(false)
    expect(
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: 'dev-untrusted',
        peerRole: 'untrusted',
        callerBotId: 'bot:host:dev-untrusted',
        op: 'hostAgent.remote.taskDetail',
        delegationGrant: grant,
        taskClosedAt: '2026-12-16T01:00:00.000Z',
        nowMs: Date.parse(GRANTED_AT) + 1000,
      }),
    ).toBe(false)

    // 已吊销 / 未知角色一律拦截，root / trusted 保留全局放行
    expect(
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: 'dev-untrusted',
        peerRole: 'revoked',
        callerBotId: 'bot:host:dev-untrusted',
        op: 'hostAgent.remote.taskDetail',
        delegationGrant: grant,
        nowMs: Date.parse(GRANTED_AT) + 1000,
      }),
    ).toBe(false)
    expect(
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: 'dev-root',
        peerRole: 'root',
        op: 'hostAgent.remote.taskSend',
      }),
    ).toBe(true)
    expect(
      canAccessRemoteDeviceWorkspace({
        peerDeviceId: 'dev-trusted',
        peerRole: 'trusted',
        op: 'hostAgent.remote.taskArchive',
      }),
    ).toBe(true)
  })
})

describe('DelegationTaskGrant end-to-end L1 peerAuthz + L2 HostRemoteRpcHandler enforcement', () => {
  async function setupFixture(nowIso = '2026-12-16T12:00:00.000Z') {
    const root = makeRoot()
    const dwDir = join(root, 'state', 'device-workspace')
    const managedProj = join(root, 'repos', 'app-a')
    mkdirSync(dwDir, { recursive: true })
    mkdirSync(managedProj, { recursive: true })
    const grant = makeGrant()

    const writeTask = async (
      chatId: string,
      projectPath: string,
      extra: Partial<Parameters<typeof writeChatMeta>[1]> = {},
    ) => {
      await writeChatMeta(root, {
        chatId,
        title: chatId,
        kind: 'task',
        engine: 'claude',
        mode: 'bypassPermissions',
        cwd: projectPath,
        projectPath,
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        createdAt: GRANTED_AT,
        updatedAt: GRANTED_AT,
        ...extra,
      })
    }

    await writeTask('dwgranted001', dwDir, { delegationGrant: grant })
    await writeTask('dwother00002', dwDir)
    await writeTask('dwarchived03', dwDir, { delegationGrant: grant, archived: true })
    await writeTask('dwclosed0004', dwDir, { delegationGrant: grant, closedAt: '2026-12-16T06:00:00.000Z' })
    await writeTask('projother005', managedProj)

    const board: HostAgentStateBoard = {
      scope: { kind: 'device' },
      generatedAt: nowIso,
      activeTasks: [
        { chatId: 'dwgranted001', title: 'dwgranted001', engine: 'claude', projectPath: dwDir, turnState: 'running', updatedAt: nowIso },
        { chatId: 'dwother00002', title: 'dwother00002', engine: 'claude', projectPath: dwDir, turnState: 'running', updatedAt: nowIso },
        { chatId: 'projother005', title: 'projother005', engine: 'claude', projectPath: managedProj, turnState: 'idle', updatedAt: nowIso },
      ],
      pendingDecisions: [
        { chatId: 'dwgranted001', taskTitle: 'dwgranted001', projectPath: dwDir, kind: 'question', requestId: 'q1', summary: 'need input', createdAt: nowIso },
        { chatId: 'dwother00002', taskTitle: 'dwother00002', projectPath: dwDir, kind: 'question', requestId: 'q2', summary: 'secret', createdAt: nowIso },
      ],
      enabledCronsCount: 0,
      projectOverviews: [
        { hostId: 'device:self', projectPath: managedProj, activeTasks: 1, blockedDecisions: 0, enabledCrons: 0 },
      ],
    }

    let currentNow = new Date(nowIso)
    const fakeBridge = {
      buildStateBoard: async () => board,
      getTaskDetail: async (chatId: string) => ({ chatId, title: chatId }),
      createTask: async (input: { projectPath: string }) => ({ chatId: 'newtask0001', projectPath: input.projectPath }),
      sendToTask: async () => ({ ok: true }),
      promoteTaskWorkspace: async () => ({ promoted: true, chatId: 'dwgranted001' }),
      stopTask: async () => ({ ok: true }),
      archiveTask: async () => ({ ok: true }),
      answerDecision: async () => ({ ok: true }),
      resumeTaskDelivery: async (input: { chatId: string }) => ({ ok: true, resumed: true, chatId: input.chatId }),
    } as unknown as HostTaskBridge

    const rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: root,
      selfDeviceId: 'dev-exec',
      hostname: 'exec-node',
      taskBridge: fakeBridge,
      confirmations: new TaskConfirmationStore(root),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-exec', hasActivePeer: () => true }),
      listManagedProjects: () => [managedProj],
      delegateLocalHost: async () => ({ ok: true, text: 'ok' }),
      now: () => currentNow,
    })

    const workspace = makeFakeWorkspace({
      'dev-exec': 'trusted',
      'dev-root': 'root',
      'dev-trusted': 'trusted',
      'dev-untrusted': 'untrusted',
      'dev-spoof': 'untrusted',
      'dev-revoked': 'revoked',
    })

    return {
      root,
      dwDir,
      managedProj,
      rpcHandler,
      workspace,
      resolveChatMeta: createLocalChatMetaResolver(root),
      setNow: (iso: string) => { currentNow = new Date(iso) },
      getNowMs: () => currentNow.getTime(),
    }
  }

  it('allows untrusted grantee readonly taskDetail, scoped board(chatIds), and chat.get without exposing sibling tasks or projects', async () => {
    const fx = await setupFixture()
    const untrustedCaller = { peer: { deviceId: 'dev-untrusted', role: 'untrusted' as const } }

    // L1 peerAuthz 放行三个 V1 只读操作
    for (const [op, body] of [
      ['hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }],
      ['hostAgent.remote.board', { chatIds: ['dwgranted001'], callerBotId: 'bot:host:dev-untrusted' }],
      ['chat.get', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }],
    ] as const) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { ...body }),
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-exec',
          workspace: fx.workspace,
          resolveChatMeta: fx.resolveChatMeta,
          nowMs: fx.getNowMs,
        }),
      ).not.toThrow()
    }

    // L2 taskDetail 放行授权任务
    await expect(
      fx.rpcHandler.dispatch(
        'hostAgent.remote.taskDetail',
        { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' },
        untrustedCaller,
      ),
    ).resolves.toMatchObject({ detail: { chatId: 'dwgranted001' } })

    // L2 board(chatIds) 即使混合未授权任务也仅返回已授权单任务，且隐藏 managedProjects 与 projectOverviews
    const boardRes = (await fx.rpcHandler.dispatch(
      'hostAgent.remote.board',
      { chatIds: ['dwgranted001', 'dwother00002', 'projother005'], callerBotId: 'bot:host:dev-untrusted' },
      untrustedCaller,
    )) as {
      managedProjects: string[]
      board: HostAgentStateBoard
    }
    expect(boardRes.managedProjects).toEqual([])
    expect(boardRes.board.projectOverviews).toBeUndefined()
    expect(boardRes.board.activeTasks.map(t => t.chatId)).toEqual(['dwgranted001'])
    expect(boardRes.board.pendingDecisions.map(d => d.chatId)).toEqual(['dwgranted001'])
  })

  it('blocks spoofed granteeDeviceId/callerBotId, lateral reads, archived/closed/expired grants, and revoked peers', async () => {
    const fx = await setupFixture()
    const untrustedCaller = { peer: { deviceId: 'dev-untrusted', role: 'untrusted' as const } }
    const spoofCaller = { peer: { deviceId: 'dev-spoof', role: 'untrusted' as const } }
    const revokedCaller = { peer: { deviceId: 'dev-untrusted', role: 'revoked' as const } }

    // 防伪造 deviceId / callerBotId / 缺失 callerBotId
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }, spoofCaller),
    ).rejects.toThrow(/无有效委托授权|权限拒绝/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-other' }, untrustedCaller),
    ).rejects.toThrow(/无有效委托授权|权限拒绝/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwgranted001' }, untrustedCaller),
    ).rejects.toThrow(/权限拒绝/)

    // 防横向读取同节点其他 device-workspace 任务、托管项目、空 board 或带 projectPath 的 board
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwother00002', callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/无有效委托授权/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'projother005', callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/无有效委托授权/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.board', { callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/禁止枚举/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.board', { projectPath: fx.managedProj, chatIds: ['dwgranted001'], callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/禁止枚举/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.board', { chatIds: ['dwother00002'], callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/无有效委托授权/)

    // 归档与关闭立即失效
    for (const chatId of ['dwarchived03', 'dwclosed0004']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame('hostAgent.remote.taskDetail', { chatId, callerBotId: 'bot:host:dev-untrusted' }),
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-exec',
          workspace: fx.workspace,
          resolveChatMeta: fx.resolveChatMeta,
          nowMs: fx.getNowMs,
        }),
      ).toThrow()
      await expect(
        fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId, callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
      ).rejects.toThrow(/无有效委托授权/)
    }

    // 已吊销设备拦截（L1 + L2）
    const revokedWs = makeFakeWorkspace({ 'dev-exec': 'trusted', 'dev-untrusted': 'revoked' })
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }),
        peerDeviceId: 'dev-untrusted',
        selfDeviceId: 'dev-exec',
        workspace: revokedWs,
        resolveChatMeta: fx.resolveChatMeta,
        nowMs: fx.getNowMs,
      }),
    ).toThrow(/已吊销/)
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }, revokedCaller),
    ).rejects.toThrow(/已吊销/)

    // TTL 过期后立即失效（L1 + L2）
    fx.setNow(EXPIRES_AT)
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }),
        peerDeviceId: 'dev-untrusted',
        selfDeviceId: 'dev-exec',
        workspace: fx.workspace,
        resolveChatMeta: fx.resolveChatMeta,
        nowMs: fx.getNowMs,
      }),
    ).toThrow()
    await expect(
      fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }, untrustedCaller),
    ).rejects.toThrow(/无有效委托授权/)
  })

  it.each([
    ['hostAgent.remote.taskSend', { chatId: 'dwgranted001', text: 'hi' }],
    ['hostAgent.remote.taskStop', { chatId: 'dwgranted001' }],
    ['hostAgent.remote.taskArchive', { chatId: 'dwgranted001' }],
    ['hostAgent.remote.taskPromote', { chatId: 'dwgranted001', targetMode: 'worktree' }],
    ['hostAgent.remote.taskAnswer', { chatId: 'dwgranted001', kind: 'approval', requestId: 'r1', decision: 'once' }],
    ['hostAgent.remote.taskConfirmation', { chatId: 'dwgranted001', state: 'resolved' }],
    ['hostAgent.remote.taskResumeDelivery', { chatId: 'dwgranted001' }],
    ['hostAgent.remote.taskCreate', { projectPath: '/tmp', title: 't', prompt: 'p' }],
    ['hostAgent.remote.delegate', { instruction: 'do' }],
  ] as const)('hard-blocks non-readonly remote op %s even with valid grant', async (op, body) => {
    const fx = await setupFixture()
    const untrustedCaller = { peer: { deviceId: 'dev-untrusted', role: 'untrusted' as const } }
    const reqBody = { ...body, callerBotId: 'bot:host:dev-untrusted' }

    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame(op, reqBody),
        peerDeviceId: 'dev-untrusted',
        selfDeviceId: 'dev-exec',
        workspace: fx.workspace,
        resolveChatMeta: fx.resolveChatMeta,
        nowMs: fx.getNowMs,
      }),
    ).toThrow()
    await expect(fx.rpcHandler.dispatch(op, reqBody, untrustedCaller)).rejects.toThrow(/权限拒绝|FORBIDDEN_UNTRUSTED_PEER/)
  })

  it.each(['chat.subscribe', 'chat.send', 'task.archive', 'projects.list', 'sudo.exec'] as const)(
    'hard-blocks L1 non-whitelisted op %s even when chatId has a valid delegationGrant',
    async op => {
      const fx = await setupFixture()
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' }),
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-exec',
          workspace: fx.workspace,
          resolveChatMeta: fx.resolveChatMeta,
          nowMs: fx.getNowMs,
        }),
      ).toThrow()
    },
  )

  it('preserves global device-workspace access for root/trusted and forwards callerBotId from HostRemoteCluster', async () => {
    const fx = await setupFixture()
    const rootCaller = { peer: { deviceId: 'dev-root', role: 'root' as const } }
    const trustedCaller = { peer: { deviceId: 'dev-trusted', role: 'trusted' as const } }

    // root / trusted 无 delegationGrant 仍保留全量读写与状态板访问
    await expect(fx.rpcHandler.dispatch('hostAgent.remote.taskDetail', { chatId: 'dwother00002' }, rootCaller)).resolves.toMatchObject({ detail: { chatId: 'dwother00002' } })
    await expect(fx.rpcHandler.dispatch('hostAgent.remote.taskStop', { chatId: 'dwother00002' }, trustedCaller)).resolves.toEqual({ ok: true })
    const fullBoard = (await fx.rpcHandler.dispatch('hostAgent.remote.board', {}, rootCaller)) as {
      managedProjects: string[]
      board: HostAgentStateBoard
    }
    expect(fullBoard.managedProjects).toEqual([fx.managedProj])
    expect(fullBoard.board.activeTasks.map(t => t.chatId)).toEqual(['dwgranted001', 'dwother00002', 'projother005'])

    // HostRemoteCluster.getRemoteBoard / getRemoteTaskDetail 自动透传 callerBotId
    const sentRequests: Array<{ op: string; body: Record<string, unknown> }> = []
    const summary: DeviceSummary = {
      deviceId: 'dev-exec',
      hostname: 'exec-node',
      os: 'linux',
      arch: 'x64',
      status: 'online',
      version: '1.0.0',
      lastSeenAt: GRANTED_AT,
    }
    const fakePool: HostRemotePeerPool = {
      listSummaries: () => [summary],
      getSummary: id => (id === 'dev-exec' ? summary : undefined),
      isOnline: id => id === 'dev-exec',
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: vi.fn(async (_id, op, body) => {
        sentRequests.push({ op, body: body as Record<string, unknown> })
        if (op === 'hostAgent.remote.board') {
          return { deviceId: 'dev-exec', hostname: 'exec-node', managedProjects: [], board: fullBoard.board } as never
        }
        return { detail: { chatId: 'dwgranted001' } } as never
      }),
    }
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-untrusted',
      getSelfHostname: () => 'edge-node',
      getSelfRole: () => 'untrusted',
      getCallerBotId: () => 'bot:host:dev-untrusted',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => fullBoard.board,
      getPeerPool: () => fakePool,
    })

    await cluster.getRemoteBoard('dev-exec', { chatIds: ['dwgranted001'] })
    await cluster.getRemoteTaskDetail('dev-exec', 'dwgranted001')
    expect(sentRequests).toEqual([
      { op: 'hostAgent.remote.board', body: { chatIds: ['dwgranted001'], callerBotId: 'bot:host:dev-untrusted' } },
      { op: 'hostAgent.remote.taskDetail', body: { chatId: 'dwgranted001', callerBotId: 'bot:host:dev-untrusted' } },
    ])
  })
})
