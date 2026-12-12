import { z } from 'zod'

import { chatEngineSchema, chatIdSchema } from './chat.js'
import { nonEmptyStringSchema, opaqueIdSchema, timestampSchema } from './common.js'

/** 对抗评审结论枚举。 */
export const CODE_REVIEW_VERDICTS = ['approve', 'comment', 'request_changes'] as const
export const codeReviewVerdictSchema = z.enum(CODE_REVIEW_VERDICTS)
export type CodeReviewVerdict = z.infer<typeof codeReviewVerdictSchema>

/** 评审发现严重程度枚举。 */
export const CODE_REVIEW_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const
export const codeReviewSeveritySchema = z.enum(CODE_REVIEW_SEVERITIES)
export type CodeReviewSeverity = z.infer<typeof codeReviewSeveritySchema>

/** 单条结构化评审发现（供 CLI 与 Web UI Diff 面板消费）。 */
export const codeReviewFindingSchema = z
  .object({
    id: opaqueIdSchema,
    severity: codeReviewSeveritySchema,
    file: nonEmptyStringSchema.max(512),
    line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    title: nonEmptyStringSchema.max(256),
    summary: nonEmptyStringSchema.max(4000),
    suggestion: z.string().max(4000).optional(),
    category: nonEmptyStringSchema.max(64).optional(),
  })
  .strict()

export type CodeReviewFinding = z.infer<typeof codeReviewFindingSchema>

/** 评审覆盖的 Diff 统计摘要。 */
export const codeReviewDiffStatsSchema = z
  .object({
    filesChanged: z.number().int().nonnegative(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    truncated: z.boolean(),
  })
  .strict()

export type CodeReviewDiffStats = z.infer<typeof codeReviewDiffStatsSchema>

/** 一次跨引擎异构对抗评审的完整结构化报告。 */
export const codeReviewReportSchema = z
  .object({
    reviewId: opaqueIdSchema,
    chatId: chatIdSchema,
    createdAt: timestampSchema,
    verdict: codeReviewVerdictSchema,
    summary: nonEmptyStringSchema.max(4000),
    findings: z.array(codeReviewFindingSchema).max(100),
    authorEngine: chatEngineSchema,
    reviewerEngine: chatEngineSchema,
    reviewerModel: nonEmptyStringSchema.max(128).optional(),
    /** 是否使用了与作者异构的评审引擎。 */
    heterogeneous: z.boolean(),
    /** 是否因单引擎环境或显式指定同引擎而降级。 */
    degraded: z.boolean(),
    degradedReason: z.string().max(512).optional(),
    baseBranch: nonEmptyStringSchema.max(256).optional(),
    headSha: nonEmptyStringSchema.max(64).optional(),
    diffStats: codeReviewDiffStatsSchema,
    durationMs: z.number().int().nonnegative(),
    /** 可选：原始输出截断摘录，便于排障或前端查看。 */
    rawOutputExcerpt: z.string().max(4000).optional(),
  })
  .strict()

export type CodeReviewReport = z.infer<typeof codeReviewReportSchema>

/** 触发一次跨引擎对抗评审（按需执行，不阻塞 autoMerge）。 */
export const taskReviewRunBodySchema = z
  .object({
    chatId: chatIdSchema,
    /** 可选显式指定评审引擎；省略时自动挑选与作者异构的可用引擎。 */
    reviewerEngine: chatEngineSchema.optional(),
    /** 可选覆盖基线 ref（默认取 Task worktree 的 baseBranch）。 */
    baseRef: nonEmptyStringSchema.max(256).optional(),
    /** 可选评审侧重点（如“重点关注并发锁与权限边界”）。 */
    focus: z.string().max(1000).optional(),
  })
  .strict()

export type TaskReviewRunBody = z.infer<typeof taskReviewRunBodySchema>

export const taskReviewRunResponseSchema = z
  .object({
    report: codeReviewReportSchema,
  })
  .strict()

export type TaskReviewRunResponse = z.infer<typeof taskReviewRunResponseSchema>

/** 读取某个 Task 持久化的评审结果（最新与历史列表）。 */
export const taskReviewGetBodySchema = z
  .object({
    chatId: chatIdSchema,
  })
  .strict()

export type TaskReviewGetBody = z.infer<typeof taskReviewGetBodySchema>

export const taskReviewGetResponseSchema = z
  .object({
    latest: codeReviewReportSchema.nullable(),
    history: z.array(codeReviewReportSchema).max(20),
  })
  .strict()

export type TaskReviewGetResponse = z.infer<typeof taskReviewGetResponseSchema>
