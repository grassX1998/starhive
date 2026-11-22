import { z } from 'zod'

import {
  base64DataSchema,
  chunkedDataResponseSchema,
  creatableSessionKindSchema,
  deviceCapsSchema,
  deviceToolsSchema,
  emptyObjectSchema,
  execExitReasonSchema,
  execStreamSchema,
  filePathSchema,
  metricsSchema,
  nonEmptyStringSchema,
  opaqueIdSchema,
  projectDeviceToolsWithoutSystemEngines,
  sessionInfoSchema,
  sessionKindSchema,
  sha256HexSchema,
  tailnetInfoSchema,
  termClosedReasonSchema,
  updatePhaseSchema,
  updateReceiptSchema,
  u32Schema,
  type DeviceCap,
  type DeviceTools,
  type TailnetInfo,
  type UpdateReceipt,
} from './common.js'
import {
  MAX_BASE64_CHUNK_CHARS,
  MAX_COMMIT_MESSAGE_CHARS,
  MAX_EDITABLE_FILE_BYTES,
  MAX_FS_WATCHES_PER_DEVICE,
  MAX_GIT_PATHS,
  FS_CHUNK_BYTES,
} from './constants.js'
import {
  agentConfigAppliedBodySchema,
  agentConfigApplyBodySchema,
  agentConfigBlobGetBodySchema,
  agentConfigBlobGetResponseSchema,
  agentConfigModelTestBodySchema,
  agentConfigModelTestResponseSchema,
  agentConfigScanBlobGetBodySchema,
  agentConfigScanBlobGetResponseSchema,
  agentConfigScanBodySchema,
  importScanSchema,
} from './agentConfig.js'
import {
  enginesEnsureBodySchema,
  enginesStatusBodySchema,
  engineStatusMapSchema,
  projectEngineStatusMapWithoutSystemEngines,
  type EngineStatusMap,
} from './engines.js'
import { hasEnginesV2, isBrokerFeature, type BrokerFeature } from './features.js'
import {
  chatAnswerBodySchema,
  chatApproveAnyBodySchema,
  chatArchiveBodySchema,
  chatBlobGetBodySchema,
  chatBlobGetResponseSchema,
  chatCatalogBodySchema,
  chatCatalogResponseSchema,
  chatChildHistoryBodySchema,
  chatChildHistoryResponseSchema,
  chatCloseBodySchema,
  chatCompactBodySchema,
  chatCreateBodySchema,
  chatCreateResponseSchema,
  chatDiffBodySchema,
  chatDiffResponseSchema,
  chatHistoryBodySchema,
  chatHistoryResponseSchema,
  chatEventBodySchema,
  chatExportBodySchema,
  chatExportResponseSchema,
  chatForkBodySchema,
  chatForkResponseSchema,
  chatInterruptBodySchema,
  chatListBodySchema,
  chatListResponseSchema,
  chatMcpBodySchema,
  chatMcpResponseSchema,
  chatQueueEditBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRevertResponseSchema,
  chatRewindFilesBodySchema,
  chatRewindFilesResponseSchema,
  chatSendAnyBodySchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  chatSubscribeBodySchema,
  chatSubscribeResponseSchema,
  chatUnsubscribeBodySchema,
} from './chat.js'
import type { ProtocolError } from './errors.js'
import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type FrameId,
  type ParseResult,
} from './frames.js'

/** 空 ack：broker 对无返回值的 req 回 `{}`。 */
export const ackBodySchema = emptyObjectSchema

export const heartbeatBodySchema = z
  .object({
    metrics: metricsSchema,
    /** 三引擎安装状态；旧 broker 省略。 */
    engines: engineStatusMapSchema.optional(),
  })
  .strict()

