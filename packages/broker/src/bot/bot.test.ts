import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  WORKSPACE_BOTS_REGISTRY_KEY,
  type BrokerRequestFrame,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, readChatMeta, writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { TaskConfirmationStore } from '../hostAgent/confirmationStore.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { HostOwnerGuard } from '../hostAgent/ownerGuard.js'
import { HostRemoteRpcHandler } from '../hostAgent/remoteRpcHandler.js'
import type { HostTaskBridge } from '../hostAgent/taskBridge.js'
import { isTaskOwnedByBot } from '../hostAgent/taskBridgeHelpers.js'
import { dispatchBrokerControlAction } from '../mesh/clientMeshHelpers.js'
import {
  assertPeerRequestAuthorized,
  verifyAuthorizedBotLateralCaller,
} from '../mesh/peerAuthz.js'
import { dispatchMeshRequest } from '../rpc/meshHandlers.js'
import { dispatchBrokerRequest, type BrokerDispatchContext } from '../rpc/router.js'
import { BrokerRequestError } from '../shared/errors.js'
import { generateDeviceIdentity } from '../workspace/crypto.js'
import { WorkspaceRuntime, workspaceSnapshotPath } from '../workspace/runtime.js'
import { WorkspaceStore } from '../workspace/store.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

function setupThreeNodeCluster() {
  const rootDir = makeTempDir('sh-bot-root-')
  const wslDir = makeTempDir('sh-bot-wsl-')
  const nasDir = makeTempDir('sh-bot-nas-')

  const { runtime: rootWs } = WorkspaceRuntime.initRoot({
    root: rootDir,
    label: 'root-box',
    deviceId: 'dev-root',
    webPassphrase: 'test-passphrase-1234',
  })

  const wslId = generateDeviceIdentity('ivo-wsl')
  const nasId = generateDeviceIdentity('nas-box')

  rootWs.approveDevice({
    deviceId: wslId.deviceId,
    signPubKey: wslId.sign.pubKey,
    boxPubKey: wslId.box.pubKey,
    role: 'untrusted',
    label: 'ivo-wsl',
  })
  rootWs.approveDevice({
    deviceId: nasId.deviceId,
    signPubKey: nasId.sign.pubKey,
    boxPubKey: nasId.box.pubKey,
    role: 'untrusted',
    label: 'nas-box',
  })

  const wslStore = new WorkspaceStore({
    identity: wslId,
    snapshot: rootWs.store.getSnapshot(),
  })
  const nasStore = new WorkspaceStore({
    identity: nasId,
    snapshot: rootWs.store.getSnapshot(),
  })

  const wslWs = new WorkspaceRuntime({ root: wslDir, store: wslStore })
  const nasWs = new WorkspaceRuntime({ root: nasDir, store: nasStore })

  const syncAll = () => {
    const snap = rootWs.store.getSnapshot()
    wslWs.store.applySnapshotReset(snap)
    nasWs.store.applySnapshotReset(snap)
  }

  return { rootDir, wslDir, nasDir, rootWs, wslWs, nasWs, syncAll }
}

