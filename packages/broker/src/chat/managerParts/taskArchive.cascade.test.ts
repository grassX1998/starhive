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
      engine: 'claude',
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

  it('main-directory chat.archive cascades to linked subtasks and updates parent subtask snapshots', async () => {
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
      engine: 'claude',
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
      engine: 'claude',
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

    const remoteArchived: unknown[] = []
    const ctx = {
      root,
      selfNodeId: 'node-a',
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      now: () => new Date('2026-11-25T01:00:00.000Z'),
      sink: { sendEvent: () => true },
      launcher: { ensure: vi.fn(), stop: vi.fn(async () => undefined), isAlive: vi.fn(async () => false) },
      git: {
        mergeCheck: vi.fn(async () => ({ isAncestor: false, dirtyFiles: 1, unpushedCommits: 1, headSha: 'abc' })),
        worktreeRemove: vi.fn(async () => undefined),
        branchDelete: vi.fn(async () => undefined),
      },
      env: {},
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => false,
      systemEnginesAllowed: () => true,
      lazyEventsAllowed: () => true,
      tasksAllowed: () => true,
      callClusterNode: vi.fn(async (nodeId: string, op: string, body: unknown) => {
        remoteArchived.push({ nodeId, op, body })
        return {
          archived: true,
          reason: 'abandoned',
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
    await lifecycle.handleArchive({ chatId: mainChatId, archived: true, clientProto: 3 })

    const localChildAfter = await readChatMeta(root, localChildId)
    expect(localChildAfter?.archived).toBe(true)
    expect(remoteArchived.length).toBeGreaterThanOrEqual(1)

    const mainAfter = await readChatMeta(root, mainChatId)
    expect(mainAfter?.archived).toBe(true)
    expect(mainAfter?.subtasks?.every(edge => edge.snapshot?.archived === true)).toBe(true)
  })
})