export const helloBodySchema = z
  .object({
    protocol: z.number().int().positive(),
    version: nonEmptyStringSchema,
    hostname: nonEmptyStringSchema,
    os: nonEmptyStringSchema,
    arch: nonEmptyStringSchema,
    /** 设备用户 home 目录（Web 新建会话的默认工作目录）。 */
    home: nonEmptyStringSchema.optional(),
    tools: deviceToolsSchema.optional(),
    /** 设备支持的新能力（fs/git/chat）；旧 broker 省略，视为不支持。 */
    caps: deviceCapsSchema.optional(),
    /** 设备 tailnet 身份；未安装/未入网时为 null，旧 broker 省略。 */
    tailnet: tailnetInfoSchema.nullable().optional(),
    /** 三引擎安装状态；旧 broker 省略，只有协商 engines.v1 后上报。 */
    engines: engineStatusMapSchema.optional(),
    update: updateReceiptSchema.optional(),
  })
  .strict()

export type BrokerHelloBody = z.infer<typeof helloBodySchema>

export interface BrokerHelloData {
  protocol: number
  version: string
  hostname: string
  os: string
  arch: string
  home?: string
  tools?: DeviceTools
  caps?: readonly DeviceCap[]
  tailnet?: TailnetInfo | null
  update?: UpdateReceipt
  engines?: EngineStatusMap
}

/**
 * 按 WS 升级头协商结果构造首个 hello body（发送端与兼容测试共用）。
 *
 * - `chat.v2`：才在 caps 里声明 `chat`（并允许后续 chat op）。
 * - `engines.v1`：才上报 `engines`；再协商 `engines.v2` 才带系统引擎 `agy` 键（A4）。
 * - 未协商时输出与旧 broker 完全一致（无 engines、caps 不含新增能力）。
 */
export function buildBrokerHelloBody(
  negotiated: readonly string[],
  data: BrokerHelloData,
): BrokerHelloBody {
  const has = (feature: BrokerFeature): boolean =>
    negotiated.some(value => value === feature && isBrokerFeature(value))
  const caps = new Set<DeviceCap>(data.caps ?? [])
  // chat.v3 表示能解析 v3 形状，隐含支持对话能力。
  if (has('chat.v2') || has('chat.v3')) caps.add('chat')
  const body: BrokerHelloBody = {
    protocol: data.protocol,
    version: data.version,
    hostname: data.hostname,
    os: data.os,
    arch: data.arch,
    ...(data.home === undefined ? {} : { home: data.home }),
    ...(data.tools === undefined
      ? {}
      : {
          tools: hasEnginesV2(negotiated)
            ? data.tools
            : projectDeviceToolsWithoutSystemEngines(data.tools),
        }),
    ...(caps.size === 0 ? {} : { caps: [...caps] }),
    ...(data.tailnet === undefined ? {} : { tailnet: data.tailnet }),
    ...(data.update === undefined ? {} : { update: data.update }),
    ...(has('engines.v1') && data.engines !== undefined
      ? { engines: projectEnginesForNegotiated(negotiated, data.engines) }
      : {}),
  }
  return helloBodySchema.parse(body)
}

export type BrokerHeartbeatBody = z.infer<typeof heartbeatBodySchema>

export interface BrokerHeartbeatData {
  metrics: z.infer<typeof metricsSchema>
  engines?: EngineStatusMap
}

/**
 * 按协商结果裁剪引擎状态：未协商 `engines.v2` 时去掉系统引擎键（A4）。
 * hello / heartbeat / `engines.status` 共用。
 */
export function projectEnginesForNegotiated(
  negotiated: readonly string[],
  engines: EngineStatusMap,
): EngineStatusMap {
  return hasEnginesV2(negotiated) ? engines : projectEngineStatusMapWithoutSystemEngines(engines)
}

/** 按协商结果构造 heartbeat body；未协商 engines.v1 时保持旧形状。 */
export function buildBrokerHeartbeatBody(
  negotiated: readonly string[],
  data: BrokerHeartbeatData,
): BrokerHeartbeatBody {
  const reportEngines = negotiated.includes('engines.v1')
  const body: BrokerHeartbeatBody = {
    metrics: data.metrics,
    ...(reportEngines && data.engines !== undefined
      ? { engines: projectEnginesForNegotiated(negotiated, data.engines) }
      : {}),
  }
  return heartbeatBodySchema.parse(body)
}

