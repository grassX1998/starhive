import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatStreamEvent, ChatTurnState } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../../log.js'
import {
  TASK_RECYCLE_STALL_THRESHOLD_MS,
  isRecycleStalledTaskMeta,
  resolveTaskAutoRecyclePolicy,
} from '../../shared/taskAutoRecyclePolicy.js'
import {
  appendChatEvents,
  ensureChatDir,
  readChatMeta,
  type ChatMeta,
} from '../log.js'
import { createChatLifecycleOps } from './chatLifecycleOps.js'
import { createChatHostPool } from './hostPool.js'
import { buildSummaryFromCached } from './replay.js'
import {
  BoundedSummaryCache,
  patchChatMetaAndInvalidate,
  writeChatMetaAndInvalidate,
} from './runtimeLifecycle.js'
import { archiveTaskInternal } from './taskArchive.js'
import { handleTaskReopenOp } from './taskReopenOps.js'
import type { CachedListSummary, ChatManagerOpsContext, ChatRuntime } from './types.js'

const tempDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }).catch(() => undefined)
  }
})

function makeBaseMeta(chatId: string, cwd: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'dsh',
    cwd,
    mode: 'default',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeCachedSummary(overrides: Partial<CachedListSummary> = {}): CachedListSummary {
  return {
    sig: 'sig-1',
    turnState: 'idle',
    mode: 'default',
    pendingApprovals: 0,
    runningSubagents: 0,
    runningBgTasks: 0,
    lastSeq: 2,
    ...overrides,
  }
}

describe('ChatRuntime 终态释放与 listSummaryCache 收口', () => {
  async function createHarness() {
    const base = await makeTempDir('starhive-rt-lifecycle-')
    const root = join(base, 'broker')
    const cwd = join(base, 'project')
    await mkdir(cwd, { recursive: true })

    const runtimes = new Map<string, ChatRuntime>()
    const knownTurnStates = new Map<string, ChatTurnState>()
    const listSummaryCache = new BoundedSummaryCache(16)
    const disposedIds: string[] = []
    const emitted: Array<{ chatId: string; seq: number; event: ChatStreamEvent; subscriptionId?: string }> = []
    let stopping = false
    const now = () => new Date('2026-12-15T10:00:00.000Z')
    const notifyChatsChanged = vi.fn()

    const requireMeta = async (chatId: string): Promise<ChatMeta> => {
      const meta = await readChatMeta(root, chatId)
      if (meta === null) throw new Error(`missing meta ${chatId}`)
      return meta
    }

    const hostPool = createChatHostPool({
      options: {
        root,
        home: base,
        runtimeProvider: {
          resolve: async () => ({
            engine: 'dsh',
            version: '1.0.0',
            binPath: '/bin/true',
            configDir: base,
            configRev: 1,
            env: {},
          }),
        },
        launcher: {
          ensure: vi.fn(async () => undefined),
          stop: vi.fn(async () => undefined),
          isAlive: vi.fn(async () => false),
        },
        sink: {
          sendEvent: body => {
            emitted.push(body)
            return true
          },
          onChatsChanged: notifyChatsChanged,
        },
        logger: silentLogger,
        now,
      },
      logger: silentLogger,
      now,
      connectTimeoutMs: 1_000,
      opTimeoutMs: 1_000,
      runtimes,
      listSummaryCache,
      knownTurnStates,
      isStopping: () => stopping,
      setStopping: v => {
        stopping = v
      },
      requireMeta,
      notifyChatsChanged,
      clearChatsChanged: () => undefined,
      onRuntimeDisposed: id => disposedIds.push(id),
    })

    const runtimeForSpy = vi.fn((id: string) => hostPool.runtimeFor(id))
    const ctx: ChatManagerOpsContext = {
      root,
      home: base,
      logger: silentLogger,
      now,
      sink: {
        sendEvent: body => {
          emitted.push(body)
          return true
        },
        onChatsChanged: notifyChatsChanged,
      },
      launcher: {
        ensure: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        isAlive: vi.fn(async () => false),
      },
      env: process.env,
      setupScriptTimeoutMs: 5_000,
      archiveRemoteCheckTimeoutMs: 1_000,
      isStopping: () => stopping,
      systemEnginesAllowed: () => true,
      lazyEventsAllowed: () => false,
      tasksAllowed: () => true,
      notifyChatsChanged,
      runtimes,
      listSummaryCache,
      withCwdLock: async (_cwd, action) => action(),
      runtimeFor: runtimeForSpy,
      resolveChatCwd: async p => p,
      allocateChatId: async () => 'alloc0000001',
      requireMeta,
      closeServer: hostPool.closeServer,
      disposeRuntime: hostPool.disposeRuntime,
      ensureServer: hostPool.ensureServer,
      waitForConnection: hostPool.waitForConnection,
      waitForAttach: hostPool.waitForAttach,
      recoverAfterHostDeath: hostPool.recoverAfterHostDeath,
      ensureHost: hostPool.ensureHost,
      recycleIfStale: hostPool.recycleIfStale,
      requestHost: hostPool.requestHost,
      emit: hostPool.emit,
      handleLiveEvent: hostPool.handleLiveEvent,
    }

    const lifecycle = createChatLifecycleOps(ctx)
    return {
      root,
      cwd,
      runtimes,
      knownTurnStates,
      listSummaryCache,
      disposedIds,
      emitted,
      runtimeForSpy,
      ctx,
      lifecycle,
      hostPool,
    }
  }

  it('关闭与归档统一释放 runtime、eventRing、knownTurnStates 与缓存，且已关闭路径与历史订阅不再实例化 runtime', async () => {
    const h = await createHarness()
    const chatId = 'chatclose001'
    await ensureChatDir(h.root, chatId)
    await writeChatMetaAndInvalidate(h.ctx, makeBaseMeta(chatId, h.cwd))
    await appendChatEvents(h.root, chatId, [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'm1', role: 'user', text: 'hello history', at: '2026-12-01T00:00:01.000Z' },
        },
      },
      { seq: 2, event: { type: 'turn_state', state: 'idle' } },
    ])

    // 模拟活跃运行态：占用 runtimes、liveBuffer(eventRing)、activeTools、pendingOps、connectWaiters、knownTurnStates、listSummaryCache
    const rt = h.hostPool.runtimeFor(chatId)
    rt.liveBuffer.push({ seq: 1, event: { type: 'turn_state', state: 'running' } })
    rt.activeTools.set('t1', 'Bash')
    rt.runningSinceMs = Date.now()
    const pendingRejected = new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('timeout'), 30_000)
      rt.pendingOps.set('b1', {
        resolve: () => resolve('resolved'),
        reject: err => resolve(err.message),
        timer,
      })
    })
    const waiterRejected = new Promise<string>(resolve => {
      const timer = setTimeout(() => resolve('timeout'), 30_000)
      rt.connectWaiters.push({
        resolve: () => resolve('resolved'),
        reject: err => resolve(err.message),
        timer,
      })
    })
    h.knownTurnStates.set(chatId, 'running')
    h.listSummaryCache.set(chatId, makeCachedSummary())

    await h.lifecycle.closeChatInternal(chatId)

    expect(h.runtimes.has(chatId)).toBe(false)
    expect(h.knownTurnStates.has(chatId)).toBe(false)
    expect(h.listSummaryCache.has(chatId)).toBe(false)
    expect(rt.liveBuffer).toHaveLength(0)
    expect(rt.activeTools.size).toBe(0)
    expect(rt.pendingOps.size).toBe(0)
    expect(rt.connectWaiters).toHaveLength(0)
    expect(h.disposedIds).toContain(chatId)
    expect(await pendingRejected).toContain('对话已关闭')
    expect(await waiterRejected).toContain('对话已关闭')

    // 再次关闭已关闭对话不得通过 runtimeFor 重新实例化
    h.runtimeForSpy.mockClear()
    await h.lifecycle.closeChatInternal(chatId)
    expect(h.runtimeForSpy).not.toHaveBeenCalled()
    expect(h.runtimes.size).toBe(0)

    // 归档后仍保持零残留
    await h.lifecycle.handleArchive({ chatId, archived: true, clientProto: 3 })
    expect(h.runtimes.size).toBe(0)
    expect(h.knownTurnStates.size).toBe(0)
    expect(h.listSummaryCache.has(chatId)).toBe(false)

    // 已归档对话读取历史与订阅回放无回归，且绝不重新污染 runtimes
    const history = await h.lifecycle.handleHistory({ chatId, beforeSeq: 3, clientProto: 3 })
    expect(history.events.some(e => e.event.type === 'message')).toBe(true)

    h.runtimeForSpy.mockClear()
    const sub = await h.lifecycle.handleSubscribe({ chatId, fromSeq: 0 })
    expect(sub.replayTo).toBe(2)
    expect(h.runtimeForSpy).not.toHaveBeenCalled()
    expect(h.runtimes.size).toBe(0)
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(h.emitted.some(e => e.subscriptionId === sub.subscriptionId && e.event.type === 'message')).toBe(true)
  })

  it('Task 归档释放 runtime 后支持 task.reopen 正常恢复并自动失效摘要缓存', async () => {
    const h = await createHarness()
    const chatId = 'taskreopen01'
    await ensureChatDir(h.root, chatId)
    await writeChatMetaAndInvalidate(
      h.ctx,
      makeBaseMeta(chatId, h.cwd, {
        kind: 'task',
        taskIntent: 'plan',
        projectPath: h.cwd,
        workspace: { mode: 'inplace', rootPath: h.cwd, vcsKind: 'non-git', readonly: true },
      }),
    )
    await appendChatEvents(h.root, chatId, [
      { seq: 1, event: { type: 'turn_state', state: 'idle' } },
    ])

    h.hostPool.runtimeFor(chatId)
    h.knownTurnStates.set(chatId, 'idle')
    h.listSummaryCache.set(chatId, makeCachedSummary())

    const archived = await archiveTaskInternal(
      { ctx: h.ctx, closeChatInternal: h.lifecycle.closeChatInternal },
      { chatId, force: false, archiveSubtasks: false },
    )
    expect(archived.archived).toBe(true)
    expect(h.runtimes.has(chatId)).toBe(false)
    expect(h.knownTurnStates.has(chatId)).toBe(false)
    expect(h.listSummaryCache.has(chatId)).toBe(false)

    // 预填归档态摘要缓存，reopen 写穿元信息应自动失效缓存且可正常读盘
    h.listSummaryCache.set(chatId, makeCachedSummary({ sig: 'stale-archived' }))
    const reopened = await handleTaskReopenOp(h.ctx, { chatId, clientProto: 3 })
    expect(reopened.reopened).toBe(true)
    expect(h.listSummaryCache.has(chatId)).toBe(false)

    const listed = await h.lifecycle.handleList({ includeArchived: false })
    expect(listed.chats.map(c => c.chatId)).toContain(chatId)
  })

  it('BoundedSummaryCache 执行 LRU 上限淘汰且 meta 写穿自动失效', async () => {
    const cache = new BoundedSummaryCache(3)
    cache.set('c1', makeCachedSummary({ lastSeq: 1 }))
    cache.set('c2', makeCachedSummary({ lastSeq: 2 }))
    cache.set('c3', makeCachedSummary({ lastSeq: 3 }))
    // 访问 c1 刷新其热度，接下来写入 c4 应淘汰最久未用的 c2
    expect(cache.get('c1')?.lastSeq).toBe(1)
    cache.set('c4', makeCachedSummary({ lastSeq: 4 }))
    expect([...cache.keys()]).toEqual(['c3', 'c1', 'c4'])

    const base = await makeTempDir('starhive-cache-wt-')
    const root = join(base, 'broker')
    await ensureChatDir(root, 'c1')
    await writeChatMetaAndInvalidate({ root, listSummaryCache: cache }, makeBaseMeta('c1', base))
    expect(cache.has('c1')).toBe(false)

    cache.set('c1', makeCachedSummary({ lastSeq: 5 }))
    await patchChatMetaAndInvalidate({ root, listSummaryCache: cache }, 'c1', { title: 'renamed' })
    expect(cache.has('c1')).toBe(false)
  })
})

