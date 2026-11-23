import { z } from 'zod'

import { chatIdSchema } from './chatSchemas/primitives.js'
import { filePathSchema, nonEmptyStringSchema, timestampSchema } from './common.js'
import { engineNameSchema } from './engines.js'

/** 用量账本接入方式：Provider 计费 / 官方订阅 / 历史未知。 */
export const USAGE_AUTH_MODES = ['provider', 'subscription', 'unknown'] as const

export const usageAuthModeSchema = z.enum(USAGE_AUTH_MODES)

export type UsageAuthMode = z.infer<typeof usageAuthModeSchema>

/** 单条 Token 用量上报记录；以 (deviceId, chatId, seq) 幂等去重。 */
export const usageLedgerRecordSchema = z
  .object({
    chatId: chatIdSchema,
    seq: z.number().int().positive(),
    ts: timestampSchema,
    cwd: filePathSchema,
    engine: engineNameSchema,
    authMode: usageAuthModeSchema,
    providerId: nonEmptyStringSchema.max(64).optional(),
    model: nonEmptyStringSchema.max(200).optional(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    nativeCostUsd: z.number().finite().nonnegative().optional(),
  })
  .strict()

export type UsageLedgerRecord = z.infer<typeof usageLedgerRecordSchema>

/** `usage.report`（broker -> gateway）：批量幂等上报。 */
export const usageReportBodySchema = z
  .object({
    records: z.array(usageLedgerRecordSchema).min(1).max(200),
  })
  .strict()

export type UsageReportBody = z.infer<typeof usageReportBodySchema>

export const usageReportResponseSchema = z
  .object({
    accepted: z.number().int().nonnegative(),
  })
  .strict()

export type UsageReportResponse = z.infer<typeof usageReportResponseSchema>

/** GET /api/usage 时间范围与计价来源枚举。 */
export const USAGE_RANGES = ['today', '7d', '30d', 'all'] as const

export const usageRangeSchema = z.enum(USAGE_RANGES)

export type UsageRange = z.infer<typeof usageRangeSchema>

export const USAGE_PRICING_SOURCES = ['custom', 'reference', 'native', 'none'] as const

export const usagePricingSourceSchema = z.enum(USAGE_PRICING_SOURCES)

export type UsagePricingSource = z.infer<typeof usagePricingSourceSchema>

export const usageSummaryMetricsSchema = z
  .object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    reasoningTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    /** 走 Provider 通道的估算 API 费用（USD）。 */
    providerCostUsd: z.number().finite().nonnegative(),
    /** 走官方订阅的按官方价格折算价值（USD，不计入 API 账单）。 */
    subscriptionValueUsd: z.number().finite().nonnegative(),
    turns: z.number().int().nonnegative(),
    chats: z.number().int().nonnegative(),
  })
  .strict()

export type UsageSummaryMetrics = z.infer<typeof usageSummaryMetricsSchema>

export const usageProjectBreakdownSchema = usageSummaryMetricsSchema
  .extend({
    projectKey: nonEmptyStringSchema,
    projectPath: nonEmptyStringSchema,
    projectName: nonEmptyStringSchema,
    matched: z.boolean(),
    engines: z.array(engineNameSchema),
  })
  .strict()

export type UsageProjectBreakdown = z.infer<typeof usageProjectBreakdownSchema>

export const usageDeviceBreakdownSchema = usageSummaryMetricsSchema
  .extend({
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    projects: z.array(usageProjectBreakdownSchema),
  })
  .strict()

export type UsageDeviceBreakdown = z.infer<typeof usageDeviceBreakdownSchema>

export const usageEngineBreakdownSchema = usageSummaryMetricsSchema
  .extend({
    engine: engineNameSchema,
    authMode: usageAuthModeSchema,
    providerId: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()

export type UsageEngineBreakdown = z.infer<typeof usageEngineBreakdownSchema>

export const usageModelBreakdownSchema = usageSummaryMetricsSchema
  .extend({
    model: nonEmptyStringSchema.max(200),
    engine: engineNameSchema,
    authMode: usageAuthModeSchema,
    providerId: nonEmptyStringSchema.max(64).optional(),
    pricingSource: usagePricingSourceSchema,
  })
  .strict()

export type UsageModelBreakdown = z.infer<typeof usageModelBreakdownSchema>

export const usageQueryResponseSchema = z
  .object({
    range: usageRangeSchema,
    generatedAt: timestampSchema,
    totals: usageSummaryMetricsSchema,
    devices: z.array(usageDeviceBreakdownSchema),
    byEngine: z.array(usageEngineBreakdownSchema),
    byModel: z.array(usageModelBreakdownSchema),
  })
  .strict()

export type UsageQueryResponse = z.infer<typeof usageQueryResponseSchema>