/** broker 可调参数（推送到设备并经 config.applied 确认）。 */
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
 * hello 回执：gateway → broker。形状与旧版一致；能力协商改在 WS 升级头完成
 * （features.ts 的 `x-starhive-features`），不再改动本帧。
 */
export const helloResponseSchema = z
  .object({
    connGen: u32Schema,
    config: brokerConfigSchema,
  })
  .strict()

export const execStartBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    cmd: nonEmptyStringSchema,
    cwd: nonEmptyStringSchema.optional(),
    timeoutMs: z.number().int().positive().optional(),
    env: z.record(z.string(), z.string()).optional(),
  })
  .strict()

export const execStartResponseSchema = z.object({ execId: nonEmptyStringSchema }).strict()

export const execKillBodySchema = z.object({ execId: nonEmptyStringSchema }).strict()

export const execOutputBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    stream: execStreamSchema,
    data: z.string(),
    truncated: z.boolean().optional(),
  })
  .strict()

export const execExitBodySchema = z
  .object({
    execId: nonEmptyStringSchema,
    code: z.number().int().nullable(),
    signal: z.string().nullable(),
    reason: execExitReasonSchema,
  })
  .strict()

export const sessionListBodySchema = z.object({}).strict()

export const sessionListResponseSchema = z.object({ sessions: z.array(sessionInfoSchema) }).strict()

export const sessionCreateBodySchema = z
  .object({
    kind: creatableSessionKindSchema,
    cwd: nonEmptyStringSchema,
    name: nonEmptyStringSchema.optional(),
  })
  .strict()

export const sessionCreateResponseSchema = z.object({ session: sessionInfoSchema }).strict()

export const sessionKillBodySchema = z.object({ name: nonEmptyStringSchema }).strict()

export const termOpenBodySchema = z
  .object({
    channel: u32Schema,
    session: nonEmptyStringSchema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const termResizeBodySchema = z
  .object({
    channel: u32Schema,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  })
  .strict()

export const termCloseBodySchema = z.object({ channel: u32Schema }).strict()

export const termClosedBodySchema = z
  .object({
    channel: u32Schema,
    reason: termClosedReasonSchema,
  })
  .strict()

export const brokerUpdateBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    version: nonEmptyStringSchema,
  })
  .strict()

export const updateProgressBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    phase: updatePhaseSchema,
    detail: z.string().optional(),
  })
  .strict()

export const updateFailedBodySchema = z
  .object({
    updateId: nonEmptyStringSchema,
    phase: updatePhaseSchema,
    detail: z.string().optional(),
  })
  .strict()

export const configUpdateBodySchema = z
  .object({
    rev: z.number().int().nonnegative(),
    params: brokerConfigParamsSchema,
  })
  .strict()

export const configAppliedBodySchema = z.object({ rev: z.number().int().nonnegative() }).strict()

// ---------------------------------------------------------------------------
// fs.*（broker 侧；UI 侧在 ui.ts 内追加 deviceId）
// ---------------------------------------------------------------------------

/** 毫秒时间戳（Unix epoch）。 */
export const mtimeMsSchema = z.number().int().nonnegative()

/** 文件权限位（含 setuid/setgid/sticky）。 */
export const fileModeSchema = z.number().int().min(0).max(0o7777)

export const FS_ENTRY_TYPES = ['file', 'dir', 'symlink'] as const

export const fsEntryTypeSchema = z.enum(FS_ENTRY_TYPES)

export const fsEntrySchema = z
  .object({
    name: nonEmptyStringSchema,
    type: fsEntryTypeSchema,
    size: z.number().int().nonnegative(),
    mtimeMs: mtimeMsSchema,
  })
  .strict()

export const fsListBodySchema = z.object({ path: filePathSchema }).strict()

export const fsListResponseSchema = z.object({ entries: z.array(fsEntrySchema) }).strict()

