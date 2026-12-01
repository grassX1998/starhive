import { z } from 'zod'

import {
  filePathSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  timestampSchema,
} from '../common.js'
import { MAX_CHAT_QUEUE_ITEMS } from '../constants.js'

/**
 * todo/plan/usage/compaction/queue/revert/model 等状态载荷（V8）。
 * snapshot 复用同一载荷并允许带 truncated 标记。
 */
export const CHAT_TODO_STATUSES = ['pending', 'in_progress', 'completed', 'cancelled'] as const

export const chatTodoStatusSchema = z.enum(CHAT_TODO_STATUSES)

export const chatTodoItemSchema = z
  .object({
    id: opaqueIdSchema.optional(),
    text: z.string().min(1).max(4000),
    status: chatTodoStatusSchema,
  })
  .strict()

export type ChatTodoItem = z.infer<typeof chatTodoItemSchema>

export const chatTodoStateSchema = z
  .object({ items: z.array(chatTodoItemSchema).max(200) })
  .strict()

export type ChatTodoState = z.infer<typeof chatTodoStateSchema>

/** snapshot 可以带截断标记；事件体不带。 */
export const chatTodoSnapshotSchema = chatTodoStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatTodoSnapshot = z.infer<typeof chatTodoSnapshotSchema>

/** 会话级计划/执行进度存储（内置 starhive-plan skill 驱动：引擎原生目录优先，公共目录兜底）。 */
export const CHAT_PLAN_SOURCES = ['native', 'shared'] as const

export const chatPlanSourceSchema = z.enum(CHAT_PLAN_SOURCES)

export type ChatPlanSource = z.infer<typeof chatPlanSourceSchema>

export const chatPlanDocSchema = z
  .object({
    path: filePathSchema,
    name: nonEmptyStringSchema.max(256),
    title: nonEmptyStringSchema.max(256).optional(),
    source: chatPlanSourceSchema,
    updatedAt: timestampSchema,
    steps: z.array(z.string().min(1).max(200)).max(20).optional(),
  })
  .strict()

export type ChatPlanDoc = z.infer<typeof chatPlanDocSchema>

export const chatPlanStateSchema = z
  .object({
    planDir: filePathSchema,
    nativeDir: filePathSchema.optional(),
    docs: z.array(chatPlanDocSchema).max(20),
    tasks: z.array(chatTodoItemSchema).max(200).optional(),
    tasksFilePath: filePathSchema.optional(),
    tasksUpdatedAt: timestampSchema.optional(),
  })
  .strict()

export type ChatPlanState = z.infer<typeof chatPlanStateSchema>

export const chatPlanSnapshotSchema = chatPlanStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatPlanSnapshot = z.infer<typeof chatPlanSnapshotSchema>

export const chatUsageTurnSchema = z
  .object({
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    thinkingTokens: z.number().int().nonnegative().optional(),
    cacheReadTokens: z.number().int().nonnegative().optional(),
    cacheWriteTokens: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
  })
  .strict()

export const chatUsageContextSchema = z
  .object({
    usedTokens: z.number().int().nonnegative(),
    limitTokens: z.number().int().positive().optional(),
  })
  .strict()

export const chatUsageStateSchema = z
  .object({
    turn: chatUsageTurnSchema.optional(),
    context: chatUsageContextSchema.optional(),
    costUsd: z.number().finite().nonnegative().optional(),
    model: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()

export type ChatUsageState = z.infer<typeof chatUsageStateSchema>

export const chatUsageSnapshotSchema = chatUsageStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatUsageSnapshot = z.infer<typeof chatUsageSnapshotSchema>

export const CHAT_COMPACTION_PHASES = ['started', 'completed', 'failed'] as const

export const chatCompactionPhaseSchema = z.enum(CHAT_COMPACTION_PHASES)

export const CHAT_COMPACTION_TRIGGERS = ['auto', 'manual'] as const

export const chatCompactionTriggerSchema = z.enum(CHAT_COMPACTION_TRIGGERS)

export const chatModelStateSchema = z
  .object({
    model: nonEmptyStringSchema.max(200),
    variant: nonEmptyStringSchema.max(64).optional(),
    effort: nonEmptyStringSchema.max(64).optional(),
    thinking: z.boolean().optional(),
  })
  .strict()

export type ChatModelState = z.infer<typeof chatModelStateSchema>

export const chatModelSnapshotSchema = chatModelStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatModelSnapshot = z.infer<typeof chatModelSnapshotSchema>

export const chatRevertStateSchema = z
  .object({
    staged: z.boolean(),
    version: z.number().int().nonnegative(),
    messageId: opaqueIdSchema.optional(),
    files: z.array(filePathSchema).max(1024).optional(),
  })
  .strict()

export type ChatRevertState = z.infer<typeof chatRevertStateSchema>

export const chatRevertSnapshotSchema = chatRevertStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatRevertSnapshot = z.infer<typeof chatRevertSnapshotSchema>

export const CHAT_QUEUE_STATES = ['queued', 'sending', 'delivered', 'cancelled', 'failed'] as const

export const chatQueueItemStateSchema = z.enum(CHAT_QUEUE_STATES)

export const CHAT_QUEUE_ACTIONS = ['cancel', 'steer', 'replace'] as const

export const chatQueueActionSchema = z.enum(CHAT_QUEUE_ACTIONS)

export const chatQueueItemSchema = z
  .object({
    clientMessageId: nonEmptyStringSchema.max(128),
    preview: z.string().max(500),
    delivery: z.enum(['queue', 'steer', 'interrupt', 'next']),
    state: chatQueueItemStateSchema,
    version: z.number().int().nonnegative(),
    actions: z.array(chatQueueActionSchema).max(CHAT_QUEUE_ACTIONS.length),
  })
  .strict()

export type ChatQueueItem = z.infer<typeof chatQueueItemSchema>

export const chatQueueStateSchema = z
  .object({ items: z.array(chatQueueItemSchema).max(MAX_CHAT_QUEUE_ITEMS) })
  .strict()

export type ChatQueueState = z.infer<typeof chatQueueStateSchema>

export const chatQueueSnapshotSchema = chatQueueStateSchema
  .extend({ truncated: z.boolean().optional() })
  .strict()

export type ChatQueueSnapshot = z.infer<typeof chatQueueSnapshotSchema>
