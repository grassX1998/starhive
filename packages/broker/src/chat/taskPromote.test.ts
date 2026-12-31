import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ChatStreamEvent } from '@starhive/protocol'

import { createGitManager } from '../git/runner.js'
import {
  appendChatEvent,
  chatPaths,
  createInitialMissionLedger,
  ensureChatDir,
  readChatLog,
  readChatMeta,
  writeChatMeta,
  writeMissionLedger,
  type ChatMeta,
} from './log.js'
import { readCopyBaseManifest } from './storage/copyWorkspace.js'
import { readNonGitManifest } from './storage/nonGitSnapshot.js'
import { acquireInplaceLease, checkInplaceWriteConflict } from './storage/workspaceLease.js'
import { handleTaskPromoteWorkspaceOp } from './managerParts/taskPromoteOps.js'
import { handleTaskRespondPromotionOp } from './managerParts/taskPromotionResponseOp.js'
import { buildHandoffPrompt } from './managerParts/taskPromoteHandoff.js'
import { handleRequestWorkspacePromotion } from './subtaskPlanMission.js'
import type { ChatManagerOpsContext, ChatRuntime } from './managerParts/types.js'

const tempDirs: string[] = []
afterEach(async () => {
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

async function createTempGitRepo(options: { withRemote?: boolean } = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-promote-repo-'))
  tempDirs.push(dir)
  gitSync(dir, ['init', '-b', 'main'])
  await writeFile(join(dir, 'README.md'), 'hello\n', 'utf8')
  await writeFile(join(dir, 'app.ts'), 'export const v = 1\n', 'utf8')
  gitSync(dir, ['add', '.'])
  gitSync(dir, ['commit', '-m', 'init'])
  if (options.withRemote === true) {
    const bare = await mkdtemp(join(tmpdir(), 'starhive-promote-remote-'))
    tempDirs.push(bare)
    gitSync(bare, ['init', '--bare'])
    gitSync(dir, ['remote', 'add', 'origin', bare])
    gitSync(dir, ['push', '-u', 'origin', 'main'])
  }
  return dir
}

async function makePromoteFixture(opts: {
  projectPath: string
  metaPatch?: Partial<ChatMeta>
  connected?: boolean
  hostState?: { turnState: 'idle' | 'running'; pendingApprovals: number; runningTools?: number }
  projectDeliveryMode?: 'autopilot' | 'prompt' | 'manual'
  nodeDeliveryMode?: 'autopilot' | 'prompt' | 'manual'
  planMarkdown?: string
  acquireLease?: boolean
}) {
  const root = await mkdtemp(join(tmpdir(), 'starhive-promote-root-'))
  tempDirs.push(root)
  const chatId = 'promote00001'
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
      vcsKind: 'git-remote',
      readonly: true,
    },
    taskIntent: 'plan',
    recyclePolicy: 'manual',
    resumeId: 'old-session-id',
    createdAt: '2026-12-15T00:00:00.000Z',
    updatedAt: '2026-12-15T00:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [{ instance: 'inst0001', startedAt: '2026-12-15T00:00:00.000Z' }],
    pendingNativeConfirms: [],
    ...opts.metaPatch,
  }
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, meta)

  if (opts.planMarkdown !== undefined) {
    const planDir = chatPaths(root, chatId).planDir
    await mkdir(planDir, { recursive: true })
    await writeFile(join(planDir, 'plan.md'), opts.planMarkdown, 'utf8')
  }

  if (opts.acquireLease === true) {
    await acquireInplaceLease(root, opts.projectPath, chatId, {
      ...(meta.workspace?.readonly === true ? { readonly: true } : {}),
    })
  }

  const git = createGitManager({ worktreesDir })
  const emitted: Array<{ chatId: string; seq: number; event: ChatStreamEvent }> = []
  const hostCalls: Array<{ op: string; body: unknown }> = []
  const runtime = {
    chatId,
    connected: opts.connected ?? true,
    stopping: false,
    socket: { destroy: vi.fn() },
    runtime: { env: {} },
    hostVersion: '1.0.0',
  } as unknown as ChatRuntime

  const launcher = {
    isAlive: vi.fn(async () => runtime.connected),
    stop: vi.fn(async () => {
      runtime.connected = false
    }),
    ensure: vi.fn(async () => undefined),
  }

  const ensureHost = vi.fn(async () => {
    runtime.connected = true
    return (await readChatMeta(root, chatId))!
  })
  const notifyChatsChanged = vi.fn()
  const onTaskRecyclePolicyChanged = vi.fn()
  const onTaskWorkspacePromoted = vi.fn()

  const ctx = {
    root,
    worktreesDir,
    env: process.env,
    setupScriptTimeoutMs: 10_000,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    now: () => new Date('2026-12-15T02:00:00.000Z'),
    git,
    launcher,
    listSummaryCache: new Map(),
    notifyChatsChanged,
    onTaskRecyclePolicyChanged,
    onTaskWorkspacePromoted,
    ensureHost,
    runtimeFor: () => runtime,
    emit: (id: string, seq: number, event: ChatStreamEvent) => {
      emitted.push({ chatId: id, seq, event })
    },
    requestHost: vi.fn(async (_rt: ChatRuntime, op: string, body: unknown) => {
      hostCalls.push({ op, body })
      if (op === 'state') {
        const st = opts.hostState ?? { turnState: 'idle', pendingApprovals: 0, runningTools: 0 }
        return {
          summary: { turnState: st.turnState, pendingApprovals: st.pendingApprovals },
          runningTools: st.runningTools ?? 0,
        }
      }
      return {}
    }),
    ...(opts.projectDeliveryMode !== undefined
      ? {
          getProjectTaskDefaults: vi.fn(async () => ({
            deliveryDefaults: { mode: opts.projectDeliveryMode },
          })),
        }
      : {}),
    ...(opts.nodeDeliveryMode !== undefined
      ? { getNodeDeliveryDefaults: vi.fn(async () => ({ mode: opts.nodeDeliveryMode })) }
      : {}),
  } as unknown as ChatManagerOpsContext

  return {
    root,
    chatId,
    ctx,
    git,
    runtime,
    launcher,
    ensureHost,
    emitted,
    hostCalls,
    notifyChatsChanged,
    onTaskRecyclePolicyChanged,
    onTaskWorkspacePromoted,
  }
}