export const fsStatBodySchema = z.object({ path: filePathSchema }).strict()

export const fsStatResponseSchema = z
  .object({
    type: fsEntryTypeSchema,
    size: z.number().int().nonnegative(),
    mtimeMs: mtimeMsSchema,
    mode: fileModeSchema,
    /** 首块含 NUL 或疑似二进制；二进制与超限文件只读。 */
    isBinary: z.boolean(),
    /** 仅当 size <= MAX_EDITABLE_FILE_BYTES 时计算，否则省略。 */
    sha256: sha256HexSchema.optional(),
  })
  .strict()

/**
 * 分块读取。offset 省略按 0；length 省略由 broker 取至多 FS_CHUNK_BYTES。
 * data 为原始字节的标准 base64，编码后长度由 schema 限制在帧预算内。
 */
export const fsReadBodySchema = z
  .object({
    path: filePathSchema,
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().max(FS_CHUNK_BYTES).optional(),
  })
  .strict()

export const fsReadResponseSchema = chunkedDataResponseSchema

/** 新建的保存上传：baseSha256 为 null 表示新建文件。 */
export const fsWriteBeginBodySchema = z
  .object({
    path: filePathSchema,
    baseSha256: sha256HexSchema.nullable(),
    size: z.number().int().nonnegative().max(MAX_EDITABLE_FILE_BYTES),
  })
  .strict()

export const fsWriteBeginResponseSchema = z.object({ uploadId: opaqueIdSchema }).strict()

/** 分块上传：offset 为原始字节偏移，data 为 base64（不允许空块）。 */
export const fsWriteChunkBodySchema = z
  .object({
    uploadId: opaqueIdSchema,
    offset: z.number().int().nonnegative(),
    data: base64DataSchema.refine(value => value.length > 0, 'chunk must not be empty'),
  })
  .strict()

/**
 * 提交：broker 复核当前文件 sha256 与 writeBegin.baseSha256 一致后才原子替换。
 * 不一致返回 CONFLICT（不覆盖），Web 拉远端内容进入冲突对比。
 */
export const fsWriteCommitBodySchema = z.object({ uploadId: opaqueIdSchema }).strict()

export const fsWriteCommitResponseSchema = z
  .object({
    sha256: sha256HexSchema,
    mtimeMs: mtimeMsSchema,
  })
  .strict()

export const fsWriteAbortBodySchema = z.object({ uploadId: opaqueIdSchema }).strict()

export const fsMkdirBodySchema = z
  .object({
    path: filePathSchema,
    recursive: z.boolean().optional(),
  })
  .strict()

export const fsRenameBodySchema = z
  .object({
    from: filePathSchema,
    to: filePathSchema,
  })
  .strict()

export const fsDeleteBodySchema = z
  .object({
    path: filePathSchema,
    recursive: z.boolean().optional(),
  })
  .strict()

/** fs.watch 首版只监听已打开的文件；每设备上限 MAX_FS_WATCHES_PER_DEVICE。 */
export const fsWatchBodySchema = z.object({ path: filePathSchema }).strict()

export const fsWatchResponseSchema = z.object({ watchId: opaqueIdSchema }).strict()

export const fsUnwatchBodySchema = z.object({ watchId: opaqueIdSchema }).strict()

export const FS_CHANGE_KINDS = ['modified', 'created', 'deleted', 'renamed'] as const

export const fsChangeKindSchema = z.enum(FS_CHANGE_KINDS)

/** 文件变化事件（150ms 防抖后由 broker 推送）。 */
export const fsChangedBodySchema = z
  .object({
    watchId: opaqueIdSchema,
    path: filePathSchema,
    kind: fsChangeKindSchema,
  })
  .strict()

/** 供实现方断言：base64 分块字符上限由常量统一给出。 */
export const FS_CHUNK_BASE64_CHARS = MAX_BASE64_CHUNK_CHARS

/** 供实现方断言：单设备 watch 上限。 */
export const FS_WATCH_LIMIT = MAX_FS_WATCHES_PER_DEVICE

