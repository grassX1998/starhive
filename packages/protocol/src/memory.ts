import { z } from 'zod'

import { filePathSchema, nonEmptyStringSchema } from './common.js'

/**
 * 分层自迭代记忆（Memory V2）协议契约：
 * - L0 Hot Index：`INDEX.md`（常驻 Layer 0，字节稳定以保护 Prompt Cache）
 * - L1 Topic Files：`topics/<slug>.md`（结构化按需探索主题库）
 * - L2 Episodic Inbox：`inbox/YYYY-MM-DD.jsonl`（前台即时线索暂存，由后台 Dreaming 巩固）
 * - Bot NS2 同步快照：`BotMemoryBundleV2`（兼容 V1 平铺快照）
 */

export const MEMORY_SCOPE_KINDS = ['global', 'project', 'bot'] as const
export type MemoryScopeKind = (typeof MEMORY_SCOPE_KINDS)[number]
export const memoryScopeKindSchema = z.enum(MEMORY_SCOPE_KINDS)

export const MEMORY_TOPIC_ORIGINS = ['explicit', 'inferred', 'mixed'] as const
export type MemoryTopicOrigin = (typeof MEMORY_TOPIC_ORIGINS)[number]
export const memoryTopicOriginSchema = z.enum(MEMORY_TOPIC_ORIGINS)

/** L1 Topic slug 硬约束：纯小写字母数字短横线（2..48 字符），防路径穿越与跨平台命名冲突。 */
export const MEMORY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,47}$/
export const memorySlugSchema = nonEmptyStringSchema
  .max(48)
  .refine(slug => MEMORY_SLUG_PATTERN.test(slug), 'slug must match ^[a-z0-9][a-z0-9-]{1,47}$')
export type MemorySlug = z.infer<typeof memorySlugSchema>

/** 四层记忆容量硬预算常量（单位：UTF-8 字节 / 条数 / 天数）。 */
export const MEMORY_INDEX_MAX_BYTES: Readonly<Record<MemoryScopeKind, number>> = {
  global: 1536,
  bot: 1536,
  project: 1024,
}

export const MEMORY_LAYER0_TOTAL_MAX_BYTES = 3072
export const MEMORY_TOPIC_MAX_BYTES = 4096

export const MEMORY_SCOPE_MAX_TOPICS: Readonly<Record<MemoryScopeKind, number>> = {
  global: 20,
  project: 16,
  bot: 16,
}

export const MEMORY_SCOPE_MAX_BYTES: Readonly<Record<MemoryScopeKind, number>> = {
  global: 48 * 1024,
  project: 40 * 1024,
  bot: 32 * 1024,
}

export const MEMORY_CORE_RULES_MAX_COUNT = 5
export const MEMORY_CORE_RULE_MAX_CHARS = 120
export const MEMORY_INBOX_NOTE_MIN_CHARS = 10
export const MEMORY_INBOX_NOTE_MAX_CHARS = 1000
export const MEMORY_INBOX_ENTRY_MAX_BYTES = 1024
export const MEMORY_INBOX_DAILY_MAX_BYTES = 64 * 1024
export const MEMORY_INBOX_TTL_DAYS = 14
export const MEMORY_TRASH_TTL_DAYS = 7
export const BOT_MEMORY_BUNDLE_V2_MAX_BYTES = 24 * 1024

export const memoryTopicMetaSchema = z
  .object({
    slug: memorySlugSchema,
    title: nonEmptyStringSchema.max(120),
    summary: z.string().max(300),
    origin: memoryTopicOriginSchema,
    confidence: z.number().min(0).max(1),
    updatedAt: nonEmptyStringSchema.max(32),
    ttlDays: z.number().int().positive().nullable().default(null),
    bytes: z.number().int().nonnegative(),
  })
  .strict()
export type MemoryTopicMeta = z.infer<typeof memoryTopicMetaSchema>

export const memoryTopicRecordSchema = memoryTopicMetaSchema
  .extend({
    body: z.string().max(MEMORY_TOPIC_MAX_BYTES),
  })
  .strict()
export type MemoryTopicRecord = z.infer<typeof memoryTopicRecordSchema>

export const memoryInboxEntrySchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    at: nonEmptyStringSchema.max(64),
    content: nonEmptyStringSchema.max(MEMORY_INBOX_NOTE_MAX_CHARS),
    topicHint: z.string().max(80).optional(),
    explicit: z.boolean().default(false),
    source: z.string().max(64).optional(),
  })
  .strict()
export type MemoryInboxEntry = z.infer<typeof memoryInboxEntrySchema>

export const memoryTopicStatsSchema = z
  .object({
    hits: z.number().int().nonnegative().default(0),
    lastReadAt: z.string().max(64).optional(),
    createdAt: nonEmptyStringSchema.max(64),
    origin: memoryTopicOriginSchema.default('inferred'),
  })
  .strict()
export type MemoryTopicStats = z.infer<typeof memoryTopicStatsSchema>

