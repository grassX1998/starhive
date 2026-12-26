import { z } from 'zod'

import { base64DecodedBytes, isStandardBase64 } from './base64.js'
import { MAX_BASE64_CHUNK_CHARS, MAX_PATH_CHARS, MAX_U32 } from './constants.js'
import { engineStatusMapSchema } from './engines.js'

import {
  areProjectPathsEqual,
  crossPlatformBasename,
  isAbsolutePath,
  isPosixAbsolutePath,
  isWindowsAbsolutePath,
  isWindowsPath,
  isWindowsUncPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
} from './pathUtils.js'

export {
  areProjectPathsEqual,
  base64DecodedBytes,
  crossPlatformBasename,
  isAbsolutePath,
  isPosixAbsolutePath,
  isStandardBase64,
  isWindowsAbsolutePath,
  isWindowsPath,
  isWindowsUncPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
}

/** 非空字符串。 */
export const nonEmptyStringSchema = z.string().min(1)

/** 全链路唯一来源信任模型：二元可信（trusted）与不可信（untrusted）。 */
export const SOURCE_TRUST_LEVELS = ['trusted', 'untrusted'] as const
export type SourceTrust = (typeof SOURCE_TRUST_LEVELS)[number]
export const sourceTrustSchema = z.enum(SOURCE_TRUST_LEVELS)

/** 3 天兼容窗口：将旧版 `T0`/`T1`/`T2` 或合法 `SourceTrust` 归一化为二元 `SourceTrust`。 */
export function parseLegacySourceTrust(value: unknown): SourceTrust | undefined {
  if (value === 'trusted' || value === 'T0') return 'trusted'
  if (value === 'untrusted' || value === 'T1' || value === 'T2') return 'untrusted'
  return undefined
}

/**
 * 判断路径是否为设备级隐藏系统工作区（`<brokerRoot>/state/device-workspace` 及其子路径）。
 * 用于前后端统一拦截与过滤，避免隐藏工作区混入常规托管项目列表。
 */
export function isHiddenDeviceWorkspacePath(rawPath: string, brokerRoot?: string): boolean {
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (norm === '') return false
  const lower = norm.toLowerCase()
  if (brokerRoot !== undefined && brokerRoot.trim() !== '') {
    const normRoot = brokerRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    const hiddenRoot = `${normRoot}/state/device-workspace`.toLowerCase()
    if (lower === hiddenRoot || lower.startsWith(`${hiddenRoot}/`)) return true
  }
  return /(?:^|\/)state\/device-workspace(?:\/|$)/.test(lower)
}

/**
 * 判断路径是否为受控 Bot 自定义 UI 工作区（`<brokerRoot>/bot-workspaces/<safeBotId>` 及其子路径）。
 * 拒绝 NUL 字符与 `.` / `..` 路径段，避免路径穿越误判。
 */
export function isBotUiWorkspacePath(rawPath: string, brokerRoot?: string): boolean {
  const norm = rawPath.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (norm === '' || norm.includes('\0')) return false
  if (norm.split('/').some(segment => segment === '.' || segment === '..')) return false
  const lower = norm.toLowerCase()
  if (brokerRoot !== undefined && brokerRoot.trim() !== '') {
    const normRoot = brokerRoot.trim().replace(/\\/g, '/').replace(/\/+$/, '')
    const base = `${normRoot}/bot-workspaces`.toLowerCase()
    if (lower.startsWith(`${base}/`)) {
      const rest = lower.slice(base.length + 1)
      if (rest.length > 0 && !rest.startsWith('/')) return true
    }
  }
  return /(?:^|\/)bot-workspaces\/[^/]+(?:\/|$)/.test(lower)
}

/**
 * 判断路径是否为 Starhive 内部隐藏系统工作区（设备隐藏工作区或 Bot UI 工作区）。
 * 用于前后端统一防污染（托管项目列表、项目筛选、L2 文件读拦截与点击路由）。
 */
export function isHiddenSystemWorkspacePath(rawPath: string, brokerRoot?: string): boolean {
  return isHiddenDeviceWorkspacePath(rawPath, brokerRoot) || isBotUiWorkspacePath(rawPath, brokerRoot)
}
/** 文件系统路径：非空、长度受限（不在此处判断绝对/相对，由 broker 结合 root 解析）。 */
export const filePathSchema = z.string().min(1).max(MAX_PATH_CHARS)

/**
 * 安全相对路径（Skill 附件等）：不得绝对（含 Windows 盘符前缀）、不得含 NUL/反斜杠/空段、
 * 不得含 `.` 或 `..` 段。是否为符号链接由 broker 写入时另做 lstat 拒绝。
 * 放在 common 供 rest 与 agentConfig 共用，避免两者互相引用。
 */
