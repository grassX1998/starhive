import { z } from 'zod'

import { MAX_U32 } from './constants.js'

/** 非空字符串。 */
export const nonEmptyStringSchema = z.string().min(1)

/** 无字段 body（ack）；strict，任何多余字段都会被拒绝。 */
export const emptyObjectSchema = z.object({}).strict()

/** ISO 8601 时间戳（UTC，带 Z）；协议内所有时间统一用它。 */
export const timestampSchema = z.string().datetime()

/** u32：channelId / connGen。 */
export const u32Schema = z.number().int().min(0).max(MAX_U32)

/** 心跳 metrics：cpu load、内存、磁盘、uptime。 */
export const metricsSchema = z
  .object({
    cpuLoad: z
      .object({
        load1: z.number().finite().nonnegative(),
        load5: z.number().finite().nonnegative(),
        load15: z.number().finite().nonnegative(),
      })
      .strict(),
    mem: z
      .object({
        totalBytes: z.number().int().nonnegative(),
        usedBytes: z.number().int().nonnegative(),
      })
      .strict(),
    disk: z
      .object({
        totalBytes: z.number().int().nonnegative(),
        usedBytes: z.number().int().nonnegative(),
      })
      .strict(),
    uptimeSec: z.number().finite().nonnegative(),
  })
  .strict()

export type Metrics = z.infer<typeof metricsSchema>

export const SESSION_KINDS = ['shell', 'codex', 'claude'] as const

export const sessionKindSchema = z.enum(SESSION_KINDS)

export type SessionKind = z.infer<typeof sessionKindSchema>

/** tmux 会话描述（broker 侧 tmux -L starhive2）。 */
export const sessionInfoSchema = z
  .object({
    name: nonEmptyStringSchema,
    kind: sessionKindSchema,
    cwd: nonEmptyStringSchema,
    createdAt: timestampSchema,
    pid: z.number().int().positive().nullable(),
    attachedClients: z.number().int().nonnegative(),
  })
  .strict()

export type SessionInfo = z.infer<typeof sessionInfoSchema>

export const EXEC_STREAMS = ['stdout', 'stderr'] as const

export const execStreamSchema = z.enum(EXEC_STREAMS)

export type ExecStream = z.infer<typeof execStreamSchema>

/** exec 退出原因；broker_offline 表示 WS 断线导致的进程组清理。 */
export const EXEC_EXIT_REASONS = ['exited', 'killed', 'timeout', 'broker_offline', 'error'] as const

export const execExitReasonSchema = z.enum(EXEC_EXIT_REASONS)

export type ExecExitReason = z.infer<typeof execExitReasonSchema>

/** 终端 channel 关闭原因（architecture.md §2 背压/断线语义）。 */
export const TERM_CLOSED_REASONS = [
  'client_closed',
  'broker_offline',
  'slow_consumer',
  'session_gone',
  'broker_updating',
  'error',
] as const

export const termClosedReasonSchema = z.enum(TERM_CLOSED_REASONS)

export type TermClosedReason = z.infer<typeof termClosedReasonSchema>

/**
 * 升级事务 phase。前 6 个是 broker 执行中的细化阶段，
 * 后 4 个沿用 architecture.md §3 事务文件的 phase 名。
 */
export const UPDATE_PHASES = [
  'prepared',
  'downloading',
  'verifying',
  'draining',
  'switching',
  'confirming',
  'committed',
  'rolling_back',
  'rolled_back',
  'halted',
] as const

export const updatePhaseSchema = z.enum(UPDATE_PHASES)

export type UpdatePhase = z.infer<typeof updatePhaseSchema>

/** hello 对账结果；unknown 用于 broker 离线超过 10 分钟未对账。 */
export const UPDATE_RESULTS = ['succeeded', 'rolled_back', 'halted', 'unknown'] as const

export const updateResultSchema = z.enum(UPDATE_RESULTS)

export type UpdateResult = z.infer<typeof updateResultSchema>

/** hello 携带的升级回执，gateway 据此对账 updates 行。 */
export const updateReceiptSchema = z
  .object({
    updateId: nonEmptyStringSchema,
    phase: updatePhaseSchema,
    result: updateResultSchema,
  })
  .strict()

export type UpdateReceipt = z.infer<typeof updateReceiptSchema>

/** updates 表对外状态。 */
export const UPDATE_STATUSES = [
  'pending',
  'running',
  'succeeded',
  'failed',
  'rolled_back',
  'halted',
  'unknown',
] as const

export const updateStatusSchema = z.enum(UPDATE_STATUSES)

export type UpdateStatus = z.infer<typeof updateStatusSchema>

/** 升级记录（GET /api/updates 与 /ws/ui 推送共用）。target 为 'gateway' 或 deviceId。 */
export const updateRecordSchema = z
  .object({
    updateId: nonEmptyStringSchema,
    target: nonEmptyStringSchema,
    from: nonEmptyStringSchema,
    to: nonEmptyStringSchema,
    status: updateStatusSchema,
    createdAt: timestampSchema,
    finishedAt: timestampSchema.optional(),
    detail: z.string().optional(),
  })
  .strict()

export type UpdateRecord = z.infer<typeof updateRecordSchema>

export const DEVICE_STATUSES = ['online', 'offline'] as const

export const deviceStatusSchema = z.enum(DEVICE_STATUSES)

export type DeviceStatus = z.infer<typeof deviceStatusSchema>

/** 服务端判定的可用更新（制品仓库中比当前运行版本更新、协议兼容的最新版本）。 */
export const updateAvailableSchema = z.object({ version: nonEmptyStringSchema }).strict()

export type UpdateAvailable = z.infer<typeof updateAvailableSchema>

/** 设备上可用的 agent 工具（broker 用登录 shell 的 PATH 检测）。 */
export const deviceToolsSchema = z.object({ codex: z.boolean(), claude: z.boolean() }).strict()

export type DeviceTools = z.infer<typeof deviceToolsSchema>

/** 设备在 tailnet 中的身份（broker 读取 `tailscale status --json` 的 Self）。 */
export const tailnetInfoSchema = z
  .object({ ip: nonEmptyStringSchema, name: nonEmptyStringSchema })
  .strict()

export type TailnetInfo = z.infer<typeof tailnetInfoSchema>

/** 设备列表项（GET /api/devices 与 /ws/ui 推送共用）。 */
export const deviceSummarySchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
    protocol: z.number().int().positive().optional(),
    status: deviceStatusSchema,
    lastSeenAt: timestampSchema.nullable(),
    metrics: metricsSchema.optional(),
    configRev: z.number().int().nonnegative().optional(),
    update: updateReceiptSchema.optional(),
    home: nonEmptyStringSchema.optional(),
    updateAvailable: updateAvailableSchema.optional(),
    tools: deviceToolsSchema.optional(),
    /** broker hello 上报的 tailnet 身份；未入网或旧 broker 时省略。 */
    tailnet: tailnetInfoSchema.optional(),
  })
  .strict()

export type DeviceSummary = z.infer<typeof deviceSummarySchema>
