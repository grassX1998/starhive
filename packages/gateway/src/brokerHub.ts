import type { RawData, WebSocket } from 'ws'

import {
  brokerOps,
  decodeTerminalFrame,
  encodeTerminalFrame,
  formatIssues,
  hasEnginesV2,
  isBrokerOpFrom,
  isChatApproveV3Body,
  isChatSendV3Body,
  MAX_U32,
  normalizePlatform,
  parseBrokerFrame,
  parseBrokerResponse,
  PROTOCOL_MIN_SUPPORTED,
  PROTOCOL_VERSION,
  projectDeviceToolsWithoutSystemEngines,
  projectEngineStatusMapWithoutSystemEngines,
  protocolError,
  type BrokerEvtBody,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type EngineStatusMap,
  type FrameId,
  type Metrics,
  type ProtocolError,
  type TailnetInfo,
  type TermClosedReason,
  type UpdateAvailable,
  type UpdateReceipt,
} from '@starhive/protocol'

import type { BrokerConfig } from './config.js'
import type { Store } from './store.js'
import { asProtocolError, type Clock, type Logger } from './types.js'

const WS_OPEN = 1
const CONN_GEN_COUNTER = 'conn_gen'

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
  /** broker 拉取配置引用的 blob（agentConfig.blobGet）。 */
  onAgentConfigBlobGet?: (
    deviceId: string,
    gen: number,
    body: BrokerReqBody<'agentConfig.blobGet'>,
  ) => Promise<BrokerResBody<'agentConfig.blobGet'>>
  /** 服务端判定的 broker 可用更新：当前运行版本 + 设备平台 → 仓库中最近上传的兼容版本。 */
  getUpdateAvailable: (
    currentVersion: string,
    platform: string | undefined,
  ) => UpdateAvailable | undefined
  /** 维护态（gateway 自升级前）：停止写 DB，只保留连接与内存事件。 */
  isMaintenance?: () => boolean
}

interface PendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: ProtocolError) => void
  timer: NodeJS.Timeout
}

