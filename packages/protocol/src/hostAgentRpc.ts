import { z } from 'zod'

import { chatAttachmentSchema, type ChatAttachment } from './chatSchemas/primitives.js'
import { filePathSchema, nonEmptyStringSchema } from './common.js'
import { MAX_CHAT_IMAGES_PER_MESSAGE } from './constants.js'
import {
  cronJobSchema,
  cronJobUpsertInputSchema,
  cronRunRecordSchema,
} from './cron.js'
import { engineNameSchema } from './engines.js'
import {
  hostAgentCompressionStatsSchema,
  hostAgentIdSchema,
  hostAgentModelOptionSchema,
  hostAgentModelSelectionSchema,
  hostAgentScopeSchema,
  hostAgentStateBoardSchema,
  hostAgentStreamEventSchema,
  hostAgentSummarySchema,
  hostAgentTranscriptEntrySchema,
  hostProposalSchema,
  projectHostAgentStateBoardWithoutProjectVcsV1,
  projectHostAgentStateBoardWithoutRemoteV1,
  projectHostAgentStateBoardWithoutV2,
  proposalStatusSchema,
  type HostAgentStateBoard,
} from './hostAgentCore.js'
import {
  MAX_HOST_MEMORY_CHARS,
  hostAgentConfirmationDismissBodySchema,
  hostAgentConfirmationDismissResponseSchema,
  hostAgentProjectMemoriesSchema,
  hostAgentReplyContextSchema,
} from './hostAgentConfirmations.js'
import {
  buildHostAgentQueueEditBodySchema,
  hostAgentDeliverySchema,
  hostAgentQueueItemsSchema,
  hostAgentSendOutcomeSchema,
} from './hostAgentQueue.js'
import {
  taskTriggerCategorySchema,
  taskTriggerRecordSchema,
  taskTriggerRunRecordSchema,
  taskTriggerStatusSchema,
} from './taskTrigger.js'

export {
  hostAgentConfirmationDismissBodySchema,
  hostAgentConfirmationDismissResponseSchema,
}
export type { HostAgentConfirmationDismissResponse } from './hostAgentConfirmations.js'

export const MAX_HOST_AGENT_MODELS = 512

export const hostAgentListBodySchema = z.object({}).strict()
export const hostAgentListResponseSchema = z
  .object({
    agents: z.array(hostAgentSummarySchema).max(256),
    models: z.array(hostAgentModelOptionSchema).max(MAX_HOST_AGENT_MODELS),
  })
  .strict()
export type HostAgentListResponse = z.infer<typeof hostAgentListResponseSchema>

export const hostAgentGetBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
  })
  .strict()

export const hostAgentGetResponseSchema = z
  .object({
    summary: hostAgentSummarySchema,
    board: hostAgentStateBoardSchema,
    memory: z.string().max(MAX_HOST_MEMORY_CHARS),
    /** 单机分层记忆：按项目路径映射该项目专属记忆（向后兼容可选）。 */
    projectMemories: hostAgentProjectMemoriesSchema.optional(),
    models: z.array(hostAgentModelOptionSchema).max(MAX_HOST_AGENT_MODELS),
  })
  .strict()
export type HostAgentGetResponse = z.infer<typeof hostAgentGetResponseSchema>

export const hostAgentConfigureBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    modelSelection: hostAgentModelSelectionSchema.optional(),
    memory: z.string().max(MAX_HOST_MEMORY_CHARS).optional(),
    /** 可选：指定要写入的记忆目标（省略默认写入设备全局 memory.md；传 project scope 则写入该项目记忆）。 */
    memoryTarget: hostAgentScopeSchema.optional(),
  })
  .strict()
export const hostAgentConfigureResponseSchema = z
  .object({
    summary: hostAgentSummarySchema,
  })
  .strict()
export type HostAgentConfigureResponse = z.infer<typeof hostAgentConfigureResponseSchema>

export const hostAgentSubscribeBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    fromSeq: z.number().int().nonnegative().optional(),
  })
  .strict()
export const hostAgentSubscribeResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    summary: hostAgentSummarySchema,
    board: hostAgentStateBoardSchema,
    entries: z.array(hostAgentTranscriptEntrySchema).max(500),
    hasMore: z.boolean().optional(),
    /** hostAgent.queue.v1：当前队列快照；字段存在即代表设备支持运行中插话 / 排队。 */
    queue: hostAgentQueueItemsSchema.optional(),
  })
  .strict()
export type HostAgentSubscribeResponse = z.infer<typeof hostAgentSubscribeResponseSchema>

export const hostAgentUnsubscribeBodySchema = z
  .object({
    hostId: hostAgentIdSchema,
  })
  .strict()

