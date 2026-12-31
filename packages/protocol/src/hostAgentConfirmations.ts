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
    /** 被引用消息的 transcript seq（作为单调稳定的消息 ID；纯按任务引用且无对应汇报消息时可省略）。 */
    replyToSeq: z.number().int().positive().optional(),
    /** 被引用消息摘要快照，防历史未加载或被压缩时前端无法展示引用条。 */
    quotedExcerpt: z.string().max(240),
    quotedRole: z.enum(['assistant', 'user', 'system_event']),
    /** 显式关联的目标 Task（支持由被引用消息自动带出，用户发送前可切换或清空）。 */
    taskRef: hostAgentTaskRefSchema.optional(),
    /** 可选：若从某条待确认记录触发，直连消解对应条目。 */
    confirmationId: nonEmptyStringSchema.max(128).optional(),
  })
  .strict()
  .refine(v => v.replyToSeq !== undefined || v.taskRef !== undefined, {
    message: 'replyToSeq or taskRef is required',
  })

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

export const TASK_CONFIRMATION_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const
export const taskConfirmationSeveritySchema = z.enum(TASK_CONFIRMATION_SEVERITIES)
export type TaskConfirmationSeverity = z.infer<typeof taskConfirmationSeveritySchema>

/** 严禁附带一键推荐确认动作的高危/阻塞类别（Fail-Closed）。 */
export const NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES: ReadonlySet<TaskConfirmationCategory> =
  new Set(['ci_or_error', 'decision_needed'])

export const hostAgentConfirmationRecommendedActionSchema = z
  .object({
    label: nonEmptyStringSchema.max(24),
    prompt: nonEmptyStringSchema.max(400),
  })
  .strict()

export type HostAgentConfirmationRecommendedAction = z.infer<
  typeof hostAgentConfirmationRecommendedActionSchema
>

export const hostAgentTaskConfirmationSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    taskRef: hostAgentTaskRefSchema,
    category: taskConfirmationCategorySchema,
    state: taskConfirmationStateSchema,
    /** 可选严重度（用于巡检/遥测 plan_approval 分级：仅 high/critical 计入高危强提醒投影）。 */
    severity: taskConfirmationSeveritySchema.optional(),
    /** 对应的 Host Agent 汇报消息 seq，用于前端一键定位滚动与引用回复。 */
    reportSeq: z.number().int().positive().optional(),
    summary: z.string().max(400),
    /** 最近一次用户针对此任务的回复 seq（处于 replied 态时记录）。 */
    repliedBySeq: z.number().int().positive().optional(),
    /** 若为 true，即使任务已离开活跃列表（如远端异常终止并归档），仍在对账时保留该待处理项直至用户确认/消解。 */
    retainAfterArchive: z.boolean().optional(),
    /** 可选：Bot 显式声明的推荐快捷确认动作（非污点、非高危/阻塞类才允许落盘）。 */
    recommendedAction: hostAgentConfirmationRecommendedActionSchema.optional(),
    /** 仅由 Broker 写入：标记该任务携带外部不可信污点，前端禁止展示一键/预填确认。 */
    tainted: z.boolean().optional(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()

export type HostAgentTaskConfirmation = z.infer<typeof hostAgentTaskConfirmationSchema>

/**
 * 判定待确认条目是否属于高危强提醒（4A 策略）：
 * - 对携带 `severity` 的 `plan_approval`（巡检/遥测产出），仅 `high` / `critical` 计入高危强提醒投影；
 * - 未标注 `severity` 的手动方案评审与其他类别（阻塞决策、PR/CI 异常等）保持强提醒。
 */
export function isHighPriorityTaskConfirmation(
  confirmation: Pick<HostAgentTaskConfirmation, 'category' | 'severity'>,
): boolean {
  if (confirmation.category === 'plan_approval' && confirmation.severity !== undefined) {
    return confirmation.severity === 'high' || confirmation.severity === 'critical'
  }
  return true
}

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
