import type { WebSocket } from 'ws'

import {
  ChatSummaryChangeTracker,
  hasEnginesV2,
  hasMeshV1,
  hasScmV1,
  hasTasksV1,
  isUiOpFrom,
  MAX_WS_BUFFERED_BYTES,
  parseUiFrame,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectLegacyDeviceStatusBody,
  projectLegacyDeviceSummary,
  projectUiEnginesStatusBodyWithoutAuth,
  projectUiEnginesStatusBodyWithoutSystemEngines,
  protocolError,
  type BrokerEvtBody,
  type BrokerReqBody,
  type BrokerReqOp,
  type DeviceCap,
  type DeviceSummary,
  type EngineStatusMap,
  type FrameId,
  type Project,
  type ProtocolError,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiRequestFrame,
  type UpdateRecord,
} from '@starhive/protocol'

import { asProtocolError } from './types.js'
import { dispatchUiRequest } from './ui/dispatch.js'
import { UiSubscriptionManager } from './ui/subscriptions.js'
import { UiTerminalManager } from './ui/terminals.js'
import {
  capabilityForOp,
  chatKey,
  execTruncationKey,
  rawDataToBytes,
  WS_OPEN,
  type UiConnection,
  type UiHubDeps,
} from './ui/types.js'

export type { UiHubDeps } from './ui/types.js'

const DEFAULT_UI_PING_INTERVAL_MS = 25_000
const CHATS_CHANGED_DEBOUNCE_MS = 80

/**
 * 浏览器实时通道。
 *
 * channel 由 gateway 分配并登记归属（ui 连接 + 设备 + 会话 + connGen）；
 * 每帧校验归属，不匹配即丢弃并关闭该 channel。
 */
export class UiHub {
  private readonly deps: UiHubDeps
  private readonly connections = new Set<UiConnection>()
  private readonly terminals: UiTerminalManager
  private readonly subscriptions: UiSubscriptionManager
  private readonly chatSummaryTracker = new ChatSummaryChangeTracker()
  private readonly chatsChangedTimers = new Map<string, NodeJS.Timeout>()
  private pingTimer: NodeJS.Timeout | null = null
  private closing = false

