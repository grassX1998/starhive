import { z } from 'zod'

import { botIdSchema, telemetryDomainSchema } from './bot.js'
import { filePathSchema, nonEmptyStringSchema, timestampSchema } from './common.js'
import { flowTrustTierSchema } from './flow.js'
import { taskFindingSeveritySchema } from './taskWorkspacePrimitives.js'

/**
 * 遥测跨节点只读 Pull 与 Bot Tier 1 聚合观测协议契约。
 *
 * 安全红线：
 * - `TelemetryClusterReport` 仅允许结构化枚举、计数与脱敏片段，`.strict()` 严禁携带任何自由 `instruction`/`proposedPlan` 字段；
 * - 单次 `telemetry.pullClusters` 响应严格受 `TELEMETRY_PULL_MAX_BYTES`（8KB）字节预算限制。
 */

export const TELEMETRY_PULL_MAX_BYTES = 8192

export const TELEMETRY_SIGNAL_KINDS = [
  'error_or_crash',
  'retry_storm',
  'host_restart',
  'consecutive_failures',
  'high_correction',
  'zero_cache_hit',
  'redacted_pollution',
] as const
export type TelemetrySignalKind = (typeof TELEMETRY_SIGNAL_KINDS)[number]
export const telemetrySignalKindSchema = z.enum(TELEMETRY_SIGNAL_KINDS)

export const TELEMETRY_CATEGORIES = [
  'prompt_skill',
  'dcp_memory',
  'engine_adapter',
  'ux_attention',
] as const
export type TelemetryCategory = (typeof TELEMETRY_CATEGORIES)[number]
export const telemetryCategorySchema = z.enum(TELEMETRY_CATEGORIES)

/** 跨节点只读 Pull 返回的单条结构化聚类摘要（已脱敏、无任何自由指令字段）。 */
export const telemetryClusterReportSchema = z
  .object({
    fingerprint: nonEmptyStringSchema.max(160),
    domain: telemetryDomainSchema,
    category: telemetryCategorySchema,
    signalKind: telemetrySignalKindSchema,
    targetKey: nonEmptyStringSchema.max(80),
    severity: taskFindingSeveritySchema,
    score: z.number().finite().min(0).max(100_000),
    occurrenceCount: z.number().int().min(1).max(10_000),
    sourceDeviceId: nonEmptyStringSchema.max(128),
    targetBotId: botIdSchema.optional(),
    evidenceRefs: z.array(nonEmptyStringSchema.max(128)).max(20),
    projectPaths: z.array(nonEmptyStringSchema.max(300)).max(10),
    ownerBotIds: z.array(botIdSchema).max(10).optional(),
    details: z.array(nonEmptyStringSchema.max(240)).max(4),
    snippets: z.array(nonEmptyStringSchema.max(240)).max(4),
    updatedAt: timestampSchema,
  })
  .strict()
export type TelemetryClusterReport = z.infer<typeof telemetryClusterReportSchema>

/** Mesh 只读 Pull RPC `telemetry.pullClusters` 请求体。 */
export const telemetryPullClustersBodySchema = z
  .object({
    sinceCursor: nonEmptyStringSchema.max(256).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  })
  .strict()
export type TelemetryPullClustersBody = z.infer<typeof telemetryPullClustersBodySchema>

/** Mesh 只读 Pull RPC `telemetry.pullClusters` 响应体（单包 ≤ 8KB）。 */
export const telemetryPullClustersResponseSchema = z
  .object({
    sourceDeviceId: nonEmptyStringSchema.max(128),
    clusters: z.array(telemetryClusterReportSchema).max(50),
    nextCursor: nonEmptyStringSchema.max(256).optional(),
    hasMore: z.boolean().optional(),
  })
  .strict()
export type TelemetryPullClustersResponse = z.infer<typeof telemetryPullClustersResponseSchema>

/** 72h 滑窗内单条独立会话观测命中记录。 */
export const telemetryFindingHitSchema = z
  .object({
    ref: nonEmptyStringSchema.max(128),
    at: timestampSchema,
  })
  .strict()
export type TelemetryFindingHit = z.infer<typeof telemetryFindingHitSchema>