export const hostAgentHistoryBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    beforeSeq: z.number().int().positive().optional(),
    /** 可选：按目标消息 seq 定位并加载其上下文窗口，便于跨分页跳转定位原汇报消息。 */
    aroundSeq: z.number().int().positive().optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()
export const hostAgentHistoryResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    entries: z.array(hostAgentTranscriptEntrySchema).max(200),
    hasMore: z.boolean(),
  })
  .strict()
export type HostAgentHistoryResponse = z.infer<typeof hostAgentHistoryResponseSchema>

export const hostAgentSendBodyObjectSchema = z
  .object({
    scope: hostAgentScopeSchema,
    text: z.string().max(32_000),
    attachments: z.array(chatAttachmentSchema).max(MAX_CHAT_IMAGES_PER_MESSAGE).optional(),
    /** 可选：引用/回复指定历史消息并显式关联目标 Task。 */
    replyTo: hostAgentReplyContextSchema.optional(),
    /** hostAgent.queue.v1：运行中发送策略；缺省保持旧语义（立即落 transcript 并串行排在当前轮之后）。 */
    delivery: hostAgentDeliverySchema.optional(),
    /** hostAgent.queue.v1：客户端幂等键，同时作为队列项 ID。 */
    clientMessageId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export function validateHostAgentSendBody(
  body: { text: string; attachments?: readonly ChatAttachment[] | undefined },
  ctx: z.RefinementCtx,
): void {
  const images = body.attachments?.filter(a => a.kind === 'image').length ?? 0
  if (body.text.trim().length === 0 && images === 0) {
    ctx.addIssue({ code: 'custom', path: ['text'], message: 'text must not be empty without images' })
  }
  if (images > MAX_CHAT_IMAGES_PER_MESSAGE) {
    ctx.addIssue({
      code: 'custom',
      path: ['attachments'],
      message: `at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message`,
    })
  }
}

export const hostAgentSendBodySchema = hostAgentSendBodyObjectSchema.superRefine(
  validateHostAgentSendBody,
)
export const hostAgentSendResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    /** 已落入 transcript 的用户条目 seq；排队 / 待注入的插话尚未落盘时缺省。 */
    acceptedSeq: z.number().int().positive().optional(),
    /** hostAgent.queue.v1：仅带 delivery 的请求返回。 */
    clientMessageId: nonEmptyStringSchema.max(128).optional(),
    outcome: hostAgentSendOutcomeSchema.optional(),
  })
  .strict()
export type HostAgentSendResponse = z.infer<typeof hostAgentSendResponseSchema>

/** hostAgent.queue.v1：编辑排队项（取消 / 转插话 / 改写）。 */
export const hostAgentQueueEditBodySchema = buildHostAgentQueueEditBodySchema(hostAgentScopeSchema)
export const hostAgentQueueEditResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    items: hostAgentQueueItemsSchema,
  })
  .strict()
export type HostAgentQueueEditResponse = z.infer<typeof hostAgentQueueEditResponseSchema>

export const hostAgentAbortBodySchema = z.object({ scope: hostAgentScopeSchema }).strict()

/** hostAgent.retry.v1：手动重试最近一次失败的轮次（按原 origin 重放，后台事件轮保持事件权限）。 */
export const hostAgentRetryBodySchema = z.object({ scope: hostAgentScopeSchema }).strict()
export const hostAgentRetryResponseSchema = z
  .object({
    hostId: hostAgentIdSchema,
    retriedSeq: z.number().int().positive(),
  })
  .strict()
export type HostAgentRetryResponse = z.infer<typeof hostAgentRetryResponseSchema>

export const hostAgentCompressBodySchema = z.object({ scope: hostAgentScopeSchema }).strict()
export const hostAgentCompressResponseSchema = z
  .object({ hostId: hostAgentIdSchema, compression: hostAgentCompressionStatsSchema })
  .strict()
export type HostAgentCompressResponse = z.infer<typeof hostAgentCompressResponseSchema>

export const hostAgentProposalsListBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    status: proposalStatusSchema.optional(),
    projectPath: filePathSchema.optional(),
  })
  .strict()
export const hostAgentProposalsListResponseSchema = z
  .object({
    proposals: z.array(hostProposalSchema).max(200),
  })
  .strict()
export type HostAgentProposalsListResponse = z.infer<typeof hostAgentProposalsListResponseSchema>

export const stagingDraftEditSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    body: z.string().max(8000).optional(),
    labels: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
  })
  .strict()
export type StagingDraftEdit = z.infer<typeof stagingDraftEditSchema>

