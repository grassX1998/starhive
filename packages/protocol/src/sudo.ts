import { z } from 'zod'

const nonEmptyString = z.string().min(1)

/** 可用的本地免密 sudo 后端类型。 */
export const sudoBackendKindSchema = z.enum(['sudod', 'sudo-n', 'none'])
export type SudoBackendKind = z.infer<typeof sudoBackendKindSchema>

/** 远程 sudo.exec 预设白名单档位（默认 `none`，严格 Default Deny）。 */
export const sudoRemoteProfileSchema = z.enum(['none', 'readonly-diag', 'service-ops', 'custom'])
export type SudoRemoteProfile = z.infer<typeof sudoRemoteProfileSchema>

/** 操作系统级隔离能力上报。 */
export const sudoOsIsolationSchema = z.enum(['systemd+child-mntns', 'systemd-only', 'none'])
export type SudoOsIsolation = z.infer<typeof sudoOsIsolationSchema>

/** 结构化远程 sudo.exec 白名单规则（精准约束命令、子命令、旗标、参数与路径）。 */
export const sudoRemoteRuleSchema = z
  .object({
    /** 可选规则标识（写入审计日志 `matchedRule`）。 */
    id: nonEmptyString.max(128).optional(),
    /** 精确裸命令名（不含 `/`）或受信任系统绝对路径（root 属主且非 group/other 可写）。 */
    command: nonEmptyString.max(256),
    /** 严格匹配的固定子命令列表（若设置则要求首个参数命中其一）。 */
    subcommands: z.array(nonEmptyString.max(64)).max(64).optional(),
    /** 允许的旗标白名单（如 `-u`、`--no-pager`）。 */
    allowedFlags: z.array(nonEmptyString.max(64)).max(128).optional(),
    /** 显式禁止的旗标列表（叠加在全局高危旗标禁令之上）。 */
    deniedFlags: z.array(nonEmptyString.max(64)).max(128).optional(),
    /** 位置参数与旗标值的正则白名单（全串匹配）。 */
    allowedArgPatterns: z.array(nonEmptyString.max(256)).max(64).optional(),
    /** 是否允许路径类参数（默认 false，严禁任意文件读取）。 */
    allowPaths: z.boolean().optional(),
    /** 允许的路径前缀白名单（仅在 `allowPaths: true` 时生效，且仍受敏感路径护栏约束）。 */
    allowedPathPrefixes: z.array(nonEmptyString.max(256)).max(64).optional(),
    /** 是否精准放行单独的 `/` 根挂载点参数（如 `df -h /`，默认 false）。 */
    allowRootMountArg: z.boolean().optional(),
    /** 是否允许远程自定义 `cwd`（默认 false，拒绝非空 `cwd`）。 */
    allowCustomCwd: z.boolean().optional(),
  })
  .strict()
export type SudoRemoteRule = z.infer<typeof sudoRemoteRuleSchema>

/** 单节点本地 sudo 策略（`sudod` 存 `/etc/starhive-sudod/sudo-policy.json`，回退 `sudo-n` 存 `<root>/state/sudo-policy.json`）。 */
export const sudoPolicySchema = z
  .object({
    /** 是否启用受控免密 sudo（默认 false，需由本机管理员显式 Opt-in 开启）。 */
    enabled: z.boolean().default(false),
    /** 是否允许域内活跃入域节点远程调用本机 `sudo.exec`（默认 false，严格 Default Deny）。 */
    allowRemote: z.boolean().default(false),
    /** 远程结构化白名单预设（默认 `none`；开启 `allowRemote` 后须配置 `remoteProfile` 或 `remoteRules`）。 */
    remoteProfile: sudoRemoteProfileSchema.optional(),
    /** 配合 `remoteProfile: 'service-ops'` 使用的允许远程启停服务列表（硬禁止 `starhive-sudod`）。 */
    remoteAllowedServices: z.array(nonEmptyString.max(128)).max(100).optional(),
    /** 自定义结构化远程白名单规则（用于 `custom` 或在预设之上叠加）。 */
    remoteRules: z.array(sudoRemoteRuleSchema).max(100).optional(),
    /** Linux 子进程级 mount namespace 隔离（远程强制启用；本机默认启用，可显式设为 false 支持本机 mount 维护）。 */
    childMountIsolation: z.boolean().optional(),
    /** 本机 `sudo.exec` 可选命令名白名单（为空/省略表示本机不限命令名；远程不再使用该字段放行）。 */
    allowedCommands: z.array(nonEmptyString).max(200).optional(),
    /** 可选拒绝模式（子串或正则表达式字符串，本机与远程均命中即拒绝并记审计日志）。 */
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
    remoteProfile: sudoRemoteProfileSchema,
    remoteRulesCount: z.number().int().nonnegative(),
    remoteAllowedServicesCount: z.number().int().nonnegative(),
    legacyUnrestrictedRemoteBlocked: z.boolean(),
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
    osIsolation: sudoOsIsolationSchema,
    unitNeedsRefresh: z.boolean(),
    legacyUnrestrictedRemoteBlocked: z.boolean(),
    socketPath: z.string().optional(),
    policySummary: sudoPolicySummarySchema,
  })
  .strict()
export type SudoStatusResponse = z.infer<typeof sudoStatusResponseSchema>

/** `sudo.exec` 请求体：`argv`（推荐，无 shell 注入）与 `shell`（仅限本机，经 `/bin/sh -c`）二选一。 */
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

/** 单条不可跳过审计日志记录（`/var/log/starhive-sudod/sudo-audit.jsonl` 或 `<root>/state/sudo-audit.jsonl`）。 */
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
    matchedRule: z.string().max(128).optional(),
    denialCode: z.string().max(64).optional(),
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
