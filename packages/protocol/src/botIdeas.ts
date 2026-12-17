import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema } from './common.js'

/** 原生 Bot Idea List 条目状态机。 */
export const BOT_IDEA_STATUSES = ['backlog', 'promoting', 'promoted', 'archived'] as const
export type BotIdeaStatus = (typeof BOT_IDEA_STATUSES)[number]
export const botIdeaStatusSchema = z.enum(BOT_IDEA_STATUSES)

/** 原生 Bot Idea List 优先级枚举。 */
export const BOT_IDEA_PRIORITIES = ['p0', 'p1', 'p2'] as const
export type BotIdeaPriority = (typeof BOT_IDEA_PRIORITIES)[number]
export const botIdeaPrioritySchema = z.enum(BOT_IDEA_PRIORITIES)

export const BOT_IDEAS_MAX_ITEMS = 500
export const BOT_IDEA_TITLE_MAX_CHARS = 4000
export const BOT_IDEA_NOTES_MAX_CHARS = 8000

export const botIdeaItemSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    title: nonEmptyStringSchema.max(BOT_IDEA_TITLE_MAX_CHARS),
    notes: z.string().max(BOT_IDEA_NOTES_MAX_CHARS).optional(),
    priority: botIdeaPrioritySchema.default('p1'),
    status: botIdeaStatusSchema.default('backlog'),
    /** 可选目标项目（从当前 Bot scopedProjects 下拉选择；空表示由 Bot 自动匹配）。 */
    projectPath: filePathSchema.optional(),
    deviceId: nonEmptyStringSchema.max(128).optional(),
    /** Broker 在 create_task(..., ideaId) 成功后确定性自动回填。 */
    linkedTaskChatId: nonEmptyStringSchema.max(64).optional(),
    linkedTaskDeviceId: nonEmptyStringSchema.max(128).optional(),
    promotingAt: z.number().int().nonnegative().optional(),
    promotedAt: z.number().int().nonnegative().optional(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotIdeaItem = z.infer<typeof botIdeaItemSchema>

export const botIdeasFileSchema = z
  .object({
    version: z.literal(1),
    ideas: z.array(botIdeaItemSchema).max(BOT_IDEAS_MAX_ITEMS),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotIdeasFile = z.infer<typeof botIdeasFileSchema>

export const botIdeasListPayloadSchema = z.object({}).strict()
export type BotIdeasListPayload = z.infer<typeof botIdeasListPayloadSchema>

export const botIdeasListResponseSchema = z
  .object({
    ideas: z.array(botIdeaItemSchema).max(BOT_IDEAS_MAX_ITEMS),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotIdeasListResponse = z.infer<typeof botIdeasListResponseSchema>

export const botIdeasUpsertPayloadSchema = z
  .object({
    id: nonEmptyStringSchema.max(128).optional(),
    title: nonEmptyStringSchema.max(BOT_IDEA_TITLE_MAX_CHARS).optional(),
    notes: z.string().max(BOT_IDEA_NOTES_MAX_CHARS).nullable().optional(),
    priority: botIdeaPrioritySchema.optional(),
    status: botIdeaStatusSchema.optional(),
    projectPath: filePathSchema.nullable().optional(),
    deviceId: nonEmptyStringSchema.max(128).nullable().optional(),
    linkedTaskChatId: nonEmptyStringSchema.max(64).nullable().optional(),
    linkedTaskDeviceId: nonEmptyStringSchema.max(128).nullable().optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.id === undefined && val.title === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['title'],
        message: 'title is required when creating a new idea',
      })
    }
  })
export type BotIdeasUpsertPayload = z.infer<typeof botIdeasUpsertPayloadSchema>

export const botIdeasUpsertResponseSchema = z
  .object({
    idea: botIdeaItemSchema,
    ideas: z.array(botIdeaItemSchema).max(BOT_IDEAS_MAX_ITEMS),
  })
  .strict()
export type BotIdeasUpsertResponse = z.infer<typeof botIdeasUpsertResponseSchema>

export const botIdeasDeletePayloadSchema = z
  .object({
    ideaId: nonEmptyStringSchema.max(128),
  })
  .strict()
export type BotIdeasDeletePayload = z.infer<typeof botIdeasDeletePayloadSchema>

export const botIdeasDeleteResponseSchema = z
  .object({
    deleted: z.boolean(),
    ideas: z.array(botIdeaItemSchema).max(BOT_IDEAS_MAX_ITEMS),
  })
  .strict()
export type BotIdeasDeleteResponse = z.infer<typeof botIdeasDeleteResponseSchema>

export const botIdeasPromoteToTaskPayloadSchema = z
  .object({
    ideaId: nonEmptyStringSchema.max(128),
  })
  .strict()
export type BotIdeasPromoteToTaskPayload = z.infer<typeof botIdeasPromoteToTaskPayloadSchema>

export const botIdeasPromoteToTaskResponseSchema = z
  .object({
    idea: botIdeaItemSchema,
    accepted: z.boolean(),
    alreadyLinked: z.boolean().optional(),
    alreadyPromoting: z.boolean().optional(),
    seq: z.number().int().positive().optional(),
  })
  .strict()
export type BotIdeasPromoteToTaskResponse = z.infer<typeof botIdeasPromoteToTaskResponseSchema>
