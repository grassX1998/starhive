import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema } from './common.js'
import { MAX_CHAT_TEXT_CHARS } from './constants.js'
import { GIT_TASKS_V1_OPS } from './git.js'
import {
  chatArchiveReasonSchema,
  chatAttachmentSchema,
  chatClientProtoSchema,
  chatEngineSchema,
  chatIdSchema,
  chatModeSchema,
  validateChatEngineMode,
  type ChatSummary,
} from './chatSchemas/primitives.js'
import { chatMentionSchema } from './chatSchemas/rpcV3.js'

export const TASK_SETUP_STAGE_IDS = ['fetch', 'checkout', 'files', 'setup-script', 'agent'] as const

export const taskSetupStageIdSchema = z.enum(TASK_SETUP_STAGE_IDS)

export type TaskSetupStageId = z.infer<typeof taskSetupStageIdSchema>

export const TASK_SETUP_STAGE_STATUSES = [
  'pending',
  'running',
  'done',
  'skipped',
  'warning',
  'failed',
] as const

export const taskSetupStageStatusSchema = z.enum(TASK_SETUP_STAGE_STATUSES)

export type TaskSetupStageStatus = z.infer<typeof taskSetupStageStatusSchema>

export const TASK_SETUP_PHASES = ['running', 'done', 'failed', 'cancelled'] as const

export const taskSetupPhaseSchema = z.enum(TASK_SETUP_PHASES)

export type TaskSetupPhase = z.infer<typeof taskSetupPhaseSchema>

export const taskSetupStageSchema = z
  .object({
    id: taskSetupStageIdSchema,
    status: taskSetupStageStatusSchema,
    detail: z.string().max(1000).optional(),
    tail: z.array(z.string().max(1000)).max(20).optional(),
  })
  .strict()

export type TaskSetupStage = z.infer<typeof taskSetupStageSchema>

export const taskSetupProgressBodySchema = z
  .object({
    opId: opaqueIdSchema,
    chatId: chatIdSchema.optional(),
    phase: taskSetupPhaseSchema,
    stages: z.array(taskSetupStageSchema).max(10),
    branch: nonEmptyStringSchema.optional(),
    worktreePath: filePathSchema.optional(),
    error: z.string().max(4000).optional(),
  })
  .strict()

export type TaskSetupProgressBody = z.infer<typeof taskSetupProgressBodySchema>

export const taskInitialInputSchema = z
  .object({
    clientMessageId: nonEmptyStringSchema.max(128),
    text: z.string().max(MAX_CHAT_TEXT_CHARS),
    attachments: z.array(chatAttachmentSchema).max(32).optional(),
    mentions: z.array(chatMentionSchema).max(64).optional(),
  })
  .strict()

export type TaskInitialInput = z.infer<typeof taskInitialInputSchema>

