import { z } from 'zod'

import {
  chatImageMimeTypeSchema,
  isValidMimeType,
} from './chatSchemas/primitives.js'
import { filePathSchema, isAbsolutePath, nonEmptyStringSchema } from './common.js'
import {
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS_PER_MESSAGE,
  MAX_CHAT_IMAGES_PER_MESSAGE,
} from './constants.js'
import { hostAgentSendOutcomeSchema } from './hostAgentQueue.js'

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
export const BOT_IDEA_MAX_IMAGES = MAX_CHAT_IMAGES_PER_MESSAGE
export const BOT_IDEA_MAX_ATTACHMENTS = MAX_CHAT_ATTACHMENTS_PER_MESSAGE
export const BOT_IDEA_IMAGE_DIR = '.cache/starhive/bot-ideas'

/** 将任意 botId 归一化为跨平台安全目录名，前后端同构用于上传路径与孤儿图片清理校验。 */
export function safeBotIdeaDirName(botId: string): string {
  const cleaned =
    botId
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/^\.+/, '_') || 'bot'
  let hash = 0x811c9dc5
  for (let i = 0; i < botId.length; i += 1) {
    hash ^= botId.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return `${cleaned.slice(0, 48)}-${(hash >>> 0).toString(16).padStart(8, '0')}`
}

/**
 * Idea 图片附件元信息：图片文件落盘于宿主机 `~/.cache/starhive/bot-ideas/<safeBotId>/`，
 * `ideas.json` 仅存轻量元信息，严禁内联 base64。
 */
export const botIdeaImageSchema = z
  .object({
    path: filePathSchema.refine(
      value => isAbsolutePath(value) || value.startsWith('~/') || value.startsWith('~\\'),
      { message: 'image path must be absolute or start with ~/' },
    ),
    mimeType: chatImageMimeTypeSchema,
    name: nonEmptyStringSchema.max(200).optional(),
  })
  .strict()
export type BotIdeaImage = z.infer<typeof botIdeaImageSchema>

/**
 * Idea 通用附件元信息（支持图片与通用文件）：文件落盘于 `~/.cache/starhive/bot-ideas/<safeBotId>/`，
 * `ideas.json` 仅存轻量元信息，严禁内联 base64。
 */
export const botIdeaAttachmentSchema = z
  .object({
    kind: z.enum(['image', 'attachment']),
    path: filePathSchema.refine(
      value => isAbsolutePath(value) || value.startsWith('~/') || value.startsWith('~\\'),
      { message: 'attachment path must be absolute or start with ~/' },
    ),
    mimeType: z
      .string()
      .min(3)
      .max(200)
      .refine(isValidMimeType, { message: 'invalid mimeType' })
      .optional(),
    name: nonEmptyStringSchema.max(255).optional(),
    sizeBytes: z.number().int().nonnegative().max(MAX_CHAT_ATTACHMENT_BYTES).optional(),
  })
  .strict()
export type BotIdeaAttachment = z.infer<typeof botIdeaAttachmentSchema>

export const botIdeaItemSchema = z
  .object({
    id: nonEmptyStringSchema.max(128),
    title: nonEmptyStringSchema.max(BOT_IDEA_TITLE_MAX_CHARS),
    notes: z.string().max(BOT_IDEA_NOTES_MAX_CHARS).optional(),
    images: z.array(botIdeaImageSchema).max(BOT_IDEA_MAX_IMAGES).optional(),
    attachments: z.array(botIdeaAttachmentSchema).max(BOT_IDEA_MAX_ATTACHMENTS).optional(),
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
    images: z.array(botIdeaImageSchema).max(BOT_IDEA_MAX_IMAGES).nullable().optional(),
    attachments: z.array(botIdeaAttachmentSchema).max(BOT_IDEA_MAX_ATTACHMENTS).nullable().optional(),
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
    outcome: hostAgentSendOutcomeSchema.optional(),
  })
  .strict()
export type BotIdeasPromoteToTaskResponse = z.infer<typeof botIdeasPromoteToTaskResponseSchema>