interface BrokerConnection {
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

interface ExecEntry {
  deviceId: string
  execId: string
  gen: number
  /** broker 是否已受理 exec.start；未受理的请求断线时只让 REST 以 BROKER_DISCONNECTED 失败。 */
  accepted: boolean
}

function execKey(deviceId: string, execId: string): string {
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
const CHAT_V3_ONLY_OPS = new Set([
  'chat.catalog',
  'chat.blobGet',
  'chat.answer',
  'chat.setModel',
  'chat.queueEdit',
  'chat.fork',
  'chat.rewindFiles',
  'chat.revert',
  'chat.compact',
  'chat.rename',
  'chat.archive',
  'chat.mcp',
  'chat.export',
  'chat.diff',
  'chat.childHistory',
  'chat.history',
])

function featureForBrokerOp(op: string, body?: unknown): BrokerFeature | undefined {
  if (CHAT_V3_ONLY_OPS.has(op)) return 'chat.v3'
  if (op === 'chat.list' && typeof body === 'object' && body !== null && 'includeArchived' in body) {
    return 'chat.v3'
  }
  if (op === 'chat.send' && body !== undefined && isChatSendV3Body(body)) return 'chat.v3'
  if (op === 'chat.approve' && body !== undefined && isChatApproveV3Body(body)) return 'chat.v3'
  if (op.startsWith('agentConfig.')) return 'agentConfig.v1'
  if (op.startsWith('engines.')) return 'engines.v1'
  return undefined
}

/**
 * 只有协商了 engines.v2 的 broker 才可能上报系统引擎 agy；未协商时即便收到也剥掉
 * （gateway 只按请求头协商结果使用新形状，B1/A4）。
 */
function enginesForConnection<T extends EngineStatusMap | undefined>(
  conn: { features: ReadonlySet<string> },
  engines: T,
): T {
  if (engines === undefined || hasEnginesV2(conn.features)) return engines
  return projectEngineStatusMapWithoutSystemEngines(engines) as T
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

/**
 * 设备接入 hub。
 *
 * 生命周期（architecture.md §2）：
 * - 每次连接分配递增 connGen，req/exec/channel 绑定当前 gen；旧 gen 帧丢弃。
 * - 同 deviceId 新连接踢旧连接；断线时挂起 req 以 BROKER_DISCONNECTED 失败、
 *   进行中 exec 标记 lost（reason=broker_offline）、该 gen 的 channel 由 uiHub 关闭。
 * - 心跳超过 config.onlineTimeoutMs 视为 offline 并断开。
 */
export class BrokerHub {
  private readonly deps: BrokerHubDeps
  private readonly connections = new Map<string, BrokerConnection>()
  private readonly execs = new Map<string, ExecEntry>()
  private readonly heartbeatTimer: NodeJS.Timeout
  private genCounter: number
  private closing = false

  constructor(deps: BrokerHubDeps) {
    this.deps = deps
    // 连接代际跨 gateway 重启保持单调：从 DB 中上次分配的值播种。
    const stored = deps.store.getCounter(CONN_GEN_COUNTER)
    this.genCounter =
      stored !== undefined && Number.isInteger(stored) && stored >= 0 && stored <= MAX_U32
        ? stored
        : 0
    this.heartbeatTimer = setInterval(
      () => this.checkHeartbeats(),
      Math.max(10, deps.heartbeatCheckIntervalMs),
    )
    this.heartbeatTimer.unref()
  }

  attach(ws: WebSocket, deviceId: string, features: readonly string[] = []): void {
    const existing = this.connections.get(deviceId)
    if (existing !== undefined) {
      existing.ws.close(4001, 'superseded')
    }

    const conn: BrokerConnection = {
      ws,
      deviceId,
      gen: this.nextGen(),
      helloDone: false,
      closed: false,
      protocol: 0,
      features: new Set(features),
      caps: new Set(),
      lastHeartbeatAt: this.deps.clock(),
      pending: new Map(),
      requestSeq: 0,
    }
    this.connections.set(deviceId, conn)

    ws.on('message', (data, isBinary) => {
      if (isBinary) this.handleBinary(conn, rawDataToBytes(data))
      else this.handleText(conn, data.toString())
    })
    ws.on('close', () => this.handleClose(conn))
    ws.on('error', error => {
      this.deps.logger.warn(`broker ws error for ${deviceId}: ${String(error)}`)
    })
  }

  isOnline(deviceId: string): boolean {
    const conn = this.connections.get(deviceId)
    return conn !== undefined && conn.helloDone && !conn.closed
  }

  /** 在线连接是否声明了某项能力；离线或旧 broker 一律 false。 */
  hasCap(deviceId: string, cap: DeviceCap): boolean {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || !conn.helloDone || conn.closed) return false
    return conn.caps.has(cap)
  }

  /** 当前连接是否协商了某 feature；协商结果绑定 connGen，重连后重新协商。 */
  hasFeature(deviceId: string, feature: BrokerFeature): boolean {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || !conn.helloDone || conn.closed) return false
    return conn.features.has(feature)
  }

  /** engines.v2（A4）：只在同时协商 engines.v1 时生效。 */
  hasEnginesV2(deviceId: string): boolean {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || !conn.helloDone || conn.closed) return false
    return hasEnginesV2(conn.features)
  }