export const hostAgentProposalApproveBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    proposalId: nonEmptyStringSchema.max(64),
    userNote: z.string().max(4000).optional(),
    engine: engineNameSchema.optional(),
    model: nonEmptyStringSchema.max(200).optional(),
    allowSharedInplace: z.boolean().optional(),
    approvedDraftIds: z.array(nonEmptyStringSchema.max(64)).max(20).optional(),
    editedDrafts: z.array(stagingDraftEditSchema).max(20).optional(),
  })
  .strict()
export const hostAgentProposalApproveResponseSchema = z
  .object({
    proposal: hostProposalSchema,
    taskChatId: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()
export type HostAgentProposalApproveResponse = z.infer<typeof hostAgentProposalApproveResponseSchema>

export const hostAgentProposalRejectBodySchema = z
  .object({
    scope: hostAgentScopeSchema,
    proposalId: nonEmptyStringSchema.max(64),
    reason: z.string().max(2000).optional(),
    dismissPermanently: z.boolean().default(true),
  })
  .strict()
export const hostAgentProposalRejectResponseSchema = z
  .object({
    proposal: hostProposalSchema,
  })
  .strict()
export type HostAgentProposalRejectResponse = z.infer<typeof hostAgentProposalRejectResponseSchema>

export const hostAgentCronListBodySchema = z
  .object({
    scope: hostAgentScopeSchema.optional(),
    projectPath: filePathSchema.optional(),
  })
  .strict()
export const hostAgentCronListResponseSchema = z
  .object({
    jobs: z.array(cronJobSchema).max(200),
    recentRuns: z.array(cronRunRecordSchema).max(200),
  })
  .strict()
export type HostAgentCronListResponse = z.infer<typeof hostAgentCronListResponseSchema>

export const hostAgentCronUpsertBodySchema = z
  .object({
    job: cronJobUpsertInputSchema,
  })
  .strict()
export const hostAgentCronUpsertResponseSchema = z
  .object({
    job: cronJobSchema,
  })
  .strict()
export type HostAgentCronUpsertResponse = z.infer<typeof hostAgentCronUpsertResponseSchema>

export const hostAgentCronToggleBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
    enabled: z.boolean(),
  })
  .strict()
export const hostAgentCronToggleResponseSchema = z
  .object({
    job: cronJobSchema,
  })
  .strict()
export type HostAgentCronToggleResponse = z.infer<typeof hostAgentCronToggleResponseSchema>

export const hostAgentCronDeleteBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
  })
  .strict()

export const hostAgentCronRunNowBodySchema = z
  .object({
    jobId: nonEmptyStringSchema.max(64),
  })
  .strict()
export const hostAgentCronRunNowResponseSchema = z
  .object({
    run: cronRunRecordSchema,
  })
  .strict()
export type HostAgentCronRunNowResponse = z.infer<typeof hostAgentCronRunNowResponseSchema>

