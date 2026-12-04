import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'

/**
 * Host Agent 引用回复、Task 关联与「待确认 / 未回复 Task」协议定义（hostAgent.v1 向后兼容扩展）。
 */

export const MAX_HOST_MEMORY_CHARS = 2048

export const hostAgentTaskRefSchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    title: z.string().max(200),
    projectPath: filePathSchema,
    branch: z.string().max(200).optional(),
    /** hostAgent.remote.v1：远端所属设备 ID（本机任务可省略）。 */
    deviceId: nonEmptyStringSchema.max(128).optional(),
    /** hostAgent.remote.v1：远端所属设备名快照（用于前端展示来源徽章）。 */
    deviceHostname: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type HostAgentTaskRef = z.infer<typeof hostAgentTaskRefSchema>

export const hostAgentReplyContextSchema = z
  .object({
    /** 被引用消息的 transcript seq（作为单调稳定的消息 ID）。 */
    replyToSeq: z.number().int().positive(),
    /** 被引用消息摘要快照，防历史未加载或被压缩时前端无法展示引用条。 */
    quotedExcerpt: z.string().max(240),
    quotedRole: z.enum(['assistant', 'user', 'system_event']),
    /** 显式关联的目标 Task（支持由被引用消息自动带出，用户发送前可切换或清空）。 */
    taskRef: hostAgentTaskRefSchema.optional(),
    /** 可选：若从某条待确认记录触发，直连消解对应条目。 */
    confirmationId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export type HostAgentReplyContext = z.infer<typeof hostAgentReplyContextSchema>

export const TASK_CONFIRMATION_CATEGORIES = [
  'decision_needed',
  'review_result',
  'plan_approval',
  'pr_merge',
  'ci_or_error',
  'recycle_confirm',
] as const

export const taskConfirmationCategorySchema = z.enum(TASK_CONFIRMATION_CATEGORIES)
export type TaskConfirmationCategory = z.infer<typeof taskConfirmationCategorySchema>

export const TASK_CONFIRMATION_STATES = ['pending', 'replied', 'resolved'] as const
export const taskConfirmationStateSchema = z.enum(TASK_CONFIRMATION_STATES)
export type TaskConfirmationState = z.infer<typeof taskConfirmationStateSchema>

export const hostAgentTaskConfirmationSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    taskRef: hostAgentTaskRefSchema,
    category: taskConfirmationCategorySchema,
    state: taskConfirmationStateSchema,
    /** 对应的 Host Agent 汇报消息 seq，用于前端一键定位滚动与引用回复。 */
    reportSeq: z.number().int().positive().optional(),
    summary: z.string().max(400),
    /** 最近一次用户针对此任务的回复 seq（处于 replied 态时记录）。 */
    repliedBySeq: z.number().int().positive().optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()

export type HostAgentTaskConfirmation = z.infer<typeof hostAgentTaskConfirmationSchema>

export const hostAgentProjectMemoriesSchema = z.record(
  filePathSchema,
  z.string().max(MAX_HOST_MEMORY_CHARS),
)
export type HostAgentProjectMemories = z.infer<typeof hostAgentProjectMemoriesSchema>

export const hostAgentConfirmationDismissBodySchema = z
  .object({
    chatId: nonEmptyStringSchema.max(64),
    /** hostAgent.remote.v1：可选远端任务所属设备 ID（不与 UI 路由字段 deviceId 冲突）。 */
    targetDeviceId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()

export const hostAgentConfirmationDismissResponseSchema = z
  .object({
    dismissed: z.boolean(),
  })
  .strict()

export type HostAgentConfirmationDismissResponse = z.infer<
  typeof hostAgentConfirmationDismissResponseSchema
>