// ---------------------------------------------------------------------------
// git.*（broker 侧；UI 侧在 ui.ts 内追加 deviceId）
// ---------------------------------------------------------------------------

/** git 状态项（index / workingTree 各一）。`unmodified` 对应 porcelain 的空格。 */
export const GIT_STATUSES = [
  'unmodified',
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'ignored',
  'conflicted',
  'typeChanged',
] as const

export const gitStatusSchema = z.enum(GIT_STATUSES)

export type GitStatus = z.infer<typeof gitStatusSchema>

/** 面向 Web 的变更分类（人话映射的枚举，不含 unmodified/ignored）。 */
export const GIT_CHANGE_KINDS = [
  'modified',
  'added',
  'deleted',
  'renamed',
  'copied',
  'untracked',
  'conflicted',
  'typeChanged',
] as const

export const gitChangeKindSchema = z.enum(GIT_CHANGE_KINDS)

export const gitChangeSchema = z
  .object({
    path: filePathSchema,
    /** 重命名/复制时的原路径。 */
    origPath: filePathSchema.optional(),
    index: gitStatusSchema,
    workingTree: gitStatusSchema,
    kind: gitChangeKindSchema,
  })
  .strict()

export const gitStatusBodySchema = z.object({ root: filePathSchema }).strict()

export const gitStatusResponseSchema = z
  .object({
    /** detached HEAD 时为 null。 */
    branch: z.string().min(1).nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    upstream: nonEmptyStringSchema.optional(),
    changes: z.array(gitChangeSchema),
  })
  .strict()

export const GIT_DIFF_REFS = ['HEAD', 'INDEX'] as const

export const gitDiffRefSchema = z.enum(GIT_DIFF_REFS)

/** 分块 diff：HEAD 为工作区对 HEAD，INDEX 为工作区对暂存区。 */
export const gitDiffBaseBodySchema = z
  .object({
    root: filePathSchema,
    path: filePathSchema,
    ref: gitDiffRefSchema,
    offset: z.number().int().nonnegative().optional(),
    length: z.number().int().positive().max(FS_CHUNK_BYTES).optional(),
  })
  .strict()

export const gitDiffBaseResponseSchema = chunkedDataResponseSchema

export const gitPathsSchema = z.array(filePathSchema).min(1).max(MAX_GIT_PATHS)

export const gitStageBodySchema = z
  .object({
    root: filePathSchema,
    paths: gitPathsSchema,
  })
  .strict()

export const gitUnstageBodySchema = gitStageBodySchema

export const gitDiscardBodySchema = gitStageBodySchema

export const gitCommitBodySchema = z
  .object({
    root: filePathSchema,
    message: z.string().min(1).max(MAX_COMMIT_MESSAGE_CHARS),
  })
  .strict()

export const gitBranchSchema = z
  .object({
    name: nonEmptyStringSchema,
    current: z.boolean(),
    /** 远端分支（如 origin/main）。 */
    remote: z.boolean().optional(),
  })
  .strict()

export const gitBranchesBodySchema = z.object({ root: filePathSchema }).strict()

export const gitBranchesResponseSchema = z
  .object({
    current: z.string().min(1).nullable(),
    branches: z.array(gitBranchSchema),
  })
  .strict()

export const gitCheckoutBodySchema = z
  .object({
    root: filePathSchema,
    branch: nonEmptyStringSchema,
  })
  .strict()

/** 供实现方断言：单次批量 git 操作的路径上限。 */
export const GIT_PATH_LIMIT = MAX_GIT_PATHS

export const brokerDirections = ['broker->gateway', 'gateway->broker'] as const

export type BrokerDirection = (typeof brokerDirections)[number]

export type BrokerOpKind = 'req' | 'evt'

