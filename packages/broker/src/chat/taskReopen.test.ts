import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatStreamEvent } from '@starhive/protocol'

import { ChatOpError } from './errors.js'
import {
  appendChatEvent,
  chatPaths,
  ensureChatDir,
  readChatLog,
  readChatMeta,
  writeChatMeta,
  type ChatMeta,
} from './log.js'
import { handleTaskSetIntentOp } from './managerParts/taskIntentOps.js'
import { handleTaskReopenOp } from './managerParts/taskReopenOps.js'
import type { ChatManagerOpsContext } from './managerParts/types.js'
import { readNonGitManifest } from './storage/nonGitSnapshot.js'
import { acquireInplaceLease, listActiveInplaceHolders } from './storage/workspaceLease.js'
import { reopenTaskImpl } from '../hostAgent/taskReopenBridge.js'
import { buildHostControlTools } from '../hostAgent/tools.js'
import type { HostToolsBackend } from '../hostAgent/toolsShared.js'
import type { HostAgentStore } from '../hostAgent/store.js'
import type { ChatManager } from './manager.js'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function makeReopenFixture(opts: {
  projectPath: string
  chatId?: string
  metaPatch?: Partial<ChatMeta>
  tasksAllowed?: boolean
  planMarkdown?: string
  seedEvent?: boolean
}) {
  const root = await createTempDir('starhive-reopen-root-')
  const chatId = opts.chatId ?? 'reopen000001'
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
      vcsKind: 'git-remote',
      readonly: true,
      cleanedAt: '2026-12-15T01:00:00.000Z',
    },
    taskIntent: 'plan',
    recyclePolicy: 'on_idle_grace',
    archived: true,
    archiveReason: 'completed',
    closedAt: '2026-12-15T01:00:00.000Z',
    resumeId: 'resume-session-001',
    planFiles: ['plan.md'],
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T01:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [{ instance: 'inst0001', startedAt: '2026-12-15T00:00:00.000Z' }],
    pendingNativeConfirms: [],
    ...opts.metaPatch,
  }
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, meta)

  if (opts.seedEvent !== false) {
    await appendChatEvent(root, chatId, 1, {
      type: 'message',
      message: {
        id: 'm1',
        role: 'assistant',
        text: '调研方案已产出，请审阅。',
        at: '2026-12-15T00:30:00.000Z',
      },
    })
  }

  if (opts.planMarkdown !== undefined) {
    const planDir = chatPaths(root, chatId).planDir
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, 'plan.md'), opts.planMarkdown, 'utf8')
  }

  const emitted: Array<{ chatId: string; seq: number; event: ChatStreamEvent }> = []
  const notifyChatsChanged = vi.fn()
  const onTaskRecyclePolicyChanged = vi.fn()
  const ensureHost = vi.fn(async () => undefined)
  const listSummaryCache = new Map<string, never>()

  const ctx = {
    root,
    now: () => new Date('2026-12-15T02:00:00.000Z'),
    tasksAllowed: () => opts.tasksAllowed ?? true,
    withCwdLock: async <T>(_cwd: string, fn: () => Promise<T>) => fn(),
    emit: (id: string, seq: number, event: ChatStreamEvent) => {
      emitted.push({ chatId: id, seq, event })
    },
    listSummaryCache,
    notifyChatsChanged,
    onTaskRecyclePolicyChanged,
    ensureHost,
    runtimeFor: () => ({ connected: false }),
    requestHost: vi.fn(async () => ({})),
  } as unknown as ChatManagerOpsContext

  return { root, chatId, ctx, emitted, ensureHost, notifyChatsChanged, onTaskRecyclePolicyChanged }
}

