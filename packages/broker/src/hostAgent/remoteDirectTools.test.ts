import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BOT_LATERAL_ALLOWED_OPS,
  WORKSPACE_BOTS_REGISTRY_KEY,
  brokerOps,
  isHostAgentRemoteOp,
  isHostAgentRemoteTrustedOnlyOp,
  isHostAgentRemoteWriteOp,
  type BotDefinition,
  type BrokerRequestFrame,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { readChatMeta, writeChatMeta } from '../chat/log.js'
import { chatPaths } from '../chat/storage/paths.js'
import { HierarchicalMemoryStore } from '../memory/index.js'
import { LocalProjectsStore } from '../mesh/localProjects.js'
import { assertPeerRequestAuthorized, createLocalChatMetaResolver } from '../mesh/peerAuthz.js'
import { defaultTimeoutForMeshOp } from '../mesh/peerRouter.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { registerManagedProject } from './projectAdmin.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { RemoteTaskTracker } from './remoteTracker.js'
import { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import { buildHostControlTools } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import type { HostRemoteCluster } from './remoteCluster.js'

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

function makeWorkspaceRuntime(input: {
  roles: Record<string, 'root' | 'trusted' | 'untrusted' | 'revoked' | 'unknown'>
  bots?: Record<string, BotDefinition>
}): WorkspaceRuntime {
  return {
    isTrustedRole: (id: string) => input.roles[id] === 'root' || input.roles[id] === 'trusted',
    getRoleOf: (id: string) => input.roles[id] ?? 'unknown',
    getConfig: (key: string) =>
      key === WORKSPACE_BOTS_REGISTRY_KEY && input.bots !== undefined
        ? { version: 1, bots: input.bots }
        : undefined,
    getActiveMemberInfo: (id: string) =>
      input.roles[id] !== undefined ? { deviceId: id, label: id } : undefined,
  } as unknown as WorkspaceRuntime
}

function makeBot(overrides: Partial<BotDefinition> & { id: string; hostDeviceId: string }): BotDefinition {
  return {
    kind: 'scenario',
    name: overrides.id,
    description: '',
    personaPrompt: '',
    scope: { mode: 'cluster' },
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

async function seedTask(brokerRoot: string, chatId: string, projectPath: string): Promise<void> {
  mkdirSync(chatPaths(brokerRoot, chatId).dir, { recursive: true })
  await writeChatMeta(brokerRoot, {
    chatId,
    engine: 'claude',
    mode: 'default',
    cwd: projectPath,
    projectPath,
    kind: 'task',
    title: `Task ${chatId}`,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
  })
}

describe('Stage 1 cross-device direct tools & peer RPC authz', () => {
  it.each([
    ['hostAgent.remote.deviceTaskCreate', true, true, false, 180_000],
    ['hostAgent.remote.projectRegister', true, true, false, 65_000],
    ['hostAgent.remote.taskMergeLocal', true, false, true, 65_000],
    ['hostAgent.remote.taskApplyCopy', true, false, true, 65_000],
    ['hostAgent.remote.taskDiff', false, false, true, 20_000],
    ['hostAgent.remote.taskRollback', true, false, true, 65_000],
    ['hostAgent.remote.taskReopen', true, false, true, 20_000],
  ] as const)(
    'registers protocol metadata, lateral allowlist, and timeout for %s',
    (op, isWrite, isTrustedOnly, inLateral, minTimeout) => {
      expect(isHostAgentRemoteOp(op)).toBe(true)
      expect(isHostAgentRemoteWriteOp(op)).toBe(isWrite)
      expect(isHostAgentRemoteTrustedOnlyOp(op)).toBe(isTrustedOnly)
      expect(BOT_LATERAL_ALLOWED_OPS.has(op)).toBe(inLateral)
      expect(brokerOps[op]).toBeDefined()
      expect(defaultTimeoutForMeshOp(op)).toBeGreaterThanOrEqual(minTimeout)
    },
  )

  it.each([
    ['hostAgent.remote.deviceTaskCreate', { title: 'ops', prompt: 'check disk', callerBotId: 'bot:scn_edge' }],
    ['hostAgent.remote.projectRegister', { projectPath: '/tmp/p', callerBotId: 'bot:scn_edge' }],
  ] as const)(
    'rejects untrusted peer even with valid callerBotId on %s in both L1 peerAuthz and L2 HostRemoteRpcHandler',
    async (op, body) => {
      const root = makeTempDir('starhive-authz-')
      const bot = makeBot({ id: 'bot:scn_edge', hostDeviceId: 'dev-untrusted', scope: { mode: 'cluster' } })
      const workspace = makeWorkspaceRuntime({
        roles: { 'dev-root': 'root', 'dev-trusted': 'trusted', 'dev-untrusted': 'untrusted' },
        bots: { [bot.id]: bot },
      })
      const frame = { t: 'req', id: '1', op, body } as unknown as BrokerRequestFrame
      expect(() =>
        assertPeerRequestAuthorized({
          frame,
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-target',
          workspace,
        }),
      ).toThrow(/FORBIDDEN_UNTRUSTED_PEER/)

      const handler = new HostRemoteRpcHandler({
        brokerRoot: root,
        selfDeviceId: 'dev-target',
        hostname: 'target',
        taskBridge: {} as HostTaskBridge,
        confirmations: new TaskConfirmationStore(root),
        ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-target', hasActivePeer: () => true }),
        listManagedProjects: () => [],
        delegateLocalHost: vi.fn(),
        isAuthorizedBotCaller: () => true,
      })
      await expect(
        handler.dispatch(op, body as Record<string, unknown>, {
          peer: { deviceId: 'dev-untrusted', role: 'untrusted' },
        }),
      ).rejects.toThrow(/FORBIDDEN_UNTRUSTED_PEER/)
    },
  )

  it.each(['root', 'trusted'] as const)(
    'allows %s peer to call remote deviceTaskCreate (with idempotency & orchestrator) and projectRegister (with whitelist)',
    async role => {
      const root = makeTempDir('starhive-trusted-rpc-')
      const fakeHome = makeTempDir('starhive-home-')
      const allowedProj = join(fakeHome, 'workspace', 'demo-app')
      mkdirSync(allowedProj, { recursive: true })
      const dwPath = join(root, 'state', 'device-workspace')
      mkdirSync(dwPath, { recursive: true })

      const store = new HostAgentStore(root)
      const localProjects = new LocalProjectsStore(root)
      const createTask = vi.fn(async (input: { projectPath: string; title: string }) => {
        const chatId = role === 'root' ? 'dwroot000001' : 'dwtrust00001'
        await seedTask(root, chatId, input.projectPath)
        return { chatId, projectPath: input.projectPath, workspaceMode: 'inplace' }
      })
      const onBoardMutated = vi.fn()
      const handler = new HostRemoteRpcHandler({
        brokerRoot: root,
        selfDeviceId: 'dev-target',
        hostname: 'target-host',
        taskBridge: { createTask } as unknown as HostTaskBridge,
        confirmations: new TaskConfirmationStore(root),
        ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-target', hasActivePeer: () => true }),
        listManagedProjects: () => localProjects.list().map(p => p.path),
        delegateLocalHost: vi.fn(),
        ensureDeviceWorkspace: async () => dwPath,
        registerProject: input =>
          registerManagedProject(
            {
              brokerRoot: root,
              homeDir: fakeHome,
              store,
              localProjects,
              now: () => new Date('2026-12-18T00:00:00.000Z'),
            },
            input,
          ),
        onBoardMutated,
      })
      const caller = { peer: { deviceId: `dev-${role}`, role } }

      const created = (await handler.dispatch(
        'hostAgent.remote.deviceTaskCreate',
        {
          title: 'Disk audit',
          prompt: 'Check disk usage',
          idempotencyKey: 'idem-1',
          callerBotId: 'bot:starhive',
          callerHostname: 'mac-root',
        },
        caller,
      )) as { chatId: string; projectPath: string }
      expect(created.projectPath).toBe(dwPath)
      const meta = await readChatMeta(root, created.chatId)
      expect(meta?.orchestrator?.deviceId).toBe(`dev-${role}`)
      expect(meta?.orchestrator?.botId).toBe('bot:starhive')

      // Idempotent replay does not recreate
      const replayed = (await handler.dispatch(
        'hostAgent.remote.deviceTaskCreate',
        { title: 'Disk audit', prompt: 'Check disk usage', idempotencyKey: 'idem-1' },
        caller,
      )) as { chatId: string }
      expect(replayed.chatId).toBe(created.chatId)
      expect(createTask).toHaveBeenCalledTimes(1)

      // registerProject inside whitelist succeeds, traversal/outside rejected
      const regRes = (await handler.dispatch(
        'hostAgent.remote.projectRegister',
        { projectPath: allowedProj, name: 'Demo App' },
        caller,
      )) as { ok: true; project: { path: string; name: string } }
      expect(regRes.ok).toBe(true)
      expect(regRes.project.name).toBe('Demo App')

      await expect(
        handler.dispatch(
          'hostAgent.remote.projectRegister',
          { projectPath: `${fakeHome}/../etc` },
          caller,
        ),
      ).rejects.toThrow(/不允许包含 "\." 或 "\.\."/)
      await expect(
        handler.dispatch(
          'hostAgent.remote.projectRegister',
          { projectPath: '/etc' },
          caller,
        ),
      ).rejects.toThrow(/不在允许的工作区白名单内|禁止注册系统敏感目录/)
      expect(onBoardMutated).toHaveBeenCalled()
    },
  )

  it.each([
    ['hostAgent.remote.taskMergeLocal', { chatId: 'tasklat00001', strategy: 'ff-only', autoArchive: true }],
    ['hostAgent.remote.taskApplyCopy', { chatId: 'tasklat00001', autoArchive: true }],
    ['hostAgent.remote.taskDiff', { chatId: 'tasklat00001', maxChars: 2048 }],
    ['hostAgent.remote.taskRollback', { chatId: 'tasklat00001', paths: ['a.txt'] }],
    ['hostAgent.remote.taskReopen', { chatId: 'tasklat00001', recyclePolicy: 'manual' }],
  ] as const)(
    'enforces BOT_LATERAL_ALLOWED_OPS & enforceScope=true for %s',
    async (op, baseBody) => {
      const root = makeTempDir('starhive-lateral-')
      const projAllowed = '/workspace/allowed'
      const projDenied = '/workspace/forbidden'
      await seedTask(root, 'tasklat00001', projAllowed)
      await seedTask(root, 'taskdeny0001', projDenied)

      const scopedBot = makeBot({
        id: 'bot:scn_scoped',
        hostDeviceId: 'dev-untrusted',
        scope: {
          mode: 'scoped',
          projects: [{ deviceId: 'dev-target', projectPath: projAllowed }],
          enforceScope: true,
        },
      })
      const workspace = makeWorkspaceRuntime({
        roles: { 'dev-untrusted': 'untrusted', 'dev-target': 'trusted' },
        bots: { [scopedBot.id]: scopedBot },
      })
      const resolveChatMeta = createLocalChatMetaResolver(root)

      // L1 allows in-scope task
      expect(
        assertPeerRequestAuthorized({
          frame: { t: 'req', id: '1', op, body: { ...baseBody, callerBotId: scopedBot.id } } as unknown as BrokerRequestFrame,
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-target',
          workspace,
          resolveChatMeta,
        }),
      ).toMatchObject({ id: scopedBot.id })

      // L1 blocks out-of-scope task (even if forged projectPath points to allowed project)
      expect(() =>
        assertPeerRequestAuthorized({
          frame: {
            t: 'req',
            id: '2',
            op,
            body: { ...baseBody, chatId: 'taskdeny0001', projectPath: projAllowed, callerBotId: scopedBot.id },
          } as unknown as BrokerRequestFrame,
          peerDeviceId: 'dev-untrusted',
          selfDeviceId: 'dev-target',
          workspace,
          resolveChatMeta,
        }),
      ).toThrow(/受控 Bot 横向鉴权拒绝/)

      // L2 executes in-scope task and rejects out-of-scope task
      const taskBridge = {
        mergeTaskLocal: vi.fn(async () => ({ merged: true, archived: true })),
        applyTaskCopy: vi.fn(async () => ({ applied: true, written: ['a.txt'], deleted: [], conflicts: [], archived: true })),
        getTaskDiff: vi.fn(async () => ({ mode: 'worktree', vcsKind: 'git-local', files: [], patch: '', totalAdded: 0, totalRemoved: 0 })),
        rollbackTaskChanges: vi.fn(async () => ({ restored: ['a.txt'], removed: [], skippedConflicts: [] })),
        reopenTask: vi.fn(async () => ({ ok: true, chatId: 'tasklat00001', recyclePolicy: 'manual' })),
      } as unknown as HostTaskBridge
      const handler = new HostRemoteRpcHandler({
        brokerRoot: root,
        selfDeviceId: 'dev-target',
        hostname: 'target',
        taskBridge,
        confirmations: new TaskConfirmationStore(root),
        ownerGuard: new HostOwnerGuard({ selfDeviceId: 'dev-target', hasActivePeer: () => true }),
        listManagedProjects: () => [projAllowed, projDenied],
        delegateLocalHost: vi.fn(),
        isAuthorizedBotCaller: ({ projectPath }) => projectPath === undefined || projectPath === projAllowed,
      })
      const caller = { peer: { deviceId: 'dev-untrusted', role: 'untrusted' as const } }

      await expect(
        handler.dispatch(op, { ...baseBody, callerBotId: scopedBot.id }, caller),
      ).resolves.toBeDefined()
      await expect(
        handler.dispatch(op, { ...baseBody, chatId: 'taskdeny0001', callerBotId: scopedBot.id }, caller),
      ).rejects.toThrow(/无权访问任务/)
    },
  )

  it('exposes optional deviceId on all 7 tools and manages remote tracker, confirmations, archiveDigest, and enforceScope', async () => {
    const root = makeTempDir('starhive-backend-remote-')
    const store = new HostAgentStore(root)
    const confirmations = new TaskConfirmationStore(root)
    const now = () => new Date('2026-12-18T12:00:00.000Z')

    const cluster = {
      selfDeviceId: 'dev-self',
      resolveHostname: (id: string) => (id === 'dev-remote' ? 'remote-box' : id),
      createRemoteDeviceTask: vi.fn(async () => ({
        chatId: 'remdw0000001',
        projectPath: '/remote/state/device-workspace',
        workspaceMode: 'inplace',
      })),
      registerRemoteProject: vi.fn(async () => ({
        ok: true as const,
        project: {
          path: '/home/u/new-proj',
          name: 'new-proj',
          addedAt: '2026-12-18T12:00:00.000Z',
          alreadyRegistered: false,
          createdDir: true,
          createdFiles: ['README.md'],
          isGitRepo: true,
          gitInitialized: true,
          createdInitialCommit: true,
        },
      })),
      mergeRemoteTaskLocal: vi.fn(async () => ({ merged: true, archived: true })),
      applyRemoteTaskCopy: vi.fn(async () => ({
        applied: true,
        written: ['src/a.ts'],
        deleted: [],
        conflicts: [],
        archived: true,
      })),
      getRemoteTaskDiff: vi.fn(async () => ({
        mode: 'worktree' as const,
        vcsKind: 'git-local' as const,
        files: [],
        patch: 'diff --git',
        totalAdded: 1,
        totalRemoved: 0,
      })),
      rollbackRemoteTaskChanges: vi.fn(async () => ({
        restored: ['a.txt'],
        removed: [],
        skippedConflicts: [],
      })),
      reopenRemoteTask: vi.fn(async () => ({
        ok: true,
        chatId: 'remreopen001',
        recyclePolicy: 'manual' as const,
      })),
      getRemoteTaskDetail: vi.fn(async () => ({
        chatId: 'remreopen001',
        projectPath: '/remote/proj',
        title: 'Reopened Remote',
      })),
    } as unknown as HostRemoteCluster

    const tracker = new RemoteTaskTracker({
      brokerRoot: root,
      cluster,
      getPeerPool: () => null,
      onControlEvent: () => {},
      onBoardInvalidated: () => {},
      onRemoteArchived: () => {},
      now,
    })
    const remote = {
      selfDeviceId: 'dev-self',
      cluster,
      tracker,
      resolveTrackedTaskRef: (chatId: string, deviceId?: string) => {
        const hit = tracker.list().find(t => t.chatId === chatId && (deviceId === undefined || t.deviceId === deviceId))
        return hit ? { chatId: hit.chatId, title: hit.title, projectPath: hit.projectPath, deviceId: hit.deviceId } : null
      },
    } as unknown as HostRemoteCoordinator

    const onTaskArchived = vi.fn()
    const onRemoteTracked = vi.fn()
    const backend = createHostToolsBackend({
      brokerRoot: root,
      store,
      memoryStore: new HierarchicalMemoryStore(root),
      confirmations,
      taskBridge: {} as HostTaskBridge,
      remote,
      now,
      listManagedProjects: () => [],
      getCronBridge: () => null,
      emit: () => {},
      onTaskArchived,
      onRemoteTracked,
      botContext: { id: 'bot:starhive', kind: 'starhive', name: 'Starhive', hostDeviceId: 'dev-self' },
    })

    const tools = buildHostControlTools({ kind: 'device' }, store, backend)
    const toolNames = [
      'create_device_task',
      'register_project',
      'merge_task_local',
      'apply_task_copy',
      'get_task_diff',
      'rollback_task_changes',
      'reopen_task',
    ] as const
    for (const name of toolNames) {
      const def = tools.find(t => t.name === name)
      expect(def, `tool ${name} missing`).toBeDefined()
      const props = (def!.inputSchema as { properties?: Record<string, unknown> }).properties
      expect(props?.deviceId, `tool ${name} missing deviceId schema`).toBeDefined()
    }

    const ctx = {
      hostId: DEVICE_HOST_ID,
      scope: { kind: 'device' as const },
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    // 1. create_device_task -> tracked
    const devTaskRes = await tools.find(t => t.name === 'create_device_task')!.execute(
      { deviceId: 'dev-remote', title: 'Check GPU', prompt: 'nvidia-smi' },
      ctx,
    )
    expect(devTaskRes.isError).toBeUndefined()
    expect(tracker.list().some(t => t.deviceId === 'dev-remote' && t.chatId === 'remdw0000001')).toBe(true)

    // 2. reopen_task -> unblocked & tracked
    const reopenRes = await tools.find(t => t.name === 'reopen_task')!.execute(
      { deviceId: 'dev-remote', chatId: 'remreopen001', recyclePolicy: 'manual' },
      ctx,
    )
    expect(reopenRes.isError).toBeUndefined()
    expect(tracker.list().some(t => t.deviceId === 'dev-remote' && t.chatId === 'remreopen001')).toBe(true)
    expect(onRemoteTracked).toHaveBeenCalledTimes(2)

    // 3. merge_task_local (archived) -> untrack + resolve confirmation + archiveDigest
    tracker.track({ deviceId: 'dev-remote', chatId: 'remmerge0001', projectPath: '/remote/p1', title: 'M1', relation: 'owner' })
    confirmations.upsertPending(
      { taskRef: { chatId: 'remmerge0001', title: 'M1', projectPath: '/remote/p1', deviceId: 'dev-remote' }, category: 'review_result', summary: 'pending' },
      now().toISOString(),
    )
    await tools.find(t => t.name === 'merge_task_local')!.execute(
      { deviceId: 'dev-remote', chatId: 'remmerge0001', strategy: 'squash', autoArchive: true },
      ctx,
    )
    expect(tracker.list().some(t => t.chatId === 'remmerge0001')).toBe(false)
    expect(confirmations.list().some(c => c.taskRef.chatId === 'remmerge0001')).toBe(false)
    expect(onTaskArchived).toHaveBeenCalledWith('remmerge0001')

    // 4. apply_task_copy (archived) -> untrack + resolve confirmation + archiveDigest
    tracker.track({ deviceId: 'dev-remote', chatId: 'remcopy00001', projectPath: '/remote/p2', title: 'C1', relation: 'owner' })
    confirmations.upsertPending(
      { taskRef: { chatId: 'remcopy00001', title: 'C1', projectPath: '/remote/p2', deviceId: 'dev-remote' }, category: 'review_result', summary: 'pending' },
      now().toISOString(),
    )
    await tools.find(t => t.name === 'apply_task_copy')!.execute(
      { deviceId: 'dev-remote', chatId: 'remcopy00001', autoArchive: true },
      ctx,
    )
    expect(tracker.list().some(t => t.chatId === 'remcopy00001')).toBe(false)
    expect(confirmations.list().some(c => c.taskRef.chatId === 'remcopy00001')).toBe(false)
    const digests = store.readArchiveDigests(DEVICE_HOST_ID)
    expect(digests.some(d => d.refId === 'dev-remote:remmerge0001')).toBe(true)
    expect(digests.some(d => d.refId === 'dev-remote:remcopy00001')).toBe(true)

    // 5. get_task_diff / rollback_task_changes / register_project
    const diffRes = await tools.find(t => t.name === 'get_task_diff')!.execute(
      { deviceId: 'dev-remote', chatId: 'remreopen001', maxChars: 4096 },
      ctx,
    )
    expect(diffRes.text).toContain('diff --git')
    const rbRes = await tools.find(t => t.name === 'rollback_task_changes')!.execute(
      { deviceId: 'dev-remote', chatId: 'remreopen001', paths: ['a.txt'] },
      ctx,
    )
    expect(rbRes.text).toContain('a.txt')
    const regRes = await tools.find(t => t.name === 'register_project')!.execute(
      { deviceId: 'dev-remote', projectPath: '/home/u/new-proj', createDir: true, initGit: true },
      ctx,
    )
    expect(regRes.text).toContain('remote-box')
  })
})
