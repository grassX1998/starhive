import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { createGitManager } from '../../git/runner.js'
import { silentLogger } from '../../log.js'
import { ChatOpError } from '../errors.js'
import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../log.js'
import { KeyedLock } from '../shared/keyed-lock.js'
import * as copyWorkspaceMod from '../storage/copyWorkspace.js'
import * as nonGitSnapshotMod from '../storage/nonGitSnapshot.js'
import { acquireInplaceLease, listActiveInplaceHolders } from '../storage/workspaceLease.js'
import { createChatLifecycleOps } from './chatLifecycleOps.js'
import { archiveTaskInternal } from './taskArchive.js'
import { handleTaskSetIntentOp, handleTaskSetRecyclePolicyOp } from './taskIntentOps.js'
import { createReentrantKeyedLock } from './taskLifecycleGuard.js'
import { handleTaskPromoteWorkspaceOp } from './taskPromoteOps.js'
import type { ChatManagerOpsContext, ChatRuntime } from './types.js'

const tempDirs: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim()
}

async function createTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-race-repo-'))
  tempDirs.push(dir)
  gitSync(dir, ['init', '-b', 'main'])
  await writeFile(join(dir, 'README.md'), 'hello\n', 'utf8')
  gitSync(dir, ['add', '.'])
  gitSync(dir, ['commit', '-m', 'init'])
  return dir
}

async function createTempNonGitDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-race-nongit-'))
  tempDirs.push(dir)
  await writeFile(join(dir, 'notes.txt'), 'draft\n', 'utf8')
  return dir
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>(r => {
    resolve = r
  })
  return { promise, resolve }
}

async function makeRaceFixture(opts: {
  projectPath: string
  chatId?: string
  vcsKind: 'git-local' | 'non-git'
  metaPatch?: Partial<ChatMeta>
  acquireReadonlyLease?: boolean
  omitInstanceGuard?: boolean
}) {
  const root = await mkdtemp(join(tmpdir(), 'starhive-race-root-'))
  tempDirs.push(root)
  const chatId = opts.chatId ?? 'racechat0001'
  const worktreesDir = join(root, 'worktrees')
  await mkdir(worktreesDir, { recursive: true })

  const meta: ChatMeta = {
    chatId,
    engine: 'agy',
    cwd: opts.projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath: opts.projectPath,
    workspace: {
      mode: 'inplace',
      rootPath: opts.projectPath,
      vcsKind: opts.vcsKind,
      readonly: true,
    },
    taskIntent: 'plan',
    recyclePolicy: 'manual',
    resumeId: 'old-resume',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...opts.metaPatch,
  }
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, meta)
  if (opts.acquireReadonlyLease === true) {
    await acquireInplaceLease(root, opts.projectPath, chatId, { readonly: true })
  }

  const git = createGitManager({ worktreesDir })
  const cwdLock = new KeyedLock()
  const lifecycleLock = createReentrantKeyedLock()
  const inFlightTaskMutations = new Set<string>()
  const runtime = {
    chatId,
    server: null,
    serverPromise: null,
    socket: null,
    connected: false,
    unoperable: false,
    stopping: false,
    runtime: null,
    runtimeSending: null,
    starting: null,
    attaching: null,
    pendingOps: new Map(),
    opCounter: 0,
    connectWaiters: [],
    liveBuffer: [],
    replayDepth: 0,
    maxReplayTo: 0,
    hostCaps: [],
    hostVersion: undefined,
    recycling: null,
    recycleAttempted: false,
    configRecyclePending: false,
    runningSinceMs: null,
    lastActivityAtMs: null,
    lastActivityKind: null,
    activeToolSummary: null,
    activeTools: new Map(),
    stallLevel: 'none',
    stalledSinceMs: null,
    stallMutedTurnId: null,
    currentTurnId: null,
  } as ChatRuntime
  const runtimes = new Map<string, ChatRuntime>([[chatId, runtime]])

  const ensureHost = vi.fn(async (id: string) => {
    const latest = await readChatMeta(root, id)
    if (latest === null) throw new ChatOpError('NOT_FOUND', 'not found')
    if (latest.archived === true || latest.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', 'inactive')
    }
    return latest
  })
  const requestHost = vi.fn(async () => ({}))
  const notifyChatsChanged = vi.fn()
  const listSummaryCache = new Map()

  const ctx: ChatManagerOpsContext = {
    root,
    logger: silentLogger,
    now: () => new Date('2026-12-15T02:00:00.000Z'),
    sink: { sendEvent: () => true },
    launcher: {
      ensure: vi.fn(async () => undefined),
      isAlive: vi.fn(async () => false),
      stop: vi.fn(async () => undefined),
    },
    git,
    env: process.env,
    setupScriptTimeoutMs: 10_000,
    archiveRemoteCheckTimeoutMs: 1_000,
    isStopping: () => false,
    systemEnginesAllowed: () => true,
    lazyEventsAllowed: () => true,
    tasksAllowed: () => true,
    worktreesDir,
    notifyChatsChanged,
    runtimes,
    listSummaryCache,
    ...(opts.omitInstanceGuard === true
      ? {}
      : {
          withChatLifecycleLock: <T>(id: string, action: () => Promise<T>) =>
            lifecycleLock(id, action),
          inFlightTaskMutations,
        }),
    withCwdLock: <T>(cwd: string, action: () => Promise<T>) => cwdLock.run(cwd, action),
    runtimeFor: () => runtime,
    resolveChatCwd: async cwd => cwd,
    allocateChatId: async () => 'alloc0000001',
    requireMeta: async id => {
      const m = await readChatMeta(root, id)
      if (m === null) throw new ChatOpError('NOT_FOUND', `对话不存在：${id}`)
      return m
    },
    closeServer: vi.fn(async () => undefined),
    ensureServer: vi.fn(async () => undefined),
    waitForConnection: vi.fn(async () => undefined),
    waitForAttach: vi.fn(async () => undefined),
    recoverAfterHostDeath: vi.fn(async () => undefined),
    ensureHost,
    recycleIfStale: vi.fn(async () => undefined),
    requestHost,
    emit: vi.fn(),
    handleLiveEvent: vi.fn(),
  }

  const lifecycle = createChatLifecycleOps(ctx)
  const archiveTask = (force = true) =>
    archiveTaskInternal(
      { ctx, closeChatInternal: lifecycle.closeChatInternal },
      { chatId, force },
    )

  return {
    root,
    chatId,
    worktreesDir,
    git,
    ctx,
    ensureHost,
    requestHost,
    notifyChatsChanged,
    closeChat: () => lifecycle.closeChatInternal(chatId),
    archiveTask,
  }
}

