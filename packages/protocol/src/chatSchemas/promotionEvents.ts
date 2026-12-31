import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema, opaqueIdSchema, timestampSchema } from '../common.js'
import { taskDeliveryModeSchema, taskIntentSchema, taskWorkspaceModeSchema } from '../taskWorkspacePrimitives.js'

/** chat.v3：Task 工作区动态晋升里程碑事件（inplace → worktree / copy）。 */
export const chatWorkspacePromotedEventSchema = z
  .object({
    type: z.literal('workspace_promoted'),
    requestId: opaqueIdSchema.optional(),
    fromMode: taskWorkspaceModeSchema,
    toMode: taskWorkspaceModeSchema,
    previousIntent: taskIntentSchema.optional(),
    taskIntent: taskIntentSchema,
    cwd: filePathSchema,
    branch: nonEmptyStringSchema.optional(),
    baseBranch: nonEmptyStringSchema.optional(),
    deliveryMode: taskDeliveryModeSchema,
    effectiveDeliveryMode: z.enum(['autopilot', 'prompt', 'manual', 'none']).optional(),
    carriedUncommitted: z.boolean().optional(),
    promotedAt: timestampSchema,
  })
  .strict()

export type ChatWorkspacePromotedEvent = z.infer<typeof chatWorkspacePromotedEventSchema>

/** chat.v3：Plan Task 申请晋升工作区的交互确认卡事件（仅前端展示确认，绝不未授权写盘）。 */
export const chatWorkspacePromotionRequestEventSchema = z
  .object({
    type: z.literal('workspace_promotion_req'),
    requestId: opaqueIdSchema,
    targetMode: z.enum(['worktree', 'copy', 'inplace-write']),
    reason: z.string().min(1).max(2000),
    baseRef: nonEmptyStringSchema.max(200).optional(),
    branch: nonEmptyStringSchema.max(200).optional(),
    suggestedMessage: z.string().max(2000).optional(),
    requestedAt: timestampSchema,
  })
  .strict()

export type ChatWorkspacePromotionRequestEvent = z.infer<
  typeof chatWorkspacePromotionRequestEventSchema
>

/** chat.v3：用户或宿主对工作区晋升申请的驳回/关闭响应事件。 */
export const chatWorkspacePromotionResponseEventSchema = z
  .object({
    type: z.literal('workspace_promotion_res'),
    requestId: opaqueIdSchema,
    action: z.enum(['dismiss', 'reject']),
    note: z.string().max(2000).optional(),
    by: z.enum(['user', 'host']),
    respondedAt: timestampSchema,
  })
  .strict()

export type ChatWorkspacePromotionResponseEvent = z.infer<
  typeof chatWorkspacePromotionResponseEventSchema
>
