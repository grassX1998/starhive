import { z } from 'zod'

import { chunkedDataResponseSchema, filePathSchema, nonEmptyStringSchema } from './common.js'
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

export const GIT_DIFF_REFS = ['HEAD', 'INDEX'] as const

export const gitDiffRefSchema = z.enum(GIT_DIFF_REFS)

/** 分块 diff：HEAD 为工作区对 HEAD，INDEX 为工作区对暂存区。 */
export const gitDiffBaseBodySchema = z
  .object({
    root: filePathSchema,
    path: filePathSchema,
    ref: gitDiffRefSchema,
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