export const memoryScopeStatsSchema = z.record(z.string().min(1), memoryTopicStatsSchema)
export type MemoryScopeStats = z.infer<typeof memoryScopeStatsSchema>

export const memoryProjectMetaSchema = z
  .object({
    projectPath: filePathSchema,
    displayName: nonEmptyStringSchema.max(128),
    updatedAt: nonEmptyStringSchema.max(64),
  })
  .strict()
export type MemoryProjectMeta = z.infer<typeof memoryProjectMetaSchema>

export const memoryIndexSnapshotSchema = z
  .object({
    scope: memoryScopeKindSchema,
    projectPath: filePathSchema.optional(),
    botId: nonEmptyStringSchema.max(128).optional(),
    indexMd: z.string().max(MEMORY_INDEX_MAX_BYTES.global),
    bytes: z.number().int().nonnegative(),
    topicCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict()
export type MemoryIndexSnapshot = z.infer<typeof memoryIndexSnapshotSchema>

export const botMemorySnapshotV1Schema = z
  .object({
    version: z.literal(1),
    botId: nonEmptyStringSchema.max(128),
    memory: z.string().max(4096),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotMemorySnapshotV1 = z.infer<typeof botMemorySnapshotV1Schema>

export const botMemoryBundleV2TopicSchema = z
  .object({
    slug: memorySlugSchema,
    title: nonEmptyStringSchema.max(120),
    summary: z.string().max(300),
    origin: memoryTopicOriginSchema,
    confidence: z.number().min(0).max(1),
    updatedAt: nonEmptyStringSchema.max(32),
    ttlDays: z.number().int().positive().nullable().default(null),
    body: z.string().max(MEMORY_TOPIC_MAX_BYTES),
  })
  .strict()
export type BotMemoryBundleV2Topic = z.infer<typeof botMemoryBundleV2TopicSchema>

export const botMemoryBundleV2Schema = z
  .object({
    version: z.literal(2),
    botId: nonEmptyStringSchema.max(128),
    indexMd: z.string().max(MEMORY_INDEX_MAX_BYTES.bot),
    coreRules: z.array(nonEmptyStringSchema.max(MEMORY_CORE_RULE_MAX_CHARS)).max(MEMORY_CORE_RULES_MAX_COUNT).default([]),
    topics: z.array(botMemoryBundleV2TopicSchema).max(MEMORY_SCOPE_MAX_TOPICS.bot).default([]),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BotMemoryBundleV2 = z.infer<typeof botMemoryBundleV2Schema>

export const botMemorySnapshotSchema = z.union([
  botMemorySnapshotV1Schema,
  botMemoryBundleV2Schema,
])
export type BotMemorySnapshot = z.infer<typeof botMemorySnapshotSchema>

export const MEMORY_DREAM_TRACKS = ['explicit', 'periodic', 'maintenance'] as const
export type MemoryDreamTrack = (typeof MEMORY_DREAM_TRACKS)[number]
export const memoryDreamTrackSchema = z.enum(MEMORY_DREAM_TRACKS)

export const MEMORY_DREAM_MAX_OPS = 6
export const MEMORY_DREAM_TOPIC_BODY_MAX_BYTES = 3500

export const memoryDreamWatermarkSchema = z
  .object({
    lastTranscriptSeq: z.number().int().nonnegative().default(0),
    lastInboxAt: z.string().max(64).optional(),
    lastDigestAt: z.string().max(64).optional(),
    lastDreamAt: z.string().max(64).optional(),
    lastMaintenanceAt: z.string().max(64).optional(),
    consecutiveFailures: z.number().int().nonnegative().default(0),
    nextRetryAfter: z.string().max(64).optional(),
  })
  .strict()
export type MemoryDreamWatermark = z.infer<typeof memoryDreamWatermarkSchema>

export const memoryDreamLogEntrySchema = z
  .object({
    at: nonEmptyStringSchema.max(64),
    track: memoryDreamTrackSchema,
    noop: z.boolean(),
    changedTopics: z.array(z.string().max(256)).max(32).default([]),
    evictedTopics: z.array(z.string().max(256)).max(32).default([]),
    purgedTrash: z.number().int().nonnegative().default(0),
    purgedInbox: z.number().int().nonnegative().default(0),
    totalBytes: z.number().int().nonnegative().default(0),
    durationMs: z.number().int().nonnegative().default(0),
    inputTokens: z.number().int().nonnegative().optional(),
    outputTokens: z.number().int().nonnegative().optional(),
    summary: z.string().max(240).default(''),
    error: z.string().max(240).optional(),
  })
  .strict()
export type MemoryDreamLogEntry = z.infer<typeof memoryDreamLogEntrySchema>

export const memoryDreamPatchOpSchema = z.discriminatedUnion('op', [
  z
    .object({
      op: z.literal('upsert_topic'),
      scope: memoryScopeKindSchema,
      projectPath: filePathSchema.optional(),
      slug: memorySlugSchema,
      title: nonEmptyStringSchema.max(120),
      summary: nonEmptyStringSchema.max(300),
      origin: memoryTopicOriginSchema,
      confidence: z.number().min(0).max(1),
      ttlDays: z.number().int().positive().nullable().optional(),
      body: nonEmptyStringSchema.max(MEMORY_TOPIC_MAX_BYTES),
    })
    .strict(),
  z
    .object({
      op: z.literal('delete_topic'),
      scope: memoryScopeKindSchema,
      projectPath: filePathSchema.optional(),
      slug: memorySlugSchema,
      reason: nonEmptyStringSchema.max(200),
    })
    .strict(),
])
export type MemoryDreamPatchOp = z.infer<typeof memoryDreamPatchOpSchema>

export const memoryDreamPatchSchema = z
  .object({
    noop: z.boolean().optional(),
    coreRules: z
      .array(nonEmptyStringSchema.max(MEMORY_CORE_RULE_MAX_CHARS))
      .max(MEMORY_CORE_RULES_MAX_COUNT)
      .optional(),
    ops: z.array(memoryDreamPatchOpSchema).max(MEMORY_DREAM_MAX_OPS).default([]),
    dreamSummary: z.string().max(240).default(''),
  })
  .strict()
export type MemoryDreamPatch = z.infer<typeof memoryDreamPatchSchema>

/** 分层记忆运维目标作用域（供设置高级只读浏览/删除/重置 RPC 使用）。 */
export const memoryScopeTargetSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('global') }).strict(),
  z.object({ kind: z.literal('project'), projectPath: filePathSchema }).strict(),
  z.object({ kind: z.literal('bot'), botId: nonEmptyStringSchema.max(128) }).strict(),
])
export type MemoryScopeTarget = z.infer<typeof memoryScopeTargetSchema>

export const memoryInspectScopeSchema = z
  .object({
    target: memoryScopeTargetSchema,
    label: nonEmptyStringSchema.max(160),
    indexMd: z.string().max(MEMORY_INDEX_MAX_BYTES.global + 64),
    coreRules: z
      .array(nonEmptyStringSchema.max(MEMORY_CORE_RULE_MAX_CHARS))
      .max(MEMORY_CORE_RULES_MAX_COUNT)
      .default([]),
    topics: z.array(memoryTopicMetaSchema).max(64).default([]),
    topicCount: z.number().int().nonnegative(),
    maxTopics: z.number().int().positive(),
    totalBytes: z.number().int().nonnegative(),
    maxBytes: z.number().int().positive(),
    inboxCount: z.number().int().nonnegative(),
    lastDreamAt: z.string().max(64).optional(),
    recentDreams: z.array(memoryDreamLogEntrySchema).max(10).default([]),
  })
  .strict()
export type MemoryInspectScope = z.infer<typeof memoryInspectScopeSchema>

export const hostAgentMemoryInspectBodySchema = z
  .object({
    scope: memoryScopeTargetSchema.optional(),
  })
  .strict()
export const hostAgentMemoryInspectResponseSchema = z
  .object({
    scopes: z.array(memoryInspectScopeSchema).max(128),
    totalTopics: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
    lastDreamAt: z.string().max(64).optional(),
  })
  .strict()
export type HostAgentMemoryInspectResponse = z.infer<typeof hostAgentMemoryInspectResponseSchema>

export const hostAgentMemoryReadTopicBodySchema = z
  .object({
    target: memoryScopeTargetSchema,
    slug: memorySlugSchema,
  })
  .strict()
export const hostAgentMemoryReadTopicResponseSchema = z
  .object({
    topic: memoryTopicRecordSchema.nullable(),
    hits: z.number().int().nonnegative().default(0),
    lastReadAt: z.string().max(64).optional(),
  })
  .strict()
export type HostAgentMemoryReadTopicResponse = z.infer<
  typeof hostAgentMemoryReadTopicResponseSchema
>

export const hostAgentMemoryDeleteTopicBodySchema = z
  .object({
    target: memoryScopeTargetSchema,
    slug: memorySlugSchema,
  })
  .strict()
export const hostAgentMemoryDeleteTopicResponseSchema = z
  .object({
    deleted: z.boolean(),
  })
  .strict()
export type HostAgentMemoryDeleteTopicResponse = z.infer<
  typeof hostAgentMemoryDeleteTopicResponseSchema
>

export const hostAgentMemoryClearScopeBodySchema = z
  .object({
    target: memoryScopeTargetSchema,
  })
  .strict()
export const hostAgentMemoryClearScopeResponseSchema = z
  .object({
    clearedTopics: z.number().int().nonnegative(),
    clearedInboxFiles: z.number().int().nonnegative(),
  })
  .strict()
export type HostAgentMemoryClearScopeResponse = z.infer<
  typeof hostAgentMemoryClearScopeResponseSchema
>