describe('task.reopen', () => {
  it('reopens archived explore/plan inplace task, restores shared read lease, preserves resumeId/plan/events, and allows subsequent intent switch', async () => {
    const projectPath = await createTempDir('starhive-reopen-proj-')
    const fx = await makeReopenFixture({
      projectPath,
      planMarkdown: '# 调研与实施计划\n\n步骤 1：验证恢复能力\n',
    })

    const res = await handleTaskReopenOp(fx.ctx, { chatId: fx.chatId })
    expect(res).toEqual({
      reopened: true,
      chatId: fx.chatId,
      recyclePolicy: 'manual',
    })

    const updated = await readChatMeta(fx.root, fx.chatId)
    expect(updated).not.toBeNull()
    expect(updated?.archived).toBeUndefined()
    expect(updated?.archiveReason).toBeUndefined()
    expect(updated?.closedAt).toBeUndefined()
    expect(updated?.workspace?.cleanedAt).toBeUndefined()
    expect(updated?.recyclePolicy).toBe('manual')
    // 完整保留 resumeId、planFiles 与 plan 文档
    expect(updated?.resumeId).toBe('resume-session-001')
    expect(updated?.planFiles).toEqual(['plan.md'])
    const planContent = await readFile(join(chatPaths(fx.root, fx.chatId).planDir, 'plan.md'), 'utf8')
    expect(planContent).toContain('步骤 1：验证恢复能力')

    // 重新持有只读共享租约
    const holders = await listActiveInplaceHolders(fx.root, projectPath)
    expect(holders).toEqual([
      expect.objectContaining({ chatId: fx.chatId, readonly: true }),
    ])

    // 保留原历史事件并追加 task_reopened 系统事件
    const log = await readChatLog(fx.root, fx.chatId)
    expect(log.lastSeq).toBe(2)
    expect(log.events).toHaveLength(2)
    expect(log.events[0]?.event).toMatchObject({
      type: 'message',
      message: expect.objectContaining({ text: '调研方案已产出，请审阅。' }),
    })
    expect(log.events[1]?.event).toMatchObject({
      type: 'notice',
      level: 'info',
      code: 'task_reopened',
    })
    expect(fx.emitted).toHaveLength(1)
    expect(fx.emitted[0]?.seq).toBe(2)
    expect(fx.onTaskRecyclePolicyChanged).toHaveBeenCalledWith(fx.chatId, 'manual')
    expect(fx.notifyChatsChanged).toHaveBeenCalledTimes(1)
    // 恢复本身不立即拉起 agent-host（懒唤醒）
    expect(fx.ensureHost).not.toHaveBeenCalled()

    // 恢复后可立即热切意图（验证不再被 archived/closedAt 阻断，且能唤醒 host 续聊）
    const intentRes = await handleTaskSetIntentOp(fx.ctx, {
      chatId: fx.chatId,
      taskIntent: 'execute',
      allowInplaceExecute: true,
    })
    expect(intentRes.taskIntent).toBe('execute')
    expect(fx.ensureHost).toHaveBeenCalledWith(fx.chatId)
  })

  it('is idempotent when called repeatedly on an already active task', async () => {
    const projectPath = await createTempDir('starhive-reopen-idempotent-')
    const fx = await makeReopenFixture({ projectPath })

    const first = await handleTaskReopenOp(fx.ctx, { chatId: fx.chatId })
    expect(first).toEqual({ reopened: true, chatId: fx.chatId, recyclePolicy: 'manual' })

    const second = await handleTaskReopenOp(fx.ctx, {
      chatId: fx.chatId,
      recyclePolicy: 'on_idle_grace',
    })
    expect(second).toEqual({
      reopened: true,
      chatId: fx.chatId,
      recyclePolicy: 'manual',
      alreadyActive: true,
    })

    // 幂等重复调用不追加额外事件，也不重复广播
    const log = await readChatLog(fx.root, fx.chatId)
    expect(log.lastSeq).toBe(2)
    expect(log.events).toHaveLength(2)
    expect(fx.notifyChatsChanged).toHaveBeenCalledTimes(1)
  })

  it('supports explicit on_idle_grace recyclePolicy and none workspace mode', async () => {
    const projectPath = await createTempDir('starhive-reopen-none-')
    const fx = await makeReopenFixture({
      projectPath,
      metaPatch: {
        taskIntent: 'ops',
        workspace: {
          mode: 'none',
          rootPath: projectPath,
          vcsKind: 'non-git',
          cleanedAt: '2026-12-15T01:00:00.000Z',
        },
      },
    })

    const res = await handleTaskReopenOp(fx.ctx, {
      chatId: fx.chatId,
      recyclePolicy: 'on_idle_grace',
    })
    expect(res).toEqual({
      reopened: true,
      chatId: fx.chatId,
      recyclePolicy: 'on_idle_grace',
    })
    const holders = await listActiveInplaceHolders(fx.root, projectPath)
    expect(holders).toEqual([])
    expect(fx.onTaskRecyclePolicyChanged).toHaveBeenCalledWith(fx.chatId, 'on_idle_grace')
  })

  it.each<{
    name: string
    metaPatch: Partial<ChatMeta>
    tasksAllowed?: boolean
    removeProjectDir?: boolean
    expectedCode: string
    expectedMessage: RegExp
  }>([
    {
      name: 'rejects merged PR task',
      metaPatch: {
        archiveReason: 'merged',
        workspace: { mode: 'worktree', rootPath: '/tmp/wt-removed', vcsKind: 'git-remote', cleanedAt: '2026-12-15T01:00:00.000Z' },
      },
      expectedCode: 'CONFLICT',
      expectedMessage: /已合并归档/,
    },
    {
      name: 'rejects cleaned worktree task',
      metaPatch: {
        archiveReason: 'abandoned',
        worktree: { path: '/tmp/wt-removed', branch: 'task/old', baseBranch: 'main', managed: true },
        workspace: { mode: 'worktree', rootPath: '/tmp/wt-removed', vcsKind: 'git-remote', cleanedAt: '2026-12-15T01:00:00.000Z' },
      },
      expectedCode: 'CONFLICT',
      expectedMessage: /Worktree/,
    },
    {
      name: 'rejects cleaned copy workspace task',
      metaPatch: {
        archiveReason: 'completed',
        workspace: { mode: 'copy', rootPath: '/tmp/copy-removed', vcsKind: 'non-git', cleanedAt: '2026-12-15T01:00:00.000Z' },
      },
      expectedCode: 'CONFLICT',
      expectedMessage: /受控副本/,
    },
    {
      name: 'rejects inplace task when project directory no longer exists',
      metaPatch: {},
      removeProjectDir: true,
      expectedCode: 'CONFLICT',
      expectedMessage: /项目目录已不存在/,
    },
    {
      name: 'rejects non-task regular chat',
      metaPatch: { kind: 'session' },
      expectedCode: 'BAD_REQUEST',
      expectedMessage: /仅 Task 会话/,
    },
    {
      name: 'rejects when tasks.v1 is not negotiated',
      metaPatch: {},
      tasksAllowed: false,
      expectedCode: 'PROTOCOL_UNSUPPORTED',
      expectedMessage: /tasks\.v1/,
    },
  ])('$name', async ({ metaPatch, tasksAllowed, removeProjectDir, expectedCode, expectedMessage }) => {
    const projectPath = await createTempDir('starhive-reopen-guard-')
    const fx = await makeReopenFixture({
      projectPath,
      metaPatch,
      ...(tasksAllowed !== undefined ? { tasksAllowed } : {}),
    })
    if (removeProjectDir === true) {
      await rm(projectPath, { recursive: true, force: true })
    }

    await expect(handleTaskReopenOp(fx.ctx, { chatId: fx.chatId })).rejects.toMatchObject({
      code: expectedCode,
      message: expect.stringMatching(expectedMessage),
    })

    // 失败后保持原归档状态不变
    const meta = await readChatMeta(fx.root, fx.chatId)
    expect(meta?.archived).toBe(true)
  })

  it('rejects non-readonly inplace task reopen when another writer holds the lease', async () => {
    const projectPath = await createTempDir('starhive-reopen-lock-')
    const fx = await makeReopenFixture({
      projectPath,
      metaPatch: {
        taskIntent: 'execute',
        workspace: {
          mode: 'inplace',
          rootPath: projectPath,
          vcsKind: 'non-git',
          readonly: false,
          cleanedAt: '2026-12-15T01:00:00.000Z',
        },
      },
    })

    // 另一活跃写任务持有该目录的独占写租约
    const writerId = 'writer000001'
    await ensureChatDir(fx.root, writerId)
    await writeChatMeta(fx.root, {
      chatId: writerId,
      engine: 'agy',
      cwd: projectPath,
      mode: 'bypassPermissions',
      kind: 'task',
      title: '正在写入的主任务',
      projectPath,
      workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'non-git', readonly: false },
      createdAt: '2026-12-15T01:30:00.000Z',
      updatedAt: '2026-12-15T01:30:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    const acquired = await acquireInplaceLease(fx.root, projectPath, writerId, { readonly: false })
    expect(acquired.acquired).toBe(true)

    await expect(handleTaskReopenOp(fx.ctx, { chatId: fx.chatId })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringMatching(/INPLACE_LOCKED/),
    })

    const meta = await readChatMeta(fx.root, fx.chatId)
    expect(meta?.archived).toBe(true)
  })

  it('exposes reopen_task control tool (user Turn only) and converts ChatOpError cleanly in bridge', async () => {
    const projectPath = await createTempDir('starhive-reopen-bridge-')
    const fx = await makeReopenFixture({ projectPath })

    const invalidateStateBoardCache = vi.fn()
    const fakeChatManager = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        if (op === 'task.reopen') return handleTaskReopenOp(fx.ctx, body)
        throw new Error(`unexpected op ${op}`)
      }),
    } as unknown as ChatManager

    const okRes = await reopenTaskImpl(
      {
        brokerRoot: fx.root,
        deviceWorkspacePath: join(fx.root, 'device-workspace'),
        listManagedProjects: () => [projectPath],
        getChat: () => fakeChatManager,
        invalidateStateBoardCache,
      },
      { chatId: fx.chatId, scope: { kind: 'device' } },
    )
    expect(okRes).toEqual({ ok: true, chatId: fx.chatId, recyclePolicy: 'manual' })
    expect(invalidateStateBoardCache).toHaveBeenCalledTimes(1)

    // ChatOpError 返回 ok: false 而非未捕获异常
    const failChatManager = {
      dispatch: vi.fn(async () => {
        throw new ChatOpError('CONFLICT', 'Worktree 已清理')
      }),
    } as unknown as ChatManager
    const failRes = await reopenTaskImpl(
      {
        brokerRoot: fx.root,
        deviceWorkspacePath: join(fx.root, 'device-workspace'),
        listManagedProjects: () => [projectPath],
        getChat: () => failChatManager,
        invalidateStateBoardCache,
      },
      { chatId: fx.chatId, scope: { kind: 'device' } },
    )
    expect(failRes).toEqual({ ok: false, reason: 'Worktree 已清理' })

    // 控制面工具：allowInEventTurn 必须为 false，且 user Turn 可正常执行
    const reopenSpy = vi.fn(async () => ({
      ok: true,
      chatId: fx.chatId,
      recyclePolicy: 'manual' as const,
    }))
    const tools = buildHostControlTools(
      { kind: 'device' },
      {} as HostAgentStore,
      {
        listManagedProjects: () => [projectPath],
        reopenTask: reopenSpy,
      } as unknown as HostToolsBackend,
    )
    const reopenTool = tools.find(t => t.name === 'reopen_task')
    expect(reopenTool).toBeDefined()
    expect(reopenTool?.allowInEventTurn).toBe(false)

    const toolResult = await reopenTool!.execute(
      { chatId: fx.chatId, recyclePolicy: 'manual' },
      {
        hostId: 'device',
        scope: { kind: 'device' },
        origin: 'user',
        signal: new AbortController().signal,
      },
    )
    expect(toolResult.isError).not.toBe(true)
    expect(reopenSpy).toHaveBeenCalledWith({
      chatId: fx.chatId,
      scope: { kind: 'device' },
      recyclePolicy: 'manual',
    })
  })

  it('recaptures non-git baseline snapshot when reopening a non-readonly inplace task whose snapshot was cleaned', async () => {
    const projectPath = await createTempDir('starhive-reopen-baseline-')
    await writeFile(join(projectPath, 'draft.md'), 'initial\n')
    const fx = await makeReopenFixture({
      projectPath,
      metaPatch: {
        taskIntent: 'execute',
        workspace: {
          mode: 'inplace',
          rootPath: projectPath,
          vcsKind: 'non-git',
          cleanedAt: '2026-12-15T01:00:00.000Z',
        },
      },
    })
    expect(await readNonGitManifest(fx.root, fx.chatId)).toBeNull()

    const res = await handleTaskReopenOp(fx.ctx, { chatId: fx.chatId })
    expect(res).toEqual({ reopened: true, chatId: fx.chatId, recyclePolicy: 'manual' })
    const manifest = await readNonGitManifest(fx.root, fx.chatId)
    expect(manifest).not.toBeNull()
    expect(manifest?.files['draft.md']).toBeDefined()
  })
})
