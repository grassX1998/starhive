import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { HostTaskBridge } from './taskBridge.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function makeBridgeFixture(metaPatch: Partial<ChatMeta> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'starhive-bridge-promote-'))
  tempDirs.push(root)
  const chatId = 'task00000001'
  const projectPath = join(root, 'repo')
  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: projectPath,
    mode: 'agent',
    kind: 'task',
    projectPath,
    workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'git-remote', readonly: true },
    taskIntent: 'explore',
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...metaPatch,
  }
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, meta)

  const dispatchCalls: Array<{ op: string; body: Record<string, unknown>; tokenPresentAtDispatch: boolean }> = []
  const chat = {
    dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
      const cur = await readChatMeta(root, chatId)
      dispatchCalls.push({ op, body, tokenPresentAtDispatch: cur?.pendingMissionStartAuth !== undefined })
      if (op === 'task.promoteWorkspace') {
        return {
          promoted: true,
          chatId,
          worktree: { path: join(root, 'wt'), branch: 'task/promoted', baseBranch: 'main' },
          workspace: { mode: 'worktree', rootPath: join(root, 'wt'), vcsKind: 'git-remote' },
          taskIntent: 'execute',
          deliveryMode: 'pr',
          effectiveDeliveryMode: 'autopilot',
        }
      }
      return { ok: true }
    }),
  } as unknown as ChatManager

  const bridge = new HostTaskBridge({
    brokerRoot: root,
    getChat: () => chat,
    listManagedProjects: () => [projectPath],
    countEnabledCrons: () => 0,
    now: () => new Date('2026-12-16T01:00:00.000Z'),
  })

  return { root, chatId, projectPath, bridge, chat, dispatchCalls }
}

