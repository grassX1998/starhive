import type { RawData, WebSocket } from 'ws'

import {
  hasAgentConfigV3,
  hasEnginesV2,
  isChatApproveV3Body,
  isChatSendV3Body,
  isChatV3OnlyOp,
  isScmV1OnlyOp,
  isSubtasksV1OnlyOp,
  isTasksV1DiffBaseBody,
  isTasksV1OnlyOp,
  projectEngineStatusMapWithoutAuth,
  projectEngineStatusMapWithoutSystemEngines,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type EngineStatusMap,
  type Metrics,
  type ProtocolError,
  type TailnetInfo,
  type TermClosedReason,
  type UpdateAvailable,
  type UpdateReceipt,
} from '@starhive/protocol'

import type { BrokerConfig } from '../config.js'
import type { Store } from '../store.js'
import type { Clock, Logger } from '../types.js'

export interface BrokerHubDeps {
  store: Store
  getConfig: () => BrokerConfig
  clock: Clock
  logger: Logger
  requestTimeoutMs: number
  heartbeatCheckIntervalMs: number
  onDeviceChanged: (device: DeviceSummary) => void
  onExecOutput: (deviceId: string, body: BrokerEvtBody<'exec.output'>) => void
  onExecExit: (deviceId: string, body: BrokerEvtBody<'exec.exit'>) => void
  onFsChanged: (deviceId: string, body: BrokerEvtBody<'fs.changed'>) => void
  onChatEvent: (deviceId: string, body: BrokerEvtBody<'chat.event'>) => void
  onTaskSetupProgress?: (deviceId: string, body: BrokerEvtBody<'task.setupProgress'>) => void
  onTaskRemoteStatus?: (deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>) => void
  onTerminalData: (deviceId: string, channel: number, payload: Uint8Array, gen: number) => void
  onTermClosed: (deviceId: string, channel: number, reason: TermClosedReason, gen: number) => void
  onBrokerDisconnected: (deviceId: string, gen: number) => void
  onBrokerHello: (deviceId: string, update: UpdateReceipt | undefined) => void
  onUpdateProgress: (deviceId: string, body: BrokerEvtBody<'update.progress'>) => void
  onUpdateFailed: (deviceId: string, body: BrokerEvtBody<'update.failed'>) => void
  /** hello/heartbeat/engines.status 更新了设备引擎状态（已持久化）。 */
  onEnginesUpdated?: (deviceId: string, gen: number) => void
  /** broker 的 agentConfig.applied；调用方按 deliveryId + connGen 判定是否推进。 */
  onAgentConfigApplied?: (
    deviceId: string,
    body: BrokerEvtBody<'agentConfig.applied'>,
    gen: number,
  ) => void
  /** broker 上报 Token 用量明细（usage.report）。 */
  onUsageReport?: (
    deviceId: string,
    body: BrokerReqBody<'usage.report'>,
  ) => Promise<BrokerResBody<'usage.report'>> | BrokerResBody<'usage.report'>
  /** broker 拉取配置引用的 blob（agentConfig.blobGet）。 */
  onAgentConfigBlobGet?: (
    deviceId: string,
    gen: number,
    body: BrokerReqBody<'agentConfig.blobGet'>,
  ) => Promise<BrokerResBody<'agentConfig.blobGet'>>
  /** broker 查询集群项目列表（无状态读取，供单 Hub 下 ClusterTransport 使用）。 */
  onClusterProjects?: (
    deviceId: string,
  ) => Promise<BrokerResBody<'cluster.projects'>> | BrokerResBody<'cluster.projects'>
  /** broker 向另一节点无状态转发 Subtask RPC（不落中心关系库）。 */
  onClusterNodeCall?: (
    deviceId: string,
    body: BrokerReqBody<'cluster.nodeCall'>,
  ) => Promise<BrokerResBody<'cluster.nodeCall'>>
  /** 服务端判定的 broker 可用更新：当前运行版本 + 设备平台 → 仓库中最近上传的兼容版本。 */
  getUpdateAvailable: (
    currentVersion: string,
    platform: string | undefined,
  ) => UpdateAvailable | undefined
  /** 维护态（gateway 自升级前）：停止写 DB，只保留连接与内存事件。 */
  isMaintenance?: () => boolean
}

