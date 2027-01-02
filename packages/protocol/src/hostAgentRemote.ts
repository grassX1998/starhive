import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema, sourceTrustSchema } from './common.js'
import { chatAttachmentSchema } from './chatSchemas/attachments.js'
import { MAX_CHAT_ATTACHMENTS_PER_MESSAGE, MAX_CHAT_TEXT_CHARS } from './constants.js'
import { engineNameSchema } from './engines.js'
import {
  hostAgentConfirmationRecommendedActionSchema,
  taskConfirmationCategorySchema,
} from './hostAgentConfirmations.js'
import { hostAgentIdSchema, hostAgentStateBoardSchema } from './hostAgentCore.js'
import { taskDeliveryOverrideSchema, taskTriggerOriginSchema } from './scmStatus.js'
import {
  taskCreateWorktreeSchema,
  taskPromoteTargetModeSchema,
  taskPromoteUncommittedStrategySchema,
  taskPromoteWorkspaceBlockedDirtySchema,
  taskReopenRecyclePolicySchema,
} from './task.js'
import {
  taskApplyCopyResponseSchema,
  taskDiffResponseSchema,
  taskLocalMergeBlockReasonSchema,
  taskRollbackResponseSchema,
} from './taskWorkspace.js'
import {
  chatTaskWorkspaceSchema,
  taskBlueprintRefSchema,
  taskDeliveryModeSchema,
  taskIntentSchema,
  taskLocalMergeStrategySchema,
  taskRecyclePolicySchema,
} from './taskWorkspacePrimitives.js'

/**
 * Host Agent 跨设备 Broker-to-Broker 控制面 RPC 协议定义（hostAgent.remote.v1）。
 *
 * 所有 `hostAgent.remote.*` 均通过 Zero-Hub mTLS `:8445 /ws/peer` 1 跳直连调用：
 * - 只读操作（board / taskDetail）：允许 root / trusted / untrusted 成员调用；
 * - 写操作（taskCreate / taskSend / taskStop / taskArchive / taskAnswer / taskConfirmation / delegate）：
 *   入站 PeerServer 基于 mTLS SPIFFE peerDeviceId + NS1 有效角色强校验，仅 root / trusted 放行。
 */

export const hostAgentRemoteBoardBodySchema = z
  .object({
    projectPath: filePathSchema.optional(),
    chatIds: z.array(nonEmptyStringSchema.max(64)).max(200).optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteBoardResponseSchema = z
  .object({
    deviceId: nonEmptyStringSchema.max(128),
    hostname: nonEmptyStringSchema.max(200),
    board: hostAgentStateBoardSchema,
    managedProjects: z.array(filePathSchema).max(200),
  })
  .strict()
export type HostAgentRemoteBoardResponse = z.infer<typeof hostAgentRemoteBoardResponseSchema>

export const hostAgentRemoteTaskDetailBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    textOffset: z.number().int().min(0).max(10_000_000).optional(),
    textMaxChars: z.number().int().min(1).max(8_000).optional(),
  })
  .strict()

export const hostAgentRemoteTaskDetailResponseSchema = z
  .object({
    detail: z.record(z.string(), z.unknown()),
  })
  .strict()
export type HostAgentRemoteTaskDetailResponse = z.infer<
  typeof hostAgentRemoteTaskDetailResponseSchema
>

export const hostAgentRemoteTaskCreateBodySchema = z
  .object({
    projectPath: filePathSchema,
    title: nonEmptyStringSchema.max(200),
    prompt: nonEmptyStringSchema.max(32_000),
    engine: engineNameSchema.optional(),
    model: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    workspaceMode: z.enum(['auto', 'worktree', 'inplace', 'copy', 'none']).optional(),
    allowSharedInplace: z.boolean().optional(),
    idempotencyKey: nonEmptyStringSchema.max(128).optional(),
    callerHostId: hostAgentIdSchema.optional(),
    callerHostname: nonEmptyStringSchema.max(200).optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    callerBotName: nonEmptyStringSchema.max(200).optional(),
    flowRunId: nonEmptyStringSchema.max(128).optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    triggerOrigin: taskTriggerOriginSchema.optional(),
    sourceTrust: sourceTrustSchema.optional(),
    taintSources: z.array(nonEmptyStringSchema.max(256)).max(50).optional(),
    taskIntent: taskIntentSchema.optional(),
    recyclePolicy: taskRecyclePolicySchema.optional(),
    blueprintRef: taskBlueprintRefSchema.optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskCreateResponseSchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    branch: z.string().max(200).optional(),
    projectPath: filePathSchema,
    workspaceMode: z.string().max(32).optional(),
  })
  .strict()
export type HostAgentRemoteTaskCreateResponse = z.infer<
  typeof hostAgentRemoteTaskCreateResponseSchema
>

export const hostAgentRemoteTaskSendBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    text: nonEmptyStringSchema.max(32_000),
    delivery: z.enum(['queue', 'steer', 'interrupt']).optional(),
    taskIntent: taskIntentSchema.optional(),
    notifyOn: z.enum(['terminal', 'every_turn', 'silent']).optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskPromoteBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    targetMode: taskPromoteTargetModeSchema.optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    fetchRemote: z.boolean().optional(),
    deliveryOverride: taskDeliveryOverrideSchema.optional(),
    notifyOn: z.enum(['terminal', 'every_turn', 'silent']).optional(),
    carryUncommitted: taskPromoteUncommittedStrategySchema.optional(),
    handoffNotes: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskPromoteResponseSchema = z.discriminatedUnion('promoted', [
  z
    .object({
      ok: z.literal(true),
      promoted: z.literal(true),
      chatId: nonEmptyStringSchema.max(64),
      worktree: taskCreateWorktreeSchema.optional(),
      workspace: chatTaskWorkspaceSchema,
      taskIntent: taskIntentSchema,
      deliveryMode: taskDeliveryModeSchema,
      effectiveDeliveryMode: z.enum(['autopilot', 'prompt', 'manual', 'none']),
      carriedUncommitted: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      ok: z.literal(true),
      promoted: z.literal(false),
      chatId: nonEmptyStringSchema.max(64),
      blocked: taskPromoteWorkspaceBlockedDirtySchema,
    })
    .strict(),
])
export type HostAgentRemoteTaskPromoteResponse = z.infer<
  typeof hostAgentRemoteTaskPromoteResponseSchema
>

export const hostAgentRemoteTaskOkResponseSchema = z
  .object({
    ok: z.boolean(),
    reason: z.string().max(1000).optional(),
  })
  .strict()
export type HostAgentRemoteTaskOkResponse = z.infer<typeof hostAgentRemoteTaskOkResponseSchema>

export const hostAgentRemoteTaskStopBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskArchiveBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    force: z.boolean().default(false),
    origin: z.enum(['user', 'event']).default('user'),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskAnswerBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    kind: z.enum(['question', 'approval']),
    requestId: nonEmptyStringSchema.max(128),
    decision: z.enum(['once', 'session', 'reject']).optional(),
    answers: z
      .record(
        z.string().min(1),
        z.union([z.string(), z.array(z.string().min(1)).min(1)]),
      )
      .optional(),
    note: z.string().max(2000).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskConfirmationBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    state: z.enum(['awaiting_confirmation', 'resolved']),
    category: taskConfirmationCategorySchema.optional(),
    summary: z.string().max(400).optional(),
    recommendedAction: hostAgentConfirmationRecommendedActionSchema.optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskConfirmationResponseSchema = z
  .object({
    ok: z.boolean(),
    chatId: nonEmptyStringSchema.max(64),
    state: z.string().max(64),
    tainted: z.boolean().optional(),
  })
  .strict()
export type HostAgentRemoteTaskConfirmationResponse = z.infer<
  typeof hostAgentRemoteTaskConfirmationResponseSchema
>

export const hostAgentRemoteTaskResumeDeliveryBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    reason: z.string().max(500).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskResumeDeliveryResponseSchema = z
  .object({
    ok: z.boolean(),
    resumed: z.boolean(),
    chatId: nonEmptyStringSchema.max(64),
    code: z
      .enum(['not_found', 'not_task', 'unavailable', 'no_delivery', 'not_paused'])
      .optional(),
    previousPhase: z.string().max(32).optional(),
    phase: z.string().max(32).optional(),
    message: z.string().max(1000).optional(),
  })
  .strict()
export type HostAgentRemoteTaskResumeDeliveryResponse = z.infer<
  typeof hostAgentRemoteTaskResumeDeliveryResponseSchema
>