export interface BrokerOpDef {
  kind: BrokerOpKind
  direction: BrokerDirection
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/**
 * broker⇄gateway op 全集。direction 表示发起方向：
 * req 的发起方即 direction 左侧；evt 只由 direction 左侧发出。
 */
export const brokerOps = {
  hello: {
    kind: 'req',
    direction: 'broker->gateway',
    body: helloBodySchema,
    response: helloResponseSchema,
  },
  heartbeat: {
    kind: 'req',
    direction: 'broker->gateway',
    body: heartbeatBodySchema,
    response: ackBodySchema,
  },
  'exec.start': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execStartBodySchema,
    response: execStartResponseSchema,
  },
  'exec.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: execKillBodySchema,
    response: ackBodySchema,
  },
  'session.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionListBodySchema,
    response: sessionListResponseSchema,
  },
  'session.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionCreateBodySchema,
    response: sessionCreateResponseSchema,
  },
  'session.kill': {
    kind: 'req',
    direction: 'gateway->broker',
    body: sessionKillBodySchema,
    response: ackBodySchema,
  },
  'term.open': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termOpenBodySchema,
    response: ackBodySchema,
  },
  'term.resize': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termResizeBodySchema,
    response: ackBodySchema,
  },
  'term.close': {
    kind: 'req',
    direction: 'gateway->broker',
    body: termCloseBodySchema,
    response: ackBodySchema,
  },
  'broker.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: brokerUpdateBodySchema,
    response: ackBodySchema,
  },
  'config.update': {
    kind: 'req',
    direction: 'gateway->broker',
    body: configUpdateBodySchema,
    response: ackBodySchema,
  },
  'exec.output': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execOutputBodySchema,
  },
  'exec.exit': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: execExitBodySchema,
  },
  'term.closed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: termClosedBodySchema,
  },
  'update.progress': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateProgressBodySchema,
  },
  'update.failed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: updateFailedBodySchema,
  },
  'config.applied': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: configAppliedBodySchema,
  },
  'fs.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsListBodySchema,
    response: fsListResponseSchema,
  },
  'fs.stat': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsStatBodySchema,
    response: fsStatResponseSchema,
  },
  'fs.read': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsReadBodySchema,
    response: fsReadResponseSchema,
  },
  'fs.writeBegin': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteBeginBodySchema,
    response: fsWriteBeginResponseSchema,
  },
  'fs.writeChunk': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteChunkBodySchema,
    response: ackBodySchema,
  },
  'fs.writeCommit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteCommitBodySchema,
    response: fsWriteCommitResponseSchema,
  },
  'fs.writeAbort': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWriteAbortBodySchema,
    response: ackBodySchema,
  },
  'fs.mkdir': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsMkdirBodySchema,
    response: ackBodySchema,
  },
  'fs.rename': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsRenameBodySchema,
    response: ackBodySchema,
  },
  'fs.delete': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsDeleteBodySchema,
    response: ackBodySchema,
  },
  'fs.watch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsWatchBodySchema,
    response: fsWatchResponseSchema,
  },
  'fs.unwatch': {
    kind: 'req',
    direction: 'gateway->broker',
    body: fsUnwatchBodySchema,
    response: ackBodySchema,
  },
  'fs.changed': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: fsChangedBodySchema,
  },
  'git.status': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitStatusBodySchema,
    response: gitStatusResponseSchema,
  },
  'git.diffBase': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitDiffBaseBodySchema,
    response: gitDiffBaseResponseSchema,
  },
  'git.stage': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitStageBodySchema,
    response: ackBodySchema,
  },
  'git.unstage': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitUnstageBodySchema,
    response: ackBodySchema,
  },
  'git.discard': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitDiscardBodySchema,
    response: ackBodySchema,
  },
  'git.commit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitCommitBodySchema,
    response: ackBodySchema,
  },
  'git.branches': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitBranchesBodySchema,
    response: gitBranchesResponseSchema,
  },
  'git.checkout': {
    kind: 'req',
    direction: 'gateway->broker',
    body: gitCheckoutBodySchema,
    response: ackBodySchema,
  },
  'chat.create': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCreateBodySchema,
    response: chatCreateResponseSchema,
  },
  'chat.list': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatListBodySchema,
    response: chatListResponseSchema,
  },
  'chat.send': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSendAnyBodySchema,
    response: ackBodySchema,
  },
  'chat.interrupt': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatInterruptBodySchema,
    response: ackBodySchema,
  },
  'chat.approve': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatApproveAnyBodySchema,
    response: ackBodySchema,
  },
  'chat.answer': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatAnswerBodySchema,
    response: ackBodySchema,
  },
  'chat.setModel': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSetModelBodySchema,
    response: ackBodySchema,
  },
  'chat.queueEdit': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatQueueEditBodySchema,
    response: ackBodySchema,
  },
  'chat.setMode': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSetModeBodySchema,
    response: ackBodySchema,
  },
  'chat.subscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatSubscribeBodySchema,
    response: chatSubscribeResponseSchema,
  },
  'chat.unsubscribe': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatUnsubscribeBodySchema,
    response: ackBodySchema,
  },
  'chat.close': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCloseBodySchema,
    response: ackBodySchema,
  },
  'chat.catalog': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCatalogBodySchema,
    response: chatCatalogResponseSchema,
  },
  'chat.blobGet': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatBlobGetBodySchema,
    response: chatBlobGetResponseSchema,
  },
  'chat.fork': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatForkBodySchema,
    response: chatForkResponseSchema,
  },
  'chat.rewindFiles': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRewindFilesBodySchema,
    response: chatRewindFilesResponseSchema,
  },
  'chat.revert': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRevertBodySchema,
    response: chatRevertResponseSchema,
  },
  'chat.compact': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatCompactBodySchema,
    response: ackBodySchema,
  },
  'chat.rename': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatRenameBodySchema,
    response: ackBodySchema,
  },
  'chat.archive': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatArchiveBodySchema,
    response: ackBodySchema,
  },
  'chat.mcp': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatMcpBodySchema,
    response: chatMcpResponseSchema,
  },
  'chat.export': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatExportBodySchema,
    response: chatExportResponseSchema,
  },
  'chat.diff': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatDiffBodySchema,
    response: chatDiffResponseSchema,
  },
  'chat.childHistory': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatChildHistoryBodySchema,
    response: chatChildHistoryResponseSchema,
  },
  'chat.history': {
    kind: 'req',
    direction: 'gateway->broker',
    body: chatHistoryBodySchema,
    response: chatHistoryResponseSchema,
  },
  'chat.event': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: chatEventBodySchema,
  },
  'engines.ensure': {
    kind: 'req',
    direction: 'gateway->broker',
    body: enginesEnsureBodySchema,
    response: ackBodySchema,
  },
  'agentConfig.scan': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigScanBodySchema,
    response: importScanSchema,
  },
  'agentConfig.apply': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigApplyBodySchema,
    response: ackBodySchema,
  },
  'agentConfig.blobGet': {
    kind: 'req',
    direction: 'broker->gateway',
    body: agentConfigBlobGetBodySchema,
    response: agentConfigBlobGetResponseSchema,
  },
  'agentConfig.scanBlobGet': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigScanBlobGetBodySchema,
    response: agentConfigScanBlobGetResponseSchema,
  },
  'agentConfig.modelTest': {
    kind: 'req',
    direction: 'gateway->broker',
    body: agentConfigModelTestBodySchema,
    response: agentConfigModelTestResponseSchema,
  },
  'engines.status': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: enginesStatusBodySchema,
  },
  'agentConfig.applied': {
    kind: 'evt',
    direction: 'broker->gateway',
    body: agentConfigAppliedBodySchema,
  },
} as const satisfies Record<string, BrokerOpDef>

