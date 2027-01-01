import { z } from 'zod'

import {
  chunkedDataResponseSchema,
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { FS_CHUNK_BYTES, MAX_COMMIT_MESSAGE_CHARS, MAX_GIT_PATHS } from './constants.js'

/** git 状态项（index / workingTree 各一）。`unmodified` 对应 porcelain 的空格。 */
export const GIT_STATUSES = [
  'unmodified',
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'ignored',
  'conflicted',
  'typeChanged',
] as const

export const gitStatusSchema = z.enum(GIT_STATUSES)

export type GitStatus = z.infer<typeof gitStatusSchema>

/** 面向 Web 的变更分类（人话映射的枚举，不含 unmodified/ignored）。 */
export const GIT_CHANGE_KINDS = [
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'conflicted',
  'typeChanged',
] as const

export const gitChangeKindSchema = z.enum(GIT_CHANGE_KINDS)

export const gitChangeSchema = z
  .object({
    path: filePathSchema,
    /** 重命名/复制时的原路径。 */
    origPath: filePathSchema.optional(),
    index: gitStatusSchema,
    workingTree: gitStatusSchema,
    kind: gitChangeKindSchema,
  })
  .strict()

export const gitStatusBodySchema = z.object({ root: filePathSchema }).strict()

export const gitStatusResponseSchema = z
  .object({
    /** detached HEAD 时为 null。 */
    branch: z.string().min(1).nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    upstream: nonEmptyStringSchema.optional(),
    changes: z.array(gitChangeSchema),
  })
  .strict()

export const GIT_DIFF_REFS = ['HEAD', 'INDEX', 'MERGE_BASE'] as const

export const gitDiffRefSchema = z.enum(GIT_DIFF_REFS)

/** 分块 diff：HEAD 为工作区对 HEAD，INDEX 为工作区对暂存区，MERGE_BASE 为工作区对分支分叉点。 */
export const gitDiffBaseBodySchema = z
  .object({
    root: filePathSchema,
    path: filePathSchema,
    ref: gitDiffRefSchema,
    /** 仅当 ref === 'MERGE_BASE' 时有效：基准分支/引用名。 */
    baseRef: nonEmptyStringSchema.optional(),
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().max(FS_CHUNK_BYTES).optional(),
  })
  .strict()

export const gitDiffBaseResponseSchema = chunkedDataResponseSchema

export const gitPathsSchema = z.array(filePathSchema).min(1).max(MAX_GIT_PATHS)

export const gitStageBodySchema = z
  .object({
    root: filePathSchema,
    paths: gitPathsSchema,
  })
  .strict()

export const gitUnstageBodySchema = gitStageBodySchema

export const gitDiscardBodySchema = gitStageBodySchema

export const gitCommitBodySchema = z
  .object({
    root: filePathSchema,
    message: z.string().min(1).max(MAX_COMMIT_MESSAGE_CHARS),
  })
  .strict()

export const gitBranchSchema = z
  .object({
    name: nonEmptyStringSchema,
    current: z.boolean(),
    /** 远端分支（如 origin/main）。 */
    remote: z.boolean().optional(),
  })
  .strict()

export const gitBranchesBodySchema = z.object({ root: filePathSchema }).strict()

export const gitBranchesResponseSchema = z
  .object({
    current: z.string().min(1).nullable(),
    branches: z.array(gitBranchSchema),
  })
  .strict()

export const gitCheckoutBodySchema = z
  .object({
    root: filePathSchema,
    branch: nonEmptyStringSchema,
  })
  .strict()

/** 供实现方断言：单次批量 git 操作的路径上限。 */
export const GIT_PATH_LIMIT = MAX_GIT_PATHS

// ---------------------------------------------------------------------------
// tasks.v1 Git Worktree / Branch / Merge Check 扩展
// ---------------------------------------------------------------------------

export const gitWorktreeInfoSchema = z
  .object({
    path: filePathSchema,
    branch: z.string().min(1).nullable(),
    headSha: nonEmptyStringSchema.optional(),
    isMain: z.boolean(),
    locked: z.boolean(),
    prunable: z.boolean(),
  })
  .strict()

export type GitWorktreeInfo = z.infer<typeof gitWorktreeInfoSchema>

export const gitWorktreeListBodySchema = z.object({ root: filePathSchema }).strict()

export const gitWorktreeListResponseSchema = z
  .object({
    worktrees: z.array(gitWorktreeInfoSchema),
  })
  .strict()

export const gitWorktreeCreateBodySchema = z
  .object({
    root: filePathSchema,
    baseRef: nonEmptyStringSchema,
    branch: nonEmptyStringSchema.optional(),
    fetchRemote: z.boolean().optional(),
    /** detached 且 fetchRemote 为 true 时，fetch 失败直接抛错禁止静默降级为陈旧本地 ref。 */
    strictFetch: z.boolean().optional(),
    copyPatterns: z.array(nonEmptyStringSchema).max(128).optional(),
    /** 创建只读 detached HEAD worktree（不建本地分支）。 */
    detached: z.boolean().optional(),
  })
  .strict()

export const gitWorktreeCreateResponseSchema = z
  .object({
    path: filePathSchema,
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
    copiedFiles: z.array(filePathSchema),
    /** 是否为 detached HEAD worktree。 */
    detached: z.boolean().optional(),
    /** 检出的完整 commit SHA。 */
    headSha: nonEmptyStringSchema.optional(),
  })
  .strict()

export const gitWorktreeRemoveBodySchema = z
  .object({
    root: filePathSchema,
    path: filePathSchema,
    force: z.boolean().optional(),
  })
  .strict()

export const gitBranchRenameBodySchema = z
  .object({
    root: filePathSchema,
    oldBranch: nonEmptyStringSchema,
    newBranch: nonEmptyStringSchema,
  })
  .strict()

export const gitBranchRenameResponseSchema = z
  .object({
    branch: nonEmptyStringSchema,
  })
  .strict()

export const gitBranchDeleteBodySchema = z
  .object({
    root: filePathSchema,
    branch: nonEmptyStringSchema,
    force: z.boolean().optional(),
  })
  .strict()

export const GIT_BRANCH_FILE_STATUSES = [
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'typeChanged',
] as const

export const gitBranchFileStatusSchema = z.enum(GIT_BRANCH_FILE_STATUSES)

export type GitBranchFileStatus = z.infer<typeof gitBranchFileStatusSchema>

export const gitDiffBranchCommitSchema = z
  .object({
    sha: nonEmptyStringSchema,
    subject: z.string(),
    at: timestampSchema,
  })
  .strict()

export const gitDiffBranchFileSchema = z
  .object({
    path: filePathSchema,
    origPath: filePathSchema.optional(),
    status: gitBranchFileStatusSchema,
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict()

export const gitDiffBranchBodySchema = z
  .object({
    root: filePathSchema,
    baseRef: nonEmptyStringSchema,
  })
  .strict()

export const gitDiffBranchResponseSchema = z
  .object({
    baseRef: nonEmptyStringSchema,
    aheadCommits: z.array(gitDiffBranchCommitSchema),
    files: z.array(gitDiffBranchFileSchema),
  })
  .strict()

export const gitMergeCheckBodySchema = z
  .object({
    root: filePathSchema,
    branch: nonEmptyStringSchema,
    baseRef: nonEmptyStringSchema,
  })
  .strict()

export const gitMergeCheckResponseSchema = z
  .object({
    isAncestor: z.boolean(),
    /** 是否相对分支创建基点产生过新增提交；缺省表示旧端未上报。 */
    hasCommits: z.boolean().optional(),
    dirtyFiles: z.number().int().nonnegative(),
    unpushedCommits: z.number().int().nonnegative(),
    headSha: nonEmptyStringSchema.nullable(),
  })
  .strict()

export const GIT_TASKS_V1_OPS = [
  'git.worktreeList',
  'git.worktreeCreate',
  'git.worktreeRemove',
  'git.branchRename',
  'git.branchDelete',
  'git.diffBranch',
  'git.mergeCheck',
] as const
