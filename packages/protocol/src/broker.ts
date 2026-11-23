import { z } from 'zod'

import {
  brokerConfigParamsSchema,
  brokerConfigSchema,
  creatableSessionKindSchema,
  deviceCapsSchema,
  deviceToolsSchema,
  emptyObjectSchema,
  execExitReasonSchema,
  execStreamSchema,
  metricsSchema,
  nonEmptyStringSchema,
  projectDeviceToolsWithoutSystemEngines,
  sessionInfoSchema,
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
  fsChangedBodySchema,
  fsDeleteBodySchema,
  fsListBodySchema,
  fsListResponseSchema,
  fsMkdirBodySchema,
  fsReadBodySchema,
  fsReadResponseSchema,
  fsRenameBodySchema,
  fsStatBodySchema,
  fsStatResponseSchema,
  fsUnwatchBodySchema,
  fsWatchBodySchema,
  fsWatchResponseSchema,
  fsWriteAbortBodySchema,
  fsWriteBeginBodySchema,
  fsWriteBeginResponseSchema,
  fsWriteChunkBodySchema,
  fsWriteCommitBodySchema,
  fsWriteCommitResponseSchema,
} from './fs.js'
import {
  gitBranchesBodySchema,
  gitBranchesResponseSchema,
  gitCheckoutBodySchema,
  gitCommitBodySchema,
  gitDiffBaseBodySchema,
  gitDiffBaseResponseSchema,
  gitDiscardBodySchema,
  gitStageBodySchema,
  gitStatusBodySchema,
  gitStatusResponseSchema,
  gitUnstageBodySchema,
} from './git.js'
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
import type { FrameId, ParseResult } from './frames.js'
import { parseChannelFrame, parseChannelResponse } from './opChannel.js'

export { brokerConfigParamsSchema, brokerConfigSchema } from './common.js'
export * from './fs.js'
export * from './git.js'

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

/**
 * 解析 broker⇄gateway 文本帧。
 *
 * - req/evt：op 必须在 brokerOps 中且 kind 与帧类型一致，body 按 op schema 严格校验。
 * - res：信封里没有 op，只能校验信封；body 需在调用方按 pending id 对应 op 后用
 *   parseBrokerResponse(op, text) 校验。
 * - 未知 op、信封/body 多余字段、类型错误一律拒绝（error.code = BAD_REQUEST）。
 */
export function parseBrokerFrame(text: string): ParseResult<BrokerFrame> {
  return parseChannelFrame<BrokerFrame>('broker', brokerOps, text)
}

/**
 * 校验 res 帧的 body：调用方按 id 关联出请求 op 后使用。
 * ok:false 时直接放行（error 已在信封层校验）。
 */
export function parseBrokerResponse<T extends BrokerReqOp>(
  op: T,
  text: string,
): ParseResult<BrokerResponseFrame<T>> {
  return parseChannelResponse<BrokerResponseFrame<T>>(op, brokerOps[op].response, text)
}

/** 便于运行期断言：op 是否属于 broker 协议。 */
export function isBrokerOp(op: string): op is BrokerOp {
  return Object.prototype.hasOwnProperty.call(brokerOps, op)
}

/** 便于运行期断言：请求是否由 origin 一侧发起（req 发起方 / evt 发出方）。 */
export function isBrokerOpFrom(op: BrokerOp, origin: 'broker' | 'gateway'): boolean {
  return brokerOps[op].direction.startsWith(origin)
}