  constructor(deps: UiHubDeps) {
    this.deps = deps
    this.terminals = new UiTerminalManager({
      brokerHub: deps.brokerHub,
      logger: deps.logger,
      maxBufferedBytes: () => this.maxBufferedBytes(),
      sendEvent: (conn, op, body) => this.sendEvent(conn, op, body),
    })
    this.subscriptions = new UiSubscriptionManager({
      brokerHub: deps.brokerHub,
      connections: this.connections,
      requireCapability: (deviceId, cap) => this.requireCapability(deviceId, cap),
      withClientProto: (conn, deviceId, op, body) => this.withClientProto(conn, deviceId, op, body),
      sendEvent: (conn, op, body) => this.sendEvent(conn, op, body),
    })
    const pingIntervalMs = deps.pingIntervalMs ?? DEFAULT_UI_PING_INTERVAL_MS
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => this.heartbeatConnections(), pingIntervalMs)
      this.pingTimer.unref()
    }
  }

  attach(ws: WebSocket, features: readonly string[] = []): void {
    const conn: UiConnection = {
      ws,
      closed: false,
      alive: true,
      subscribedAll: true,
      features: new Set(features),
      devices: new Set(),
      channels: new Set(),
      watches: new Map(),
      chats: new Set(),
      chatSubscriptionIds: new Map(),
      truncatedExecs: new Set(),
    }
    this.connections.add(conn)

    ws.on('pong', () => {
      conn.alive = true
    })
    ws.on('message', (data, isBinary) => {
      if (conn.closed) return
      conn.alive = true
      if (isBinary) this.terminals.handleBinary(conn, rawDataToBytes(data))
      else this.handleText(conn, data.toString())
    })
    ws.on('close', () => this.dropConnection(conn))
    ws.on('error', error => {
      this.deps.logger.warn(`ui ws error: ${String(error)}`)
    })
  }

  private heartbeatConnections(): void {
    if (this.closing) return
    for (const conn of [...this.connections]) {
      if (conn.closed || conn.ws.readyState !== WS_OPEN) continue
      if (!conn.alive) {
        this.deps.logger.warn('terminating unresponsive ui ws connection')
        try {
          conn.ws.terminate()
        } catch {
          // 连接可能正在关闭
        }
        this.dropConnection(conn)
        continue
      }
      conn.alive = false
      try {
        conn.ws.ping()
      } catch {
        // 发送 ping 失败由下一周期或 close 事件处理
      }
    }
  }

  deviceStatus(device: DeviceSummary): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, device.deviceId)) continue
      if (!conn.features.has('engines.v1')) {
        this.sendEvent(conn, 'device.status', projectLegacyDeviceStatusBody({ device }))
        continue
      }
      let nextDevice = hasEnginesV2(conn.features)
        ? device
        : projectDeviceSummaryWithoutSystemEngines(device)
      if (!conn.features.has('agentConfig.v3')) {
        nextDevice = projectDeviceSummaryWithoutEngineAuth(nextDevice)
      }
      if (!hasMeshV1(conn.features)) {
        nextDevice = projectDeviceSummaryWithoutMesh(nextDevice)
      }
      this.sendEvent(conn, 'device.status', { device: nextDevice })
    }
  }

  chatsChanged(deviceId: string): void {
    this.clearChatsChangedTimer(deviceId)
    for (const conn of this.connections) {
      if (!conn.features.has('chat.v2')) continue
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'chats.changed', { deviceId })
    }
  }

  private scheduleChatsChanged(deviceId: string): void {
    if (this.closing || this.chatsChangedTimers.has(deviceId)) return
    const timer = setTimeout(() => {
      this.chatsChangedTimers.delete(deviceId)
      if (!this.closing) this.chatsChanged(deviceId)
    }, CHATS_CHANGED_DEBOUNCE_MS)
    timer.unref()
    this.chatsChangedTimers.set(deviceId, timer)
  }

  private clearChatsChangedTimer(deviceId: string): void {
    const timer = this.chatsChangedTimers.get(deviceId)
    if (timer !== undefined) {
      clearTimeout(timer)
      this.chatsChangedTimers.delete(deviceId)
    }
  }

  enginesStatus(deviceId: string, engines: EngineStatusMap): void {
    for (const conn of this.connections) {
      if (!conn.features.has('engines.v1')) continue
      if (!this.subscribes(conn, deviceId)) continue
      let body = hasEnginesV2(conn.features)
        ? { deviceId, engines }
        : projectUiEnginesStatusBodyWithoutSystemEngines({ deviceId, engines })
      if (!conn.features.has('agentConfig.v3')) {
        body = projectUiEnginesStatusBodyWithoutAuth(body)
      }
      this.sendEvent(conn, 'engines.status', body)
    }
  }

  agentConfigChanged(rev: number): void {
    for (const conn of this.connections) {
      if (!conn.features.has('agentConfig.v1')) continue
      this.sendEvent(conn, 'agentConfig.changed', { rev })
    }
  }

  agentConfigDeviceStatus(body: UiEvtBody<'agentConfig.deviceStatus'>): void {
    for (const conn of this.connections) {
      if (!conn.features.has('agentConfig.v1')) continue
      this.sendEvent(conn, 'agentConfig.deviceStatus', body)
    }
  }

  channelCount(): number {
    return this.terminals.channelCount()
  }

  hasChannel(channel: number): boolean {
    return this.terminals.hasChannel(channel)
  }

  updateStatus(update: UpdateRecord): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'update.status', { update })
    }
  }

  deviceRemoved(deviceId: string): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'device.removed', { deviceId })
    }
  }

  projectsChanged(projects: Project[]): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'projects', { projects })
    }
  }

  execOutput(deviceId: string, body: BrokerEvtBody<'exec.output'>): void {
    const limit = this.maxBufferedBytes()
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      const key = execTruncationKey(deviceId, body.execId)

      if (conn.ws.bufferedAmount > limit) {
        if (conn.truncatedExecs.has(key)) continue
        conn.truncatedExecs.add(key)
        this.sendEvent(conn, 'exec.output', {
          deviceId,
          execId: body.execId,
          stream: body.stream,
          data: '',
          truncated: true,
        })
        continue
      }

      conn.truncatedExecs.delete(key)
      const event: UiEvtBody<'exec.output'> = {
        deviceId,
        execId: body.execId,
        stream: body.stream,
        data: body.data,
      }
      if (body.truncated === true) event.truncated = true
      this.sendEvent(conn, 'exec.output', event)
    }
  }

  execExit(deviceId: string, body: BrokerEvtBody<'exec.exit'>): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      conn.truncatedExecs.delete(execTruncationKey(deviceId, body.execId))
      this.sendEvent(conn, 'exec.exit', {
        deviceId,
        execId: body.execId,
        code: body.code,
        signal: body.signal,
        reason: body.reason,
      })
    }
  }

  fsChanged(deviceId: string, body: BrokerEvtBody<'fs.changed'>): void {
    this.subscriptions.fsChanged(deviceId, body)
  }

  chatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void {
    this.subscriptions.chatEvent(deviceId, body)
    if (
      body.subscriptionId === undefined &&
      this.chatSummaryTracker.observe(chatKey(deviceId, body.chatId), body.event)
    ) {
      this.scheduleChatsChanged(deviceId)
    }
  }

  taskSetupProgress(deviceId: string, body: BrokerEvtBody<'task.setupProgress'>): void {
    for (const conn of this.connections) {
      if (!hasTasksV1(conn.features)) continue
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.setupProgress', { deviceId, ...body })
    }
  }

  taskRemoteStatus(deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>): void {
    for (const conn of this.connections) {
      if (!hasScmV1(conn.features)) continue
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.remoteStatus', { deviceId, ...body })
    }
  }

  termClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void {
    this.terminals.termClosed(deviceId, channel, reason, gen)
  }

  terminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void {
    this.terminals.terminalData(deviceId, channel, payload, gen)
  }

  brokerDisconnected(deviceId: string, gen: number): void {
    this.clearChatsChangedTimer(deviceId)
    this.chatSummaryTracker.clearPrefix(`${deviceId}\u0000`)
    this.terminals.dropBrokerChannels(deviceId, gen)
    this.subscriptions.dropDeviceChatSubscriptions(deviceId)
    if (this.deps.brokerHub.currentGen(deviceId) === undefined) {
      this.subscriptions.dropDeviceWatches(deviceId)
    }
  }

  close(): void {
    this.closing = true
    for (const timer of this.chatsChangedTimers.values()) clearTimeout(timer)
    this.chatsChangedTimers.clear()
    this.chatSummaryTracker.clear()
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer)
      this.pingTimer = null
    }
    for (const conn of this.connections) {
      conn.closed = true
      try {
        conn.ws.close(1001, 'gateway_shutdown')
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    this.connections.clear()
    this.terminals.clear()
    this.subscriptions.clear()
  }

  private handleText(conn: UiConnection, text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok) {
      this.deps.logger.warn(`bad ui frame: ${parsed.error.message}`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    const frame = parsed.frame
    if (frame.t !== 'req') {
      this.deps.logger.warn(`browser sent ${frame.t} frame; closing connection`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    if (!isUiOpFrom(frame.op, 'browser')) {
      this.sendResponse(conn, frame.id, {
        ok: false,
        error: protocolError('BAD_REQUEST', `op ${frame.op} is not initiated by browser`),
      })
      return
    }
    void this.handleRequest(conn, frame)
  }

  private async handleRequest(conn: UiConnection, frame: UiRequestFrame): Promise<void> {
    try {
      const body = await dispatchUiRequest(
        {
          deps: this.deps,
          brokerHub: this.deps.brokerHub,
          logger: this.deps.logger,
          terminals: this.terminals,
          subscriptions: this.subscriptions,
          updateSubscription: (c, ids) => this.updateSubscription(c, ids),
          visibleDevices: c => this.visibleDevices(c),
          chatsChanged: id => this.chatsChanged(id),
          forwardOp: (c, deviceId, op, reqBody) => this.forwardOp(c, deviceId, op, reqBody),
        },
        conn,
        frame,
      )
      this.sendResponse(conn, frame.id, { ok: true, body })
    } catch (error) {
      this.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) })
    }
  }

  private requireCapability(deviceId: string, cap: DeviceCap): void {
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    if (!this.deps.brokerHub.hasCap(deviceId, cap)) {
      throw protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} does not support ${cap}`)
    }
  }

  private async forwardOp(
    conn: UiConnection,
    deviceId: string,
    op: BrokerReqOp,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const cap = capabilityForOp(op)
    if (cap === undefined) {
      throw protocolError('BAD_REQUEST', `op ${op} is not forwardable`)
    }
    this.requireCapability(deviceId, cap)
    return this.deps.brokerHub.request(
      deviceId,
      op,
      this.withClientProto(conn, deviceId, op, body) as BrokerReqBody<BrokerReqOp>,
    )
  }

  private withClientProto(
    conn: UiConnection,
    deviceId: string,
    op: string,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const { clientProto: _clientProto, ...rest } = body
    if (!op.startsWith('chat.') && op !== 'task.create' && op !== 'task.archive') return rest
    if (!this.deps.brokerHub.hasFeature(deviceId, 'chat.v3')) return rest
    return { ...rest, clientProto: conn.features.has('chat.v3') ? 3 : 2 }
  }

  private updateSubscription(conn: UiConnection, deviceIds: string[] | undefined): void {
    if (deviceIds === undefined || deviceIds.length === 0) {
      conn.subscribedAll = true
      conn.devices.clear()
      return
    }
    conn.subscribedAll = false
    conn.devices = new Set(deviceIds)
  }

  private visibleDevices(conn: UiConnection): DeviceSummary[] {
    const devices = this.deps.brokerHub.listSummaries()
    const visible = conn.subscribedAll
      ? devices
      : devices.filter(device => conn.devices.has(device.deviceId))
    if (!conn.features.has('engines.v1')) {
      return visible.map(projectLegacyDeviceSummary) as unknown as DeviceSummary[]
    }
    let projected = hasEnginesV2(conn.features)
      ? visible
      : visible.map(projectDeviceSummaryWithoutSystemEngines)
    if (!conn.features.has('agentConfig.v3')) {
      projected = projected.map(projectDeviceSummaryWithoutEngineAuth)
    }
    if (!hasMeshV1(conn.features)) {
      projected = projected.map(projectDeviceSummaryWithoutMesh)
    }
    return projected
  }

  private subscribes(conn: UiConnection, deviceId: string): boolean {
    return conn.subscribedAll || conn.devices.has(deviceId)
  }

  private dropConnection(conn: UiConnection): void {
    if (conn.closed) return
    conn.closed = true
    this.connections.delete(conn)
    this.subscriptions.dropConnection(conn)
    this.terminals.dropConnection(conn)
  }

  private maxBufferedBytes(): number {
    return this.deps.getConfig().params.maxWsBufferedBytes ?? MAX_WS_BUFFERED_BYTES
  }

  private sendResponse(
    conn: UiConnection,
    id: FrameId,
    response: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    this.sendJson(conn, { t: 'res', id, ...response })
  }

  private sendEvent<T extends UiEvtOp>(conn: UiConnection, op: T, body: UiEvtBody<T>): void {
    this.sendJson(conn, { t: 'evt', op, body })
  }

  private sendJson(conn: UiConnection, frame: unknown): void {
    if (this.closing || conn.closed || conn.ws.readyState !== WS_OPEN) return
    try {
      conn.ws.send(JSON.stringify(frame))
    } catch (error) {
      this.deps.logger.warn(`failed to send ui frame: ${String(error)}`)
    }
  }
}
