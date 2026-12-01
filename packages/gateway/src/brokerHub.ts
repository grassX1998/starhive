import type { WebSocket } from 'ws'

import {
  MAX_U32,
  brokerOps,
  decodeTerminalFrame,
  encodeTerminalFrame,
  formatIssues,
  hasEnginesV2,
  normalizePlatform,
  protocolError,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'

import { handleBrokerTextFrame } from './broker/dispatch.js'
import {
  execKey,
  featureForBrokerOp,
  rawDataToBytes,
  type BrokerConnection,
  type BrokerHubDeps,
  type ExecEntry,
} from './broker/protocol.js'
import { effectiveDeviceHostname } from './store.js'
import { asProtocolError } from './types.js'

export type { BrokerHubDeps } from './broker/protocol.js'

const WS_OPEN = 1
const CONN_GEN_COUNTER = 'conn_gen'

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

  /** 根据操作类型放宽慢操作超时（生产默认 >= 5s 时生效，避免 10s 掐断归档/worktree/fetch 等合法耗时操作）。 */
  private defaultTimeoutForOp(op: BrokerReqOp): number {
    const base = this.deps.requestTimeoutMs
    if (base < 5_000) return base
    switch (op) {
      case 'task.create':
        return Math.max(base, 180_000)
      case 'task.archive':
      case 'subtask.archive':
      case 'git.worktreeRemove':
      case 'git.worktreeCreate':
      case 'git.fetch':
      case 'git.push':
        return Math.max(base, 65_000)
      case 'git.mergeCheck':
      case 'git.status':
      case 'git.diffBranch':
      case 'git.diffBase':
        return Math.max(base, 20_000)
      default:
        return base
    }
  }

  /** 向 broker 发请求并按 id 关联响应；超时或断线都会失败。 */
  request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs = this.defaultTimeoutForOp(op),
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

  /** 向所有已协商 mesh.v1 的在线 broker 推送目录等控制面事件。 */
  broadcastMeshEvent(op: 'directory.sync', body: unknown): void {
    for (const conn of this.connections.values()) {
      if (!conn.helloDone || conn.closed) continue
      if (!conn.features.has('mesh.v1')) continue
      this.sendJson(conn, { t: 'evt', op, body })
    }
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
        pending.reject(protocolError('BROKER_DISCONNECTED', 'gateway is shutting down'))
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
      hostname: effectiveDeviceHostname(row),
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
    if (row.peerPort !== null) summary.peerPort = row.peerPort
    if (row.webEnabled || row.webPort !== null || row.webBind !== null) {
      summary.webEnabled = row.webEnabled
    }
    if (row.webBind !== null) summary.webBind = row.webBind
    if (row.webPort !== null) summary.webPort = row.webPort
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
    handleBrokerTextFrame(
      {
        deps: this.deps,
        execs: this.execs,
        isCurrent: c => this.isCurrent(c),
        inMaintenance: () => this.inMaintenance(),
        getSummary: deviceId => this.getSummary(deviceId),
        sendResponse: (c, id, res) => this.sendResponse(c, id, res),
      },
      conn,
      text,
    )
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
