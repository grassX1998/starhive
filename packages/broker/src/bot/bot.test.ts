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
  createBotProjectFilter,
  createLocalChatProjectPathResolver,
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

    // 2. Root 创建宿主在 untrusted 设备 ivo-wsl 上的 Scenario Bot
    const ivoBot = await rootReg.upsertBot({
      id: 'bot:scn_ivo_dev',
      kind: 'scenario',
      name: 'Ivo Dev Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }],
      },
    })
    expect(ivoBot.hostDeviceId).toBe('ivo-wsl')

    // 3. untrusted 节点禁止写入 NS2 注册表
    await expect(
      wslReg.upsertBot({
        kind: 'scenario',
        name: 'Rogue Bot',
        hostDeviceId: 'ivo-wsl',
        scope: { mode: 'cluster' },
      }),
    ).rejects.toThrow(/untrusted/i)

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

  it('enforces 4-step controlled Bot lateral authz on untrusted hosts and blocks bare/spoofed/out-of-scope/admin calls', async () => {
    const { rootWs, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_dev',
      kind: 'scenario',
      name: 'Ivo Dev Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }],
        excludeProjects: [{ deviceId: 'nas-box', projectPath: '/srv/secret' }],
        enforceScope: true,
      },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_open',
      kind: 'scenario',
      name: 'Ivo Open Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }],
      },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_nas_worker',
      kind: 'scenario',
      name: 'NAS Worker Bot',
      hostDeviceId: 'nas-box',
      scope: { mode: 'scoped', deviceIds: ['nas-box'] },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_root_ops',
      kind: 'scenario',
      name: 'Root Ops Bot',
      hostDeviceId: 'dev-root',
      scope: { mode: 'cluster' },
    })
    syncAll()

    const makeFrame = (op: string, body: Record<string, unknown>): BrokerRequestFrame =>
      ({ t: 'req', id: 'req-1', op, body }) as unknown as BrokerRequestFrame

    // A. 无 callerBotId 的裸横向调用（即使目标也是 untrusted nas-box）全部拒绝
    for (const op of ['exec.start', 'fs.read', 'projects.list', 'hostAgent.remote.board', 'task.create']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { projectPath: '/srv/infra' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).toThrow(/裸横向调用/)
    }

    // B. 合法 callerBotId + 宿主绑定匹配 + 领地内 + 工作面 RPC → 放行
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskCreate', {
          callerBotId: 'bot:scn_ivo_dev',
          projectPath: '/srv/infra',
          title: 'sync',
          prompt: 'run',
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()

    // C. 显式开启 enforceScope=true 的 Bot 访问越界项目 → 拒绝；默认未开启 enforceScope 的 Bot 放行全集群工作面 RPC 与跨 Bot 委托
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskCreate', {
          callerBotId: 'bot:scn_ivo_dev',
          projectPath: '/srv/other',
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).toThrow(/领地范围/)
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.taskCreate', {
          callerBotId: 'bot:scn_ivo_open',
          projectPath: '/srv/other',
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()
    // C2. untrusted 托管 Bot 禁止直接委派给 bot:starhive 或 root/trusted 托管 Bot
    for (const [targetBotId, targetSelfDeviceId, targetWs] of [
      ['bot:starhive', 'dev-root', rootWs],
      ['bot:starhive', 'nas-box', nasWs],
      ['bot:scn_root_ops', 'dev-root', rootWs],
    ] as const) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame('bot.rpc', {
            botId: targetBotId,
            action: 'delegate',
            payload: { callerBotId: 'bot:scn_ivo_open', instruction: 'help' },
          }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: targetSelfDeviceId,
          workspace: targetWs,
        }),
      ).toThrow(/受控 Bot 横向鉴权拒绝/)
    }
    // untrusted 托管 Bot 委派给另一 untrusted 托管 Bot：未开 enforceScope 放行，开 enforceScope 且越界拒绝
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:scn_nas_worker',
          action: 'delegate',
          payload: { callerBotId: 'bot:scn_ivo_open', instruction: 'check nas' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:scn_nas_worker',
          action: 'delegationCallback',
          payload: { callerBotId: 'bot:scn_ivo_open', targetBotId: 'bot:scn_spoofed' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'dev-root',
        workspace: rootWs,
      }),
    ).toThrow(/targetBotId/)
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:starhive',
          action: 'configure',
          payload: { callerBotId: 'bot:scn_ivo_open', memory: 'tamper' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).toThrow(/受控 Bot 横向鉴权拒绝/)

    // C3. 未写入 NS2 的内置 Host Bot（bot:host:<peerDeviceId>）：
    // - 放行 delegationCallback（含防伪造 targetBotId 校验）与对同级 untrusted 节点 Bot 的 delegate
    // - 禁止委派给 root/trusted 节点 Bot、禁止冒充其他设备 Host Bot、禁止调用非委托类工作面 RPC
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:starhive',
          action: 'delegationCallback',
          payload: { callerBotId: 'bot:host:ivo-wsl', targetBotId: 'bot:host:ivo-wsl' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'dev-root',
        workspace: rootWs,
      }),
    ).not.toThrow()
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:starhive',
          action: 'delegationCallback',
          payload: { callerBotId: 'bot:host:ivo-wsl', targetBotId: 'bot:scn_spoofed' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'dev-root',
        workspace: rootWs,
      }),
    ).toThrow(/targetBotId/)
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:scn_nas_worker',
          action: 'delegate',
          payload: { callerBotId: 'bot:host:ivo-wsl', instruction: 'check nas' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()
    for (const [targetBotId, targetSelfDeviceId, targetWs] of [
      ['bot:starhive', 'dev-root', rootWs],
      ['bot:scn_root_ops', 'dev-root', rootWs],
    ] as const) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame('bot.rpc', {
            botId: targetBotId,
            action: 'delegate',
            payload: { callerBotId: 'bot:host:ivo-wsl', instruction: 'escalate' },
          }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: targetSelfDeviceId,
          workspace: targetWs,
        }),
      ).toThrow(/受控 Bot 横向鉴权拒绝/)
    }
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('bot.rpc', {
          botId: 'bot:scn_nas_worker',
          action: 'delegate',
          payload: { callerBotId: 'bot:host:nas-box', instruction: 'spoof host bot' },
        }),
        peerDeviceId: 'ivo-wsl',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).toThrow(/未在 NS2 注册表中找到活跃 Bot/)
    for (const op of ['hostAgent.remote.board', 'hostAgent.remote.taskCreate', 'projects.list', 'chat.list']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { callerBotId: 'bot:host:ivo-wsl', projectPath: '/srv/infra' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).toThrow(/未在 NS2 注册表中找到活跃 Bot/)
    }

    // D. 冒充其他宿主上的 Bot（nas-box 冒充 ivo-wsl 的 Bot 访问 root）→ 拒绝
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('hostAgent.remote.board', {
          callerBotId: 'bot:scn_ivo_dev',
        }),
        peerDeviceId: 'nas-box',
        selfDeviceId: 'dev-root',
        workspace: rootWs,
      }),
    ).toThrow(/宿主绑定/)

    // E. ADMIN_ONLY_OPS 或非白名单操作（即使带合法 callerBotId）→ 拒绝
    for (const op of [
      'broker.directUpdate',
      'node.webConfig.set',
      'sudo.exec',
      'flow.remoteCheck',
      'exec.start',
      'projects.add',
    ]) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { callerBotId: 'bot:scn_ivo_dev', projectPath: '/srv/infra' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).toThrow(/无权调用|受控 Bot 横向鉴权拒绝/)
    }

    // F. root 节点调用 flow.remoteCheck 放行，但未协商 bot.v1 时 router 层拒绝
    expect(() =>
      assertPeerRequestAuthorized({
        frame: makeFrame('flow.remoteCheck', { command: 'echo ok' }),
        peerDeviceId: 'dev-root',
        selfDeviceId: 'nas-box',
        workspace: nasWs,
      }),
    ).not.toThrow()
    await expect(
      dispatchBrokerRequest(
        makeFrame('flow.remoteCheck', { command: 'echo ok' }),
        { negotiated: [] } as unknown as BrokerDispatchContext,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
  })

  it('enforces object-level chatId scope & excludeProjects authz and narrows projectless allowlist for scoped bots', async () => {
    const { rootWs, nasDir, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_dev',
      kind: 'scenario',
      name: 'Ivo Dev Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        deviceIds: ['nas-box'],
        excludeProjects: [{ deviceId: 'nas-box', projectPath: '/srv/secret' }],
        enforceScope: true,
      },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_narrow',
      kind: 'scenario',
      name: 'Narrow Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }],
        enforceScope: true,
      },
    })
    syncAll()

    const nowIso = new Date().toISOString()
    for (const [chatId, projectPath, cwd] of [
      ['chatallowed1', '/srv/infra', '/srv/infra'],
      ['chatsecret01', '/srv/secret', '/srv/secret'],
      ['chatother001', undefined, '/srv/other'],
    ] as const) {
      await writeChatMeta(nasDir, {
        chatId,
        engine: 'claude',
        mode: 'default',
        cwd,
        ...(projectPath !== undefined ? { projectPath } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      } as never)
    }

    const resolveChatProjectPath = createLocalChatProjectPathResolver(nasDir)
    const makeFrame = (op: string, body: Record<string, unknown>): BrokerRequestFrame =>
      ({ t: 'req', id: 'req-obj', op, body }) as unknown as BrokerRequestFrame

    // 1. 领地内 chatId 放行
    for (const op of ['chat.send', 'task.mergeLocal']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { callerBotId: 'bot:scn_narrow', chatId: 'chatallowed1' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
          resolveChatProjectPath,
        }),
      ).not.toThrow()
    }

    // 2. excludeProjects 与领地外 chatId（含伪造合法 projectPath 绕过尝试）一律拒绝
    for (const [botId, op, body] of [
      ['bot:scn_ivo_dev', 'chat.send', { chatId: 'chatsecret01' }],
      ['bot:scn_ivo_dev', 'chat.approve', { chatId: 'chatsecret01' }],
      ['bot:scn_ivo_dev', 'task.mergeLocal', { chatId: 'chatsecret01' }],
      ['bot:scn_ivo_dev', 'task.rollback', { chatId: 'chatsecret01', projectPath: '/srv/infra' }],
      ['bot:scn_narrow', 'chat.send', { chatId: 'chatother001' }],
      ['bot:scn_narrow', 'task.mergeLocal', { chatId: 'chatother001' }],
      ['bot:scn_narrow', 'chat.send', { chatId: 'chatmissing1' }],
      ['bot:scn_narrow', 'hostAgent.remote.delegate', { instruction: 'run' }],
      ['bot:scn_narrow', 'chat.create', {}],
    ] as const) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { callerBotId: botId, ...body }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
          resolveChatProjectPath,
        }),
      ).toThrow(/受控 Bot 横向鉴权拒绝/)
    }

    // 3. 只读发现白名单无 projectPath 仍放行
    for (const op of ['projects.list', 'hostAgent.remote.board', 'chat.list']) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeFrame(op, { callerBotId: 'bot:scn_narrow' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: 'nas-box',
          workspace: nasWs,
          resolveChatProjectPath,
        }),
      ).not.toThrow()
    }
  })

  it('rejects hostAgent.remote.delegate from untrusted bots even with valid callerBotId and in-scope projectPath', async () => {
    const { rootWs, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_all',
      kind: 'scenario',
      name: 'Ivo All Bot',
      hostDeviceId: 'ivo-wsl',
      scope: { mode: 'cluster' },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_scoped',
      kind: 'scenario',
      name: 'Ivo Scoped Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }],
        enforceScope: true,
      },
    })
    syncAll()

    const makeFrame = (body: Record<string, unknown>): BrokerRequestFrame =>
      ({ t: 'req', id: 'req-del', op: 'hostAgent.remote.delegate', body }) as unknown as BrokerRequestFrame

    for (const [targetDeviceId, targetWs, body] of [
      ['dev-root', rootWs, { callerBotId: 'bot:scn_ivo_all', instruction: 'run on root' }],
      ['nas-box', nasWs, { callerBotId: 'bot:scn_ivo_all', instruction: 'run on trusted' }],
      [
        'nas-box',
        nasWs,
        {
          callerBotId: 'bot:scn_ivo_scoped',
          projectPath: '/srv/infra',
          instruction: 'run in scope',
        },
      ],
    ] as const) {
      let caught: unknown
      try {
        assertPeerRequestAuthorized({
          frame: makeFrame(body),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId: targetDeviceId,
          workspace: targetWs,
        })
      } catch (err) {
        caught = err
      }
      expect(caught).toMatchObject({ code: 'UNAUTHORIZED' })
      expect((caught as Error).message).toMatch(/Bot 横向通道不允许调用 hostAgent\.remote\.delegate/)
    }
  })

  it('blocks local control/management actions on untrusted nodes via control.sock dispatcher', async () => {
    const { wslWs } = setupThreeNodeCluster()
    const baseCtx = {
      deviceId: 'ivo-wsl',
      zeroHub: true,
      peerPort: 8445,
      activePeers: 1,
      directoryEpoch: 1,
      hasCert: true,
      hasTailnetAdmin: false,
      workspace: wslWs,
      webController: null,
      localWebService: null,
      sudoDispatcher: null,
    }

    for (const action of [
      'web.enable',
      'web.open',
      'workspace.invite',
      'workspace.approve',
      'workspace.revoke',
      'workspace.exportMember',
      'sudo.exec',
      'sudo.audit',
      'sudo.nodes',
    ] as const) {
      await expect(dispatchBrokerControlAction(action, {}, baseCtx)).rejects.toThrow(/untrusted/i)
    }

    // 本机只读状态诊断仍允许
    const status = await dispatchBrokerControlAction('peer.status', {}, baseCtx)
    expect((status as { deviceId: string }).deviceId).toBe('ivo-wsl')
  })

  it('allows authorized untrusted Scenario Bot to create remote tasks with botId attribution and enriches inplace lock conflicts', async () => {
    const { rootWs, nasDir, nasWs, wslDir, wslWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_nas',
      kind: 'scenario',
      name: 'NAS 管家',
      hostDeviceId: 'nas-box',
      scope: { mode: 'scoped', projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }] },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_proxy',
      kind: 'scenario',
      name: 'Proxy Ops',
      hostDeviceId: 'ivo-wsl',
      scope: { mode: 'scoped', projects: [{ deviceId: 'nas-box', projectPath: '/srv/infra' }] },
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
      delegateLocalHost: async () => ({ ok: true, text: 'ok' }),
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
      { peer: { deviceId: 'ivo-wsl', role: 'untrusted' } },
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
    expect(wslBots).toContain('bot:host:ivo-wsl')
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

      // 单机 Host Bot 排除活跃 Scenario Bot 与 bot:starhive 的任务，仅保留本机手动/已归档兜底任务
      expect(hostRes.board.activeTasks.map(t => t.chatId).sort()).toEqual([
        'chat-archived-bot',
        'chat-legacy',
      ])
      expect(hostRes.summary.activeTasksCount).toBe(2)
      expect(hostRes.summary.pendingDecisionsCount).toBe(2)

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

  it('filters handleBoard, projects.list, and chat.list responses when caller bot has enforceScope=true', async () => {
    const { rootWs, nasDir, nasWs, syncAll } = setupThreeNodeCluster()
    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_scoped_reader',
      kind: 'scenario',
      name: 'Scoped Reader',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        deviceIds: ['nas-box'],
        excludeProjects: [{ deviceId: 'nas-box', projectPath: '/srv/secret' }],
        enforceScope: true,
      },
    })
    syncAll()

    const bot = new WorkspaceBotRegistryService(nasWs).getBot('bot:scn_scoped_reader')!
    const isProjectAllowed = createBotProjectFilter({
      bot,
      selfDeviceId: 'nas-box',
      workspace: nasWs,
    })
    expect(isProjectAllowed).toBeDefined()

    // 1. HostRemoteRpcHandler.handleBoard 过滤 managedProjects / activeTasks / pendingDecisions / projectOverviews / pendingTaskConfirmations
    const nowIso = new Date().toISOString()
    const handler = new HostRemoteRpcHandler({
      brokerRoot: nasDir,
      selfDeviceId: 'nas-box',
      hostname: 'nas-box',
      confirmations: new TaskConfirmationStore(nasDir),
      ownerGuard: new HostOwnerGuard({ selfDeviceId: 'nas-box', hasActivePeer: () => true }),
      listManagedProjects: () => ['/srv/infra', '/srv/secret'],
      delegateLocalHost: async () => ({ ok: true, text: '' }),
      isAuthorizedBotCaller: input =>
        verifyAuthorizedBotLateralCaller({
          workspace: nasWs,
          selfDeviceId: 'nas-box',
          ...input,
        }).allowed,
      taskBridge: {
        buildStateBoard: async () => ({
          generatedAt: nowIso,
          scope: { kind: 'device' },
          activeTasks: [
            { chatId: 'c1', title: 'ok', engine: 'claude', projectPath: '/srv/infra', turnState: 'idle', updatedAt: nowIso },
            { chatId: 'c2', title: 'secret', engine: 'claude', projectPath: '/srv/secret', turnState: 'idle', updatedAt: nowIso },
          ],
          pendingDecisions: [
            { chatId: 'c1', taskTitle: 'ok', projectPath: '/srv/infra', kind: 'approval', requestId: 'r1', summary: 's1', createdAt: nowIso },
            { chatId: 'c2', taskTitle: 'secret', projectPath: '/srv/secret', kind: 'approval', requestId: 'r2', summary: 's2', createdAt: nowIso },
          ],
          pendingTaskConfirmations: [
            {
              id: 'conf1',
              taskRef: { chatId: 'c1', title: 'ok', projectPath: '/srv/infra' },
              category: 'review_result',
              state: 'pending',
              summary: 's1',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
            {
              id: 'conf2',
              taskRef: { chatId: 'c2', title: 'secret', projectPath: '/srv/secret' },
              category: 'review_result',
              state: 'pending',
              summary: 's2',
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          ],
          projectOverviews: [
            { projectPath: '/srv/infra', hostId: 'device:self', activeTasks: 1, blockedDecisions: 1, pendingProposals: 0, enabledCrons: 0 },
            { projectPath: '/srv/secret', hostId: 'device:self', activeTasks: 1, blockedDecisions: 1, pendingProposals: 0, enabledCrons: 0 },
          ],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
        }),
      } as unknown as HostTaskBridge,
    })

    const boardRes = (await handler.dispatch(
      'hostAgent.remote.board',
      { callerBotId: 'bot:scn_scoped_reader' },
      { peer: { deviceId: 'ivo-wsl', role: 'untrusted' } },
    )) as {
      managedProjects: string[]
      board: {
        activeTasks: Array<{ chatId: string }>
        pendingDecisions: Array<{ chatId: string }>
        pendingTaskConfirmations?: Array<{ id: string }>
        projectOverviews?: Array<{ projectPath: string }>
      }
    }
    expect(boardRes.managedProjects).toEqual(['/srv/infra'])
    expect(boardRes.board.activeTasks.map(t => t.chatId)).toEqual(['c1'])
    expect(boardRes.board.pendingDecisions.map(d => d.chatId)).toEqual(['c1'])
    expect(boardRes.board.pendingTaskConfirmations?.map(c => c.id)).toEqual(['conf1'])
    expect(boardRes.board.projectOverviews?.map(p => p.projectPath)).toEqual(['/srv/infra'])

    // 显式请求被排除项目的 board（含 /. 穿越尝试）被拒绝
    await expect(
      handler.dispatch(
        'hostAgent.remote.board',
        { callerBotId: 'bot:scn_scoped_reader', projectPath: '/srv/secret/.' },
        { peer: { deviceId: 'ivo-wsl', role: 'untrusted' } },
      ),
    ).rejects.toThrow(/权限拒绝|无权访问/)

    // 2. projects.list 过滤越界/排除项目
    const projRes = (await dispatchMeshRequest(
      { t: 'req', id: 'p1', op: 'projects.list', body: {} } as unknown as BrokerRequestFrame,
      {
        negotiated: ['mesh.v1'],
        projects: {
          list: () => [
            { path: '/srv/infra', addedAt: nowIso },
            { path: '/srv/secret', addedAt: nowIso },
            { path: '/srv/secret/.', addedAt: nowIso },
          ],
        } as never,
        localUsage: null,
        isProjectAllowed,
      },
    )) as { projects: Array<{ path: string }> }
    expect(projRes.projects.map(p => p.path)).toEqual(['/srv/infra'])

    // 3. chat.list 过滤越界/排除项目
    const chatRes = (await dispatchBrokerRequest(
      { t: 'req', id: 'c1', op: 'chat.list', body: {} } as unknown as BrokerRequestFrame,
      {
        negotiated: ['chat.v2', 'chat.v3'],
        chatCapable: true,
        hasFeature: () => true,
        isProjectAllowed,
        chat: {
          dispatch: async () => ({
            chats: [
              { chatId: 'ok1', cwd: '/srv/infra', projectPath: '/srv/infra', engine: 'claude', mode: 'default', turnState: 'idle', createdAt: nowIso, updatedAt: nowIso },
              { chatId: 'sec1', cwd: '/srv/secret', projectPath: '/srv/secret', engine: 'claude', mode: 'default', turnState: 'idle', createdAt: nowIso, updatedAt: nowIso },
              { chatId: 'sec2', cwd: '/srv/infra/../secret', engine: 'claude', mode: 'default', turnState: 'idle', createdAt: nowIso, updatedAt: nowIso },
            ],
          }),
        } as unknown as ChatManager,
      } as unknown as BrokerDispatchContext,
    )) as { chats: Array<{ chatId: string }> }
    expect(chatRes.chats.map(c => c.chatId)).toEqual(['ok1'])
  })

  it('blocks untrusted-hosted Bot hostAgent.remote.delegate to root/trusted/untrusted nodes while allowing root/trusted->untrusted', async () => {
    const { rootDir, nasDir, rootWs, nasWs, syncAll } = setupThreeNodeCluster()
    const trustedDir = makeTempDir('sh-bot-trusted-')
    const trustedId = generateDeviceIdentity('dev-trusted')
    rootWs.approveDevice({
      deviceId: trustedId.deviceId,
      signPubKey: trustedId.sign.pubKey,
      boxPubKey: trustedId.box.pubKey,
      role: 'trusted',
      label: 'dev-trusted',
    })
    const trustedWs = new WorkspaceRuntime({
      root: trustedDir,
      store: new WorkspaceStore({
        identity: trustedId,
        snapshot: rootWs.store.getSnapshot(),
      }),
    })

    const rootReg = new WorkspaceBotRegistryService(rootWs)
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_open',
      kind: 'scenario',
      name: 'Ivo Open Bot',
      hostDeviceId: 'ivo-wsl',
      scope: { mode: 'cluster' },
    })
    await rootReg.upsertBot({
      id: 'bot:scn_ivo_scoped',
      kind: 'scenario',
      name: 'Ivo Scoped Bot',
      hostDeviceId: 'ivo-wsl',
      scope: {
        mode: 'scoped',
        enforceScope: true,
        projects: [
          { deviceId: 'dev-root', projectPath: '/srv/root' },
          { deviceId: 'dev-trusted', projectPath: '/srv/trusted' },
          { deviceId: 'nas-box', projectPath: '/srv/infra' },
        ],
      },
    })
    syncAll()
    trustedWs.store.applySnapshotReset(rootWs.store.getSnapshot())

    const makeDelegateFrame = (body: Record<string, unknown>): BrokerRequestFrame =>
      ({ t: 'req', id: 'req-del', op: 'hostAgent.remote.delegate', body }) as unknown as BrokerRequestFrame

    // 1. peerAuthz: untrusted 节点持有效 NS2 注册 Bot（无论是否开启 enforceScope，无论目标为 root/trusted/untrusted）发起 hostAgent.remote.delegate 均被拒绝
    for (const [callerBotId, selfDeviceId, targetWs, projectPath] of [
      ['bot:scn_ivo_open', 'dev-root', rootWs, '/srv/root'],
      ['bot:scn_ivo_scoped', 'dev-root', rootWs, '/srv/root'],
      ['bot:scn_ivo_open', 'dev-trusted', trustedWs, '/srv/trusted'],
      ['bot:scn_ivo_scoped', 'dev-trusted', trustedWs, '/srv/trusted'],
      ['bot:scn_ivo_open', 'nas-box', nasWs, '/srv/infra'],
      ['bot:scn_ivo_scoped', 'nas-box', nasWs, '/srv/infra'],
    ] as const) {
      expect(
        verifyAuthorizedBotLateralCaller({
          workspace: targetWs,
          peerDeviceId: 'ivo-wsl',
          selfDeviceId,
          callerBotId,
          op: 'hostAgent.remote.delegate',
          projectPath,
        }).allowed,
      ).toBe(false)
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeDelegateFrame({ callerBotId, projectPath, instruction: 'run' }),
          peerDeviceId: 'ivo-wsl',
          selfDeviceId,
          workspace: targetWs,
        }),
      ).toThrow(/Bot 横向通道不允许调用 hostAgent\.remote\.delegate/)
    }

    // 2. peerAuthz 回归: root / trusted -> untrusted 正常放行
    for (const peerDeviceId of ['dev-root', 'dev-trusted'] as const) {
      expect(() =>
        assertPeerRequestAuthorized({
          frame: makeDelegateFrame({ projectPath: '/srv/infra', instruction: 'check' }),
          peerDeviceId,
          selfDeviceId: 'nas-box',
          workspace: nasWs,
        }),
      ).not.toThrow()
    }

    // 3. HostRemoteRpcHandler 纵深防御: 即使 isAuthorizedBotCaller 返回 true，任意节点（root/trusted/untrusted）均拒绝 untrusted 发起 hostAgent.remote.delegate
    const makeHandler = (opts: {
      brokerRoot: string
      selfDeviceId: string
      managedProjects: string[]
      isAuthorizedBotCaller: () => boolean
    }) => {
      const delegateLocalHost = vi.fn(async () => ({ ok: true, text: 'DELEGATED' }))
      const handler = new HostRemoteRpcHandler({
        brokerRoot: opts.brokerRoot,
        selfDeviceId: opts.selfDeviceId,
        hostname: opts.selfDeviceId,
        taskBridge: {} as unknown as HostTaskBridge,
        confirmations: new TaskConfirmationStore(opts.brokerRoot),
        ownerGuard: new HostOwnerGuard({ selfDeviceId: opts.selfDeviceId, hasActivePeer: () => true }),
        listManagedProjects: () => opts.managedProjects,
        delegateLocalHost,
        isAuthorizedBotCaller: opts.isAuthorizedBotCaller,
      })
      return { handler, delegateLocalHost }
    }

    for (const [brokerRoot, selfDeviceId, managedProjects, projectPath] of [
      [rootDir, 'dev-root', ['/srv/root'], '/srv/root'],
      [trustedDir, 'dev-trusted', ['/srv/trusted'], '/srv/trusted'],
      [nasDir, 'nas-box', ['/srv/infra'], '/srv/infra'],
    ] as const) {
      const { handler, delegateLocalHost } = makeHandler({
        brokerRoot,
        selfDeviceId,
        managedProjects: [...managedProjects],
        isAuthorizedBotCaller: () => true,
      })
      await expect(
        handler.dispatch(
          'hostAgent.remote.delegate',
          { callerBotId: 'bot:scn_ivo_open', projectPath, instruction: 'escalate' },
          { peer: { deviceId: 'ivo-wsl', role: 'untrusted' } },
        ),
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
      expect(delegateLocalHost).not.toHaveBeenCalled()
    }

    // 4. HostRemoteRpcHandler 回归: root / trusted -> untrusted 正常执行
    const nasHandler = makeHandler({
      brokerRoot: nasDir,
      selfDeviceId: 'nas-box',
      managedProjects: ['/srv/infra'],
      isAuthorizedBotCaller: () => true,
    })
    for (const [peerDeviceId, role] of [
      ['dev-root', 'root'],
      ['dev-trusted', 'trusted'],
    ] as const) {
      await expect(
        nasHandler.handler.dispatch(
          'hostAgent.remote.delegate',
          { projectPath: '/srv/infra', instruction: `${role} check` },
          { peer: { deviceId: peerDeviceId, role } },
        ),
      ).resolves.toMatchObject({ ok: true, text: 'DELEGATED' })
    }
    expect(nasHandler.delegateLocalHost).toHaveBeenCalledTimes(2)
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
        scope: { mode: 'cluster' },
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