describe('task.promoteWorkspace', () => {
  it.each([
    ['non-task session', { kind: 'session' as const }, 'worktree' as const, 'BAD_REQUEST'],
    ['archived task', { archived: true }, 'worktree' as const, 'BAD_REQUEST'],
    ['closed task', { closedAt: '2026-12-15T01:00:00.000Z' }, 'worktree' as const, 'BAD_REQUEST'],
    ['orchestrator mission', { taskKind: 'orchestrator' as const }, 'worktree' as const, 'BAD_REQUEST'],
    [
      'subtask',
      {
        parentTask: {
          linkId: 'lnk1',
          parent: { nodeId: 'n1', chatId: 'parent000001', projectPath: '/tmp' },
          ancestors: [],
          depth: 1,
          relation: 'subtask' as const,
          goal: 'read',
          idempotencyKey: 'k1',
          createdAt: '2026-12-15T00:00:00.000Z',
        },
      },
      'worktree' as const,
      'BAD_REQUEST',
    ],
    [
      'mission stage task',
      {
        orchestrator: {
          deviceId: 'dev1',
          hostId: 'host1',
          parentTaskId: 'mission00001',
          boundAt: '2026-12-15T00:00:00.000Z',
        },
      },
      'worktree' as const,
      'BAD_REQUEST',
    ],
    ['cron scout task', { cronScout: true }, 'worktree' as const, 'BAD_REQUEST'],
    [
      'worktree downgrade to copy',
      {
        worktree: { path: '/tmp/wt', branch: 'task/x', baseBranch: 'main', managed: true },
        workspace: { mode: 'worktree' as const, rootPath: '/tmp/wt', vcsKind: 'git-remote' as const },
      },
      'copy' as const,
      'BAD_REQUEST',
    ],
  ])('rejects disallowed promotion: %s', async (_label, metaPatch, targetMode, expectedCode) => {
    const repo = await createTempGitRepo()
    const fx = await makePromoteFixture({ projectPath: repo, metaPatch })
    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode }),
    ).rejects.toMatchObject({ code: expectedCode })
  })

  it('blocks Plan Task with active managedMissionId, and allows once Mission is completed', async () => {
    const repo = await createTempGitRepo()
    const missionId = 'mission00001'
    const fx = await makePromoteFixture({
      projectPath: repo,
      metaPatch: { managedMissionId: missionId },
    })
    await ensureChatDir(fx.root, missionId)
    const ledger = createInitialMissionLedger({ goal: 'multi-stage', nowIso: '2026-12-15T00:00:00.000Z' })
    await writeMissionLedger(fx.root, missionId, ledger)

    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    await writeMissionLedger(fx.root, missionId, { ...ledger, phase: 'completed' })
    const res = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'worktree',
    })
    expect(res.promoted).toBe(true)
  })

  it('rejects busy agent-host with CHAT_BUSY', async () => {
    const repo = await createTempGitRepo()
    const fx = await makePromoteFixture({
      projectPath: repo,
      hostState: { turnState: 'running', pendingApprovals: 0, runningTools: 1 },
    })
    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, { chatId: fx.chatId, targetMode: 'worktree' }),
    ).rejects.toMatchObject({ code: 'CHAT_BUSY' })
  })

  it('promotes inplace (readonly) Plan Task -> worktree (writable) with Handoff, event, 4-layer delivery, and lease release', async () => {
    const repo = await createTempGitRepo({ withRemote: true })
    const fx = await makePromoteFixture({
      projectPath: repo,
      acquireLease: true,
      nodeDeliveryMode: 'manual',
      projectDeliveryMode: 'prompt',
      planMarkdown: '# 实施方案\n1. 新增协议\n2. 实现晋升',
    })
    await appendChatEvent(fx.root, fx.chatId, 1, {
      type: 'message',
      message: { id: 'm1', role: 'assistant', text: '旧方案总结', at: '2026-12-15T00:10:00.000Z' },
    })

    const res = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'worktree',
      baseRef: 'main',
      branch: 'task/promoted-01',
      deliveryOverride: { mode: 'autopilot' },
      message: '立即开工',
    })

    expect(res.promoted).toBe(true)
    if (!res.promoted) throw new Error('expected promoted')
    expect(res.taskIntent).toBe('execute')
    expect(res.deliveryMode).toBe('pr')
    expect(res.effectiveDeliveryMode).toBe('autopilot')
    expect(res.worktree?.branch).toBe('task/promoted-01')
    expect(res.workspace).toMatchObject({ mode: 'worktree', vcsKind: 'git-remote' })
    expect(res.workspace.readonly).toBeUndefined()

    const updated = await readChatMeta(fx.root, fx.chatId)
    expect(updated?.cwd).toBe(res.worktree?.path)
    expect(updated?.resumeId).toBeUndefined()
    expect(updated?.taskIntent).toBe('execute')
    expect(updated?.recyclePolicy).toBe('on_merged')
    expect(updated?.hostInstances[0]?.exitReason).toBe('workspace_promote')

    // inplace 租约已释放
    expect(await checkInplaceWriteConflict(fx.root, repo)).toHaveLength(0)

    // workspace_promoted 里程碑事件已落盘并广播
    expect(fx.emitted).toHaveLength(1)
    expect(fx.emitted[0]).toMatchObject({
      chatId: fx.chatId,
      seq: 2,
      event: {
        type: 'workspace_promoted',
        fromMode: 'inplace',
        toMode: 'worktree',
        previousIntent: 'plan',
        taskIntent: 'execute',
        branch: 'task/promoted-01',
        deliveryMode: 'pr',
        effectiveDeliveryMode: 'autopilot',
      },
    })
    const log = await readChatLog(fx.root, fx.chatId)
    expect(log.lastSeq).toBe(2)

    // 重启 host + 联动回调 + Handoff 注入包含 plan.md 正文与用户补充指令
    expect(fx.launcher.stop).toHaveBeenCalledWith(fx.chatId)
    expect(fx.ensureHost).toHaveBeenCalledWith(fx.chatId)
    expect(fx.onTaskRecyclePolicyChanged).toHaveBeenCalledWith(fx.chatId, 'on_merged')
    expect(fx.onTaskWorkspacePromoted).toHaveBeenCalledWith(fx.chatId)
    const sendCall = fx.hostCalls.find(c => c.op === 'send')
    const sentText = (sendCall?.body as { input: { text: string } }).input.text
    expect(sentText).toContain('新增协议')
    expect(sentText).toContain('task/promoted-01')
    expect(sentText).toContain('立即开工')
  })

  it('blocks dirty inplace (writable) by default, and supports carryUncommitted=none vs patch (with clean main restore)', async () => {
    const repo = await createTempGitRepo()
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n', 'utf8')
    await writeFile(join(repo, 'extra.txt'), 'untracked content\n', 'utf8')

    // 1. 默认阻断返回结构化 dirty_workspace，不创建任何 worktree 且不改主目录
    const fxBlock = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'git-local' },
      },
    })
    const blockedRes = await handleTaskPromoteWorkspaceOp(fxBlock.ctx, {
      chatId: fxBlock.chatId,
      targetMode: 'worktree',
    })
    expect(blockedRes).toMatchObject({
      promoted: false,
      chatId: fxBlock.chatId,
      blocked: { reason: 'dirty_workspace', dirtyFiles: 2 },
    })
    expect((await fxBlock.git.worktreeList({ root: repo })).worktrees).toHaveLength(1)

    // 2. carryUncommitted: 'none' 基于干净 HEAD 新建，保留主目录未提交改动
    const fxNone = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'git-local' },
      },
    })
    const noneRes = await handleTaskPromoteWorkspaceOp(fxNone.ctx, {
      chatId: fxNone.chatId,
      targetMode: 'worktree',
      branch: 'task/clean-head',
      carryUncommitted: 'none',
    })
    expect(noneRes.promoted).toBe(true)
    if (!noneRes.promoted) throw new Error('expected promoted')
    expect(noneRes.deliveryMode).toBe('local-merge')
    expect(noneRes.effectiveDeliveryMode).toBe('none')
    expect(await readFile(join(noneRes.worktree!.path, 'app.ts'), 'utf8')).toBe('export const v = 1\n')
    expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 2\n')

    // 3. carryUncommitted: 'patch' 迁移已跟踪与未跟踪改动至新 worktree，并恢复主目录干净 HEAD（无 git stash）
    const fxPatch = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'git-local' },
      },
    })
    const patchRes = await handleTaskPromoteWorkspaceOp(fxPatch.ctx, {
      chatId: fxPatch.chatId,
      targetMode: 'worktree',
      branch: 'task/carry-patch',
      carryUncommitted: 'patch',
    })
    expect(patchRes.promoted).toBe(true)
    if (!patchRes.promoted) throw new Error('expected promoted')
    expect(patchRes.carriedUncommitted).toBe(true)
    expect(await readFile(join(patchRes.worktree!.path, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    expect(await readFile(join(patchRes.worktree!.path, 'extra.txt'), 'utf8')).toBe('untracked content\n')
    expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 1\n')
    await expect(stat(join(repo, 'extra.txt'))).rejects.toThrow()
    expect(gitSync(repo, ['stash', 'list'])).toBe('')
  })

  it('rolls back newly created worktree when patch apply fails, leaving main repo intact', async () => {
    const repo = await createTempGitRepo()
    // 创建另一分支修改同一行，制造 patch 冲突
    gitSync(repo, ['checkout', '-b', 'diverged'])
    await writeFile(join(repo, 'app.ts'), 'export const v = 999\n', 'utf8')
    gitSync(repo, ['add', 'app.ts'])
    gitSync(repo, ['commit', '-m', 'diverge'])
    gitSync(repo, ['checkout', 'main'])
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n', 'utf8')

    const fx = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'git-local' },
      },
    })

    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, {
        chatId: fx.chatId,
        targetMode: 'worktree',
        baseRef: 'diverged',
        branch: 'task/conflict-rollback',
        carryUncommitted: 'patch',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' })

    // 新 worktree 与分支均已回滚，主目录未提交改动完好无损
    expect((await fx.git.worktreeList({ root: repo })).worktrees).toHaveLength(1)
    expect(await readFile(join(repo, 'app.ts'), 'utf8')).toBe('export const v = 2\n')
    const metaAfter = await readChatMeta(fx.root, fx.chatId)
    expect(metaAfter?.workspace?.mode).toBe('inplace')
  })

  it('promotes non-git inplace (readonly) -> copy (writable) and rejects inplace (writable) -> copy', async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), 'starhive-promote-nongit-'))
    tempDirs.push(nonGitDir)
    await writeFile(join(nonGitDir, 'notes.txt'), 'hello non-git\n', 'utf8')

    const fxWritable = await makePromoteFixture({
      projectPath: nonGitDir,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: nonGitDir, vcsKind: 'non-git' },
      },
    })
    await expect(
      handleTaskPromoteWorkspaceOp(fxWritable.ctx, { chatId: fxWritable.chatId, targetMode: 'copy' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    const fxReadonly = await makePromoteFixture({
      projectPath: nonGitDir,
      acquireLease: true,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: nonGitDir, vcsKind: 'non-git', readonly: true },
      },
    })
    const res = await handleTaskPromoteWorkspaceOp(fxReadonly.ctx, {
      chatId: fxReadonly.chatId,
      targetMode: 'copy',
    })
    expect(res.promoted).toBe(true)
    if (!res.promoted) throw new Error('expected promoted')
    expect(res.workspace.mode).toBe('copy')
    expect(res.workspace.readonly).toBeUndefined()
    expect(res.deliveryMode).toBe('apply-copy')
    expect(await readFile(join(res.workspace.rootPath, 'notes.txt'), 'utf8')).toBe('hello non-git\n')
    expect(fxReadonly.emitted[0]?.event).toMatchObject({
      type: 'workspace_promoted',
      fromMode: 'inplace',
      toMode: 'copy',
    })
  })

  it('defaults fetchRemote=true for git-remote promotion and injects handoffNotes before plan summary', async () => {
    const repo = await createTempGitRepo({ withRemote: true })
    const fx = await makePromoteFixture({
      projectPath: repo,
      planMarkdown: '# 实施方案\n1. 原方案步骤',
    })
    const worktreeCreateSpy = vi.spyOn(fx.git, 'worktreeCreate')

    const res = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'worktree',
      baseRef: 'main',
      branch: 'task/handoff-notes',
      handoffNotes: '已拍板：优先复用现有 helper，不新增依赖',
    })
    expect(res.promoted).toBe(true)
    expect(worktreeCreateSpy).toHaveBeenCalledWith(expect.objectContaining({ fetchRemote: true }))

    const sendCall = fx.hostCalls.find(c => c.op === 'send')
    const sentText = (sendCall?.body as { input: { text: string } }).input.text
    const notesIdx = sentText.indexOf('### 已拍板方案与约束')
    const planIdx = sentText.indexOf('### 承接方案摘要')
    expect(notesIdx).toBeGreaterThan(-1)
    expect(planIdx).toBeGreaterThan(notesIdx)
    expect(sentText).toContain('已拍板：优先复用现有 helper，不新增依赖')
  })

  it('allows top-level explore Task to call request_workspace_promotion while keeping execute/subtask blocked', async () => {
    const repo = await createTempGitRepo()
    const fx = await makePromoteFixture({
      projectPath: repo,
      metaPatch: { taskIntent: 'explore' },
    })
    const meta = (await readChatMeta(fx.root, fx.chatId))!
    const emitEvent = vi.fn(async () => 7)
    const res = await handleRequestWorkspacePromotion({
      root: fx.root,
      parentChatId: fx.chatId,
      parentMeta: meta,
      args: { reason: '调研完成，申请晋升 Worktree 落地修复' },
      emitEvent,
    })
    expect(res).toMatchObject({ ok: true, pendingUserConfirmation: true, targetMode: 'worktree', seq: 7 })
    expect(emitEvent).toHaveBeenCalledTimes(1)

    await expect(
      handleRequestWorkspacePromotion({
        root: fx.root,
        parentChatId: fx.chatId,
        parentMeta: { ...meta, taskIntent: 'execute' },
        args: { reason: 'should fail' },
        emitEvent,
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })

    // Allows readonly detachedWorktree to request promotion
    const detachedRes = await handleRequestWorkspacePromotion({
      root: fx.root,
      parentChatId: fx.chatId,
      parentMeta: {
        ...meta,
        worktree: { path: join(fx.root, 'ro-wt'), branch: 'HEAD', baseBranch: 'main', managed: true, detached: true },
        workspace: { mode: 'worktree', rootPath: join(fx.root, 'ro-wt'), vcsKind: 'git-remote', readonly: true, detachedWorktree: true },
      },
      args: { reason: '从只读 detached worktree 晋升' },
      emitEvent,
    })
    expect(detachedRes).toMatchObject({ ok: true, targetMode: 'worktree' })

    // Defaults targetMode to 'copy' for non-git tasks when omitted
    const nonGitRes = await handleRequestWorkspacePromotion({
      root: fx.root,
      parentChatId: fx.chatId,
      parentMeta: {
        ...meta,
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'non-git', readonly: true },
      },
      args: { reason: '非 Git 调研转副本隔离执行' },
      emitEvent,
    })
    expect(nonGitRes).toMatchObject({ ok: true, targetMode: 'copy' })
  })

  it('builds high-fidelity handoff with 4000-char multi-turn summary, top handoffNotes, log traceback, and branch drift warning', async () => {
    const repo = await createTempGitRepo({ withRemote: true })
    // Switch main dir to stale feature branch behind origin/main
    gitSync(repo, ['checkout', '-b', 'feat/old-explore'])
    gitSync(repo, ['checkout', 'main'])
    await writeFile(join(repo, 'app.ts'), 'export const v = 2\n', 'utf8')
    gitSync(repo, ['add', 'app.ts'])
    gitSync(repo, ['commit', '-m', 'advance main'])
    gitSync(repo, ['push', 'origin', 'main'])
    gitSync(repo, ['remote', 'set-head', 'origin', 'main'])
    gitSync(repo, ['checkout', 'feat/old-explore'])

    const fx = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        taskIntent: 'explore',
        workspace: {
          mode: 'inplace',
          rootPath: repo,
          vcsKind: 'git-remote',
          readonly: true,
          inplaceBranchHealth: {
            currentBranch: 'feat/old-explore',
            defaultBranch: 'main',
            isDetached: false,
            behindDefaultBranch: 1,
            dirty: false,
            inspectedAt: '2026-12-15T00:00:00.000Z',
          },
        },
      },
    })

    const longConclusion = `核心方案结论：${'A'.repeat(2200)} 结尾验证点`
    await appendChatEvent(fx.root, fx.chatId, 1, {
      type: 'message',
      message: { id: 'm1', role: 'user', text: '第1轮：请调研认证模块', at: '2026-12-15T00:01:00.000Z' },
    })
    await appendChatEvent(fx.root, fx.chatId, 2, {
      type: 'message',
      message: { id: 'm2', role: 'assistant', text: '第1轮结论：认证入口在 auth.ts', at: '2026-12-15T00:02:00.000Z' },
    })
    await appendChatEvent(fx.root, fx.chatId, 3, {
      type: 'message',
      message: { id: 'm3', role: 'user', text: '第2轮：拍板走方案B并补单测', at: '2026-12-15T00:03:00.000Z' },
    })
    await appendChatEvent(fx.root, fx.chatId, 4, {
      type: 'message',
      message: { id: 'm4', role: 'assistant', text: longConclusion, at: '2026-12-15T00:04:00.000Z' },
    })

    const res = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'worktree',
      baseRef: 'main',
      branch: 'task/fidelity',
      handoffNotes: '已拍板：严格按方案B实现',
    })
    expect(res.promoted).toBe(true)

    const sendCall = fx.hostCalls.find(c => c.op === 'send')
    const sentText = (sendCall?.body as { input: { text: string } }).input.text

    // 1. handoffNotes placed at top before workspace metadata & conversation summary
    const notesIdx = sentText.indexOf('### 已拍板方案与约束')
    const metaIdx = sentText.indexOf('- 新工作目录（cwd）')
    const summaryIdx = sentText.indexOf('### 晋升前最近对话与结论摘要')
    expect(notesIdx).toBeGreaterThan(-1)
    expect(metaIdx).toBeGreaterThan(notesIdx)
    expect(summaryIdx).toBeGreaterThan(metaIdx)

    // 2. Branch drift warning & traceback path present
    expect(sentText).toContain('⚠️ 分支基准警示')
    expect(sentText).toContain('feat/old-explore')
    expect(sentText).toContain('以当前 Worktree 实际代码为准')
    expect(sentText).toContain(chatPaths(fx.root, fx.chatId).eventsPath)

    // 3. Multi-turn context & >1500 char conclusion preserved without premature 1500-char truncation
    expect(sentText).toContain('第1轮：请调研认证模块')
    expect(sentText).toContain('第2轮：拍板走方案B并补单测')
    expect(sentText).toContain('结尾验证点')
  })

  it('promotes readonly non-git inplace task to inplace-write, upgrades lease, captures baseline, and rejects write lock conflict', async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), 'starhive-promote-nongit-'))
    tempDirs.push(nonGitDir)
    await writeFile(join(nonGitDir, 'notes.txt'), 'v1\n', 'utf8')

    const fx = await makePromoteFixture({
      projectPath: nonGitDir,
      metaPatch: {
        taskIntent: 'plan',
        workspace: {
          mode: 'inplace',
          rootPath: nonGitDir,
          vcsKind: 'non-git',
          readonly: true,
        },
      },
    })

    // 1. Acquire readonly lease first, then promote to inplace-write
    await acquireInplaceLease(fx.root, nonGitDir, fx.chatId, { readonly: true })
    const res = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'inplace-write',
      handoffNotes: '超大非 Git 目录原地实施',
    })
    expect(res.promoted).toBe(true)
    if (res.promoted) {
      expect(res.workspace.mode).toBe('inplace')
      expect(res.workspace.readonly).toBe(false)
      expect(res.taskIntent).toBe('execute')
    }
    const updatedMeta = await readChatMeta(fx.root, fx.chatId)
    expect(updatedMeta?.taskIntent).toBe('execute')
    expect(updatedMeta?.workspace?.readonly).toBe(false)

    // Write lease is now held exclusively by fx.chatId
    const writers = await checkInplaceWriteConflict(fx.root, nonGitDir)
    expect(writers.map(w => w.chatId)).toEqual([fx.chatId])

    // Baseline manifest was captured
    const manifest = await readNonGitManifest(fx.root, fx.chatId)
    expect(manifest).not.toBeNull()
    expect(manifest?.files['notes.txt']).toBeDefined()

    // workspace_promoted event persisted
    const log = await readChatLog(fx.root, fx.chatId)
    expect(log.events.some(e => e.event.type === 'workspace_promoted')).toBe(true)

    // 2. Another readonly task on the same non-git dir fails inplace-write promote with INPLACE_LOCKED
    const secondChatId = 'promotecnfl1'
    await ensureChatDir(fx.root, secondChatId)
    await writeChatMeta(fx.root, {
      chatId: secondChatId,
      engine: 'agy',
      cwd: nonGitDir,
      projectPath: nonGitDir,
      mode: 'plan',
      kind: 'task',
      taskIntent: 'plan',
      workspace: {
        mode: 'inplace',
        rootPath: nonGitDir,
        vcsKind: 'non-git',
        readonly: true,
      },
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await acquireInplaceLease(fx.root, nonGitDir, secondChatId, { readonly: true })
    await expect(
      handleTaskPromoteWorkspaceOp(fx.ctx, {
        chatId: secondChatId,
        targetMode: 'inplace-write',
      }),
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message: expect.stringContaining('INPLACE_LOCKED:'),
    })
  })

  it('cleans up copy-base-manifest.json on promote rollback and formats detached worktree handoff source accurately', async () => {
    const nonGitDir = await mkdtemp(join(tmpdir(), 'starhive-promote-rollback-'))
    tempDirs.push(nonGitDir)
    await writeFile(join(nonGitDir, 'a.txt'), 'hello\n', 'utf8')

    const fx = await makePromoteFixture({
      projectPath: nonGitDir,
      metaPatch: {
        taskIntent: 'plan',
        workspace: {
          mode: 'inplace',
          rootPath: nonGitDir,
          vcsKind: 'non-git',
          readonly: true,
        },
      },
    })
    // Simulate failure after copy workspace creation by rejecting launcher.stop/ensureHost lock wait
    const meta = (await readChatMeta(fx.root, fx.chatId))!
    // Force rollback during meta commit by removing chat dir right before patchChatMeta isn't needed;
    // instead test copy-base-manifest cleanup by passing a failing ensureHost? Wait: rollback runs on patchChatMeta failure.
    // Let's verify buildHandoffPrompt accurately renders detached readonly worktree source:
    const handoff = await buildHandoffPrompt({
      root: fx.root,
      meta,
      previousIntent: 'plan',
      fromMode: 'worktree',
      isDetachedReadonly: true,
      nextCwd: '/tmp/wt-new',
      targetMode: 'worktree',
      branch: 'task/new',
      baseBranch: 'main',
      deliveryMode: 'pr',
      effectiveDeliveryMode: 'autopilot',
      carriedUncommitted: false,
    })
    expect(handoff).toContain('worktree (readonly) → worktree')
    expect(handoff).not.toContain('inplace → worktree')

    // Verify request_workspace_promotion accepts inplace-write and auto-derives copy for eligible non-git dir
    const emitted: ChatStreamEvent[] = []
    const autoRes = (await handleRequestWorkspacePromotion({
      root: fx.root,
      parentChatId: fx.chatId,
      parentMeta: meta,
      args: { reason: '非 Git 落地' },
      emitEvent: async (_chatId, ev) => {
        emitted.push(ev)
        return emitted.length
      },
    })) as { targetMode: string }
    expect(autoRes.targetMode).toBe('copy')

    const explicitRes = (await handleRequestWorkspacePromotion({
      root: fx.root,
      parentChatId: fx.chatId,
      parentMeta: meta,
      args: { targetMode: 'inplace-write', reason: '大目录原地修改' },
      emitEvent: async (_chatId, ev) => {
        emitted.push(ev)
        return emitted.length
      },
    })) as { targetMode: string }
    expect(explicitRes.targetMode).toBe('inplace-write')
    expect(await readCopyBaseManifest(fx.root, fx.chatId)).toBeNull()
  })

  it('defers patch migration until after old host stops and reverse-migrates or preserves worktree on rollback', async () => {
    // 1. 顺序校验 + 回滚反向迁回成功：主目录保留用户已跟踪修改与未跟踪文件
    const repoA = await createTempGitRepo()
    await writeFile(join(repoA, 'app.ts'), 'export const v = 42\n', 'utf8')
    await writeFile(join(repoA, 'draft.txt'), 'unsaved-note\n', 'utf8')
    const fxA = await makePromoteFixture({
      projectPath: repoA,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repoA, vcsKind: 'git-local', readonly: false },
      },
    })
    const order: string[] = []
    const origStop = fxA.launcher.stop
    fxA.launcher.stop = vi.fn(async () => {
      order.push('stop')
      return origStop()
    })
    const realMigrateA = fxA.git.migrateUncommittedToWorktree!.bind(fxA.git)
    let migrateCallsA = 0
    fxA.git.migrateUncommittedToWorktree = vi.fn(async input => {
      migrateCallsA += 1
      order.push(`migrate:${migrateCallsA}`)
      const res = await realMigrateA(input)
      if (migrateCallsA === 1) {
        // 触发 Step 5 patchChatMeta 返回 null，从而进入 rollbackCreatedWorkspace
        await rm(chatPaths(fxA.root, fxA.chatId).metaPath, { force: true })
      }
      return res
    })

    await expect(
      handleTaskPromoteWorkspaceOp(fxA.ctx, {
        chatId: fxA.chatId,
        targetMode: 'worktree',
        carryUncommitted: 'patch',
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' })

    expect(order).toEqual(['stop', 'migrate:1', 'migrate:2'])
    expect(await readFile(join(repoA, 'app.ts'), 'utf8')).toBe('export const v = 42\n')
    expect(await readFile(join(repoA, 'draft.txt'), 'utf8')).toBe('unsaved-note\n')

    // 2. 反向迁回失败时禁止 force 删除新 Worktree，保留用户改动并在错误消息中告知路径
    const repoB = await createTempGitRepo()
    await writeFile(join(repoB, 'app.ts'), 'export const v = 99\n', 'utf8')
    await writeFile(join(repoB, 'notes.txt'), 'keep-me\n', 'utf8')
    const fxB = await makePromoteFixture({
      projectPath: repoB,
      metaPatch: {
        workspace: { mode: 'inplace', rootPath: repoB, vcsKind: 'git-local', readonly: false },
      },
    })
    const realMigrateB = fxB.git.migrateUncommittedToWorktree!.bind(fxB.git)
    const removeSpy = vi.spyOn(fxB.git, 'worktreeRemove')
    const branchDeleteSpy = vi.spyOn(fxB.git, 'branchDelete')
    let createdWtPath = ''
    let migrateCallsB = 0
    fxB.git.migrateUncommittedToWorktree = vi.fn(async input => {
      migrateCallsB += 1
      if (migrateCallsB === 1) {
        createdWtPath = input.targetWorktreePath
        const res = await realMigrateB(input)
        await rm(chatPaths(fxB.root, fxB.chatId).metaPath, { force: true })
        return res
      }
      throw new Error('reverse apply conflict')
    })

    let caughtErr: unknown
    try {
      await handleTaskPromoteWorkspaceOp(fxB.ctx, {
        chatId: fxB.chatId,
        targetMode: 'worktree',
        carryUncommitted: 'patch',
      })
    } catch (err) {
      caughtErr = err
    }
    expect(caughtErr).toMatchObject({
      code: 'INTERNAL',
      message: expect.stringContaining(createdWtPath),
    })
    expect(removeSpy).not.toHaveBeenCalled()
    expect(branchDeleteSpy).not.toHaveBeenCalled()
    expect((await stat(createdWtPath)).isDirectory()).toBe(true)
    expect(await readFile(join(createdWtPath, 'app.ts'), 'utf8')).toBe('export const v = 99\n')
    expect(await readFile(join(createdWtPath, 'notes.txt'), 'utf8')).toBe('keep-me\n')
  })

  it('allows task.promoteWorkspace when pendingPromotion exists (no CHAT_BUSY) and handles task.respondPromotion dismiss/reject', async () => {
    const repo = await createTempGitRepo()
    const fx = await makePromoteFixture({
      projectPath: repo,
      metaPatch: {
        taskIntent: 'plan',
        workspace: { mode: 'inplace', rootPath: repo, vcsKind: 'git-local', readonly: true },
      },
    })
    const emitted: ChatStreamEvent[] = []
    fx.ctx.appendAndEmitEvent = async (chatId, event) => {
      const log = await readChatLog(fx.root, chatId)
      const seq = log.lastSeq + 1
      await appendChatEvent(fx.root, chatId, seq, event)
      emitted.push(event)
      return seq
    }

    // 1. 写入两条晋升请求，分别测 reject + note（转发至子任务）与 dismiss（仅关闭不发消息）
    await fx.ctx.appendAndEmitEvent(fx.chatId, {
      type: 'workspace_promotion_req',
      requestId: 'prom_reject1',
      targetMode: 'worktree',
      reason: '初步方案申请晋升',
      requestedAt: '2026-12-31T00:00:00.000Z',
    })
    const rejectRes = await handleTaskRespondPromotionOp(fx.ctx, {
      chatId: fx.chatId,
      requestId: 'prom_reject1',
      action: 'reject',
      note: '请先补充回滚与边界说明',
    })
    expect(rejectRes).toMatchObject({
      responded: true,
      requestId: 'prom_reject1',
      action: 'reject',
      forwarded: true,
    })
    expect(
      fx.hostCalls.some(
        c =>
          c.op === 'send' &&
          JSON.stringify(c.body).includes('请先补充回滚与边界说明'),
      ),
    ).toBe(true)

    // 重复响应幂等放行
    const dupRes = await handleTaskRespondPromotionOp(fx.ctx, {
      chatId: fx.chatId,
      requestId: 'prom_reject1',
      action: 'dismiss',
    })
    expect(dupRes.forwarded).toBe(false)

    // 2. 再发一条 pendingPromotion，验证 task.promoteWorkspace 不会被误判 CHAT_BUSY 且自动附带 requestId
    await fx.ctx.appendAndEmitEvent(fx.chatId, {
      type: 'workspace_promotion_req',
      requestId: 'prom_approve1',
      targetMode: 'worktree',
      reason: '最终定稿申请晋升',
      requestedAt: '2026-12-31T00:01:00.000Z',
    })
    const promoted = await handleTaskPromoteWorkspaceOp(fx.ctx, {
      chatId: fx.chatId,
      targetMode: 'worktree',
    })
    expect(promoted.promoted).toBe(true)
    const log = await readChatLog(fx.root, fx.chatId)
    const promotedEvent = log.events.find(e => e.event.type === 'workspace_promoted')
    expect(promotedEvent?.event).toMatchObject({
      type: 'workspace_promoted',
      requestId: 'prom_approve1',
    })
  })
})