export const safeRelativePathSchema = z
  .string()
  .min(1)
  .max(MAX_PATH_CHARS)
  .refine(path => !path.startsWith('/'), { message: 'path must be relative' })
  .refine(path => !/^[A-Za-z]:/.test(path), {
    message: 'path must not start with a Windows drive prefix',
  })
  .refine(path => !path.includes('\0'), { message: 'path must not contain NUL' })
  .refine(path => !path.includes('\\'), { message: 'path must use POSIX separators' })
  .refine(path => path.split('/').every(segment => segment.length > 0), {
    message: 'path must not contain empty segments',
  })
  .refine(path => path.split('/').every(segment => segment !== '.' && segment !== '..'), {
    message: 'path must not contain . or .. segments',
  })

/** 不透明 id（uploadId / watchId / requestId / toolCallId）：非空、长度受限。 */
export const opaqueIdSchema = z.string().min(1).max(128)

/** sha256：64 位小写十六进制（fs.stat.sha256、fs.writeCommit.sha256 与制品 sha256 共用）。 */
export const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex chars')

/** 允许的 HTTP/HTTPS URL（用于 GitHub API 基址、制品直连下载等）。 */
export const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(value => {
    try {
      const parsed = new URL(value)
      return parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch {
      return false
    }
  }, 'must be a valid http(s) URL')

/** 允许的出口代理 URL（支持 http://、https://、socks5://、socks5h://）。 */
export const proxyUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine(value => {
    try {
      const parsed = new URL(value)
      return (
        (parsed.protocol === 'http:' ||
          parsed.protocol === 'https:' ||
          parsed.protocol === 'socks5:' ||
          parsed.protocol === 'socks5h:') &&
        parsed.hostname.length > 0
      )
    } catch {
      return false
    }
  }, 'must be a valid http(s) or socks5(h) proxy URL')

/** TCP/UDP 端口号（1..65535）。 */
export const portSchema = z.number().int().min(1).max(65535)

/** 标准 `{ ok: true }` 确认响应体。 */
export const okResponseSchema = z.object({ ok: z.literal(true) })

/**
 * 标准 base64（含 padding）且编码后长度不超过分块预算。
 * 用于 fs.read.data / fs.writeChunk.data / git.diffBase.data；允许空串（EOF 处读取）。
 */
export const base64DataSchema = z
  .string()
  .max(MAX_BASE64_CHUNK_CHARS)
  .refine(isStandardBase64, 'data must be standard base64')

/** fs.read / git.diffBase / agentConfig.blobGet 共用的分块响应。 */
export const chunkedDataResponseSchema = z
  .object({
    data: base64DataSchema,
    eof: z.boolean(),
    totalSize: z.number().int().nonnegative(),
  })
  .strict()

/** 无字段 body（ack）；strict，任何多余字段都会被拒绝。 */
export const emptyObjectSchema = z.object({}).strict()

/** ISO 8601 时间戳（UTC，带 Z）；协议内所有时间统一用它。 */
export const timestampSchema = z.string().datetime()

/** u32：channelId / connGen。 */
export const u32Schema = z.number().int().min(0).max(MAX_U32)

/** 单个磁盘分区/盘符容量指标。 */
export const diskMetricSchema = z
  .object({
    mount: nonEmptyStringSchema.max(256),
    totalBytes: z.number().int().nonnegative(),
    usedBytes: z.number().int().nonnegative(),
  })
  .strict()

export type DiskMetric = z.infer<typeof diskMetricSchema>

/** 心跳 metrics：cpu load、内存、磁盘、uptime 及可选跨平台扩展字段。 */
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
    /** 跨平台 CPU 利用率百分比（0..100，基于 os.cpus() 采样差分）。 */
    cpuPercent: z.number().finite().min(0).max(100).optional(),
    /** 逻辑 CPU 核数（os.cpus().length）。 */
    cpuCores: z.number().int().positive().optional(),
    /** 指标采样时间戳（ISO 8601 UTC）。 */
    sampledAt: timestampSchema.optional(),
    /** 可选多分区/多盘符容量明细（最多 8 个有效挂载点）。 */
    disks: z.array(diskMetricSchema).max(8).optional(),
  })
  .strict()

export type Metrics = z.infer<typeof metricsSchema>

/**
 * tmux 会话类型。opencode / agy 与 codex / claude 并列，是托管在 tmux 里的 TUI 会话；
 * 旧数据里的 shell/codex/claude 不受影响。
 */
export const SESSION_KINDS = ['shell', 'codex', 'claude', 'opencode', 'agy'] as const

export const sessionKindSchema = z.enum(SESSION_KINDS)

export type SessionKind = z.infer<typeof sessionKindSchema>

/**
 * 允许从 Web 新建的 tmux 会话类型：除 shell 外，同时支持 claude / opencode / agy / codex
 * 的 TUI 会话作为图形对话的备用入口。
 */
export const CREATABLE_SESSION_KINDS = ['shell', 'codex', 'claude', 'opencode', 'agy'] as const

export const creatableSessionKindSchema = z.enum(CREATABLE_SESSION_KINDS)

export type CreatableSessionKind = z.infer<typeof creatableSessionKindSchema>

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

/** 设备能力协商（hello.caps / PeerSummary.caps）。旧 broker 不上报，视为不支持任何新能力。 */
export const DEVICE_CAPS = ['fs', 'git', 'chat', 'tailnet-admin'] as const

export const deviceCapSchema = z.enum(DEVICE_CAPS)

