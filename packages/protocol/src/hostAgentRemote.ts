import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema } from './common.js'
import { MAX_CHAT_TEXT_CHARS } from './constants.js'
import { engineNameSchema } from './engines.js'
import { taskConfirmationCategorySchema } from './hostAgentConfirmations.js'
import { hostAgentIdSchema, hostAgentStateBoardSchema } from './hostAgentCore.js'
import { taskDeliveryOverrideSchema, taskTriggerOriginSchema } from './scmStatus.js'
import {
  taskCreateWorktreeSchema,
  taskPromoteTargetModeSchema,
  taskPromoteUncommittedStrategySchema,
  taskPromoteWorkspaceBlockedDirtySchema,
} from './task.js'
import {
  chatTaskWorkspaceSchema,
  taskDeliveryModeSchema,
  taskIntentSchema,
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
    textMaxChars: z.number().int().min(1).max(9_000).optional(),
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
    taskIntent: taskIntentSchema.optional(),
    recyclePolicy: taskRecyclePolicySchema.optional(),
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
    carryUncommitted: taskPromoteUncommittedStrategySchema.optional(),
    handoffNotes: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    origin: z.enum(['user', 'event']).optional(),
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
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
    projectPath: filePathSchema.optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteTaskConfirmationResponseSchema = z
  .object({
    ok: z.boolean(),
    chatId: nonEmptyStringSchema.max(64),
    state: z.string().max(64),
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

export const hostAgentRemoteDelegateBodySchema = z
  .object({
    projectPath: filePathSchema.optional(),
    instruction: nonEmptyStringSchema.max(32_000),
    /** 委托防环链（由各跳目标节点核验并基于 mTLS peerDeviceId 追加，限深 <= 1）。 */
    delegationChain: z.array(nonEmptyStringSchema.max(128)).max(8).optional(),
    callerBotId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentRemoteDelegateResponseSchema = z
  .object({
    ok: z.boolean(),
    text: z.string().max(64_000),
    affectedChatIds: z.array(nonEmptyStringSchema.max(64)).max(32).optional(),
  })
  .strict()
export type HostAgentRemoteDelegateResponse = z.infer<typeof hostAgentRemoteDelegateResponseSchema>

export const HOST_AGENT_REMOTE_READ_OPS = [
  'hostAgent.remote.board',
  'hostAgent.remote.taskDetail',
] as const

export const HOST_AGENT_REMOTE_WRITE_OPS = [
  'hostAgent.remote.taskCreate',
  'hostAgent.remote.taskSend',
  'hostAgent.remote.taskPromote',
  'hostAgent.remote.taskStop',
  'hostAgent.remote.taskArchive',
  'hostAgent.remote.taskAnswer',
  'hostAgent.remote.taskConfirmation',
  'hostAgent.remote.taskResumeDelivery',
  'hostAgent.remote.delegate',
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