export const hostAgentRemoteDeviceTaskCreateBodySchema = z
  .object({
    title: nonEmptyStringSchema.max(200),
    prompt: nonEmptyStringSchema.max(32_000),
    engine: engineNameSchema.optional(),
    model: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    workspaceMode: z.enum(['auto', 'worktree', 'inplace', 'copy', 'none']).optional(),
    allowSharedInplace: z.boolean().optional(),
    taskIntent: taskIntentSchema.optional(),
    idempotencyKey: nonEmptyStringSchema.max(128).optional(),
    callerHostId: hostAgentIdSchema.optional(),
    callerHostname: nonEmptyStringSchema.max(200).optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    callerBotName: nonEmptyStringSchema.max(200).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteProjectRegisterBodySchema = z
  .object({
    projectPath: filePathSchema,
    name: nonEmptyStringSchema.max(120).optional(),
    createDir: z.boolean().optional(),
    initGit: z.boolean().optional(),
    scaffold: z.boolean().optional(),
    description: z.string().max(1000).optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteProjectRegisterResponseSchema = z
  .object({
    ok: z.literal(true),
    project: z
      .object({
        path: filePathSchema,
        name: nonEmptyStringSchema.max(200),
        addedAt: nonEmptyStringSchema.max(64),
        alreadyRegistered: z.boolean(),
        createdDir: z.boolean(),
        createdFiles: z.array(filePathSchema).max(64),
        isGitRepo: z.boolean(),
        gitInitialized: z.boolean(),
        createdInitialCommit: z.boolean(),
        branch: nonEmptyStringSchema.max(200).optional(),
      })
      .strict(),
  })
  .strict()
export type HostAgentRemoteProjectRegisterResponse = z.infer<
  typeof hostAgentRemoteProjectRegisterResponseSchema
>

export const hostAgentRemoteTaskMergeLocalBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    strategy: taskLocalMergeStrategySchema.optional(),
    autoArchive: z.boolean().optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskMergeLocalResponseSchema = z
  .object({
    merged: z.boolean(),
    alreadyMerged: z.boolean().optional(),
    mergeCommitSha: nonEmptyStringSchema.max(64).optional(),
    previousBaseSha: nonEmptyStringSchema.max(64).optional(),
    archived: z.boolean().optional(),
    reason: z.union([taskLocalMergeBlockReasonSchema, z.literal('policy_denied')]).optional(),
    conflictFiles: z.array(filePathSchema).max(200).optional(),
    highRiskMatchedPaths: z.array(filePathSchema).max(200).optional(),
    message: z.string().max(2000).optional(),
  })
  .strict()
export type HostAgentRemoteTaskMergeLocalResponse = z.infer<
  typeof hostAgentRemoteTaskMergeLocalResponseSchema
>

export const hostAgentRemoteTaskApplyCopyBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    overwriteConflicts: z.boolean().optional(),
    paths: z.array(filePathSchema).min(1).max(500).optional(),
    autoArchive: z.boolean().optional(),
    autoApply: z.boolean().optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskApplyCopyResponseSchema = taskApplyCopyResponseSchema
export type HostAgentRemoteTaskApplyCopyResponse = z.infer<
  typeof hostAgentRemoteTaskApplyCopyResponseSchema
>

export const hostAgentRemoteTaskDiffBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    baseRef: nonEmptyStringSchema.max(255).optional(),
    maxChars: z.number().int().min(1024).max(MAX_CHAT_TEXT_CHARS).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskDiffResponseSchema = taskDiffResponseSchema
export type HostAgentRemoteTaskDiffResponse = z.infer<typeof hostAgentRemoteTaskDiffResponseSchema>

export const hostAgentRemoteTaskRollbackBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    paths: z.array(filePathSchema).min(1).max(200).optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_ATTACHMENTS_PER_MESSAGE).optional(),
  })
  .strict()

export const hostAgentRemoteTaskRollbackResponseSchema = z.union([
  taskRollbackResponseSchema,
  z
    .object({
      ok: z.literal(false),
      reason: z.literal('policy_denied'),
      message: z.string().max(2000),
    })
    .strict(),
])
export type HostAgentRemoteTaskRollbackResponse = z.infer<
  typeof hostAgentRemoteTaskRollbackResponseSchema
>

export const hostAgentRemoteTaskReopenBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    recyclePolicy: taskReopenRecyclePolicySchema.optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskReopenResponseSchema = z
  .object({
    ok: z.boolean(),
    chatId: nonEmptyStringSchema.max(64).optional(),
    recyclePolicy: taskRecyclePolicySchema.optional(),
    alreadyActive: z.boolean().optional(),
    reason: z.string().max(1000).optional(),
  })
  .strict()
export type HostAgentRemoteTaskReopenResponse = z.infer<
  typeof hostAgentRemoteTaskReopenResponseSchema
>

export const HOST_AGENT_REMOTE_READ_OPS = [
  'hostAgent.remote.board',
  'hostAgent.remote.taskDetail',
  'hostAgent.remote.taskDiff',
] as const

export const HOST_AGENT_REMOTE_WRITE_OPS = [
  'hostAgent.remote.taskCreate',
  'hostAgent.remote.deviceTaskCreate',
  'hostAgent.remote.projectRegister',
  'hostAgent.remote.taskSend',
  'hostAgent.remote.taskPromote',
  'hostAgent.remote.taskStop',
  'hostAgent.remote.taskArchive',
  'hostAgent.remote.taskAnswer',
  'hostAgent.remote.taskConfirmation',
  'hostAgent.remote.taskResumeDelivery',
  'hostAgent.remote.taskMergeLocal',
  'hostAgent.remote.taskApplyCopy',
  'hostAgent.remote.taskRollback',
  'hostAgent.remote.taskReopen',
] as const

export const HOST_AGENT_REMOTE_V1_OPS = [
  ...HOST_AGENT_REMOTE_READ_OPS,
  ...HOST_AGENT_REMOTE_WRITE_OPS,
] as const

export type HostAgentRemoteOp = (typeof HOST_AGENT_REMOTE_V1_OPS)[number]

export function isHostAgentRemoteOp(op: string): op is HostAgentRemoteOp {
  return (HOST_AGENT_REMOTE_V1_OPS as readonly string[]).includes(op)
}

export function isHostAgentRemoteWriteOp(op: string): boolean {
  return (HOST_AGENT_REMOTE_WRITE_OPS as readonly string[]).includes(op)
}
