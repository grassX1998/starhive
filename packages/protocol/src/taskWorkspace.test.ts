import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  hasTasksV2,
  humanizeInplaceLockedError,
  isTasksV2OnlyOp,
  parseInplaceLockedError,
  projectChatSummaryWithoutTasks,
  projectChatSummaryWithoutTasksV2,
  projectGitInitBodySchema,
  projectInspectResponseSchema,
  taskApplyCopyResponseSchema,
  taskArchiveBodySchema,
  taskArchiveResponseSchema,
  taskCreateBodySchema,
  taskCreateResponseSchema,
  taskMergeLocalResponseSchema,
  taskNonGitDiffResponseSchema,
  taskRollbackResponseSchema,
  type ChatSummary,
} from './index.js'

describe('tasks.v2 protocol schemas & projections', () => {
  it('registers tasks.v2 in BROKER_FEATURES and gates hasTasksV2 on tasks.v1 + chat.v3', () => {
    expect(BROKER_FEATURES).toContain('tasks.v2')
    expect(hasTasksV2(['chat.v3', 'tasks.v1', 'tasks.v2'])).toBe(true)
    expect(hasTasksV2(['tasks.v1', 'tasks.v2'])).toBe(false)
    expect(hasTasksV2(['chat.v3', 'tasks.v2'])).toBe(false)
    expect(isTasksV2OnlyOp('project.inspect')).toBe(true)
    expect(isTasksV2OnlyOp('project.gitInit')).toBe(true)
    expect(isTasksV2OnlyOp('task.mergeLocal')).toBe(true)
    expect(isTasksV2OnlyOp('task.nonGitDiff')).toBe(true)
    expect(isTasksV2OnlyOp('task.rollback')).toBe(true)
    expect(isTasksV2OnlyOp('task.applyCopy')).toBe(true)
    expect(isTasksV2OnlyOp('task.create')).toBe(false)
  })

  it('allows optional baseRef and non-worktree response in task.create', () => {
    const req = taskCreateBodySchema.parse({
      opId: 'op-1',
      projectPath: '/tmp/non-git-dir',
      engine: 'claude',
      workspaceMode: 'inplace',
      allowSharedInplace: true,
    })
    expect(req.baseRef).toBeUndefined()
    expect(req.workspaceMode).toBe('inplace')

    const res = taskCreateResponseSchema.parse({
      chatId: 'abc123def456',
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/non-git-dir',
        vcsKind: 'non-git',
        sharedInplace: true,
      },
    })
    expect(res.worktree).toBeUndefined()
    expect(res.workspace?.mode).toBe('inplace')
  })

  it('parses discriminated archive blocked states and completed archiveReason', () => {
    expect(
      taskArchiveBodySchema.parse({
        chatId: 'abc123def456',
        keepBranch: true,
        rollbackChanges: true,
      }).keepBranch,
    ).toBe(true)

    const blockedLocal = taskArchiveResponseSchema.parse({
      archived: false,
      blocked: {
        reason: 'not_merged',
        branch: 'task/a',
        baseBranch: 'main',
        dirtyFiles: 0,
        unpushedCommits: 2,
        hasRemote: false,
        aheadOfBase: 2,
      },
    })
    expect(blockedLocal.archived).toBe(false)

    const blockedCopy = taskArchiveResponseSchema.parse({
      archived: false,
      blocked: { reason: 'unapplied_copy', changedFiles: 3 },
    })
    expect(blockedCopy.archived).toBe(false)

    const archivedCompleted = taskArchiveResponseSchema.parse({
      archived: true,
      reason: 'completed',
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: false,
        leaseReleased: true,
      },
    })
    expect(archivedCompleted.archived).toBe(true)
  })

  it('validates project.inspect, gitInit, mergeLocal, nonGitDiff, rollback and applyCopy', () => {
    expect(
      projectInspectResponseSchema.parse({
        projectPath: '/tmp/app',
        exists: true,
        vcsKind: 'non-git',
        gitInstalled: true,
        isGitRepo: false,
        hasCommits: false,
        hasRemotes: false,
        remotes: [],
        scmBound: false,
        supportedTaskModes: ['inplace', 'copy'],
        defaultTaskMode: 'inplace',
        activeInplaceTasks: [],
        copyEligible: true,
      }).vcsKind,
    ).toBe('non-git')

    expect(
      projectGitInitBodySchema.parse({ projectPath: '/tmp/app', createInitialCommit: true })
        .createInitialCommit,
    ).toBe(true)

    expect(
      taskMergeLocalResponseSchema.parse({
        merged: false,
        reason: 'conflict',
        conflictFiles: ['src/a.ts'],
      }).reason,
    ).toBe('conflict')

    expect(
      taskNonGitDiffResponseSchema.parse({
        mode: 'inplace',
        files: [
          { path: 'a.txt', status: 'modified', added: 1, removed: 1, hasBackup: true, source: 'manifest' },
        ],
        patch: '--- a/a.txt\n+++ b/a.txt\n@@ -1,1 +1,1 @@\n-old\n+new',
        totalAdded: 1,
        totalRemoved: 1,
        hasBackup: true,
        backupBytes: 16,
      }).files.length,
    ).toBe(1)

    expect(
      taskRollbackResponseSchema.parse({ restored: ['a.txt'], removed: ['b.txt'], skippedConflicts: [] })
        .restored,
    ).toEqual(['a.txt'])

    expect(
      taskApplyCopyResponseSchema.parse({
        applied: true,
        written: ['a.txt'],
        deleted: [],
        conflicts: [],
        archived: true,
      }).applied,
    ).toBe(true)
  })

  it('projects ChatSummary backward-compatibly for tasks.v1 and non-tasks peers', () => {
    const summary: ChatSummary = {
      chatId: 'abc123def456',
      engine: 'claude',
      cwd: '/tmp/app',
      mode: 'bypassPermissions',
      turnState: 'idle',
      pendingApprovals: 0,
      kind: 'task',
      projectPath: '/tmp/app',
      workspace: {
        mode: 'inplace',
        rootPath: '/tmp/app',
        vcsKind: 'non-git',
      },
      archiveReason: 'completed',
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
      lastSeq: 1,
    }
    const v1 = projectChatSummaryWithoutTasksV2(summary)
    expect(v1.workspace).toBeUndefined()
    expect(v1.archiveReason).toBe('merged')

    const legacy = projectChatSummaryWithoutTasks(summary)
    expect(legacy.workspace).toBeUndefined()
    expect(legacy.kind).toBeUndefined()
    expect(legacy.archiveReason).toBeUndefined()
  })

  it.each([
    [
      'INPLACE_LOCKED:23igs0b8sago:Starhive 周五影视动漫推荐任务',
      { holderChatId: '23igs0b8sago', holderTitle: 'Starhive 周五影视动漫推荐任务' },
    ],
    [
      '操作失败：INPLACE_LOCKED:chat-1:Cron: 每日巡检: 报告',
      { holderChatId: 'chat-1', holderTitle: 'Cron: 每日巡检: 报告' },
    ],
    ['INPLACE_LOCKED:chat-2:', { holderChatId: 'chat-2', holderTitle: 'chat-2' }],
    ['INPLACE_LOCKED:chat-3', { holderChatId: 'chat-3', holderTitle: 'chat-3' }],
    ['INPLACE_LOCKED:', null],
    ['普通错误信息', null],
  ])('parses INPLACE_LOCKED payload (%s)', (raw, expected) => {
    expect(parseInplaceLockedError(raw)).toEqual(expected)
  })

  it('humanizes INPLACE_LOCKED into actionable Chinese copy and leaves other errors untouched', () => {
    const raw = 'INPLACE_LOCKED:23igs0b8sago:Starhive 周五影视动漫推荐任务'
    expect(humanizeInplaceLockedError(raw)).toContain('非 Git 原地工作区写锁被任务「Starhive 周五影视动漫推荐任务」占用')
    expect(humanizeInplaceLockedError(raw)).toContain('归档该任务')
    expect(humanizeInplaceLockedError(raw)).toContain('初始化 Git')
    expect(humanizeInplaceLockedError(raw, { concise: true })).toContain('非 Git 原地工作区被任务「Starhive 周五影视动漫推荐任务」占用')
    expect(humanizeInplaceLockedError('网络连接失败')).toBe('网络连接失败')
  })
})
