import { z } from 'zod'

import { chatIdSchema } from './chatSchemas/primitives.js'
import { filePathSchema, nonEmptyStringSchema } from './common.js'
import { MAX_CHAT_TEXT_CHARS } from './constants.js'
import { gitRemoteEntrySchema } from './scm.js'
import {
  projectVcsKindSchema,
  taskLocalMergeStrategySchema,
  taskWorkspaceModeSchema,
} from './taskWorkspacePrimitives.js'

export * from './taskWorkspacePrimitives.js'

// ---------------------------------------------------------------------------
// project.inspect：跨类型项目能力与 VCS 形态探测（tasks.v2，永不因非 Git 抛错）
// ---------------------------------------------------------------------------

export const projectInspectBodySchema = z
  .object({
    projectPath: filePathSchema,
  })
  .strict()

export type ProjectInspectBody = z.infer<typeof projectInspectBodySchema>

export const projectActiveInplaceTaskSchema = z
  .object({
    chatId: chatIdSchema,
    title: z.string().max(200).optional(),
    readonly: z.boolean(),
  })
  .strict()

export type ProjectActiveInplaceTask = z.infer<typeof projectActiveInplaceTaskSchema>

export const projectInspectResponseSchema = z
  .object({
    projectPath: filePathSchema,
    exists: z.boolean(),
    vcsKind: projectVcsKindSchema,
    gitInstalled: z.boolean(),
    isGitRepo: z.boolean(),
    repoRoot: filePathSchema.optional(),
    isSubdirOfRepo: z.boolean().optional(),
    hasCommits: z.boolean(),
    hasRemotes: z.boolean(),
    remotes: z.array(gitRemoteEntrySchema).max(64),
    defaultBranch: nonEmptyStringSchema.max(255).optional(),
    scmBound: z.boolean(),
    supportedTaskModes: z.array(taskWorkspaceModeSchema).max(8),
    defaultTaskMode: taskWorkspaceModeSchema,
    activeInplaceTasks: z.array(projectActiveInplaceTaskSchema).max(32),
    /** Phase 3：当前目录是否满足受控 copy 隔离模式的体积/文件数硬阈值。 */
    copyEligible: z.boolean().optional(),
    copyIneligibleReason: z.string().max(400).optional(),
  })
  .strict()

export type ProjectInspectResponse = z.infer<typeof projectInspectResponseSchema>

// ---------------------------------------------------------------------------
// project.gitInit：显式用户确认的一键 git init（可选首提交）
// ---------------------------------------------------------------------------

export const projectGitInitBodySchema = z
  .object({
    projectPath: filePathSchema,
    initialBranch: nonEmptyStringSchema.max(128).optional(),
    createInitialCommit: z.boolean().optional(),
  })
  .strict()

export type ProjectGitInitBody = z.infer<typeof projectGitInitBodySchema>