describe('Phase 1: unified Bot registry, controlled lateral authz & untrusted lockdown', () => {
  it('auto-creates genesis bot:starhive on initRoot and syncs scenario bots hosted on untrusted device', async () => {
    const { rootWs, wslWs, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    const wslReg = new WorkspaceBotRegistryService(wslWs)

    // 1. 创世 Starhive Bot 在 initRoot 后自动存在
    const genesis = rootReg.getBot(STARHIVE_BOT_ID)
    expect(genesis?.kind).toBe('starhive')
    expect(genesis?.hostDeviceId).toBe('dev-root')
    expect(rootWs.getConfig(WORKSPACE_BOTS_REGISTRY_KEY)).toBeDefined()

    // 2. Root 创建宿主在 ivo-wsl 上的 Scenario Bot（无领地全集群放行）
    const ivoBot = await rootReg.upsertBot({
      id: 'bot:scn_ivo_dev',
      kind: 'scenario',
      name: 'Ivo Dev Bot',
      hostDeviceId: 'ivo-wsl',
    })
    expect(ivoBot.hostDeviceId).toBe('ivo-wsl')

    // 3. 活跃成员节点平权可写 NS2 注册表并同步到集群
    const memberBot = await wslReg.upsertBot({
      kind: 'scenario',
      name: 'Member Created Bot',
      hostDeviceId: 'ivo-wsl',
    })
    expect(memberBot.hostDeviceId).toBe('ivo-wsl')

    // 4. 同步后 nas-box 与 ivo-wsl 均可见签名注册表，且 bot:starhive 不可归档
    syncAll()
    expect(wslReg.getBot('bot:scn_ivo_dev')?.hostDeviceId).toBe('ivo-wsl')
    expect(new WorkspaceBotRegistryService(nasWs).getBot('bot:scn_ivo_dev')?.name).toBe('Ivo Dev Bot')
    await expect(rootReg.archiveBot(STARHIVE_BOT_ID)).rejects.toThrow(/不可归档/)
  })

  it('auto-migrates genesis bot:starhive on Root WorkspaceRuntime.load for legacy snapshots and syncs to peers', async () => {
    const rootDir = makeTempDir('sh-bot-legacy-root-')
    const wslDir = makeTempDir('sh-bot-legacy-wsl-')

    const { runtime: initialRoot } = WorkspaceRuntime.initRoot({
      root: rootDir,
      label: 'root-box',
      deviceId: 'dev-root',
      webPassphrase: 'test-passphrase-1234',
    })
    const wslId = generateDeviceIdentity('ivo-wsl')
    await initialRoot.approveDevice({
      deviceId: wslId.deviceId,
      signPubKey: wslId.sign.pubKey,
      boxPubKey: wslId.box.pubKey,
      role: 'untrusted',
      label: 'ivo-wsl',
    })
    WorkspaceRuntime.importSnapshot({
      root: wslDir,
      identity: wslId,
      snapshot: initialRoot.store.getSnapshot(),
    })

    // 模拟升级前存量集群：移除磁盘快照中的 bots.registry
    for (const dir of [rootDir, wslDir]) {
      const snapFile = workspaceSnapshotPath(dir)
      const snap = JSON.parse(readFileSync(snapFile, 'utf8')) as { ns2: Record<string, unknown> }
      delete snap.ns2[WORKSPACE_BOTS_REGISTRY_KEY]
      writeFileSync(snapFile, JSON.stringify(snap))
    }

    // 1. 非 Root 节点加载存量快照时不会擅自创建 bot:starhive
    const wslLoaded = WorkspaceRuntime.load({ root: wslDir })!
    const wslReg = new WorkspaceBotRegistryService(wslLoaded)
    expect(wslReg.getBot(STARHIVE_BOT_ID)).toBeUndefined()

    // 2. Root 节点加载存量快照时同步幂等补齐 bot:starhive 并落盘
    const rootLoaded = WorkspaceRuntime.load({ root: rootDir })!
    const rootReg = new WorkspaceBotRegistryService(rootLoaded)
    const migrated = rootReg.getBot(STARHIVE_BOT_ID)
    expect(migrated?.kind).toBe('starhive')
    expect(migrated?.hostDeviceId).toBe('dev-root')

    // 再次重启加载保持幂等，不重复改写时间戳
    const rootReloaded = WorkspaceRuntime.load({ root: rootDir })!
    expect(new WorkspaceBotRegistryService(rootReloaded).getBot(STARHIVE_BOT_ID)?.createdAt).toBe(
      migrated?.createdAt,
    )

    // 3. 通过正常 NS2 握手同步广播到集群其他节点
    rootLoaded.attachTransport({
      listOnlinePeers: () => ['ivo-wsl'],
      send: async (_peerId, msg) => {
        await wslLoaded.handleSyncMessage('dev-root', msg)
      },
      disconnectPeer: () => {},
    })
    wslLoaded.attachTransport({
      listOnlinePeers: () => ['dev-root'],
      send: async (_peerId, msg) => {
        await rootLoaded.handleSyncMessage('ivo-wsl', msg)
      },
      disconnectPeer: () => {},
    })

    await rootLoaded.onPeerConnected('ivo-wsl')
    const syncedOnWsl = wslReg.getBot(STARHIVE_BOT_ID)
    expect(syncedOnWsl?.kind).toBe('starhive')
    expect(syncedOnWsl?.hostDeviceId).toBe('dev-root')
  })

  it('enforces member parity and host binding while allowing unrestricted cross-cluster bot calls and rejecting revoked/unknown peers', async () => {
    const { rootWs, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_dev',
      kind: 'scenario',
      name: 'Ivo Dev Bot',
      hostDeviceId: 'ivo-wsl',
    })
    syncAll()

    const makeFrame = (op: string, body: Record<string, unknown>): BrokerRequestFrame =>
      ({ t: 'req', id: 'req-1', op, body }) as unknown as BrokerRequestFrame

    // A. 活跃成员设备全员平权：所有 RPC 放行；未入域设备一律物理拒绝
    for (const op of ['exec.start', 'fs.read', 'projects.list', 'hostAgent.remote.board', 'task.create', 'sudo.exec']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { projectPath: '/srv/infra' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).not.toThrow()
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { projectPath: '/srv/infra' }),
          peerDeviceId: 'dev-unknown',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).toThrow(/已吊销|未授权/)
    }

    // B. 无领地 Scenario Bot 访问任意集群设备与项目均放行
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskCreate', {
          callerBotId: 'bot:scn_ivo_dev',
          projectPath: '/srv/other',
          title: 'sync',
          prompt: 'run',
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()

    // C. verifyAuthorizedBotLateralCaller 保留宿主绑定校验，拒绝跨宿主冒充
    expect(
      verifyAuthorizedBotLateralCaller({
        workspace: rootWs,
        peerDeviceId: 'nas-box',
        selfDeviceId: 'dev-root',
        callerBotId: 'bot:scn_ivo_dev',
        op: 'hostAgent.remote.board',
      }),
    ).toMatchObject({ allowed: false, reason: expect.stringContaining('宿主绑定') })

    // D. flow.remoteCheck 未协商 bot.v1 时 router 层拒绝
    await expect(
      dispatchBrokerRequest(
        makeFrame('flow.remoteCheck', { command: 'echo ok' }),
        { negotiated: [] } as unknown as BrokerDispatchContext,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
  })

  it('allows authorized Scenario Bot to create remote tasks with botId attribution and enriches inplace lock conflicts', async () => {
    const { rootWs, nasDir, nasWs, wslDir, wslWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_nas',
      kind: 'scenario',
      name: 'NAS 管家',
      hostDeviceId: 'nas-box',
    })
    await rootReg.upsertBot({
      id: 'bot:scn_proxy',
      kind: 'scenario',
      name: 'Proxy Ops',
      hostDeviceId: 'ivo-wsl',
    })
    syncAll()

    // 1. 远端 HostRemoteRpcHandler 放行合法 untrusted Bot 并写入 orchestrator.botId
    const createdMetaDir = nasDir
    const fakeTaskBridge = {
      createTask: vi.fn(async () => ({ chatId: 'chat-remote-1', workspaceMode: 'worktree' })),
    } as unknown as HostTaskBridge
    const handler = new HostRemoteRpcHandler({
      brokerRoot: createdMetaDir,
      selfDeviceId: 'nas-box',
      hostname: 'nas-box',
      taskBridge: fakeTaskBridge,
      confirmations: new TaskConfirmationStore(createdMetaDir),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'nas-box', hasActivePeer: () => true }),
      listManagedProjects: () => ['/srv/infra'],
      isAuthorizedBotCaller: input =>
        verifyAuthorizedBotLateralCaller({
          workspace: nasWs,
          selfDeviceId: 'nas-box',
          ...input,
        }).allowed,
    })

    const created = (await handler.dispatch(
      'hostAgent.remote.taskCreate',
      {
        projectPath: '/srv/infra',
        title: 'Reload caddy',
        prompt: 'reload caddy config',
        callerBotId: 'bot:scn_proxy',
        callerBotName: 'Proxy Ops',
      },
      { peer: { deviceId: 'ivo-wsl', role: 'member' } },
    )) as { chatId: string }
    expect(created.chatId).toBe('chat-remote-1')

    // 2. 重叠领地本机 inplace 锁冲突时，BotManager 附带占用方 Bot 名称
    await writeChatMeta(nasDir, {
      chatId: 'chat-holder',
      engine: 'claude',
      mode: 'default',
      title: 'Backup NAS',
      cwd: '/srv/infra',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      orchestrator: {
        deviceId: 'nas-box',
        hostId: 'bot:scn_nas',
        botId: 'bot:scn_nas',
        botName: 'NAS 管家',
        boundAt: new Date().toISOString(),
      },
    } as never)

    const conflictBridge = {
      createTask: vi.fn(async () => {
        throw new BrokerRequestError('CONFLICT', 'CONFLICT: INPLACE_LOCKED:chat-holder:Backup NAS')
      }),
    } as unknown as HostTaskBridge

    const nasManager = new BotManager({
      brokerRoot: nasDir,
      selfDeviceId: 'nas-box',
      hostname: 'nas-box',
      registry: new WorkspaceBotRegistryService(nasWs),
      getLocalTaskBridge: () => conflictBridge,
      getPeerPool: () => null,
    })

    await expect(
      nasManager.dispatchTask({
        botId: 'bot:scn_nas',
        targetDeviceId: 'nas-box',
        projectPath: '/srv/infra',
        title: 'Concurrent edit',
        prompt: 'edit nginx',
      }),
    ).rejects.toThrow(/NAS 管家/)

    // 2b. autoRecycleWorktree=true 时在 createTask 阶段提前透传 cronScout / cronActionMode
    const spyCreateTask = vi.fn(async (_input: Record<string, unknown>) => ({
      chatId: 'chat-cron-scout',
      projectPath: '/srv/infra',
      workspaceMode: 'worktree',
    }))
    const scoutManager = new BotManager({
      brokerRoot: nasDir,
      selfDeviceId: 'nas-box',
      hostname: 'nas-box',
      registry: new WorkspaceBotRegistryService(nasWs),
      getLocalTaskBridge: () => ({ createTask: spyCreateTask }) as unknown as HostTaskBridge,
      getPeerPool: () => null,
    })
    await writeChatMeta(nasDir, {
      chatId: 'chat-cron-scout',
      engine: 'claude',
      mode: 'default',
      kind: 'task',
      cwd: '/srv/infra',
      projectPath: '/srv/infra',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    } as never)

    await scoutManager.dispatchTask({
      botId: 'bot:scn_nas',
      targetDeviceId: 'nas-box',
      projectPath: '/srv/infra',
      title: 'Daily scout',
      prompt: 'scan repo',
      workspaceMode: 'auto',
      taskIntent: 'explore',
      autoRecycleWorktree: true,
      cronActionMode: 'report_only',
    })
    expect(spyCreateTask).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workspaceMode: 'auto',
        taskIntent: 'explore',
        cronScout: true,
        cronActionMode: 'report_only',
      }),
    )

    await scoutManager.dispatchTask({
      botId: 'bot:scn_nas',
      targetDeviceId: 'nas-box',
      projectPath: '/srv/infra',
      title: 'Manual explore',
      prompt: 'inspect repo',
      workspaceMode: 'auto',
      taskIntent: 'explore',
    })
    const manualCall = spyCreateTask.mock.calls.at(-1)?.[0]
    expect(manualCall?.cronScout).toBeUndefined()
    expect(manualCall?.cronActionMode).toBeUndefined()

    // 3. wsl 宿主只列出托管在 ivo-wsl 上的 Bot（bot:scn_proxy + bot:host:ivo-wsl）
    const wslManager = new BotManager({
      brokerRoot: wslDir,
      selfDeviceId: 'ivo-wsl',
      hostname: 'ivo-wsl',
      registry: new WorkspaceBotRegistryService(wslWs),
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
    })
    const wslBots = wslManager.listHostedBots().map(b => b.id)
    expect(wslBots).toContain('bot:scn_proxy')
    expect(wslBots).not.toContain('bot:host:ivo-wsl')
    expect(wslBots).not.toContain('bot:scn_nas')
  })

  it.each([
    { label: 'starhive owns legacy task without orchestrator', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const }, orch: undefined, expected: true },
    { label: 'starhive owns task without botId', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const }, orch: { deviceId: 'd1', hostId: 'device:self', boundAt: '2026-01-01T00:00:00.000Z' }, expected: true },
    { label: 'starhive owns its own task', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const }, orch: { deviceId: 'd1', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, boundAt: '2026-01-01T00:00:00.000Z' }, expected: true },
    { label: 'starhive owns host bot task', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const }, orch: { deviceId: 'd1', hostId: 'bot:host:d1', botId: 'bot:host:d1', boundAt: '2026-01-01T00:00:00.000Z' }, expected: true },
    { label: 'starhive excludes active scenario bot task', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, listActiveScenarioBotIds: () => new Set(['bot:scn_dev']) }, orch: { deviceId: 'd1', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-01-01T00:00:00.000Z' }, expected: false },
    { label: 'starhive adopts archived scenario bot task', filter: { botId: STARHIVE_BOT_ID, botKind: 'starhive' as const, listActiveScenarioBotIds: () => new Set(['bot:scn_dev']) }, orch: { deviceId: 'd1', hostId: 'bot:scn_old', botId: 'bot:scn_old', boundAt: '2026-01-01T00:00:00.000Z' }, expected: true },
    { label: 'scenario bot owns matching task only', filter: { botId: 'bot:scn_dev', botKind: 'scenario' as const }, orch: { deviceId: 'd1', hostId: 'bot:scn_dev', botId: 'bot:scn_dev', boundAt: '2026-01-01T00:00:00.000Z' }, expected: true },
    { label: 'scenario bot excludes legacy task', filter: { botId: 'bot:scn_dev', botKind: 'scenario' as const }, orch: undefined, expected: false },
    { label: 'scenario bot excludes starhive task', filter: { botId: 'bot:scn_dev', botKind: 'scenario' as const }, orch: { deviceId: 'd1', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, boundAt: '2026-01-01T00:00:00.000Z' }, expected: false },
    { label: 'scenario bot excludes other scenario bot task', filter: { botId: 'bot:scn_dev', botKind: 'scenario' as const }, orch: { deviceId: 'd1', hostId: 'bot:scn_ops', botId: 'bot:scn_ops', boundAt: '2026-01-01T00:00:00.000Z' }, expected: false },
  ])('isTaskOwnedByBot: $label', ({ filter, orch, expected }) => {
    expect(isTaskOwnedByBot(orch, filter)).toBe(expected)
  })

  it('aggregates activeTasks and pendingDecisions strictly by bot ownership across overlapping scopes', async () => {
    const brokerRoot = makeTempDir('sh-bot-own-')
    const projectPath = '/srv/starhive'
    const nowIso = '2026-06-01T00:00:00.000Z'

    const seedBlockedTask = async (chatId: string, title: string, botId?: string) => {
      await writeChatMeta(brokerRoot, {
        chatId,
        engine: 'claude',
        mode: 'default',
        kind: 'task',
        projectPath,
        cwd: projectPath,
        title,
        lastSeq: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
        ...(botId !== undefined
          ? { orchestrator: { deviceId: 'dev-root', hostId: botId, botId, botName: botId, boundAt: nowIso } }
          : {}),
      } as never)
      await appendChatEvent(brokerRoot, chatId, 1, {
        type: 'question_req',
        requestId: 'abcd1234-1',
        ownerRef: 'main',
        questions: [
          {
            key: 'confirm',
            question: `确认 ${title}？`,
            multiSelect: false,
            allowOther: true,
            required: true,
            options: [{ label: '是', value: 'yes' }],
          },
        ],
      })
    }

    await seedBlockedTask('chat-legacy', '历史任务')
    await seedBlockedTask('chat-starhive', '总控任务', STARHIVE_BOT_ID)
    await seedBlockedTask('chat-archived-bot', '已归档Bot残留任务', 'bot:scn_archived')

    const fakeChat = {
      dispatch: vi.fn(async (op: string) => {
        if (op === 'task.create') {
          await seedBlockedTask('chat-dev-created', '研发Bot新派发任务')
          return { chatId: 'chat-dev-created', workspace: { mode: 'worktree' } }
        }
        return {}
      }),
    } as unknown as ChatManager

    const activeScenarios = () => new Set(['bot:scn_dev', 'bot:scn_ops'])
    const makeBotMgr = (id: string, kind: 'starhive' | 'scenario', name: string) =>
      new HostAgentManager({
        brokerRoot,
        stateDir: join(brokerRoot, 'state', 'bots', id.replace(/[^a-z0-9]/gi, '_')),
        hostname: 'dev-root',
        botContext: { id, kind, name, description: '', personaPrompt: '' },
        listActiveScenarioBotIds: activeScenarios,
        getChat: () => fakeChat,
        listManagedProjects: () => [projectPath],
        listLlmModels: () => [],
        resolveLlmRoute: () => ({ ok: false, reason: 'test' }),
        publishEvent: () => false,
        remote: { selfDeviceId: 'dev-root' },
      })

    const starhiveMgr = makeBotMgr(STARHIVE_BOT_ID, 'starhive', 'Starhive')
    const devMgr = makeBotMgr('bot:scn_dev', 'scenario', '研发 Bot')
    const opsMgr = makeBotMgr('bot:scn_ops', 'scenario', '运维 Bot')
    const hostMgr = new HostAgentManager({
      brokerRoot,
      stateDir: join(brokerRoot, 'state', 'host-dev-root'),
      hostname: 'dev-root',
      hostBotId: 'bot:host:dev-root',
      listActiveScenarioBotIds: activeScenarios,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'test' }),
      publishEvent: () => false,
      remote: { selfDeviceId: 'dev-root' },
    })

    try {
      // 1. 通过 Scenario Bot 的 taskBridge 创建任务时，自动写入 orchestrator.botId
      const created = await (devMgr as unknown as { taskBridge: HostTaskBridge }).taskBridge.createTask({
        projectPath,
        title: '研发Bot新派发任务',
        prompt: 'implement feature',
      })
      expect(created.chatId).toBe('chat-dev-created')
      const createdMeta = await readChatMeta(brokerRoot, 'chat-dev-created')
      expect(createdMeta?.orchestrator?.botId).toBe('bot:scn_dev')
      expect(createdMeta?.orchestrator?.botName).toBe('研发 Bot')

      // 2. 三个共享同一项目的 Bot + 单机 Host Bot 各自拉取 stateBoard 与 summary，红点与活跃任务不互相串味
      const [starhiveRes, devRes, opsRes, hostRes] = await Promise.all([
        starhiveMgr.getAgent({ kind: 'device' }),
        devMgr.getAgent({ kind: 'device' }),
        opsMgr.getAgent({ kind: 'device' }),
        hostMgr.getAgent({ kind: 'device' }),
      ])

      expect(devRes.board.activeTasks.map(t => t.chatId)).toEqual(['chat-dev-created'])
      expect(devRes.board.pendingDecisions.map(d => d.chatId)).toEqual(['chat-dev-created'])
      expect(devRes.summary.activeTasksCount).toBe(1)
      expect(devRes.summary.runningTasksCount).toBe(0)
      expect(devRes.summary.pendingDecisionsCount).toBe(1)
      expect(devRes.summary.unconfirmedTasksCount).toBe(0)

      expect(opsRes.board.activeTasks).toEqual([])
      expect(opsRes.board.pendingDecisions).toEqual([])
      expect(opsRes.summary.activeTasksCount).toBe(0)
      expect(opsRes.summary.runningTasksCount).toBe(0)
      expect(opsRes.summary.pendingDecisionsCount).toBe(0)
      expect(opsRes.summary.unconfirmedTasksCount).toBe(0)

      expect(starhiveRes.board.activeTasks.map(t => t.chatId).sort()).toEqual([
        'chat-archived-bot',
        'chat-legacy',
        'chat-starhive',
      ])
      expect(starhiveRes.board.pendingDecisions.map(d => d.chatId).sort()).toEqual([
        'chat-archived-bot',
        'chat-legacy',
        'chat-starhive',
      ])
      expect(starhiveRes.summary.activeTasksCount).toBe(3)
      expect(starhiveRes.summary.runningTasksCount).toBe(0)
      expect(starhiveRes.summary.pendingDecisionsCount).toBe(3)
      expect(starhiveRes.summary.unconfirmedTasksCount).toBe(0)

      // 3. 远端追踪表按各 Bot stateDir 隔离，不互相污染
      devMgr.remote.tracker.track({
        deviceId: 'remote-node',
        chatId: 'remote-chat-1',
        projectPath: '/srv/remote',
        title: 'Remote dev task',
        relation: 'owner',
      })
      expect(devMgr.remote.tracker.list().map(t => t.chatId)).toEqual(['remote-chat-1'])
      expect(opsMgr.remote.tracker.list()).toEqual([])
      expect(starhiveMgr.remote.tracker.list()).toEqual([])
    } finally {
      starhiveMgr.stop()
      devMgr.stop()
      opsMgr.stop()
      hostMgr.stop()
    }
  })

  it('normalizes hostId and title on dispatchBotRpc and summary_updated bot events', async () => {
    const { rootDir, rootWs } = setupThreeNodeCluster()
    const published: Array<{ botId: string; event: unknown }> = []
    let capturedPublish: ((event: unknown) => boolean) | null = null

    const rawSummary = {
      hostId: 'device:self',
      scope: { kind: 'device' as const },
      title: 'root-box · Host Agent',
      turnState: 'idle' as const,
      modelSelection: {},
      activeTasksCount: 0,
      pendingDecisionsCount: 0,
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
      compression: {
        estimatedTokens: 0,
        softBudgetTokens: 18000,
        hardBudgetTokens: 32000,
        compressedSpans: 0,
        prunedToolResults: 0,
        archiveDigestCount: 0,
        memoryBytes: 0,
      },
      lastSeq: 1,
      updatedAt: '2026-12-10T00:00:00.000Z',
    }

    const fakeRuntime = {
      store: { readMemory: () => '', writeMemory: vi.fn() },
      dispatch: vi.fn(async () => ({
        hostId: 'device:self',
        summary: rawSummary,
        board: {
          generatedAt: '2026-12-10T00:00:00.000Z',
          scope: { kind: 'device' },
          activeTasks: [],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        },
        entries: [],
        hasMore: false,
      })),
      stop: vi.fn(),
    }

    const manager = new BotManager({
      brokerRoot: rootDir,
      selfDeviceId: 'dev-root',
      hostname: 'root-box',
      registry: new WorkspaceBotRegistryService(rootWs),
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      publishBotEvent: (botId, event) => {
        published.push({ botId, event })
        return true
      },
      createBotHostAgent: (_bot, _stateDir, publishBotEvent) => {
        capturedPublish = publishBotEvent as (event: unknown) => boolean
        return fakeRuntime as unknown as import('../hostAgent/manager.js').HostAgentManager
      },
    })

    const sub = (await manager.dispatchBotRpc('bot:starhive', 'subscribe', {})) as {
      hostId: string
      summary: { hostId: string; title: string }
    }
    expect(sub.hostId).toBe('bot:starhive')
    expect(sub.summary.hostId).toBe('bot:starhive')
    expect(sub.summary.title).toBe('Starhive')

    expect(capturedPublish).not.toBeNull()
    capturedPublish!({ type: 'summary_updated', summary: rawSummary })
    expect(published).toHaveLength(1)
    expect(published[0]).toEqual({
      botId: 'bot:starhive',
      event: {
        type: 'summary_updated',
        summary: expect.objectContaining({ hostId: 'bot:starhive', title: 'Starhive' }),
      },
    })
  })

  it('tracks Scenario Bot busy/active counts and drains active turns gracefully before update exit', async () => {
    const dir = makeTempDir('starhive-bot-drain-')
    const { runtime: ws } = await WorkspaceRuntime.initRoot({
      root: dir,
      deviceId: 'dev-root',
      label: 'root',
      webPassphrase: 'test-passphrase-1234',
    })
    try {
      const registry = new WorkspaceBotRegistryService(ws)
      await registry.upsertBot({
        id: 'bot:scn_drain_guard',
        kind: 'scenario',
        name: 'Drain Guard Bot',
        hostDeviceId: 'dev-root',
      })

      let releaseDrain!: () => void
      let drained = false
      let busy = true
      const mgr = new BotManager({
        brokerRoot: dir,
        selfDeviceId: 'dev-root',
        hostname: 'dev-root',
        registry,
        getLocalTaskBridge: () => null,
        getPeerPool: () => null,
        createBotHostAgent: () =>
          ({
            store: { readMemory: () => '', writeMemory: () => '' },
            start: () => undefined,
            isBusy: () => busy,
            activeTurnCount: () => (busy ? 1 : 0),
            beginDrain: () => undefined,
            drainAndStop: async () => {
              await new Promise<void>(resolve => {
                releaseDrain = resolve
              })
              busy = false
              drained = true
            },
            stop: () => undefined,
          }) as unknown as HostAgentManager,
      })

      // 触发懒创建 Scenario Bot 运行时
      mgr.getOrCreateRuntime('bot:scn_drain_guard')
      expect(mgr.isBusy()).toBe(true)
      expect(mgr.activeTurnCount()).toBe(1)

      const drainPromise = mgr.drainAndStop({ timeoutMs: 2_000, reason: 'broker_updating' })
      expect(drained).toBe(false)
      releaseDrain()
      await drainPromise
      expect(drained).toBe(true)
      expect(mgr.isBusy()).toBe(false)
      expect(mgr.activeTurnCount()).toBe(0)
    } finally {
      ws.close()
    }
  })
})