export const hostAgentTriggersListBodySchema = z
  .object({
    scope: hostAgentScopeSchema.optional(),
    status: z.union([taskTriggerStatusSchema, z.enum(['active', 'all'])]).optional(),
    chatId: nonEmptyStringSchema.max(128).optional(),
    ownerChatId: nonEmptyStringSchema.max(128).optional(),
    category: taskTriggerCategorySchema.optional(),
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()
export const hostAgentTriggersListResponseSchema = z
  .object({
    triggers: z.array(taskTriggerRecordSchema).max(200),
    recentRuns: z.array(taskTriggerRunRecordSchema).max(200),
  })
  .strict()
export type HostAgentTriggersListResponse = z.infer<typeof hostAgentTriggersListResponseSchema>

export const hostAgentTriggersCancelBodySchema = z
  .object({
    scope: hostAgentScopeSchema.optional(),
    triggerId: nonEmptyStringSchema.max(128).optional(),
    chatId: nonEmptyStringSchema.max(128).optional(),
    ownerChatId: nonEmptyStringSchema.max(128).optional(),
    category: taskTriggerCategorySchema.optional(),
    reason: z.string().max(400).optional(),
  })
  .strict()
export const hostAgentTriggersCancelResponseSchema = z
  .object({
    cancelledIds: z.array(nonEmptyStringSchema.max(128)).max(200),
  })
  .strict()
export type HostAgentTriggersCancelResponse = z.infer<typeof hostAgentTriggersCancelResponseSchema>

export const hostAgentEventBodySchema = z
  .object({
    hostId: hostAgentIdSchema,
    scope: hostAgentScopeSchema,
    event: hostAgentStreamEventSchema,
  })
  .strict()
export type HostAgentEventBody = z.infer<typeof hostAgentEventBodySchema>

export const HOST_AGENT_V1_OPS = [
  'hostAgent.list',
  'hostAgent.get',
  'hostAgent.configure',
  'hostAgent.subscribe',
  'hostAgent.unsubscribe',
  'hostAgent.history',
  'hostAgent.send',
  'hostAgent.abort',
  'hostAgent.retry',
  'hostAgent.compress',
  'hostAgent.confirmations.dismiss',
  'hostAgent.proposals.list',
  'hostAgent.proposals.approve',
  'hostAgent.proposals.reject',
  'hostAgent.cron.list',
  'hostAgent.cron.upsert',
  'hostAgent.cron.toggle',
  'hostAgent.cron.delete',
  'hostAgent.cron.runNow',
  'hostAgent.triggers.list',
  'hostAgent.triggers.cancel',
] as const

export function isHostAgentV1OnlyOp(op: string): boolean {
  return (
    (HOST_AGENT_V1_OPS as readonly string[]).includes(op) ||
    op === 'hostAgent.event' ||
    op === 'hostAgent.queueEdit'
  )
}

/** 对未协商 `hostAgent.v2` 的旧端投影 `hostAgent.event` 载荷（剥离 state_board 中的 v2 字段）。 */
export function projectHostAgentEventWithoutV2(body: HostAgentEventBody): HostAgentEventBody {
  if (body.event.type !== 'state_board') return body
  const projectedBoard = projectHostAgentStateBoardWithoutV2(body.event.board)
  if (projectedBoard === body.event.board) return body
  return {
    ...body,
    event: {
      ...body.event,
      board: projectedBoard,
    },
  }
}

/** 对未协商 `hostAgent.projectVcs.v1` 的旧端投影 `hostAgent.event` 载荷（剥离 state_board 中的项目 VCS/远端字段）。 */
export function projectHostAgentEventWithoutProjectVcsV1(
  body: HostAgentEventBody,
): HostAgentEventBody {
  if (body.event.type !== 'state_board') return body
  const projectedBoard = projectHostAgentStateBoardWithoutProjectVcsV1(body.event.board)
  if (projectedBoard === body.event.board) return body
  return {
    ...body,
    event: {
      ...body.event,
      board: projectedBoard,
    },
  }
}

/** 对未协商 `hostAgent.remote.v1` 的旧端投影 `hostAgent.event` 载荷（剥离 state_board 中的跨设备字段）。 */
export function projectHostAgentEventWithoutRemoteV1(body: HostAgentEventBody): HostAgentEventBody {
  if (body.event.type !== 'state_board') return body
  const projectedBoard = projectHostAgentStateBoardWithoutRemoteV1(body.event.board)
  if (projectedBoard === body.event.board) return body
  return {
    ...body,
    event: {
      ...body.event,
      board: projectedBoard,
    },
  }
}

function isHostAgentBoardResultOp(op: string): boolean {
  return op === 'hostAgent.get' || op === 'hostAgent.subscribe' || op === 'hostAgent.remote.board'
}

/** 对未协商 `hostAgent.v2` 的旧端投影 `hostAgent.get` / `hostAgent.subscribe` / `hostAgent.remote.board` 响应载荷。 */
export function projectHostAgentRpcResultWithoutV2(op: string, result: unknown): unknown {
  if (!isHostAgentBoardResultOp(op) || typeof result !== 'object' || result === null) {
    return result
  }
  const record = result as { board?: HostAgentStateBoard }
  if (record.board === undefined) return result
  const projectedBoard = projectHostAgentStateBoardWithoutV2(record.board)
  if (projectedBoard === record.board) return result
  return { ...record, board: projectedBoard }
}

/** 对未协商 `hostAgent.projectVcs.v1` 的旧端投影 `hostAgent.get` / `hostAgent.subscribe` / `hostAgent.remote.board` 响应载荷。 */
export function projectHostAgentRpcResultWithoutProjectVcsV1(
  op: string,
  result: unknown,
): unknown {
  if (!isHostAgentBoardResultOp(op) || typeof result !== 'object' || result === null) {
    return result
  }
  const record = result as { board?: HostAgentStateBoard }
  if (record.board === undefined) return result
  const projectedBoard = projectHostAgentStateBoardWithoutProjectVcsV1(record.board)
  if (projectedBoard === record.board) return result
  return { ...record, board: projectedBoard }
}

/** 对未协商 `hostAgent.remote.v1` 的旧端投影 `hostAgent.get` / `hostAgent.subscribe` / `hostAgent.remote.board` 响应载荷。 */
export function projectHostAgentRpcResultWithoutRemoteV1(op: string, result: unknown): unknown {
  if (!isHostAgentBoardResultOp(op) || typeof result !== 'object' || result === null) {
    return result
  }
  const record = result as { board?: HostAgentStateBoard }
  if (record.board === undefined) return result
  const projectedBoard = projectHostAgentStateBoardWithoutRemoteV1(record.board)
  if (projectedBoard === record.board) return result
  return { ...record, board: projectedBoard }
}
