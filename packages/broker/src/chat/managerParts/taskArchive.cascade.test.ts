import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, readChatMeta, writeChatMeta, type ChatMeta } from '../log.js'
import { createChatLifecycleOps } from './chatLifecycleOps.js'
import { archiveLinkedSubtasks } from './taskArchive.js'
import type { ChatManagerOpsContext } from './types.js'

describe('Task/Chat cascade archiving timeout budget, warning reporting, and main-session chat.archive cascade', () => {
  const dirs: string[] = []

  afterEach(async () => {
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('bounds hung remote subtask.archive calls with subtaskArchiveTimeoutMs and reports failedSubtasks', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-archive-timeout-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const warnings: string[] = []
    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: (msg: string) => warnings.push(msg),
        error: () => undefined,
      },
      callClusterNode: vi.fn(
        () =>
          new Promise(() => {
            // Simulate hung offline remote peer
          }),
      ),
    } as unknown as ChatManagerOpsContext

    const parentMeta: ChatMeta = {
      chatId: 'parentto0001',
      engine: 'agy',
      cwd: tmpBase,
      mode: 'default',
      kind: 'task',
      subtasks: [
        {
          linkId: 'sub_hung',
          target: { nodeId: 'node-offline', chatId: 'remchild0001', projectPath: '/repo' },
          relation: 'subtask',
          goal: 'test timeout',
          idempotencyKey: 'k1',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
      ],
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    }

    const startedAt = Date.now()
    const result = await archiveLinkedSubtasks(
      {
        ctx,
        closeChatInternal: async () => undefined,
        subtaskArchiveTimeoutMs: 120,
      },
      parentMeta,
      [parentMeta],
      true,
    )
    expect(Date.now() - startedAt).toBeLessThan(2_000)
    expect(result.archivedReasons.size).toBe(0)
    expect(result.failedSubtasks).toHaveLength(1)
    expect(result.failedSubtasks[0]).toMatchObject({
      nodeId: 'node-offline',
      chatId: 'remchild0001',
    })
    expect(result.failedSubtasks[0]!.error).toMatch(/timed out/i)
    expect(warnings.some(w => w.includes('remchild0001'))).toBe(true)
  })

  it('main-directory chat.archive safely cascades merged subtasks and blocks on unmerged subtasks without force-deleting them', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-chat-cascade-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const mainChatId = 'mainchat0001'
    const localChildId = 'sublocal0001'
    const remoteChildId = 'subrem000001'
    await ensureChatDir(root, mainChatId)
    await ensureChatDir(root, localChildId)

    await writeChatMeta(root, {
      chatId: mainChatId,
      engine: 'agy',
      cwd: tmpBase,
      mode: 'default',
      closedAt: '2026-11-25T00:10:00.000Z',
      subtasks: [
        {
          linkId: 'sub_l1',
          target: { nodeId: 'node-a', chatId: localChildId, projectPath: join(tmpBase, 'repo-b') },
          relation: 'subtask',
          goal: 'local sub',
          idempotencyKey: 'l1',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
        {
          linkId: 'sub_r1',
          target: { nodeId: 'node-b', chatId: remoteChildId, projectPath: '/remote/repo' },
          relation: 'subtask',
          goal: 'remote sub',
          idempotencyKey: 'r1',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
      ],
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:10:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    await writeChatMeta(root, {
      chatId: localChildId,
      engine: 'agy',
      cwd: join(tmpBase, 'wt-local'),
      mode: 'default',
      kind: 'task',
      projectPath: join(tmpBase, 'repo-b'),
      worktree: {
        path: join(tmpBase, 'wt-local'),
        branch: 'task/local-sub',
        baseBranch: 'main',
        managed: true,
      },
      parentTask: {
        linkId: 'sub_l1',
        parent: { nodeId: 'node-a', chatId: mainChatId, projectPath: tmpBase },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: 'local sub',
        idempotencyKey: 'l1',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    let localMerged = false
    const remoteArchived: unknown[] = []
    const worktreeRemoveMock = vi.fn(async () => undefined)
    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => new Date('2026-11-25T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(async () => undefined), isAlive: vi.fn(async () => false) },
      git: {
        mergeCheck: vi.fn(async () =>
          localMerged
            ? { isAncestor: true, dirtyFiles: 0, unpushedCommits: 0, headSha: 'abc' }
            : { isAncestor: false, dirtyFiles: 1, unpushedCommits: 1, headSha: 'abc' },
        ),
        worktreeRemove: worktreeRemoveMock,
        branchDelete: vi.fn(async () => undefined),
      },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => false,
      callClusterNode: vi.fn(async (nodeId: string, op: string, body: unknown) => {
        remoteArchived.push({ nodeId, op, body })
        return {
          archived: true,
          reason: 'merged',
          cleanup: { worktreeRemoved: true, branchDeleted: true, terminalsKilled: 0, sharedByOthers: false },
        }
      }),
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (chatId: string) => ({ chatId, connected: false, stopping: false }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused000001',
      requireMeta: async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta === null) throw new Error(`missing ${chatId}`)
        return meta
      },
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath: vi.fn(async () => undefined),
      ensureHost: vi.fn(),
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const lifecycle = createChatLifecycleOps(ctx)
    // 1) 未合并子任务禁止被 chat.archive 无条件强删，抛出 CONFLICT 且保留已归档远端子任务快照
    await expect(
      lifecycle.handleArchive({ chatId: mainChatId, archived: true, clientProto: 3 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    expect(worktreeRemoveMock).not.toHaveBeenCalled()
    expect((await readChatMeta(root, localChildId))?.archived).not.toBe(true)
    const mainBlocked = await readChatMeta(root, mainChatId)
    expect(mainBlocked?.archived).not.toBe(true)
    expect(mainBlocked?.subtasks?.find(e => e.linkId === 'sub_r1')?.snapshot?.archived).toBe(true)
    expect(mainBlocked?.subtasks?.find(e => e.linkId === 'sub_l1')?.snapshot?.archived).not.toBe(true)

    // 2) 本地子任务合并后，再次 chat.archive 安全归档子任务与主会话
    localMerged = true
    await lifecycle.handleArchive({ chatId: mainChatId, archived: true, clientProto: 3 })

    const localChildAfter = await readChatMeta(root, localChildId)
    expect(localChildAfter?.archived).toBe(true)
    expect(remoteArchived.length).toBeGreaterThanOrEqual(1)

    const mainAfter = await readChatMeta(root, mainChatId)
    expect(mainAfter?.archived).toBe(true)
    expect(mainAfter?.subtasks?.every(edge => edge.snapshot?.archived === true)).toBe(true)
  })

  it('task.archive blocks non-force parent archive on failed subtask, completes archive if branchDelete fails after worktreeRemove, and ops.ts blocks read-only subtask mutations', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-archive-safety-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const parentId = 'parentsafe01'
    const childId = 'childsafe001'
    const wtParent = join(tmpBase, 'wt-parent')
    const wtChild = join(tmpBase, 'wt-child')
    await mkdir(wtParent, { recursive: true })
    await mkdir(wtChild, { recursive: true })
    await ensureChatDir(root, parentId)
    await ensureChatDir(root, childId)

    await writeChatMeta(root, {
      chatId: parentId,
      engine: 'agy',
      cwd: wtParent,
      mode: 'default',
      kind: 'task',
      projectPath: join(tmpBase, 'repo'),
      worktree: { path: wtParent, branch: 'task/parent', baseBranch: 'main', managed: true },
      subtasks: [
        {
          linkId: 'sub_1',
          target: { nodeId: 'node-a', chatId: childId, projectPath: join(tmpBase, 'repo-b') },
          relation: 'subtask',
          goal: 'child',
          idempotencyKey: 'k1',
          createdAt: '2026-11-25T00:00:00.000Z',
        },
      ],
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await writeChatMeta(root, {
      chatId: childId,
      engine: 'agy',
      cwd: wtChild,
      mode: 'default',
      kind: 'task',
      projectPath: join(tmpBase, 'repo-b'),
      worktree: { path: wtChild, branch: 'task/child', baseBranch: 'main', managed: true },
      parentTask: {
        linkId: 'sub_1',
        parent: { nodeId: 'node-a', chatId: parentId, projectPath: join(tmpBase, 'repo') },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: 'child',
        idempotencyKey: 'k1',
        createdAt: '2026-11-25T00:00:00.000Z',
      },
      createdAt: '2026-11-25T00:00:00.000Z',
      updatedAt: '2026-11-25T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const closeChatInternal = vi.fn(async () => undefined)
    let childMerged = false
    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => new Date('2026-11-25T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(async () => undefined), isAlive: vi.fn(async () => false) },
      git: {
        mergeCheck: vi.fn(async (input: { branch: string }) =>
          input.branch === 'task/parent' || childMerged
            ? { isAncestor: true, dirtyFiles: 0, unpushedCommits: 0, headSha: 'abc' }
            : { isAncestor: false, dirtyFiles: 1, unpushedCommits: 0, headSha: 'def' },
        ),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => {
          throw new Error('git branch lock error')
        }),
        syncBranch: vi.fn(async () => null),
      },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => false,
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (chatId: string) => ({ chatId, connected: false, stopping: false }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused000002',
      requireMeta: async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta === null) throw new Error(`missing ${chatId}`)
        return meta
      },
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath: vi.fn(async () => undefined),
      ensureHost: vi.fn(),
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const { archiveTaskInternal } = await import('./taskArchive.js')
    const { createChatOpDispatcher } = await import('./ops.js')
    const dispatcher = createChatOpDispatcher(ctx)

    // 1) ops.ts 阻断对只读 Subtask 的 queueEdit / setMode / interrupt / setModel / compact 绕过
    for (const [op, body] of [
      ['chat.queueEdit', { chatId: childId, clientProto: 3, clientMessageId: 'm1', op: 'delete', version: 1 }],
      ['chat.setMode', { chatId: childId, mode: 'default' }],
      ['chat.interrupt', { chatId: childId }],
      ['chat.setModel', { chatId: childId, clientProto: 3, model: 'claude-sonnet-4' }],
      ['chat.compact', { chatId: childId, clientProto: 3 }],
    ] as const) {
      await expect(dispatcher.dispatch(op, body)).rejects.toMatchObject({ code: 'SUBTASK_READ_ONLY' })
    }

    // 2) 非 force 归档父 Task 时若子任务未合并，阻断父归档且不关闭父会话
    await expect(
      archiveTaskInternal(
        {
          ctx,
          closeChatInternal,
          archiveSubtaskLocal: subBody => dispatcher.subtaskHandlers.handleSubtaskArchive(subBody),
        },
        { chatId: parentId, force: false },
      ),
    ).rejects.toMatchObject({ code: 'CONFLICT' })
    expect(closeChatInternal).not.toHaveBeenCalled()
    expect((await readChatMeta(root, parentId))?.archived).not.toBe(true)

    // 3) 子任务合并后，即使 worktreeRemove 后 branchDelete 异常，依然完成归档落盘且上报 branchDeleted=false
    childMerged = true
    const res = await archiveTaskInternal(
      {
        ctx,
        closeChatInternal,
        archiveSubtaskLocal: subBody => dispatcher.subtaskHandlers.handleSubtaskArchive(subBody),
      },
      { chatId: parentId, force: false },
    )
    expect(res).toMatchObject({
      archived: true,
      cleanup: { worktreeRemoved: true, branchDeleted: false },
    })
    const parentAfter = await readChatMeta(root, parentId)
    expect(parentAfter?.archived).toBe(true)
    expect(parentAfter?.worktree?.cleanedAt).toBeDefined()
  })

  it('marks non-git completed subtask snapshot as merged:true when cascading archive from parent git task', async () => {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-archive-completed-sub-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    await mkdir(root, { recursive: true })

    const parentId = 'parentgit001'
    const childId = 'childnongit1'
    const wtParent = join(tmpBase, 'wt-parent')
    await mkdir(wtParent, { recursive: true })
    await ensureChatDir(root, parentId)

    await writeChatMeta(root, {
      chatId: parentId,
      engine: 'agy',
      cwd: wtParent,
      mode: 'default',
      kind: 'task',
      projectPath: join(tmpBase, 'repo'),
      worktree: { path: wtParent, branch: 'task/parent', baseBranch: 'main', managed: true },
      subtasks: [
        {
          linkId: 'sub_nongit',
          target: { nodeId: 'node-b', chatId: childId, projectPath: '/remote/nongit' },
          relation: 'subtask',
          goal: 'non-git completed subtask',
          idempotencyKey: 'ng1',
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => new Date('2026-12-11T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(async () => undefined), isAlive: vi.fn(async () => false) },
      git: {
        status: vi.fn(async () => ({})),
        mergeCheck: vi.fn(async () => ({ isAncestor: true, dirtyFiles: 0, unpushedCommits: 0, headSha: 'abc' })),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => undefined),
      },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => false,
      callClusterNode: vi.fn(async () => ({
        archived: true,
        reason: 'completed',
        cleanup: { worktreeRemoved: false, branchDeleted: false, terminalsKilled: 0, sharedByOthers: false },
      })),
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (chatId: string) => ({ chatId, connected: false, stopping: false }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused000003',
      requireMeta: async (chatId: string) => {
        const meta = await readChatMeta(root, chatId)
        if (meta === null) throw new Error(`missing ${chatId}`)
        return meta
      },
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath: vi.fn(async () => undefined),
      ensureHost: vi.fn(),
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext

    const { archiveTaskInternal } = await import('./taskArchive.js')
    await archiveTaskInternal(
      { ctx, closeChatInternal: async () => undefined },
      { chatId: parentId, force: false },
    )

    const parentAfter = await readChatMeta(root, parentId)
    expect(parentAfter?.archived).toBe(true)
    expect(parentAfter?.subtasks?.[0]?.snapshot).toMatchObject({
      archived: true,
      merged: true,
    })
  })

  async function setupRemoteGuardFixture(opts: {
    chatId: string
    branch: string
    mergeCheck: { isAncestor: boolean; dirtyFiles: number; unpushedCommits: number; headSha: string | null }
    remote: { merged: boolean; mergedHeadSha?: string; prState?: 'open' | 'merged' | 'closed'; prUrl?: string; ciState?: 'none' | 'pending' | 'running' | 'passed' | 'failed' | 'cancelled' }
  }) {
    const tmpBase = await mkdtemp(join(tmpdir(), 'starhive-archive-remote-guard-'))
    dirs.push(tmpBase)
    const root = join(tmpBase, 'broker')
    const wtPath = join(tmpBase, 'wt')
    await mkdir(root, { recursive: true })
    await mkdir(wtPath, { recursive: true })
    await ensureChatDir(root, opts.chatId)
    await writeChatMeta(root, {
      chatId: opts.chatId,
      engine: 'agy',
      cwd: wtPath,
      mode: 'default',
      kind: 'task',
      projectPath: join(tmpBase, 'repo'),
      worktree: { path: wtPath, branch: opts.branch, baseBranch: 'main', managed: true },
      createdAt: '2026-12-20T00:00:00.000Z',
      updatedAt: '2026-12-20T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    const worktreeRemove = vi.fn(async () => undefined)
    const branchDelete = vi.fn(async () => undefined)
    const checkRemoteMerged = vi.fn(async () => opts.remote)
    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => new Date('2026-12-20T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(async () => undefined), isAlive: vi.fn(async () => false) },
      git: {
        syncBranch: vi.fn(async () => null),
        mergeCheck: vi.fn(async () => opts.mergeCheck),
        remoteInfo: vi.fn(async () => ({ remotes: [{ name: 'origin', url: 'git@github.com:o/r.git' }] })),
        worktreeRemove,
        branchDelete,
      },
      checkRemoteMerged,
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => false,
      notifyChatsChanged: vi.fn(),
      runtimes: new Map(),
      listSummaryCache: new Map(),
      withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
      runtimeFor: (id: string) => ({ chatId: id, connected: false, stopping: false }) as never,
      resolveChatCwd: async (cwd: string) => cwd,
      allocateChatId: async () => 'unused000004',
      requireMeta: async (id: string) => {
        const meta = await readChatMeta(root, id)
        if (meta === null) throw new Error(`missing ${id}`)
        return meta
      },
      closeServer: vi.fn(async () => undefined),
      ensureServer: vi.fn(async () => undefined),
      waitForConnection: vi.fn(async () => undefined),
      waitForAttach: vi.fn(async () => undefined),
      recoverAfterHostDeath: vi.fn(async () => undefined),
      ensureHost: vi.fn(),
      recycleIfStale: vi.fn(async () => undefined),
      requestHost: vi.fn(async () => ({})),
      emit: vi.fn(),
      handleLiveEvent: vi.fn(),
    } as unknown as ChatManagerOpsContext
    return { ctx, wtPath, worktreeRemove, branchDelete, checkRemoteMerged }
  }

  it.each([
    {
      name: 'blocks dirty worktree even when remoteMerged and mergedHeadSha match',
      mergeCheck: { isAncestor: false, dirtyFiles: 2, unpushedCommits: 0, headSha: 'sha111' },
      remote: { merged: true, mergedHeadSha: 'sha111', prState: 'merged' as const, prUrl: 'https://github.com/o/r/pull/1', ciState: 'passed' as const },
      expectedDirty: 2,
      expectedUnpushed: 0,
    },
    {
      name: 'blocks post-merge local commits when HEAD diverges from mergedHeadSha',
      mergeCheck: { isAncestor: false, dirtyFiles: 0, unpushedCommits: 1, headSha: 'sha222' },
      remote: { merged: true, mergedHeadSha: 'sha111', prState: 'merged' as const, prUrl: 'https://github.com/o/r/pull/1', ciState: 'passed' as const },
      expectedDirty: 0,
      expectedUnpushed: 1,
    },
    {
      name: 'fails closed when remoteMerged is true without mergedHeadSha and branch is not ancestor',
      mergeCheck: { isAncestor: false, dirtyFiles: 0, unpushedCommits: 1, headSha: 'sha111' },
      remote: { merged: true, prState: 'merged' as const, prUrl: 'https://github.com/o/r/pull/1', ciState: 'passed' as const },
      expectedDirty: 0,
      expectedUnpushed: 1,
    },
  ])('remoteMerged guard: $name', async ({ mergeCheck, remote, expectedDirty, expectedUnpushed }) => {
    const chatId = 'taskguard001'
    const { ctx, worktreeRemove, branchDelete, checkRemoteMerged } = await setupRemoteGuardFixture({
      chatId,
      branch: 'feat/remote-guard',
      mergeCheck,
      remote,
    })
    const { archiveTaskInternal } = await import('./taskArchive.js')
    const res = await archiveTaskInternal(
      { ctx, closeChatInternal: async () => undefined },
      { chatId, force: false },
    )
    expect(checkRemoteMerged).toHaveBeenCalledWith(expect.objectContaining({ chatId }), {
      localHeadSha: mergeCheck.headSha,
    })
    expect(res).toMatchObject({
      archived: false,
      blocked: {
        reason: 'not_merged',
        dirtyFiles: expectedDirty,
        unpushedCommits: expectedUnpushed,
        prState: 'merged',
      },
    })
    expect(worktreeRemove).not.toHaveBeenCalled()
    expect(branchDelete).not.toHaveBeenCalled()
  })

  it('archives clean squash-merged worktree with worktreeRemove force:false and branchDelete force:true', async () => {
    const chatId = 'taskclean001'
    const { ctx, wtPath, worktreeRemove, branchDelete } = await setupRemoteGuardFixture({
      chatId,
      branch: 'feat/squash-clean',
      mergeCheck: { isAncestor: false, dirtyFiles: 0, unpushedCommits: 1, headSha: 'abc123def' },
      remote: { merged: true, mergedHeadSha: 'ABC123DEF', prState: 'merged', ciState: 'passed' },
    })
    const { archiveTaskInternal } = await import('./taskArchive.js')
    const res = await archiveTaskInternal(
      { ctx, closeChatInternal: async () => undefined },
      { chatId, force: false },
    )
    expect(res).toMatchObject({
      archived: true,
      reason: 'merged',
      cleanup: { worktreeRemoved: true, branchDeleted: true },
    })
    expect(worktreeRemove).toHaveBeenCalledWith(
      expect.objectContaining({ path: wtPath, force: false }),
    )
    expect(branchDelete).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'feat/squash-clean', force: true }),
    )
  })
})
