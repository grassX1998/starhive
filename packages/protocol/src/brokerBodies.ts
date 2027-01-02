import { z } from 'zod'

import {
  accountRuntimeSnapshotListSchema,
  type AccountRuntimeSnapshot,
} from './accountRuntime.js'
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
  portSchema,
  sessionInfoSchema,
  tailnetInfoSchema,
  termClosedReasonSchema,
  updatePhaseSchema,
  updateReceiptSchema,
  u32Schema,
  webBindModeSchema,
  type DeviceCap,
  type DeviceTools,
  type TailnetInfo,
  type UpdateReceipt,
  type WebBindMode,
} from './common.js'
import {
  engineStatusMapSchema,
  type EngineStatusMap,
} from './engines.js'

/** 空 ack：broker 对无返回值的 req 回 `{}`。 */
export const ackBodySchema = emptyObjectSchema

export const heartbeatBodySchema = z
  .object({
    metrics: metricsSchema,
    /** 三引擎安装状态；旧 broker 省略。 */
    engines: engineStatusMapSchema.optional(),
    /** 终端守护服务就绪态；旧 broker 或非托管模式省略。 */
    terminalReady: z.boolean().optional(),
    /** 可选：本节点订阅账号运行态快照（宿主 Quota/authState 与本节点 activeSessions）。 */
    accounts: accountRuntimeSnapshotListSchema.optional(),
  })
  .strict()

/** Zero-Hub Peer 周期性推送的实时资源指标事件体。 */
export const metricsUpdateBodySchema = z
  .object({
    metrics: metricsSchema,
    /** 可选：节点终端守护服务就绪态；旧节点或非托管模式省略。 */
    terminalReady: z.boolean().optional(),
    /** 可选：本节点订阅账号运行态快照（供全集群心跳聚合 Quota 与软并发计数）。 */
    accounts: accountRuntimeSnapshotListSchema.optional(),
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
    /** mesh.v1：设备 Peer Server 监听端口与本地 Web 状态（仅协商 mesh.v1 后上报）。 */
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: portSchema.optional(),
    /** 终端守护服务就绪态；旧 broker 或非托管模式省略。 */
    terminalReady: z.boolean().optional(),
    /** 可选：本节点订阅账号运行态快照（宿主 Quota/authState 与本节点 activeSessions）。 */
    accounts: accountRuntimeSnapshotListSchema.optional(),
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
  peerPort?: number
  webEnabled?: boolean
  webBind?: WebBindMode
  webPort?: number
  terminalReady?: boolean
  accounts?: AccountRuntimeSnapshot[]
}

/** 构造首个 hello body。 */
export function buildBrokerHelloBody(
  _negotiated: readonly string[],
  data: BrokerHelloData,
): BrokerHelloBody {
  const caps = new Set<DeviceCap>(data.caps ?? [])
  const body: BrokerHelloBody = {
    protocol: data.protocol,
    version: data.version,
    hostname: data.hostname,
    os: data.os,
    arch: data.arch,
    ...(data.home === undefined ? {} : { home: data.home }),
    ...(data.tools === undefined ? {} : { tools: data.tools }),
    ...(caps.size === 0 ? {} : { caps: [...caps] }),
    ...(data.tailnet === undefined ? {} : { tailnet: data.tailnet }),
    ...(data.update === undefined ? {} : { update: data.update }),
    ...(data.engines === undefined ? {} : { engines: data.engines }),
    ...(data.peerPort === undefined ? {} : { peerPort: data.peerPort }),
    ...(data.webEnabled === undefined ? {} : { webEnabled: data.webEnabled }),
    ...(data.webBind === undefined ? {} : { webBind: data.webBind }),
    ...(data.webPort === undefined ? {} : { webPort: data.webPort }),
    ...(data.terminalReady === undefined ? {} : { terminalReady: data.terminalReady }),
    ...(data.accounts === undefined ? {} : { accounts: data.accounts }),
  }
  return helloBodySchema.parse(body)
}

export type BrokerHeartbeatBody = z.infer<typeof heartbeatBodySchema>

export interface BrokerHeartbeatData {
  metrics: z.infer<typeof metricsSchema>
  engines?: EngineStatusMap
  terminalReady?: boolean
  accounts?: AccountRuntimeSnapshot[]
}

/** 构造 heartbeat body。 */
export function buildBrokerHeartbeatBody(
  _negotiated: readonly string[],
  data: BrokerHeartbeatData,
): BrokerHeartbeatBody {
  const body: BrokerHeartbeatBody = {
    metrics: data.metrics,
    ...(data.engines === undefined ? {} : { engines: data.engines }),
    ...(data.terminalReady === undefined ? {} : { terminalReady: data.terminalReady }),
    ...(data.accounts === undefined ? {} : { accounts: data.accounts }),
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

export const sessionListBodySchema = emptyObjectSchema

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
    allowDowngrade: z.boolean().optional(),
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