describe('sendToTask atomicity/ordering & promote_task_workspace local/remote', () => {
  it('supports same-turn explore -> plan + authorizeMissionStart with token persisted before dispatch and humanConfirmed=true', async () => {
    const fx = await makeBridgeFixture({
      taskIntent: 'explore',
      taintSources: ['external:github'],
    })

    const res = await fx.bridge.sendToTask({
      chatId: fx.chatId,
      scope: { kind: 'device' },
      text: '按方案拆 2 阶段并直接启动 Mission',
      taskIntent: 'plan',
      notifyOn: 'every_turn',
      authorizeMissionStart: true,
      origin: 'user',
      issuedByBotId: 'bot:starhive',
    })

    expect(res).toEqual({ ok: true })
    expect(fx.dispatchCalls).toHaveLength(1)
    expect(fx.dispatchCalls[0]).toMatchObject({
      op: 'task.setIntent',
      tokenPresentAtDispatch: true,
      body: {
        chatId: fx.chatId,
        taskIntent: 'plan',
        humanConfirmed: true,
      },
    })
    const persisted = await readChatMeta(fx.root, fx.chatId)
    expect(persisted?.notifyOn).toBe('every_turn')
    expect(persisted?.pendingMissionStartAuth?.issuedByBotId).toBe('bot:starhive')
  })

  it('rejects contradictory plan -> execute + authorizeMissionStart with zero disk writes', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'plan' })

    await expect(
      fx.bridge.sendToTask({
        chatId: fx.chatId,
        scope: { kind: 'device' },
        text: 'contradictory',
        taskIntent: 'execute',
        notifyOn: 'silent',
        authorizeMissionStart: true,
        origin: 'user',
      }),
    ).rejects.toThrow(/互斥/)

    expect(fx.dispatchCalls).toHaveLength(0)
    const persisted = await readChatMeta(fx.root, fx.chatId)
    expect(persisted?.notifyOn).toBeUndefined()
    expect(persisted?.pendingMissionStartAuth).toBeUndefined()
  })

  it('reports mission_auth error context when authorizeMissionStart targets explore task without switching to plan', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'explore' })

    await expect(
      fx.bridge.sendToTask({
        chatId: fx.chatId,
        scope: { kind: 'device' },
        text: 'start mission',
        authorizeMissionStart: true,
        origin: 'user',
      }),
    ).rejects.toThrow(/支持签发 authorizeMissionStart 授权令牌/)

    expect(fx.dispatchCalls).toHaveLength(0)
  })

  it('blocks Git inplace -> execute in sendToTask before persisting notifyOn and rolls back token on dispatch error', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'plan' })

    await expect(
      fx.bridge.sendToTask({
        chatId: fx.chatId,
        scope: { kind: 'device' },
        text: 'direct execute',
        taskIntent: 'execute',
        notifyOn: 'silent',
        origin: 'user',
      }),
    ).rejects.toThrow(/promote_task_workspace/)
    expect((await readChatMeta(fx.root, fx.chatId))?.notifyOn).toBeUndefined()

    vi.mocked(fx.chat.dispatch).mockRejectedValueOnce(new Error('host offline'))
    await expect(
      fx.bridge.sendToTask({
        chatId: fx.chatId,
        scope: { kind: 'device' },
        text: 'propose now',
        authorizeMissionStart: true,
        origin: 'user',
      }),
    ).rejects.toThrow('host offline')
    expect((await readChatMeta(fx.root, fx.chatId))?.pendingMissionStartAuth).toBeUndefined()
  })

  it('exposes promote_task_workspace tool, normalizes drop->none, passes humanConfirmed, and preserves dirty_workspace block', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'explore' })
    const dirtyBlocked = {
      promoted: false as const,
      chatId: fx.chatId,
      blocked: { reason: 'dirty_workspace' as const, dirtyFiles: 3, samplePaths: ['a.ts'] },
    }
    vi.mocked(fx.chat.dispatch).mockResolvedValueOnce(dirtyBlocked)

    const backend: Partial<HostToolsBackend> = {
      listManagedProjects: () => [fx.projectPath],
      promoteTaskWorkspace: input => fx.bridge.promoteTaskWorkspace(input),
    }
    const tools = buildScopedControlTools({ kind: 'device' }, backend as HostToolsBackend)
    const promoteTool = tools.find(t => t.name === 'promote_task_workspace')!
    expect(promoteTool.allowInEventTurn).toBe(false)

    const blockedOut = await promoteTool.execute(
      { chatId: fx.chatId, handoffNotes: '按方案一修复', carryUncommitted: 'drop', notifyOn: 'every_turn' },
      { origin: 'user' } as never,
    )
    expect(JSON.parse(blockedOut.text)).toMatchObject({ ok: true, ...dirtyBlocked })
    expect((await readChatMeta(fx.root, fx.chatId))?.notifyOn).toBeUndefined()
    expect(fx.chat.dispatch).toHaveBeenCalledWith(
      'task.promoteWorkspace',
      expect.objectContaining({
        chatId: fx.chatId,
        targetMode: 'worktree',
        carryUncommitted: 'none',
        handoffNotes: '按方案一修复',
        humanConfirmed: true,
      }),
    )

    // 晋升成功时落盘覆写 notifyOn
    const okOut = await promoteTool.execute(
      { chatId: fx.chatId, notifyOn: 'every_turn' },
      { origin: 'user' } as never,
    )
    expect(JSON.parse(okOut.text)).toMatchObject({ ok: true, promoted: true })
    expect((await readChatMeta(fx.root, fx.chatId))?.notifyOn).toBe('every_turn')
  })

  it('forwards remote promoteTaskWorkspace and remote sendToTask notifyOn/origin through remoteCluster + remoteRpcHandler', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'explore' })
    const onBoardMutated = vi.fn()
    const handler = new HostRemoteRpcHandler({
      brokerRoot: fx.root,
      selfDeviceId: 'dev-remote',
      hostname: 'remote-box',
      taskBridge: fx.bridge,
      confirmations: {} as never,
      ownerGuard: { markOwnerSeen: vi.fn() } as never,
      listManagedProjects: () => [fx.projectPath],
      onBoardMutated,
    })

    const peerPool: HostRemotePeerPool = {
      listSummaries: () => [],
      getSummary: () => ({ deviceId: 'dev-remote', hostname: 'remote-box' } as never),
      isOnline: () => true,
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: async (_deviceId, op, body) =>
        handler.dispatch(op, body as Record<string, unknown>, {
          peer: { deviceId: 'dev-root', role: 'root' },
        }) as never,
    }
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-root',
      getSelfHostname: () => 'root-box',
      getSelfRole: () => 'root',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        generatedAt: '2026-12-16T00:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      }),
      getPeerPool: () => peerPool,
    })

    await cluster.sendToRemoteTask('dev-remote', {
      chatId: fx.chatId,
      text: '切为方案设计',
      taskIntent: 'plan',
      notifyOn: 'every_turn',
      origin: 'user',
    })
    expect((await readChatMeta(fx.root, fx.chatId))?.notifyOn).toBe('every_turn')
    expect(fx.dispatchCalls[0]?.body).toMatchObject({ taskIntent: 'plan', humanConfirmed: true })

    const promoted = await cluster.promoteRemoteTask('dev-remote', {
      chatId: fx.chatId,
      handoffNotes: '跨设备已拍板',
      notifyOn: 'silent',
      origin: 'user',
    })
    expect(promoted).toMatchObject({ ok: true, promoted: true, taskIntent: 'execute' })
    expect((await readChatMeta(fx.root, fx.chatId))?.notifyOn).toBe('silent')
    expect(onBoardMutated).toHaveBeenCalledWith(fx.projectPath)

    // 省略 origin 时 remoteRpcHandler 默认降级为 'event'（Fail-Closed）：
    // 1. taskPromote 传给底层 humanConfirmed: false
    fx.dispatchCalls.length = 0
    await handler.dispatch(
      'hostAgent.remote.taskPromote',
      { chatId: fx.chatId },
      { peer: { deviceId: 'dev-root', role: 'root' } },
    )
    expect(fx.dispatchCalls[0]?.op).toBe('task.promoteWorkspace')
    expect(fx.dispatchCalls[0]?.body).toMatchObject({ humanConfirmed: false })

    // 2. taskArchive 省略 origin 且 force: true 时拒绝
    await expect(
      handler.dispatch(
        'hostAgent.remote.taskArchive',
        { chatId: fx.chatId, force: true },
        { peer: { deviceId: 'dev-root', role: 'root' } },
      ),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('preserves explicit targetMode="inplace-write" through hostAgent.remote.taskPromote for non-git copy-eligible projects', async () => {
    const fx = await makeBridgeFixture({ taskIntent: 'plan' })
    // Create a small non-git directory (copy-eligible) where dropping targetMode would downgrade to 'copy'
    await mkdir(fx.projectPath, { recursive: true })
    await writeFile(join(fx.projectPath, 'README.md'), 'hello\n')
    const curMeta = (await readChatMeta(fx.root, fx.chatId))!
    await writeChatMeta(fx.root, {
      ...curMeta,
      workspace: { mode: 'inplace', rootPath: fx.projectPath, vcsKind: 'non-git', readonly: true },
    })

    const handler = new HostRemoteRpcHandler({
      brokerRoot: fx.root,
      selfDeviceId: 'dev-remote',
      hostname: 'remote-box',
      taskBridge: fx.bridge,
      confirmations: {} as never,
      ownerGuard: { markOwnerSeen: vi.fn() } as never,
      listManagedProjects: () => [fx.projectPath],
    })
    const peerPool: HostRemotePeerPool = {
      listSummaries: () => [],
      getSummary: () => ({ deviceId: 'dev-remote', hostname: 'remote-box' } as never),
      isOnline: () => true,
      hasFeature: () => true,
      ensureConnected: async () => true,
      request: async (_deviceId, op, body) =>
        handler.dispatch(op, body as Record<string, unknown>, {
          peer: { deviceId: 'dev-root', role: 'root' },
        }) as never,
    }
    const cluster = new HostRemoteCluster({
      selfDeviceId: 'dev-root',
      getSelfHostname: () => 'root-box',
      getSelfRole: () => 'root',
      listLocalManagedProjects: () => [],
      getLocalDeviceBoard: async () => ({
        generatedAt: '2026-12-16T00:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      }),
      getPeerPool: () => peerPool,
    })

    const res = await cluster.promoteRemoteTask('dev-remote', {
      chatId: fx.chatId,
      targetMode: 'inplace-write',
      handoffNotes: '原地修改非 Git 项目',
      origin: 'user',
    })
    expect(res).toMatchObject({ ok: true, promoted: true })
    expect(fx.chat.dispatch).toHaveBeenCalledWith(
      'task.promoteWorkspace',
      expect.objectContaining({
        chatId: fx.chatId,
        targetMode: 'inplace-write',
        humanConfirmed: true,
      }),
    )
  })
})
