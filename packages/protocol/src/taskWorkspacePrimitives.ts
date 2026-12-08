import { z } from 'zod'

import { filePathSchema, timestampSchema } from './common.js'

/** 项目目录的版本控制画像（tasks.v2）。 */
export const PROJECT_VCS_KINDS = ['git-remote', 'git-local', 'git-empty', 'non-git'] as const

export const projectVcsKindSchema = z.enum(PROJECT_VCS_KINDS)

export type ProjectVcsKind = z.infer<typeof projectVcsKindSchema>

/** Task 实际落盘的工作区载体模式（tasks.v2）。 */
export const TASK_WORKSPACE_MODES = ['worktree', 'inplace', 'copy'] as const

export const taskWorkspaceModeSchema = z.enum(TASK_WORKSPACE_MODES)

export type TaskWorkspaceMode = z.infer<typeof taskWorkspaceModeSchema>

/** `task.create` 入参允许的工作区模式（含 `auto` 按项目画像自动选择）。 */
export const TASK_CREATE_WORKSPACE_MODES = ['auto', 'worktree', 'inplace', 'copy'] as const

export const taskCreateWorkspaceModeSchema = z.enum(TASK_CREATE_WORKSPACE_MODES)

export type TaskCreateWorkspaceMode = z.infer<typeof taskCreateWorkspaceModeSchema>

/** 空 Git 仓库（0 commit / unborn HEAD）创建 Task 时的显式策略。 */
export const TASK_EMPTY_REPO_STRATEGIES = ['init-commit', 'inplace', 'fail'] as const

export const taskEmptyRepoStrategySchema = z.enum(TASK_EMPTY_REPO_STRATEGIES)

export type TaskEmptyRepoStrategy = z.infer<typeof taskEmptyRepoStrategySchema>

/** 纯本地 Git 一键合并回基准分支的合并策略。 */
export const TASK_LOCAL_MERGE_STRATEGIES = ['ff-only', 'merge', 'squash'] as const

export const taskLocalMergeStrategySchema = z.enum(TASK_LOCAL_MERGE_STRATEGIES)

export type TaskLocalMergeStrategy = z.infer<typeof taskLocalMergeStrategySchema>

/**
 * tasks.v2：Task 统一工作区元数据（与 `worktree` 字段并存以保持 tasks.v1 向后兼容）。
 * - `mode === 'worktree'` 时，同时写入传统 `worktree` 字段；
 * - `mode === 'inplace' | 'copy'` 时，`worktree` 保持省略。
 */
export const chatTaskWorkspaceSchema = z
  .object({
    mode: taskWorkspaceModeSchema,
    rootPath: filePathSchema,
    vcsKind: projectVcsKindSchema,
    /** 只读任务标记（只读 Subtask / Cron Scout 等，可与 inplace 写租约并行）。 */
    readonly: z.boolean().optional(),
    /** inplace 模式显式跳过独占写租约时的并发告警标记。 */
    sharedInplace: z.boolean().optional(),
    /** 纯本地 Git 通过 `task.mergeLocal` 合入基准分支的时间戳。 */
    mergedLocallyAt: timestampSchema.optional(),
    /** 纯本地 Git Worktree 任务是否开启受控自动本地合并（由后台 event Turn 执行）。 */
    autoMergeLocal: z.boolean().optional(),
    /** 受控自动本地合并的策略（默认 ff-only）。 */
    autoMergeLocalStrategy: taskLocalMergeStrategySchema.optional(),
    /** copy 隔离模式回写主目录的时间戳。 */
    appliedCopyAt: timestampSchema.optional(),
    /** 归档清理完成时间戳。 */
    cleanedAt: timestampSchema.optional(),
  })
  .strict()

export type ChatTaskWorkspace = z.infer<typeof chatTaskWorkspaceSchema>