/** 纯 ZodObject 形状，供 uiBodies extend({ deviceId }).omit({ clientProto }) 复用。 */
export const taskCreateBodyObjectSchema = z
  .object({
    opId: opaqueIdSchema,
    projectPath: filePathSchema,
    engine: chatEngineSchema,
    mode: chatModeSchema.optional(),
    baseRef: nonEmptyStringSchema,
    branch: nonEmptyStringSchema.optional(),
    fetchRemote: z.boolean().optional(),
    setupCommand: z.string().max(2000).optional(),
    copyPatterns: z.array(nonEmptyStringSchema).max(128).optional(),
    initialInput: taskInitialInputSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export const taskCreateBodySchema = taskCreateBodyObjectSchema.superRefine(validateChatEngineMode)

export type TaskCreateBody = z.infer<typeof taskCreateBodySchema>

export const taskCreateWorktreeSchema = z
  .object({
    path: filePathSchema,
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
  })
  .strict()

export const taskCreateResponseSchema = z
  .object({
    chatId: chatIdSchema,
    worktree: taskCreateWorktreeSchema,
  })
  .strict()

export type TaskCreateResponse = z.infer<typeof taskCreateResponseSchema>

export const taskCancelSetupBodySchema = z
  .object({
    opId: opaqueIdSchema,
  })
  .strict()

export type TaskCancelSetupBody = z.infer<typeof taskCancelSetupBodySchema>

export const taskCancelSetupResponseSchema = z
  .object({
    cancelled: z.boolean(),
  })
  .strict()

export type TaskCancelSetupResponse = z.infer<typeof taskCancelSetupResponseSchema>

export const taskArchiveBodySchema = z
  .object({
    chatId: chatIdSchema,
    force: z.boolean().optional(),
    /** 是否在归档父 Task 时自动级联回收未归档关联 Subtask（缺省 true）。 */
    archiveSubtasks: z.boolean().optional(),
    /** 当关联 Subtask 存在未合并改动或仍在运行时，是否允许强制停止并回收。 */
    forceSubtasks: z.boolean().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type TaskArchiveBody = z.infer<typeof taskArchiveBodySchema>

export const taskMergeGateBlockSchema = z
  .object({
    reason: z.literal('not_merged'),
    branch: nonEmptyStringSchema,
    baseBranch: nonEmptyStringSchema,
    dirtyFiles: z.number().int().nonnegative(),
    unpushedCommits: z.number().int().nonnegative(),
    prState: z.enum(['open', 'merged', 'closed']).optional(),
    prUrl: nonEmptyStringSchema.max(2048).optional(),
    ciState: z.enum(['none', 'pending', 'running', 'passed', 'failed', 'cancelled']).optional(),
  })
  .strict()

export type TaskMergeGateBlock = z.infer<typeof taskMergeGateBlockSchema>

export const taskArchiveCleanupSchema = z
  .object({
    worktreeRemoved: z.boolean(),
    branchDeleted: z.boolean(),
    terminalsKilled: z.number().int().nonnegative(),
    sharedByOthers: z.boolean(),
  })
  .strict()

export type TaskArchiveCleanup = z.infer<typeof taskArchiveCleanupSchema>

export const taskArchiveResponseSchema = z.union([
  z
    .object({
      archived: z.literal(true),
      reason: chatArchiveReasonSchema,
      cleanup: taskArchiveCleanupSchema,
    })
    .strict(),
  z
    .object({
      archived: z.literal(false),
      blocked: taskMergeGateBlockSchema,
    })
    .strict(),
])

export type TaskArchiveResponse = z.infer<typeof taskArchiveResponseSchema>

/** 仅在协商 tasks.v1 后才可收发的 op/evt 集合。 */
export const TASKS_V1_ONLY_OPS = [
  'task.create',
  'task.cancelSetup',
  'task.archive',
  'task.setupProgress',
  ...GIT_TASKS_V1_OPS,
] as const

const TASKS_V1_ONLY_OP_SET: ReadonlySet<string> = new Set(TASKS_V1_ONLY_OPS)

export function isTasksV1OnlyOp(op: string): boolean {
  return TASKS_V1_ONLY_OP_SET.has(op)
}

/** git.diffBase 是否使用了 tasks.v1 新增的 MERGE_BASE / baseRef。 */
export function isTasksV1DiffBaseBody(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false
  const record = body as Record<string, unknown>
  return record.ref === 'MERGE_BASE' || 'baseRef' in record
}

/** 未协商 tasks.v1 的对端（但已协商 chat.v3）剥离 ChatSummary 的 Task/SCM 扩展字段。 */
export function projectChatSummaryWithoutTasks(summary: ChatSummary): ChatSummary {
  if (
    summary.kind === undefined &&
    summary.projectPath === undefined &&
    summary.worktree === undefined &&
    summary.archiveReason === undefined &&
    summary.remoteStatus === undefined &&
    summary.parentTask === undefined &&
    summary.subtasks === undefined
  ) {
    return summary
  }
  const {
    kind: _kind,
    projectPath: _projectPath,
    worktree: _worktree,
    archiveReason: _archiveReason,
    remoteStatus: _remoteStatus,
    parentTask: _parentTask,
    subtasks: _subtasks,
    ...rest
  } = summary
  return rest
}
