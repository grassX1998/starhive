import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  sha256HexSchema,
} from '../common.js'
import { MAX_CHAT_TEXT_CHARS, MAX_PENDING_APPROVALS } from '../constants.js'
import { errorCodeSchema } from '../errors.js'
import {
  chatApprovalChoicesSchema,
  chatApprovalDecisionSchema,
  chatApprovalRequestIdSchema,
  chatClientProtoSchema,
  chatIdSchema,
  chatInteractionRequestKindSchema,
} from './primitives.js'

/** 批量审批单项摘要（用于前端展示与确定性摘要校验）。 */
export const chatApprovalBatchItemSchema = z
  .object({
    requestId: chatApprovalRequestIdSchema,
    kind: chatInteractionRequestKindSchema,
    tool: nonEmptyStringSchema.max(128),
    summary: z.string().min(1).max(500),
    target: filePathSchema.optional(),
    command: z.string().min(1).max(4000).optional(),
    choices: chatApprovalChoicesSchema,
    defaultToNo: z.boolean().optional(),
    reason: z.string().max(4000).optional(),
    proposalId: opaqueIdSchema.optional(),
  })
  .strict()

export type ChatApprovalBatchItem = z.infer<typeof chatApprovalBatchItemSchema>

/** `chat.approvalBatchGet`：查询当前对话的待审批批次及确定性摘要。 */
export const chatApprovalBatchGetBodySchema = z
  .object({
    chatId: chatIdSchema,
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type ChatApprovalBatchGetBody = z.infer<typeof chatApprovalBatchGetBodySchema>

export const chatApprovalBatchGetResponseSchema = z
  .object({
    chatId: chatIdSchema,
    digest: sha256HexSchema,
    count: z.number().int().nonnegative(),
    requestIds: z.array(chatApprovalRequestIdSchema).max(MAX_PENDING_APPROVALS),
    items: z.array(chatApprovalBatchItemSchema).max(MAX_PENDING_APPROVALS),
  })
  .strict()

export type ChatApprovalBatchGetResponse = z.infer<typeof chatApprovalBatchGetResponseSchema>

export const CHAT_APPROVE_BATCH_REJECT_REASONS = [
  'digest_mismatch',
  'empty_batch',
  'decision_not_offered',
] as const

export const chatApproveBatchRejectReasonSchema = z.enum(CHAT_APPROVE_BATCH_REJECT_REASONS)
export type ChatApproveBatchRejectReason = z.infer<typeof chatApproveBatchRejectReasonSchema>

export const chatApproveBatchFailedItemSchema = z
  .object({
    requestId: chatApprovalRequestIdSchema,
    code: errorCodeSchema,
    message: z.string().max(MAX_CHAT_TEXT_CHARS),
  })
  .strict()

export type ChatApproveBatchFailedItem = z.infer<typeof chatApproveBatchFailedItemSchema>

/** `chat.approveBatch`：摘要绑定批量审批（强校验 expectDigest，防竞态误批）。 */
export const chatApproveBatchBodySchema = z
  .object({
    chatId: chatIdSchema,
    expectDigest: sha256HexSchema,
    decision: chatApprovalDecisionSchema,
    /** 可选：仅审批指定子集；省略时审批当前全部待审批项。 */
    requestIds: z.array(chatApprovalRequestIdSchema).min(1).max(MAX_PENDING_APPROVALS).optional(),
    /** 可选：批量驳回批注或附注。 */
    message: z.string().max(MAX_CHAT_TEXT_CHARS).optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type ChatApproveBatchBody = z.infer<typeof chatApproveBatchBodySchema>

export const chatApproveBatchResponseSchema = z
  .object({
    applied: z.boolean(),
    reason: chatApproveBatchRejectReasonSchema.optional(),
    expectedDigest: sha256HexSchema,
    currentDigest: sha256HexSchema,
    pendingCount: z.number().int().nonnegative(),
    pendingRequestIds: z.array(chatApprovalRequestIdSchema).max(MAX_PENDING_APPROVALS),
    decidedRequestIds: z.array(chatApprovalRequestIdSchema).max(MAX_PENDING_APPROVALS),
    failed: z.array(chatApproveBatchFailedItemSchema).max(MAX_PENDING_APPROVALS),
  })
  .strict()

export type ChatApproveBatchResponse = z.infer<typeof chatApproveBatchResponseSchema>

/** `safe_read` 封闭只读自动放行策略：全局默认开启 + 项目级覆盖。 */
export const chatApprovalPolicyEffectiveSchema = z
  .object({
    projectPath: filePathSchema,
    safeReadAutoApprove: z.boolean(),
    source: z.enum(['project', 'global']),
  })
  .strict()

export type ChatApprovalPolicyEffective = z.infer<typeof chatApprovalPolicyEffectiveSchema>

export const chatApprovalPolicyGetBodySchema = z
  .object({
    projectPath: filePathSchema.optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export type ChatApprovalPolicyGetBody = z.infer<typeof chatApprovalPolicyGetBodySchema>

export const chatApprovalPolicyResponseSchema = z
  .object({
    safeReadAutoApprove: z.boolean(),
    projectOverrides: z.record(filePathSchema, z.boolean()),
    effective: chatApprovalPolicyEffectiveSchema.optional(),
  })
  .strict()

export type ChatApprovalPolicyResponse = z.infer<typeof chatApprovalPolicyResponseSchema>

export const chatApprovalPolicySetBodyObjectSchema = z
  .object({
    /** 修改全局开关（默认开启）。 */
    safeReadAutoApprove: z.boolean().optional(),
    /** 修改指定项目级开关时必填。 */
    projectPath: filePathSchema.optional(),
    /** 项目级覆盖：boolean 为显式覆盖，null 为清除覆盖并回退全局。 */
    projectSafeReadAutoApprove: z.boolean().nullable().optional(),
    clientProto: chatClientProtoSchema.optional(),
  })
  .strict()

export function validateChatApprovalPolicySetBody(
  value: {
    safeReadAutoApprove?: boolean | undefined
    projectPath?: string | undefined
    projectSafeReadAutoApprove?: boolean | null | undefined
  },
  ctx: z.RefinementCtx,
): void {
  const hasGlobal = value.safeReadAutoApprove !== undefined
  const hasProjectPath = value.projectPath !== undefined
  const hasProjectVal = value.projectSafeReadAutoApprove !== undefined
  if (!hasGlobal && !hasProjectPath && !hasProjectVal) {
    ctx.addIssue({
      code: 'custom',
      path: [],
      message: 'must specify safeReadAutoApprove or projectPath + projectSafeReadAutoApprove',
    })
  }
  if (hasProjectPath && !hasProjectVal) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectSafeReadAutoApprove'],
      message: 'projectSafeReadAutoApprove is required when projectPath is provided',
    })
  }
  if (!hasProjectPath && hasProjectVal) {
    ctx.addIssue({
      code: 'custom',
      path: ['projectPath'],
      message: 'projectPath is required when projectSafeReadAutoApprove is provided',
    })
  }
}

export const chatApprovalPolicySetBodySchema = chatApprovalPolicySetBodyObjectSchema.superRefine(
  validateChatApprovalPolicySetBody,
)

export type ChatApprovalPolicySetBody = z.infer<typeof chatApprovalPolicySetBodySchema>