/** 归属 Bot 的 Tier 1 聚合观测项（落盘 `state/bots/<botDir>/telemetry-inbox.json`）。 */
export const telemetryFindingInboxItemSchema = z
  .object({
    fingerprint: nonEmptyStringSchema.max(160),
    botId: botIdSchema,
    domain: telemetryDomainSchema,
    category: telemetryCategorySchema,
    signalKind: telemetrySignalKindSchema,
    targetKey: nonEmptyStringSchema.max(80),
    severity: taskFindingSeveritySchema,
    score: z.number().finite().min(0).max(1_000_000),
    occurrenceCount: z.number().int().min(1).max(10_000),
    sourceDevices: z.array(nonEmptyStringSchema.max(128)).max(50),
    evidenceRefs: z.array(nonEmptyStringSchema.max(128)).max(50),
    recentHits: z.array(telemetryFindingHitSchema).max(50).optional(),
    projectPaths: z.array(nonEmptyStringSchema.max(300)).max(20),
    details: z.array(nonEmptyStringSchema.max(240)).max(6),
    snippets: z.array(nonEmptyStringSchema.max(800)).max(6),
    trustTier: flowTrustTierSchema,
    taintSources: z.array(nonEmptyStringSchema.max(160)).max(20).optional(),
    firstSeenAt: timestampSchema,
    lastSeenAt: timestampSchema,
    promotedChatId: nonEmptyStringSchema.max(128).optional(),
    promotedAt: timestampSchema.optional(),
  })
  .strict()
export type TelemetryFindingInboxItem = z.infer<typeof telemetryFindingInboxItemSchema>

/** `bot.rpc` action=`telemetry.list` 请求体。 */
export const botTelemetryListPayloadSchema = z
  .object({
    includePromoted: z.boolean().optional(),
  })
  .strict()
export type BotTelemetryListPayload = z.infer<typeof botTelemetryListPayloadSchema>

/** `bot.rpc` action=`telemetry.list` 响应体。 */
export const botTelemetryListResponseSchema = z
  .object({
    items: z.array(telemetryFindingInboxItemSchema),
    updatedAt: timestampSchema,
  })
  .strict()
export type BotTelemetryListResponse = z.infer<typeof botTelemetryListResponseSchema>

/** `bot.rpc` action=`telemetry.promoteToPlan` 请求体。 */
export const botTelemetryPromoteToPlanPayloadSchema = z
  .object({
    fingerprint: nonEmptyStringSchema.max(160),
    projectPath: filePathSchema.optional(),
  })
  .strict()
export type BotTelemetryPromoteToPlanPayload = z.infer<typeof botTelemetryPromoteToPlanPayloadSchema>

/** `bot.rpc` action=`telemetry.promoteToPlan` 响应体。 */
export const botTelemetryPromoteToPlanResponseSchema = z
  .object({
    item: telemetryFindingInboxItemSchema,
    chatId: nonEmptyStringSchema.max(128),
    reused: z.boolean(),
    projectPath: filePathSchema,
  })
  .strict()
export type BotTelemetryPromoteToPlanResponse = z.infer<
  typeof botTelemetryPromoteToPlanResponseSchema
>

/** `bot.rpc` action=`telemetry.dismiss` 请求体。 */
export const botTelemetryDismissPayloadSchema = z
  .object({
    fingerprint: nonEmptyStringSchema.max(160),
    reason: nonEmptyStringSchema.max(2000).optional(),
  })
  .strict()
export type BotTelemetryDismissPayload = z.infer<typeof botTelemetryDismissPayloadSchema>

/** `bot.rpc` action=`telemetry.dismiss` 响应体。 */
export const botTelemetryDismissResponseSchema = z
  .object({
    dismissed: z.boolean(),
    fingerprint: nonEmptyStringSchema.max(160),
  })
  .strict()
export type BotTelemetryDismissResponse = z.infer<typeof botTelemetryDismissResponseSchema>

/** 遥测延迟挂卡诊断裁决结果类型（`json-triage`）。 */
export const TELEMETRY_TRIAGE_VERDICTS = ['real_defect', 'false_positive', 'needs_human'] as const
export const TELEMETRY_TRIAGE_CONFIDENCES = ['high', 'medium'] as const

/** 遥测只读诊断 Agent 输出的结构化 `json-triage` 裁决 Schema。 */
export const telemetryTriageVerdictSchema = z
  .object({
    verdict: z.enum(TELEMETRY_TRIAGE_VERDICTS),
    confidence: z.enum(TELEMETRY_TRIAGE_CONFIDENCES),
    reason: z.string().trim().min(1).max(500),
    cooldownDays: z.number().int().optional(),
  })
  .strict()

export type TelemetryTriageVerdictInput = z.infer<typeof telemetryTriageVerdictSchema>