export type BrokerOp = keyof typeof brokerOps

type BrokerEntry<T extends BrokerOp> = (typeof brokerOps)[T]

export type BrokerReqOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'req' } ? K : never
}[BrokerOp]

export type BrokerEvtOp = {
  [K in BrokerOp]: BrokerEntry<K> extends { kind: 'evt' } ? K : never
}[BrokerOp]

export type BrokerReqBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerResBodyMap = { [K in BrokerReqOp]: z.infer<BrokerEntry<K>['response']> }

export type BrokerEvtBodyMap = { [K in BrokerEvtOp]: z.infer<BrokerEntry<K>['body']> }

export type BrokerReqBody<T extends BrokerReqOp> = BrokerReqBodyMap[T]

export type BrokerResBody<T extends BrokerReqOp> = BrokerResBodyMap[T]

export type BrokerEvtBody<T extends BrokerEvtOp> = BrokerEvtBodyMap[T]

/** 按 op 分发的请求帧联合；`BrokerRequestFrame<'exec.start'>` 可直接取到 body 类型。 */
export type BrokerRequestFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]: { t: 'req'; id: FrameId; op: K; body: BrokerReqBodyMap[K] }
}[T]

export type BrokerResponseFrame<T extends BrokerReqOp = BrokerReqOp> = {
  [K in T]:
    | { t: 'res'; id: FrameId; ok: true; body: BrokerResBodyMap[K] }
    | { t: 'res'; id: FrameId; ok: false; error: ProtocolError }
}[T]