export type DeviceCap = z.infer<typeof deviceCapSchema>

/** caps 列表；元素不重复，长度不超过全集。 */
export const deviceCapsSchema = z
  .array(deviceCapSchema)
  .max(DEVICE_CAPS.length)
  .refine(caps => new Set(caps).size === caps.length, 'caps must not repeat')

/** 设备是否声明了某项能力；caps 缺失（旧 broker）一律 false。 */
export function deviceHasCap(caps: readonly DeviceCap[] | undefined, cap: DeviceCap): boolean {
  return caps?.includes(cap) ?? false
}

/**
 * 设备上可用的 agent 工具（broker 用登录 shell 的 PATH 检测）。
 * opencode 为 v2 新增可选字段，agy 为 engines.v2 新增可选字段；旧 broker 只上报 {codex,claude}。
 */
export const deviceToolsSchema = z
  .object({
    codex: z.boolean(),
    claude: z.boolean(),
    opencode: z.boolean().optional(),
    agy: z.boolean().optional(),
    dsh: z.boolean().optional(),
    omo: z.boolean().optional(),
  })
  .strict()

export type DeviceTools = z.infer<typeof deviceToolsSchema>

/** 设备在 tailnet 中的身份（broker 读取 `tailscale status --json` 的 Self）。 */
export const tailnetInfoSchema = z
  .object({ ip: nonEmptyStringSchema, name: nonEmptyStringSchema })
  .strict()

export type TailnetInfo = z.infer<typeof tailnetInfoSchema>

/** 设备本地 Web 监听范围：仅本机 loopback 或同时监听 Tailnet IP（mesh.v1）。 */
export const WEB_BIND_MODES = ['loopback', 'tailnet'] as const
export const webBindModeSchema = z.enum(WEB_BIND_MODES)
export type WebBindMode = z.infer<typeof webBindModeSchema>

/** Web BFF 视角下与目标设备的连接方式（mesh.v1）。 */
export const PEER_LINK_MODES = ['local', 'direct', 'relay'] as const
export const peerLinkModeSchema = z.enum(PEER_LINK_MODES)
export type PeerLinkMode = z.infer<typeof peerLinkModeSchema>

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
    /** broker hello 上报的能力集合；旧 broker 省略（视为不支持 fs/git/chat）。 */
    caps: deviceCapsSchema.optional(),
    /** broker hello 上报的 tailnet 身份；未入网或旧 broker 时省略。 */
    tailnet: tailnetInfoSchema.optional(),
    /** broker 上报的三引擎安装状态；旧 broker 省略。 */
    engines: engineStatusMapSchema.optional(),
    /** mesh.v1：Peer 直连端口（0 或省略表示未启用）。 */
    peerPort: z.number().int().min(0).max(65535).optional(),
    /** mesh.v1：本地 Web 服务是否开启。 */
    webEnabled: z.boolean().optional(),
    /** mesh.v1：本地 Web 监听模式。 */
    webBind: webBindModeSchema.optional(),
    /** mesh.v1：本地 Web 端口。 */
    webPort: portSchema.optional(),
    /** mesh.v1：当前入口节点到达该设备的连接方式。 */
    linkMode: peerLinkModeSchema.optional(),
  })
  .strict()

export type DeviceSummary = z.infer<typeof deviceSummarySchema>

/** 项目 = 设备 + 文件夹绝对路径（v2 项目工作区；GET /api/projects 与 /ws/ui 推送共用）。 */
export const projectSchema = z
  .object({
    deviceId: nonEmptyStringSchema,
    /** 规范化绝对路径：已去尾部 `/`（根 `/` 保留），`~` 不展开。 */
    path: nonEmptyStringSchema,
    addedAt: timestampSchema,
  })
  .strict()

export type Project = z.infer<typeof projectSchema>

/** broker 可调参数（推送到设备并经 config.applied 确认；REST /api/config 与 broker hello 共用）。 */
export const brokerConfigParamsSchema = z
  .object({
    heartbeatIntervalMs: z.number().int().positive().optional(),
    onlineTimeoutMs: z.number().int().positive().optional(),
    maxWsBufferedBytes: z.number().int().positive().optional(),
  })
  .strict()

export const brokerConfigSchema = z
  .object({
    rev: z.number().int().nonnegative(),
    params: brokerConfigParamsSchema,
  })
  .strict()

/**
 * 后台唤醒轮（event Turn）自主处理档位（PR 1 仅开放 off / l0，全局默认 l0）：
 * - `l0`：允许在无外部污点、未超深度与预算上限时，对本机或 trusted 节点自主发起只读核查（explore/plan）或向本 Bot 名下只读任务追加问题；
 * - `off`：关闭该 Bot 或项目的后台 L0 自动派发/追加，全部降级为「待你拍板」。
 */
export const EVENT_TURN_AUTONOMY_MODES = ['off', 'l0'] as const
export const eventTurnAutonomyModeSchema = z.enum(EVENT_TURN_AUTONOMY_MODES)
export type EventTurnAutonomyMode = z.infer<typeof eventTurnAutonomyModeSchema>