  /** 当前连接的 feature 集合（诊断/测试用）。 */
  negotiatedFeatures(deviceId: string): string[] {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || conn.closed) return []
    return [...conn.features]
  }

  currentGen(deviceId: string): number | undefined {
    const conn = this.connections.get(deviceId)
    return conn !== undefined && conn.helloDone && !conn.closed ? conn.gen : undefined
  }

  /** exec 是否仍在当前连接代际下进行（用于 REST kill 的存在性校验）。 */
  hasActiveExec(deviceId: string, execId: string): boolean {
    const entry = this.execs.get(execKey(deviceId, execId))
    return entry !== undefined && entry.gen === this.currentGen(deviceId)
  }

  getSummary(deviceId: string): DeviceSummary | undefined {
    const row = this.deps.store.getDevice(deviceId)
    if (row === undefined) return undefined
    return this.buildSummary(row.id)
  }

  /**
   * 主动断开设备连接（删除设备时调用）。
   * 关闭 ws 后由 handleClose 清理挂起请求/exec/channel；设备行可能已被删除，
   * getSummary 返回 undefined 时不再推送状态。
   */
  removeDevice(deviceId: string): void {
    const conn = this.connections.get(deviceId)
    if (conn === undefined) return
    try {
      conn.ws.close(4002, 'device_removed')
    } catch {
      // close 事件仍会完成本地清理。
    }
  }

  listSummaries(): DeviceSummary[] {
    return this.deps.store.listDevices().map(row => this.buildSummary(row.id))
  }

  /** 制品/升级变化后重算并推送所有设备摘要（updateAvailable 可能变化）。 */
  refreshSummaries(): void {
    if (this.closing) return
    for (const row of this.deps.store.listDevices()) {
      this.deps.onDeviceChanged(this.buildSummary(row.id))
    }
  }

  /** 发起 exec 并登记归属；broker 受理失败时撤销登记。 */
  async startExec(
    deviceId: string,
    execId: string,
    body: BrokerReqBody<'exec.start'>,
  ): Promise<void> {
    const gen = this.currentGen(deviceId)
    if (gen === undefined) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not connected`)
    }
    const key = execKey(deviceId, execId)
    const entry: ExecEntry = { deviceId, execId, gen, accepted: false }
    this.execs.set(key, entry)
    try {
      await this.request(deviceId, 'exec.start', body)
      entry.accepted = true
    } catch (error) {
      this.execs.delete(key)
      throw error
    }
  }

  /** 向 broker 发请求并按 id 关联响应；超时或断线都会失败。 */
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs = this.deps.requestTimeoutMs,
  ): Promise<BrokerResBody<T>> {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || !conn.helloDone || conn.closed) {
      return Promise.reject(
        protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not connected`),
      )
    }

    // Phase C：未协商的连接绝不发送新 op（保持旧 broker 行为）。
    const required = featureForBrokerOp(op, body)
    if (required !== undefined && !conn.features.has(required)) {
      return Promise.reject(
        protocolError(
          'UNSUPPORTED_BY_DEVICE',
          `device ${deviceId} did not negotiate ${required}; refusing to send ${op}`,
        ),
      )
    }

    const validated = brokerOps[op].body.safeParse(body)
    if (!validated.success) {
      return Promise.reject(
        protocolError('INTERNAL', `${op} request body invalid: ${formatIssues(validated.error)}`),
      )
    }

    const id = `g${++conn.requestSeq}`
    return new Promise<BrokerResBody<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.pending.delete(id)
        reject(protocolError('TIMEOUT', `${op} timed out after ${timeoutMs}ms`))
      }, timeoutMs)
      timer.unref()
      conn.pending.set(id, {
        op,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      const sent = this.sendJson(conn, { t: 'req', id, op, body: validated.data })
      if (!sent) {
        clearTimeout(timer)
        conn.pending.delete(id)
        reject(protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not connected`))
      }
    })
  }

  /** 向当前在线 broker 推送最新 config；每台设备都等待 config.applied 回执。 */
  broadcastConfig(): void {
    const config = this.deps.getConfig()
    for (const conn of this.connections.values()) {
      if (!conn.helloDone || conn.closed) continue
      void this.request(conn.deviceId, 'config.update', {
        rev: config.rev,
        params: config.params,
      }).catch(error => {
        this.deps.logger.warn(
          `config.update failed for ${conn.deviceId}: ${asProtocolError(error).message}`,
        )
      })
    }
  }

  /** 终端二进制帧：校验连接代际后转发给 broker。 */
  sendTerminalFrame(
    deviceId: string,
    channel: number,
    payload: Uint8Array,
    gen?: number,
  ): boolean {
    const conn = this.connections.get(deviceId)
    if (conn === undefined || !conn.helloDone || conn.closed) return false
    if (gen !== undefined && conn.gen !== gen) return false
    try {
      conn.ws.send(encodeTerminalFrame(channel, payload))
      return true
    } catch (error) {
      this.deps.logger.warn(`failed to send terminal frame to ${deviceId}: ${String(error)}`)
      return false
    }
  }

  close(): void {
    this.closing = true
    clearInterval(this.heartbeatTimer)
    for (const conn of this.connections.values()) {
      for (const pending of conn.pending.values()) {
        clearTimeout(pending.timer)
        pending.reject(
          protocolError('BROKER_DISCONNECTED', 'gateway is shutting down'),
        )
      }
      conn.pending.clear()
      try {
        conn.ws.close(1001, 'gateway_shutdown')
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    this.connections.clear()
    this.execs.clear()
  }

  /**
   * 分配下一个连接代际并持久化。
   *
   * 空间是 u32 的 1..MAX_U32：耗尽后回绕到 1（会复用 >2^32 次分配前的值）。
   * 每次分配都同步写回 DB，保证正常重启后严格大于重启前已分配的任何值。
   * gateway 自升级回滚会恢复 DB 快照，因此回滚后的起点是快照时的值。
   */
  private nextGen(): number {
    this.genCounter = this.genCounter >= MAX_U32 ? 1 : this.genCounter + 1
    this.deps.store.setCounter(CONN_GEN_COUNTER, this.genCounter)
    return this.genCounter
  }

  private buildSummary(deviceId: string): DeviceSummary {
    const row = this.deps.store.getDevice(deviceId)
    if (row === undefined) throw new Error(`unknown device ${deviceId}`)
    const conn = this.connections.get(deviceId)
    const online = conn !== undefined && conn.helloDone && !conn.closed
    const summary: DeviceSummary = {
      deviceId: row.id,
      hostname: row.hostname,
      os: row.os,
      arch: row.arch,
      version: row.version,
      status: online ? 'online' : 'offline',
      lastSeenAt: row.lastSeenAt,
    }
    if (online && conn !== undefined) {
      if (conn.protocol > 0) summary.protocol = conn.protocol
      if (conn.metrics !== undefined) summary.metrics = conn.metrics
      if (conn.update !== undefined) summary.update = conn.update
      if (conn.tailnet !== undefined) summary.tailnet = conn.tailnet
      if (conn.caps.size > 0) summary.caps = [...conn.caps]
    } else if (row.caps !== null && row.caps.length > 0) {
      // 离线时展示上次 hello 上报的 caps；旧 broker 行为 null（省略）。
      summary.caps = row.caps
    }
    if (row.configRevApplied !== null) summary.configRev = row.configRevApplied
    if (row.home !== null) summary.home = row.home
    if (row.tools !== null) summary.tools = row.tools
    // 引擎状态只在协商了 engines.v1 时持久化；旧 broker 的 hello 会清空。
    if (row.engines !== null) summary.engines = row.engines
    const updateAvailable = this.deps.getUpdateAvailable(
      row.version,
      normalizePlatform(row.os, row.arch),
    )
    if (updateAvailable !== undefined) summary.updateAvailable = updateAvailable
    return summary
  }

  private isCurrent(conn: BrokerConnection): boolean {
    return this.connections.get(conn.deviceId) === conn && !conn.closed
  }

  private inMaintenance(): boolean {
    return this.deps.isMaintenance?.() === true
  }

  private handleText(conn: BrokerConnection, text: string): void {
    if (!this.isCurrent(conn)) {
      this.deps.logger.warn(`dropping frame from stale broker connection ${conn.deviceId}`)
      return
    }

    const parsed = parseBrokerFrame(text)
    if (!parsed.ok) {
      this.deps.logger.warn(`bad broker frame from ${conn.deviceId}: ${parsed.error.message}`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }

    const frame = parsed.frame
    if (frame.t === 'res') {
      this.handleResponse(conn, text, frame.id)
      return
    }

    if (!isBrokerOpFrom(frame.op, 'broker')) {
      if (frame.t === 'req') {
        this.sendResponse(conn, frame.id, {
          ok: false,
          error: protocolError('BAD_REQUEST', `op ${frame.op} is not initiated by broker`),
        })
      }
      return
    }

    // 未协商的旧 broker 不得使用新 op / 新事件；一律按坏帧处理。
    const requiredFeature = featureForBrokerOp(frame.op)
    if (requiredFeature !== undefined && !conn.features.has(requiredFeature)) {
      if (frame.t === 'req') {
        this.sendResponse(conn, frame.id, {
          ok: false,
          error: protocolError(
            'BAD_REQUEST',
            `op ${frame.op} requires negotiated feature ${requiredFeature}`,
          ),
        })
      } else {
        this.deps.logger.warn(
          `dropping unnegotiated broker event ${frame.op} from ${conn.deviceId}`,
        )
      }
      return
    }

    if (frame.t === 'req') {
      switch (frame.op) {
        case 'hello':
          this.handleHello(conn, frame.id, frame.body)
          return
        case 'heartbeat':
          this.handleHeartbeat(conn, frame.id, frame.body)
          return
        case 'agentConfig.blobGet': {
          const handler = this.deps.onAgentConfigBlobGet
          if (handler === undefined) {
            this.sendResponse(conn, frame.id, {
              ok: false,
              error: protocolError('INTERNAL', 'agentConfig.blobGet is not available'),
            })
            return
          }
          void handler(conn.deviceId, conn.gen, frame.body).then(
            body => this.sendResponse(conn, frame.id, { ok: true, body }),
            error => this.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }),
          )
          return
        }
        default:
          this.sendResponse(conn, frame.id, {
            ok: false,
            error: protocolError('BAD_REQUEST', `unsupported broker request op: ${frame.op}`),
          })
          return
      }
    }

    switch (frame.op) {
      case 'exec.output': {
        const entry = this.execs.get(execKey(conn.deviceId, frame.body.execId))
        if (entry === undefined || entry.gen !== conn.gen) {
          this.deps.logger.warn(
            `dropping exec.output for unknown/stale exec ${frame.body.execId} on ${conn.deviceId}`,
          )
          return
        }
        entry.accepted = true
        this.deps.onExecOutput(conn.deviceId, frame.body)
        return
      }
      case 'exec.exit': {
        const key = execKey(conn.deviceId, frame.body.execId)
        const entry = this.execs.get(key)
        if (entry === undefined || entry.gen !== conn.gen) {
          this.deps.logger.warn(
            `dropping exec.exit for unknown/stale exec ${frame.body.execId} on ${conn.deviceId}`,
          )
          return
        }
        this.execs.delete(key)
        this.deps.onExecExit(conn.deviceId, frame.body)
        return
      }
      case 'term.closed':
        this.deps.onTermClosed(conn.deviceId, frame.body.channel, frame.body.reason, conn.gen)
        return
      case 'fs.changed':
        this.deps.onFsChanged(conn.deviceId, frame.body)
        return
      case 'chat.event':
        this.deps.onChatEvent(conn.deviceId, frame.body)
        return
      case 'engines.status':
        conn.engines = enginesForConnection(conn, frame.body.engines)
        if (!this.inMaintenance()) {
          this.deps.store.setDeviceEngines(conn.deviceId, conn.engines)
        }
        this.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
        return
      case 'agentConfig.applied':
        this.deps.onAgentConfigApplied?.(conn.deviceId, frame.body, conn.gen)
        return
      case 'config.applied':
        if (this.inMaintenance()) return
        this.deps.store.setConfigRevApplied(conn.deviceId, frame.body.rev)
        {
          const summary = this.getSummary(conn.deviceId)
          if (summary !== undefined) this.deps.onDeviceChanged(summary)
        }
        return
      case 'update.progress':
        this.deps.onUpdateProgress(conn.deviceId, frame.body)
        return
      case 'update.failed':
        this.deps.onUpdateFailed(conn.deviceId, frame.body)
        return
      default:
        return
    }
  }

  private handleResponse(conn: BrokerConnection, text: string, id: FrameId): void {
    const pending = conn.pending.get(String(id))
    if (pending === undefined) {
      this.deps.logger.warn(`response for unknown broker request id ${String(id)}`)
      return
    }
    clearTimeout(pending.timer)
    conn.pending.delete(String(id))

    const parsed = parseBrokerResponse(pending.op, text)
    if (!parsed.ok) {
      pending.reject(protocolError('BAD_REQUEST', parsed.error.message))
      return
    }
    if (!parsed.frame.ok) {
      pending.reject(parsed.frame.error)
      return
    }
    pending.resolve(parsed.frame.body)
  }

  private handleHello(
    conn: BrokerConnection,
    id: FrameId,
    body: BrokerReqBody<'hello'>,
  ): void {
    if (conn.helloDone) {
      this.sendResponse(conn, id, {
        ok: false,
        error: protocolError('BAD_REQUEST', 'hello already completed on this connection'),
      })
      return
    }

    if (body.protocol < PROTOCOL_MIN_SUPPORTED || body.protocol > PROTOCOL_VERSION) {
      this.sendResponse(conn, id, {
        ok: false,
        error: protocolError(
          'PROTOCOL_UNSUPPORTED',
          `protocol ${body.protocol} is outside [${PROTOCOL_MIN_SUPPORTED}, ${PROTOCOL_VERSION}]`,
        ),
      })
      conn.ws.close(4003, 'PROTOCOL_UNSUPPORTED')
      return
    }

    conn.helloDone = true
    conn.protocol = body.protocol
    conn.caps = new Set(body.caps ?? [])
    // 只有升级头协商了 engines.v1 才读取 engines；未协商时清掉旧值。
    conn.engines = conn.features.has('engines.v1')
      ? enginesForConnection(conn, body.engines)
      : undefined
    conn.update = body.update
    conn.tailnet = body.tailnet ?? undefined
    conn.lastHeartbeatAt = this.deps.clock()
    if (!this.inMaintenance()) {
      this.deps.store.updateDeviceHello(conn.deviceId, {
        hostname: body.hostname,
        version: body.version,
        os: body.os,
        arch: body.arch,
        lastSeenAt: new Date(conn.lastHeartbeatAt).toISOString(),
        ...(body.home !== undefined ? { home: body.home } : {}),
        ...(body.tools !== undefined
          ? {
              tools: hasEnginesV2(conn.features)
                ? body.tools
                : projectDeviceToolsWithoutSystemEngines(body.tools),
            }
          : {}),
        // 旧 broker 不带 caps：显式清空，避免展示过期的能力声明。
        caps: body.caps ?? null,
        engines: conn.engines ?? null,
      })
    }

    this.sendResponse(conn, id, {
      ok: true,
      body: { connGen: conn.gen, config: this.deps.getConfig() },
    })
    this.deps.onBrokerHello(conn.deviceId, body.update)
    if (this.inMaintenance()) return
    if (conn.engines !== undefined) this.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
    const summary = this.getSummary(conn.deviceId)
    if (summary !== undefined) this.deps.onDeviceChanged(summary)
  }

  private handleHeartbeat(
    conn: BrokerConnection,
    id: FrameId,
    body: BrokerReqBody<'heartbeat'>,
  ): void {
    if (!conn.helloDone) {
      this.sendResponse(conn, id, {
        ok: false,
        error: protocolError('BAD_REQUEST', 'hello must be sent before heartbeat'),
      })
      return
    }
    conn.lastHeartbeatAt = this.deps.clock()
    conn.metrics = body.metrics
    const engines = enginesForConnection(conn, body.engines)
    const enginesChanged =
      conn.features.has('engines.v1') &&
      engines !== undefined &&
      JSON.stringify(conn.engines) !== JSON.stringify(engines)
    if (conn.features.has('engines.v1')) conn.engines = engines
    if (!this.inMaintenance()) {
      this.deps.store.touchDevice(conn.deviceId, new Date(conn.lastHeartbeatAt).toISOString())
      if (conn.features.has('engines.v1')) {
        this.deps.store.setDeviceEngines(conn.deviceId, engines ?? null)
      }
    }
    this.sendResponse(conn, id, { ok: true, body: {} })
    if (this.inMaintenance()) return
    if (enginesChanged) {
      this.deps.onEnginesUpdated?.(conn.deviceId, conn.gen)
    }
    const summary = this.getSummary(conn.deviceId)
    if (summary !== undefined) this.deps.onDeviceChanged(summary)
  }

  private handleBinary(conn: BrokerConnection, frame: Uint8Array): void {
    if (!this.isCurrent(conn)) return
    if (!conn.helloDone) {
      this.deps.logger.warn(`binary frame before hello from ${conn.deviceId}`)
      return
    }
    const decoded = decodeTerminalFrame(frame)
    if (!decoded.ok) {
      this.deps.logger.warn(`bad binary frame from ${conn.deviceId}: ${decoded.error.message}`)
      return
    }
    this.deps.onTerminalData(conn.deviceId, decoded.channelId, decoded.payload, conn.gen)
  }

  private checkHeartbeats(): void {
    if (this.closing) return
    const now = this.deps.clock()
    const timeout = this.deps.getConfig().params.onlineTimeoutMs ?? 15000
    for (const conn of this.connections.values()) {
      if (!conn.helloDone || conn.closed) continue
      if (now - conn.lastHeartbeatAt <= timeout) continue
      this.deps.logger.warn(
        `broker ${conn.deviceId} missed heartbeats for ${now - conn.lastHeartbeatAt}ms; marking offline`,
      )
      try {
        conn.ws.close(4000, 'heartbeat timeout')
      } catch {
        // close 事件会完成清理。
      }
    }
  }

  private handleClose(conn: BrokerConnection): void {
    if (conn.closed) return
    conn.closed = true
    if (this.closing) return

    for (const pending of conn.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(
        protocolError('BROKER_DISCONNECTED', `device ${conn.deviceId} disconnected`),
      )
    }
    conn.pending.clear()

    for (const [key, entry] of [...this.execs]) {
      if (entry.deviceId !== conn.deviceId || entry.gen !== conn.gen) continue
      this.execs.delete(key)
      if (!entry.accepted) continue
      this.deps.onExecExit(conn.deviceId, {
        execId: entry.execId,
        code: null,
        signal: null,
        reason: 'broker_offline',
      })
    }

    this.deps.onBrokerDisconnected(conn.deviceId, conn.gen)

    if (this.connections.get(conn.deviceId) === conn) {
      this.connections.delete(conn.deviceId)
      const summary = this.getSummary(conn.deviceId)
      if (summary !== undefined) this.deps.onDeviceChanged(summary)
    }
  }

  private sendResponse(
    conn: BrokerConnection,
    id: FrameId,
    response: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    this.sendJson(conn, { t: 'res', id, ...response })
  }

  private sendJson(conn: BrokerConnection, frame: unknown): boolean {
    if (conn.closed || conn.ws.readyState !== WS_OPEN) return false
    try {
      conn.ws.send(JSON.stringify(frame))
      return true
    } catch (error) {
      this.deps.logger.warn(`failed to send frame to ${conn.deviceId}: ${String(error)}`)
      return false
    }
  }
}