export type BrokerEventFrame<T extends BrokerEvtOp = BrokerEvtOp> = {
  [K in T]: { t: 'evt'; op: K; body: BrokerEvtBodyMap[K] }
}[T]

export type BrokerFrame = BrokerRequestFrame | BrokerResponseFrame | BrokerEventFrame

function lookupBrokerOp(op: string): BrokerOpDef | undefined {
  return (brokerOps as Record<string, BrokerOpDef>)[op]
}

/**
 * 解析 broker⇄gateway 文本帧。
 *
 * - req/evt：op 必须在 brokerOps 中且 kind 与帧类型一致，body 按 op schema 严格校验。
 * - res：信封里没有 op，只能校验信封；body 需在调用方按 pending id 对应 op 后用
 *   parseBrokerResponse(op, text) 校验。
 * - 未知 op、信封/body 多余字段、类型错误一律拒绝（error.code = BAD_REQUEST）。
 */
export function parseBrokerFrame(text: string): ParseResult<BrokerFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = envelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  const frame = envelope.data
  if (frame.t === 'res') {
    return { ok: true, frame: frame as BrokerResponseFrame }
  }
  const def = lookupBrokerOp(frame.op)
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(`unknown or mismatched broker ${frame.t} op: ${frame.op}`)
  }
  const body = def.body.safeParse(frame.body)
  if (!body.success) {
    return parseFailure(`${frame.op} body: ${formatIssues(body.error)}`)
  }
  if (frame.t === 'req') {
    return {
      ok: true,
      frame: {
        t: 'req',
        id: frame.id,
        op: frame.op as BrokerReqOp,
        body: body.data,
      } as BrokerRequestFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op as BrokerEvtOp, body: body.data } as BrokerEventFrame,
  }
}

/**
 * 校验 res 帧的 body：调用方按 id 关联出请求 op 后使用。
 * ok:false 时直接放行（error 已在信封层校验）。
 */
export function parseBrokerResponse<T extends BrokerReqOp>(
  op: T,
  text: string,
): ParseResult<BrokerResponseFrame<T>> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as BrokerResponseFrame<T> }
  }
  const body = brokerOps[op].response.safeParse(envelope.data.body)
  if (!body.success) {
    return parseFailure(`${op} response body: ${formatIssues(body.error)}`)
  }
  return {
    ok: true,
    frame: {
      t: 'res',
      id: envelope.data.id,
      ok: true,
      body: body.data,
    } as BrokerResponseFrame<T>,
  }
}

/** 便于运行期断言：op 是否属于 broker 协议。 */
export function isBrokerOp(op: string): op is BrokerOp {
  return Object.prototype.hasOwnProperty.call(brokerOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起（req 发起方 / evt 发出方）。 */
export function isBrokerOpFrom(op: BrokerOp, origin: 'broker' | 'gateway'): boolean {
  return brokerOps[op].direction.startsWith(origin)
}