describe('task lifecycle TOCTOU race guards', () => {
  it('aborts and cleans up worktree + branch when task.archive finishes during promote worktreeCreate', async () => {
    const repo = await createTempGitRepo()
    const fx = await makeRaceFixture({ projectPath: repo, vcsKind: 'git-local' })
    const realCreate = fx.git.worktreeCreate.bind(fx.git)
    let createdWt: { path: string; branch: string } | null = null
    fx.git.worktreeCreate = vi.fn(async input => {
      const wt = await realCreate(input)
      createdWt = { path: wt.path, branch: wt.branch }
      const archived = await fx.archiveTask(true)
      expect(archived.archived).toBe(true)
      return wt
    })

    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    expect(createdWt).not.toBeNull()
    await expect(stat(createdWt!.path)).rejects.toThrow()
    expect(gitSync(repo, ['branch', '--list', createdWt!.branch])).toBe('')
    const latest = await readChatMeta(fx.root, fx.chatId)
    expect(latest?.archived).toBe(true)
    expect(latest?.closedAt).toBeDefined()
    expect(latest?.worktree).toBeUndefined()
    expect(fx.ensureHost).not.toHaveBeenCalled()
  })

  it.each(['copy', 'inplace-write'] as const)(
    'aborts and rolls back %s promote without leaking workspace, snapshot, or readonly lease on concurrent chat.close',
    async targetMode => {
      const projectDir = await createTempNonGitDir()
      const fx = await makeRaceFixture({
        projectPath: projectDir,
        vcsKind: 'non-git',
        acquireReadonlyLease: true,
      })

      let createdCopyPath: string | null = null
      if (targetMode === 'copy') {
        const realCreateCopy = copyWorkspaceMod.createCopyWorkspace
        vi.spyOn(copyWorkspaceMod, 'createCopyWorkspace').mockImplementation(async (...args) => {
          const res = await realCreateCopy(...args)
          createdCopyPath = res.copyPath
          await fx.closeChat()
          return res
        })
      } else {
        const realCapture = nonGitSnapshotMod.captureNonGitBaseline
        vi.spyOn(nonGitSnapshotMod, 'captureNonGitBaseline').mockImplementation(async (...args) => {
          const res = await realCapture(...args)
          await fx.closeChat()
          return res
        })
      }

      await expect(
        handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      const latest = await readChatMeta(fx.root, fx.chatId)
      expect(latest?.closedAt).toBeDefined()
      expect(latest?.workspace?.mode).toBe('inplace')
      expect(latest?.workspace?.readonly).toBe(true)
      expect(fx.ensureHost).not.toHaveBeenCalled()
      if (targetMode === 'copy') {
        expect(createdCopyPath).not.toBeNull()
        await expect(stat(createdCopyPath!)).rejects.toThrow()
        expect(await copyWorkspaceMod.readCopyBaseManifest(fx.root, fx.chatId)).toBeNull()
      } else {
        expect(await nonGitSnapshotMod.readNonGitManifest(fx.root, fx.chatId)).toBeNull()
        expect(await listActiveInplaceHolders(fx.root, projectDir)).toEqual([])
      }
    },
  )

  it('isolates in-flight mutations by (root, chatId) and rejects concurrent promote/setIntent on same task', async () => {
    const repoA = await createTempGitRepo()
    const repoB = await createTempGitRepo()
    const fxA = await makeRaceFixture({
      projectPath: repoA,
      chatId: 'sharedid0001',
      vcsKind: 'git-local',
      omitInstanceGuard: true,
    })
    const fxB = await makeRaceFixture({
      projectPath: repoB,
      chatId: 'sharedid0001',
      vcsKind: 'git-local',
      omitInstanceGuard: true,
    })

    const entered = createDeferred()
    const release = createDeferred()
    const realCreateA = fxA.git.worktreeCreate.bind(fxA.git)
    fxA.git.worktreeCreate = vi.fn(async input => {
      entered.resolve()
      await release.promise
      return realCreateA(input)
    })

    const promoteA = handleTaskPromoteWorkspaceOp(fxA.ctx, {
      chatId: fxA.chatId,
      targetMode: 'worktree',
    })
    await entered.promise

    // 不同 root 下同 chatId 互不阻塞
    const promoteB = await handleTaskPromoteWorkspaceOp(fxB.ctx, {
      chatId: fxB.chatId,
      targetMode: 'worktree',
    })
    expect(promoteB.promoted).toBe(true)

    // 同 (root, chatId) 并发 promote 与 setIntent 立即返回 CONFLICT
    await expect(
      handleTaskPromoteWorkspaceOp(fxA.ctx, { chatId: fxA.chatId, targetMode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    await expect(
      handleTaskSetIntentOp(fxA.ctx, { chatId: fxA.chatId, taskIntent: 'explore' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    release.resolve()
    expect((await promoteA).promoted).toBe(true)
  })

  it('cleans up oldReadonlyWorktreePath in finally even when ensureHost throws in Step 6', async () => {
    const repo = await createTempGitRepo()
    const roDir = join(repo, '.ro-parent')
    await mkdir(roDir, { recursive: true })
    const oldRoPath = join(roDir, 'ro-detached')
    gitSync(repo, ['worktree', 'add', '--detach', oldRoPath, 'HEAD'])

    const fx = await makeRaceFixture({
      projectPath: repo,
      vcsKind: 'git-local',
      metaPatch: {
        cwd: oldRoPath,
        worktree: { path: oldRoPath, branch: 'HEAD', baseBranch: 'main', managed: true, detached: true },
        workspace: { mode: 'worktree', rootPath: oldRoPath, vcsKind: 'git-local', readonly: true },
      },
    })
    fx.ensureHost.mockRejectedValueOnce(new ChatOpError('SERVICE_UNAVAILABLE', 'host boot failed'))

    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' })

    await expect(stat(oldRoPath)).rejects.toThrow()
    expect(fx.notifyChatsChanged).toHaveBeenCalled()
  })

  it.each(['archive', 'close'] as const)(
    'aborts task.setIntent and cleans up new non-git snapshot + lease on concurrent %s',
    async concurrentAction => {
      const projectDir = await createTempNonGitDir()
      const fx = await makeRaceFixture({
        projectPath: projectDir,
        vcsKind: 'non-git',
        acquireReadonlyLease: true,
      })

      const realCapture = nonGitSnapshotMod.captureNonGitBaseline
      vi.spyOn(nonGitSnapshotMod, 'captureNonGitBaseline').mockImplementation(async (...args) => {
        const res = await realCapture(...args)
        if (concurrentAction === 'archive') {
          await fx.archiveTask(true)
        } else {
          await fx.closeChat()
        }
        return res
      })

      await expect(
        handleTaskSetIntentOp(fx.ctx, { chatId: fx.chatId, taskIntent: 'execute' }),
      ).rejects.toMatchObject({ code: 'CONFLICT' })

      expect(await nonGitSnapshotMod.readNonGitManifest(fx.root, fx.chatId)).toBeNull()
      expect(await listActiveInplaceHolders(fx.root, projectDir)).toEqual([])
      const latest = await readChatMeta(fx.root, fx.chatId)
      expect(latest?.taskIntent).toBe('plan')
      expect(fx.ensureHost).not.toHaveBeenCalled()
      if (concurrentAction === 'archive') {
        expect(latest?.archived).toBe(true)
        expect(latest?.workspace?.cleanedAt).toBeDefined()
        await expect(
          handleTaskSetRecyclePolicyOp(fx.ctx, { chatId: fx.chatId, recyclePolicy: 'manual' }),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
      } else {
        expect(latest?.closedAt).toBeDefined()
      }
    },
  )

  it.each(['promote', 'setIntent'] as const)(
    'serializes concurrent archive after %s enters L1 commit section and cleans up newly committed resources',
    async opKind => {
      const isPromote = opKind === 'promote'
      const projectDir = isPromote ? await createTempGitRepo() : await createTempNonGitDir()
      const fx = await makeRaceFixture({
        projectPath: projectDir,
        vcsKind: isPromote ? 'git-local' : 'non-git',
        acquireReadonlyLease: !isPromote,
      })

      const enteredWake = createDeferred()
      const releaseWake = createDeferred()
      const realEnsure = fx.ensureHost.getMockImplementation()!
      fx.ensureHost.mockImplementation(async id => {
        enteredWake.resolve()
        await releaseWake.promise
        return realEnsure(id)
      })

      const opPromise = isPromote
        ? handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode: 'worktree' })
        : handleTaskSetIntentOp(fx.ctx, { chatId: fx.chatId, taskIntent: 'execute' })

      await enteredWake.promise
      let archiveSettled = false
      const archivePromise = fx.archiveTask(true).then(res => {
        archiveSettled = true
        return res
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(archiveSettled).toBe(false)

      releaseWake.resolve()
      const [opRes, archiveRes] = await Promise.all([opPromise, archivePromise])
      expect(archiveRes.archived).toBe(true)
      if (!archiveRes.archived) throw new Error('expected archived response')

      const latest = await readChatMeta(fx.root, fx.chatId)
      expect(latest?.archived).toBe(true)
      if (isPromote) {
        const promoted = opRes as Awaited<ReturnType<typeof handleTaskPromoteWorkspaceOp>>
        expect(promoted.promoted).toBe(true)
        if (!promoted.promoted) throw new Error('expected promoted response')
        expect(archiveRes.cleanup.worktreeRemoved).toBe(true)
        await expect(stat(promoted.worktree!.path)).rejects.toThrow()
        expect(gitSync(projectDir, ['branch', '--list', promoted.worktree!.branch])).toBe('')
      } else {
        expect(await nonGitSnapshotMod.readNonGitManifest(fx.root, fx.chatId)).toBeNull()
        expect(await listActiveInplaceHolders(fx.root, projectDir)).toEqual([])
      }
    },
  )
})
