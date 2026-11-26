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
  webBindModeSchema,
  type DeviceCap,
  type DeviceTools,
  type TailnetInfo,
  type UpdateReceipt,
  type WebBindMode,
} from './common.js'
import {
  engineStatusMapSchema,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  type EngineStatusMap,
} from './engines.js'
import { hasAgentConfigV3, hasEnginesV2, isBrokerFeature, type BrokerFeature } from './features.js'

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
    /** mesh.v1：设备 Peer Server 监听端口与本地 Web 状态（仅协商 mesh.v1 后上报）。 */
    peerPort: z.number().int().min(0).max(65535).optional(),
    webEnabled: z.boolean().optional(),
    webBind: webBindModeSchema.optional(),
    webPort: z.number().int().min(1).max(65535).optional(),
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
    ...(has('mesh.v1') && data.peerPort !== undefined ? { peerPort: data.peerPort } : {}),
    ...(has('mesh.v1') && data.webEnabled !== undefined ? { webEnabled: data.webEnabled } : {}),
    ...(has('mesh.v1') && data.webBind !== undefined ? { webBind: data.webBind } : {}),
    ...(has('mesh.v1') && data.webPort !== undefined ? { webPort: data.webPort } : {}),
  }
  return helloBodySchema.parse(body)
}

export type BrokerHeartbeatBody = z.infer<typeof heartbeatBodySchema>

export interface BrokerHeartbeatData {
  metrics: z.infer<typeof metricsSchema>
  engines?: EngineStatusMap
}

/**
 * 按协商结果裁剪引擎状态：
 * - 未协商 `engines.v2` 时去掉系统引擎键（A4）；
 * - 未协商 `agentConfig.v3` 时去掉 `auth` 登录态字段（兼容旧解析器）。
 * hello / heartbeat / `engines.status` 共用。
 */
export function projectEnginesForNegotiated(
  negotiated: readonly string[],
  engines: EngineStatusMap,
): EngineStatusMap {
  const byEngine = hasEnginesV2(negotiated) ? engines : projectEngineStatusMapWithoutSystemEngines(engines)
  return hasAgentConfigV3(negotiated) ? byEngine : projectEngineStatusMapWithoutAuth(byEngine)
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