describe('自动回收资格与 recycleStalled 单一真相源一致性', () => {
  const updatedAt = '2026-12-01T00:00:00.000Z'
  const after25hMs = Date.parse(updatedAt) + TASK_RECYCLE_STALL_THRESHOLD_MS + 60 * 60 * 1000
  const after10hMs = Date.parse(updatedAt) + 10 * 60 * 60 * 1000

  it.each([
    [
      '默认交互型 explore 静置 25h 不应误报 recycleStalled',
      { kind: 'task' as const, taskIntent: 'explore' as const },
      {},
      after25hMs,
      null,
      undefined,
    ],
    [
      '默认交互型 plan 静置 25h 不应误报 recycleStalled',
      { kind: 'task' as const, taskIntent: 'plan' as const },
      {},
      after25hMs,
      null,
      undefined,
    ],
    [
      'copy + appliedCopyAt 且 execute 静置 25h 必须标记 recycleStalled',
      {
        kind: 'task' as const,
        taskIntent: 'execute' as const,
        workspace: {
          mode: 'copy' as const,
          rootPath: '/tmp/copy-1',
          vcsKind: 'non-git' as const,
          appliedCopyAt: '2026-12-01T00:00:00.000Z',
        },
      },
      {},
      after25hMs,
      'on_stage_done' as const,
      true,
    ],
    [
      'copy 未回写（无 appliedCopyAt）静置 25h 不应标记 recycleStalled',
      {
        kind: 'task' as const,
        taskIntent: 'execute' as const,
        workspace: { mode: 'copy' as const, rootPath: '/tmp/copy-2', vcsKind: 'non-git' as const },
      },
      {},
      after25hMs,
      null,
      undefined,
    ],
    [
      'copy + appliedCopyAt 但仍在运行中不应标记 recycleStalled',
      {
        kind: 'task' as const,
        workspace: {
          mode: 'copy' as const,
          rootPath: '/tmp/copy-3',
          vcsKind: 'non-git' as const,
          appliedCopyAt: '2026-12-01T00:00:00.000Z',
        },
      },
      { turnState: 'running' as const },
      after25hMs,
      'on_stage_done' as const,
      undefined,
    ],
    [
      'copy + appliedCopyAt 未满 24h 不应标记 recycleStalled',
      {
        kind: 'task' as const,
        workspace: {
          mode: 'copy' as const,
          rootPath: '/tmp/copy-4',
          vcsKind: 'non-git' as const,
          appliedCopyAt: '2026-12-01T00:00:00.000Z',
        },
      },
      {},
      after10hMs,
      'on_stage_done' as const,
      undefined,
    ],
    [
      '显式 on_stage_done 的 plan 静置 25h 标记 recycleStalled',
      { kind: 'task' as const, taskIntent: 'plan' as const, recyclePolicy: 'on_stage_done' as const },
      {},
      after25hMs,
      'on_stage_done' as const,
      true,
    ],
    [
      'ops 任务静置 25h 标记 recycleStalled',
      { kind: 'task' as const, taskIntent: 'ops' as const },
      {},
      after25hMs,
      'on_idle_grace' as const,
      true,
    ],
    [
      'ops + manual 锁定静置 25h 不标记 recycleStalled',
      { kind: 'task' as const, taskIntent: 'ops' as const, recyclePolicy: 'manual' as const },
      {},
      after25hMs,
      null,
      undefined,
    ],
    [
      'cronScout(plan) 静置 25h 标记 recycleStalled，cronScout(task) 不标记',
      { kind: 'task' as const, cronScout: true, cronActionMode: 'plan' as const },
      {},
      after25hMs,
      'on_idle_grace' as const,
      true,
    ],
  ])(
    '%s',
    (_label, metaOverrides, cachedOverrides, nowMs, expectedPolicy, expectedStalled) => {
      const meta = makeBaseMeta('task-stall-1', '/repo/app', { updatedAt, ...metaOverrides })
      const cached = makeCachedSummary(cachedOverrides)
      expect(resolveTaskAutoRecyclePolicy(meta)).toBe(expectedPolicy)
      const isRunning = cached.turnState === 'running'
      expect(isRecycleStalledTaskMeta(meta, nowMs, isRunning)).toBe(expectedStalled === true)
      const summary = buildSummaryFromCached(meta, cached, true, { nowMs })
      expect(summary.recycleStalled).toBe(expectedStalled)
    },
  )
})
