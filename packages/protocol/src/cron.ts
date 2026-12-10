import { z } from 'zod'

import { botIdSchema } from './bot.js'
import {
  filePathSchema,
  nonEmptyStringSchema,
  timestampSchema,
} from './common.js'
import { engineNameSchema } from './engines.js'

/**
 * Broker 原生 Cron / 事件触发定时任务协议（hostAgent.v1）。
 *
 * 定位：由 Broker 确定性调度（0 Token），支持前置脚本/Git 变更门控、
 * 复用现有 Coding 引擎按默认可读写权限派发常规隔离任务（支持直接执行、沉淀 Proposal 或仅汇报），带并发锁与失败熔断。
 */

export const cronScopeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('project'),
      projectPath: filePathSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('device'),
    })
    .strict(),
])

export type CronScope = z.infer<typeof cronScopeSchema>

export const CRON_EVENT_TRIGGERS = ['git_push', 'ci_failed', 'task_merged'] as const
export const cronEventTriggerSchema = z.enum(CRON_EVENT_TRIGGERS)
export type CronEventTrigger = z.infer<typeof cronEventTriggerSchema>

export const cronTriggerSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('schedule'),
      /** 标准 5 段 cron 表达式（分 时 日 月 周）。 */
      expr: nonEmptyStringSchema.max(128),
      /** IANA 时区或 UTC，默认系统本地时区。 */
      timezone: nonEmptyStringSchema.max(64).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('event'),
      on: cronEventTriggerSchema,
    })
    .strict(),
])

export type CronTrigger = z.infer<typeof cronTriggerSchema>

export const cronGateSchema = z
  .object({
    /** 仅当自上次成功运行后默认分支 HEAD 发生变化时才继续，默认 true（项目级有效）。 */
    requireGitChangesSinceLastRun: z.boolean().optional(),
    /** 非 Git 项目目录文件指纹变更门禁（自上次成功运行后目录内容有变化才触发）。 */
    requireDirChangesSinceLastRun: z.boolean().optional(),
    /** 可选确定性预检命令；默认退出码非 0 才视为命中异常信号。 */
    command: nonEmptyStringSchema.max(1024).optional(),
    /** 命令判定模式：non_zero（默认，失败/有告警才触发）或 zero（成功才触发）。 */
    commandTriggerOn: z.enum(['non_zero', 'zero']).optional(),
    /** 启用 SessionReviewer 增量会话复盘门控（无异常信号时 0-Token 静默跳过）。 */
    sessionReview: z.boolean().optional(),
    timeoutMs: z.number().int().min(1_000).max(300_000).optional(),
  })
  .strict()

export type CronGate = z.infer<typeof cronGateSchema>

export const CRON_ACTION_MODES = ['proposal', 'report_only', 'task'] as const
export const cronActionModeSchema = z.enum(CRON_ACTION_MODES)
export type CronActionMode = z.infer<typeof cronActionModeSchema>

export const cronActionSchema = z
  .object({
    mode: cronActionModeSchema.default('proposal'),
    engine: engineNameSchema,
    model: nonEmptyStringSchema.max(200).optional(),
    promptTemplate: nonEmptyStringSchema.max(16_000),
  })
  .strict()

export type CronAction = z.infer<typeof cronActionSchema>

export const cronGuardrailsSchema = z
  .object({
    /** 同一 Job 强制互斥（目前固定为 1）。 */
    maxConcurrent: z.literal(1).default(1),
    /** 连续失败达到阈值后自动暂停并通知 Host Agent。 */
    maxConsecutiveFailures: z.number().int().min(1).max(10).default(2),
    /** 单次定时任务硬超时（毫秒），默认 15 分钟。 */
    timeoutMs: z.number().int().min(10_000).max(3_600_000).default(900_000),
  })
  .strict()

export type CronGuardrails = z.infer<typeof cronGuardrailsSchema>

export const CRON_RUN_STATUSES = [
  'running',
  'skipped',
  'scouted',
  'reported',
  'completed',
  'failed',
  'timed_out',
] as const
export const cronRunStatusSchema = z.enum(CRON_RUN_STATUSES)
export type CronRunStatus = z.infer<typeof cronRunStatusSchema>

export const cronJobSchema = z
  .object({
    id: nonEmptyStringSchema.max(64),
    /** 归属 Bot ID（Scenario Bot 或创世总控 `bot:starhive`）；旧数据迁移前可能为空。 */
    botId: botIdSchema.optional(),
    scope: cronScopeSchema,
    name: nonEmptyStringSchema.max(120),
    description: z.string().max(1000).optional(),
    enabled: z.boolean(),
    trigger: cronTriggerSchema,
    gate: cronGateSchema.optional(),
    action: cronActionSchema,
    guardrails: cronGuardrailsSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    lastRunAt: timestampSchema.optional(),
    lastStatus: cronRunStatusSchema.optional(),
    lastSummary: z.string().max(1000).optional(),
    lastHeadSha: z.string().max(64).optional(),
    nextRunAt: timestampSchema.optional(),
    consecutiveFailures: z.number().int().nonnegative().default(0),
    pausedReason: z.string().max(500).optional(),
  })
  .strict()

export type CronJob = z.infer<typeof cronJobSchema>

export const cronJobUpsertInputSchema = z
  .object({
    id: nonEmptyStringSchema.max(64).optional(),
    /** 可选归属 Bot ID（由 Scenario Bot 上下文调用时后端自动绑定并校验隔离）。 */
    botId: botIdSchema.optional(),
    scope: cronScopeSchema,
    name: nonEmptyStringSchema.max(120),
    description: z.string().max(1000).optional(),
    enabled: z.boolean().default(true),
    trigger: cronTriggerSchema,
    gate: cronGateSchema.optional(),
    action: cronActionSchema,
    guardrails: cronGuardrailsSchema.optional(),
  })
  .strict()

export type CronJobUpsertInput = z.infer<typeof cronJobUpsertInputSchema>

export const cronRunRecordSchema = z
  .object({
    runId: nonEmptyStringSchema.max(64),
    jobId: nonEmptyStringSchema.max(64),
    botId: botIdSchema.optional(),
    scope: cronScopeSchema,
    triggerSource: z.enum(['schedule', 'event', 'manual']),
    status: cronRunStatusSchema,
    startedAt: timestampSchema,
    finishedAt: timestampSchema.optional(),
    durationMs: z.number().int().nonnegative().optional(),
    gateReason: z.string().max(500).optional(),
    scoutChatId: nonEmptyStringSchema.max(64).optional(),
    proposalIds: z.array(nonEmptyStringSchema.max(64)).max(50).optional(),
    summary: z.string().max(2000).optional(),
    error: z.string().max(2000).optional(),
  })
  .strict()

export type CronRunRecord = z.infer<typeof cronRunRecordSchema>