export interface PendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: ProtocolError) => void
  timer: NodeJS.Timeout
}

export interface BrokerConnection {
  ws: WebSocket
  deviceId: string
  gen: number
  helloDone: boolean
  closed: boolean
  protocol: number
  /** WS 升级头协商出的 feature 集合；未协商为空（旧 broker 行为）。 */
  features: Set<string>
  /** hello.caps；旧 broker 省略时为空集（视为不支持 fs/git/chat）。 */
  caps: Set<DeviceCap>
  metrics?: Metrics
  /** 最近一次上报的引擎状态（仅协商 engines.v1 时存在）。 */
  engines?: EngineStatusMap
  update?: UpdateReceipt
  tailnet?: TailnetInfo
  lastHeartbeatAt: number
  pending: Map<string, PendingRequest>
  requestSeq: number
}

export interface ExecEntry {
  deviceId: string
  execId: string
  gen: number
  /** broker 是否已受理 exec.start；未受理的请求断线时只让 REST 以 BROKER_DISCONNECTED 失败。 */
  accepted: boolean
}

export function execKey(deviceId: string, execId: string): string {
  return `${deviceId}\u0000${execId}`
}

/**
 * Phase C 新 op → 协商 feature。gateway 只对协商了对应 feature 的连接
 * 发送这些 op / 接受这些事件；未协商连接保持旧行为。
 *
 * chat.* 仍按 hello.caps（'chat'）判定是否可转发：Phase C 前就有 chat 能力协商，
 * 这里不再叠加 chat.v2 门槛，避免旧 chat 路径需要双重协商。
 * chat.v3 专属 op 与 v3 形状的 chat.send / chat.approve 必须协商 chat.v3。
 */
export function featureForBrokerOp(op: string, body?: unknown): BrokerFeature | undefined {
  if (isSubtasksV1OnlyOp(op)) return 'subtasks.v1'
  if (isScmV1OnlyOp(op)) return 'scm.v1'
  if (isTasksV1OnlyOp(op)) return 'tasks.v1'
  if (op === 'git.diffBase' && body !== undefined && isTasksV1DiffBaseBody(body)) return 'tasks.v1'
  if (isChatV3OnlyOp(op)) return 'chat.v3'
  if (op === 'chat.list' && typeof body === 'object' && body !== null && 'includeArchived' in body) {
    return 'chat.v3'
  }
  if (op === 'chat.send' && body !== undefined && isChatSendV3Body(body)) return 'chat.v3'
  if (op === 'chat.approve' && body !== undefined && isChatApproveV3Body(body)) return 'chat.v3'
  if (op.startsWith('agentConfig.')) return 'agentConfig.v1'
  if (op.startsWith('engines.')) return 'engines.v1'
  if (op === 'usage.report') return 'usage.v1'
  if (
    op === 'projects.list' ||
    op === 'projects.add' ||
    op === 'projects.remove' ||
    op === 'projects.changed' ||
    op === 'node.webConfig.get' ||
    op === 'node.webConfig.set' ||
    op === 'usage.query' ||
    op === 'directory.sync'
  ) {
    return 'mesh.v1'
  }
  return undefined
}

/**
 * 只有协商了 engines.v2 的 broker 才可能上报系统引擎 agy；未协商 agentConfig.v3 时剥掉 auth 字段。
 */
export function enginesForConnection<T extends EngineStatusMap | undefined>(
  conn: { features: ReadonlySet<string> },
  engines: T,
): T {
  if (engines === undefined) return engines
  let projected: EngineStatusMap = hasEnginesV2(conn.features)
    ? engines
    : projectEngineStatusMapWithoutSystemEngines(engines)
  if (!hasAgentConfigV3(conn.features)) {
    projected = projectEngineStatusMapWithoutAuth(projected)
  }
  return projected as T
}

export function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}