export const projectGitInitResponseSchema = z
  .object({
    initialized: z.boolean(),
    repoRoot: filePathSchema,
    defaultBranch: nonEmptyStringSchema.max(255),
    initialCommitSha: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()

export type ProjectGitInitResponse = z.infer<typeof projectGitInitResponseSchema>

// ---------------------------------------------------------------------------
// task.mergeLocal：纯本地 Git / 本地 Worktree 一键合并回基准分支
// ---------------------------------------------------------------------------

export const taskMergeLocalBodySchema = z
  .object({
    chatId: chatIdSchema,
    strategy: taskLocalMergeStrategySchema.optional(),
    commitMessage: z.string().min(1).max(2000).optional(),
    autoArchive: z.boolean().optional(),
    /** 是否按受控自动本地合并门禁执行（命中高危路径时禁止自动合入并返回结构化阻断原因）。 */
    autoMerge: z.boolean().optional(),
  })
  .strict()

export type TaskMergeLocalBody = z.infer<typeof taskMergeLocalBodySchema>

export const TASK_LOCAL_MERGE_BLOCK_REASONS = [
  'dirty_worktree',
  'main_worktree_dirty',
  'diverged',
  'conflict',
  'not_worktree',
  'high_risk_paths',
] as const

export const taskLocalMergeBlockReasonSchema = z.enum(TASK_LOCAL_MERGE_BLOCK_REASONS)

export type TaskLocalMergeBlockReason = z.infer<typeof taskLocalMergeBlockReasonSchema>

export const taskMergeLocalResponseSchema = z
  .object({
    merged: z.boolean(),
    alreadyMerged: z.boolean().optional(),
    mergeCommitSha: nonEmptyStringSchema.max(64).optional(),
    previousBaseSha: nonEmptyStringSchema.max(64).optional(),
    archived: z.boolean().optional(),
    reason: taskLocalMergeBlockReasonSchema.optional(),
    conflictFiles: z.array(filePathSchema).max(200).optional(),
    highRiskMatchedPaths: z.array(filePathSchema).max(200).optional(),
    message: z.string().max(2000).optional(),
  })
  .strict()

export type TaskMergeLocalResponse = z.infer<typeof taskMergeLocalResponseSchema>

// ---------------------------------------------------------------------------
// task.nonGitDiff & task.rollback：非 Git（inplace / copy）变更审计与备份回滚
// ---------------------------------------------------------------------------

export const taskNonGitDiffBodySchema = z
  .object({
    chatId: chatIdSchema,
  })
  .strict()

export type TaskNonGitDiffBody = z.infer<typeof taskNonGitDiffBodySchema>

export const taskNonGitChangedFileSchema = z
  .object({
    path: filePathSchema,
    status: z.enum(['added', 'modified', 'deleted']),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    hasBackup: z.boolean(),
    source: z.enum(['chat', 'manifest', 'copy']),
  })
  .strict()

export type TaskNonGitChangedFile = z.infer<typeof taskNonGitChangedFileSchema>

export const taskNonGitDiffResponseSchema = z
  .object({
    mode: z.enum(['inplace', 'copy']),
    files: z.array(taskNonGitChangedFileSchema).max(500),
    patch: z.string().max(MAX_CHAT_TEXT_CHARS),
    totalAdded: z.number().int().nonnegative(),
    totalRemoved: z.number().int().nonnegative(),
    truncated: z.boolean().optional(),
    hasBackup: z.boolean(),
    backupBytes: z.number().int().nonnegative().optional(),
    backupLimitExceeded: z.boolean().optional(),
    manifestSkipped: z.boolean().optional(),
  })
  .strict()

export type TaskNonGitDiffResponse = z.infer<typeof taskNonGitDiffResponseSchema>

export const taskRollbackBodySchema = z
  .object({
    chatId: chatIdSchema,
    paths: z.array(filePathSchema).min(1).max(200).optional(),
  })
  .strict()

export type TaskRollbackBody = z.infer<typeof taskRollbackBodySchema>

export const taskRollbackResponseSchema = z
  .object({
    restored: z.array(filePathSchema).max(500),
    removed: z.array(filePathSchema).max(500),
    skippedConflicts: z.array(filePathSchema).max(500),
  })
  .strict()

export type TaskRollbackResponse = z.infer<typeof taskRollbackResponseSchema>

// ---------------------------------------------------------------------------
// task.applyCopy：Phase 3 受控副本隔离模式回写主目录
// ---------------------------------------------------------------------------

export const taskApplyCopyBodySchema = z
  .object({
    chatId: chatIdSchema,
    overwriteConflicts: z.boolean().optional(),
    paths: z.array(filePathSchema).min(1).max(500).optional(),
    autoArchive: z.boolean().optional(),
    /** 是否按受控自动回写门禁执行（命中高危路径或三方冲突时禁止自动覆盖并返回结构化阻断原因）。 */
    autoApply: z.boolean().optional(),
  })
  .strict()

export type TaskApplyCopyBody = z.infer<typeof taskApplyCopyBodySchema>

export const taskApplyCopyResponseSchema = z
  .object({
    applied: z.boolean(),
    written: z.array(filePathSchema).max(2000),
    deleted: z.array(filePathSchema).max(2000),
    conflicts: z.array(filePathSchema).max(500),
    archived: z.boolean().optional(),
    blockedReason: z.enum(['high_risk_paths', 'conflicts', 'policy_denied']).optional(),
    highRiskMatchedPaths: z.array(filePathSchema).max(200).optional(),
    message: z.string().max(2000).optional(),
  })
  .strict()

export type TaskApplyCopyResponse = z.infer<typeof taskApplyCopyResponseSchema>

// ---------------------------------------------------------------------------
// task.diff：统一工作区变更 Diff 门面（按 WorkspaceDriver 路由 Git / 非 Git）
// ---------------------------------------------------------------------------

export const taskDiffBodySchema = z
  .object({
    chatId: chatIdSchema,
    baseRef: nonEmptyStringSchema.max(255).optional(),
    maxChars: z.number().int().min(1024).max(MAX_CHAT_TEXT_CHARS).optional(),
  })
  .strict()

export type TaskDiffBody = z.infer<typeof taskDiffBodySchema>

export const taskDiffChangedFileSchema = z
  .object({
    path: filePathSchema,
    status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked', 'other']),
    added: z.number().int().nonnegative(),
    removed: z.number().int().nonnegative(),
    hasBackup: z.boolean().optional(),
    source: z.enum(['git', 'chat', 'manifest', 'copy']),
  })
  .strict()

export type TaskDiffChangedFile = z.infer<typeof taskDiffChangedFileSchema>

export const taskDiffResponseSchema = z
  .object({
    mode: taskWorkspaceModeSchema,
    vcsKind: projectVcsKindSchema,
    files: z.array(taskDiffChangedFileSchema).max(500),
    patch: z.string().max(MAX_CHAT_TEXT_CHARS),
    totalAdded: z.number().int().nonnegative(),
    totalRemoved: z.number().int().nonnegative(),
    truncated: z.boolean().optional(),
    baseRef: nonEmptyStringSchema.max(255).optional(),
    aheadCommits: z.array(z.string().max(512)).max(200).optional(),
    hasBackup: z.boolean().optional(),
    backupBytes: z.number().int().nonnegative().optional(),
    backupLimitExceeded: z.boolean().optional(),
    manifestSkipped: z.boolean().optional(),
  })
  .strict()

export type TaskDiffResponse = z.infer<typeof taskDiffResponseSchema>

/** 仅在协商 tasks.v2 后才可收发的 op 集合。 */
export const TASKS_V2_ONLY_OPS = [
  'project.inspect',
  'project.gitInit',
  'task.mergeLocal',
  'task.diff',
  'task.nonGitDiff',
  'task.rollback',
  'task.applyCopy',
] as const

const TASKS_V2_ONLY_OP_SET: ReadonlySet<string> = new Set(TASKS_V2_ONLY_OPS)

export function isTasksV2OnlyOp(op: string): boolean {
  return TASKS_V2_ONLY_OP_SET.has(op)
}
