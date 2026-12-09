import { z } from 'zod'

const nonEmptyString = z.string().min(1)

/** 可用的本地免密 sudo 后端类型。 */
export const sudoBackendKindSchema = z.enum(['sudod', 'sudo-n', 'none'])
export type SudoBackendKind = z.infer<typeof sudoBackendKindSchema>

/** 单节点本地 sudo 策略（存储于 `<root>/state/sudo-policy.json`）。 */
export const sudoPolicySchema = z
  .object({
    /** 是否启用受控免密 sudo（默认 false，需由本机管理员显式 Opt-in 开启）。 */
    enabled: z.boolean().default(false),
    /** 是否允许域内 `root` / `trusted` 节点远程调用本机 `sudo.exec`（默认 true）。 */
    allowRemote: z.boolean().default(true),
    /** 可选命令名白名单（为空/省略表示不限命令名；仅匹配可执行文件名或首词）。 */
    allowedCommands: z.array(nonEmptyString).max(200).optional(),
    /** 可选拒绝模式（子串或正则表达式字符串，命中即拒绝并记审计日志）。 */
    deniedPatterns: z.array(nonEmptyString).max(200).optional(),
    /** 默认单次执行超时（毫秒，默认 60_000）。 */
    defaultTimeoutMs: z.number().int().min(1_000).max(600_000).optional(),
    /** 允许的最大单次执行超时（毫秒，默认 300_000）。 */
    maxTimeoutMs: z.number().int().min(1_000).max(1_800_000).optional(),
  })
  .strict()
export type SudoPolicy = z.infer<typeof sudoPolicySchema>

export const sudoPolicySummarySchema = z
  .object({
    allowedCommandsCount: z.number().int().nonnegative(),
    deniedPatternsCount: z.number().int().nonnegative(),
    defaultTimeoutMs: z.number().int().positive(),
    maxTimeoutMs: z.number().int().positive(),
  })
  .strict()
export type SudoPolicySummary = z.infer<typeof sudoPolicySummarySchema>

/** `sudo.status` 响应：描述当前节点的免密 sudo 就绪状态与策略摘要。 */
export const sudoStatusResponseSchema = z
  .object({
    supported: z.boolean(),
    platform: nonEmptyString,
    enabled: z.boolean(),
    allowRemote: z.boolean(),
    backend: sudoBackendKindSchema,
    daemonConnected: z.boolean(),
    sudoersReady: z.boolean(),
    noNewPrivilegesBlocked: z.boolean(),
    socketPath: z.string().optional(),
    policySummary: sudoPolicySummarySchema,
  })
  .strict()
export type SudoStatusResponse = z.infer<typeof sudoStatusResponseSchema>

/** `sudo.exec` 请求体：`argv`（推荐，无 shell 注入）与 `shell`（经 `/bin/sh -c`）二选一。 */
export const sudoExecRequestSchema = z
  .object({
    argv: z.array(z.string().min(1)).min(1).max(256).optional(),
    shell: z.string().min(1).max(32_768).optional(),
    cwd: z.string().min(1).max(4_096).optional(),
    timeoutMs: z.number().int().min(1_000).max(1_800_000).optional(),
    reason: z.string().max(512).optional(),
  })
  .strict()
  .refine(v => (v.argv !== undefined) !== (v.shell !== undefined), {
    message: '必须且只能提供 argv 或 shell 其中之一',
  })
export type SudoExecRequest = z.infer<typeof sudoExecRequestSchema>

/** `sudo.exec` 响应体。 */
export const sudoExecResponseSchema = z
  .object({
    auditId: nonEmptyString,
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    truncated: z.boolean(),
    durationMs: z.number().int().nonnegative(),
    backend: z.enum(['sudod', 'sudo-n']),
  })
  .strict()
export type SudoExecResponse = z.infer<typeof sudoExecResponseSchema>

/** 单条不可跳过审计日志记录（`<root>/state/sudo-audit.jsonl`）。 */
export const sudoAuditEntrySchema = z
  .object({
    id: nonEmptyString,
    ts: nonEmptyString,
    source: z.enum(['local', 'remote']),
    callerDeviceId: nonEmptyString,
    callerRole: z.string(),
    backend: sudoBackendKindSchema,
    command: z.string(),
    cwd: z.string().optional(),
    reason: z.string().optional(),
    decision: z.enum(['allowed', 'denied']),
    exitCode: z.number().int().nullable().optional(),
    signal: z.string().nullable().optional(),
    durationMs: z.number().int().nonnegative().optional(),
    error: z.string().optional(),
  })
  .strict()
export type SudoAuditEntry = z.infer<typeof sudoAuditEntrySchema>

export const sudoAuditRequestSchema = z
  .object({
    limit: z.number().int().min(1).max(200).optional(),
  })
  .strict()
export type SudoAuditRequest = z.infer<typeof sudoAuditRequestSchema>

export const sudoAuditResponseSchema = z
  .object({
    entries: z.array(sudoAuditEntrySchema),
  })
  .strict()
export type SudoAuditResponse = z.infer<typeof sudoAuditResponseSchema>
