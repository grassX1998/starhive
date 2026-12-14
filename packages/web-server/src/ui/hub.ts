import type { WebSocket } from 'ws'

import {
  ChatSummaryChangeTracker,
  MAX_WS_BUFFERED_BYTES,
  hasBotV1,
  hasEnginesV2,
  hasHostAgentProjectVcsV1,
  hasHostAgentQueueV1,
  hasHostAgentRemoteV1,
  hasHostAgentRetryV1,
  hasHostAgentV1,
  hasHostAgentV2,
  hasMeshV1,
  hasScmV1,
  hasTasksV1,
  isUiOpFrom,
  parseUiFrame,
  projectDeviceSummaryWithoutEngineAuth,
  projectDeviceSummaryWithoutMesh,
  projectDeviceSummaryWithoutSystemEngines,
  projectHostAgentEventWithoutProjectVcsV1,
  projectHostAgentEventWithoutRemoteV1,
  projectHostAgentEventWithoutV2,
  projectLegacyDeviceStatusBody,
  projectLegacyDeviceSummary,
  projectUiEnginesStatusBodyWithoutAuth,
  projectUiEnginesStatusBodyWithoutSystemEngines,
  protocolError,
  type BotDefinition,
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

import type { PeerRouter, WebLogger } from '../types.js'
import { dispatchUiRequest } from './dispatch.js'
import { UiSubscriptionManager } from './subscriptions.js'
import { UiTerminalManager } from './terminals.js'
import {
  WS_OPEN,
  asProtocolError,
  capabilityForOp,
  chatKey,
  execTruncationKey,
  rawDataToBytes,
  type MeshUiHubOptions,
  type UiConnection,
  type UiConnectionAuthContext,
} from './types.js'

export type { MeshUiHubOptions } from './types.js'

const DEFAULT_PING_INTERVAL_MS = 25_000
const CHATS_CHANGED_DEBOUNCE_MS = 80

/**
 * 分布式节点浏览器实时通道（`/ws/ui`）：
 * 基于 `PeerRouter` 抽象工作，模块化编排终端通道、文件/对话订阅与协议特性投影。
 */
export class MeshUiHub {
  private readonly router: PeerRouter
  private readonly listUpdates: (ids?: readonly string[]) => UpdateRecord[]
  private readonly resolveBot?: (botId: string) => BotDefinition | undefined
  private readonly listBots?: () => BotDefinition[]
  private readonly maxBufferedBytes: () => number
  private readonly onActivityChange?: (activeClients: number) => void
  private readonly logger: WebLogger
  private readonly connections = new Set<UiConnection>()
  private readonly terminals: UiTerminalManager
  private readonly subscriptions: UiSubscriptionManager
  private readonly chatSummaryTracker = new ChatSummaryChangeTracker()
  private readonly chatsChangedTimers = new Map<string, NodeJS.Timeout>()
  private pingTimer: NodeJS.Timeout | null = null
  private closing = false

  constructor(options: MeshUiHubOptions) {
    this.router = options.router
    this.listUpdates = options.listUpdates ?? (() => [])
    if (options.resolveBot !== undefined) this.resolveBot = options.resolveBot
    if (options.listBots !== undefined) this.listBots = options.listBots
    this.maxBufferedBytes = options.maxBufferedBytes ?? (() => MAX_WS_BUFFERED_BYTES)
    this.onActivityChange = options.onActivityChange
    this.logger = options.logger
    this.terminals = new UiTerminalManager({
      router: this.router,
      logger: this.logger,
      maxBufferedBytes: () => this.maxBufferedBytes(),
      sendEvent: (conn, op, body) => this.sendEvent(conn, op, body),
    })
    this.subscriptions = new UiSubscriptionManager({
      router: this.router,
      connections: this.connections,
      requireCapability: (deviceId, cap) => this.requireCapability(deviceId, cap),
      withClientProto: (conn, deviceId, op, body) => this.withClientProto(conn, deviceId, op, body),
      sendEvent: (conn, op, body) => this.sendEvent(conn, op, body),
    })
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => this.heartbeat(), pingIntervalMs)
      this.pingTimer.unref()
    }
  }

  get clientCount(): number {
    return this.connections.size
  }

  channelCount(): number {
    return this.terminals.channelCount()
  }

  hasChannel(channel: number): boolean {
    return this.terminals.hasChannel(channel)
  }

  attach(
    ws: WebSocket,
    features: readonly string[] = [],
    authContext?: UiConnectionAuthContext,
  ): void {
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
      ...(authContext?.principal !== undefined ? { principal: authContext.principal } : {}),
      ...(authContext?.sessionKey !== undefined ? { sessionKey: authContext.sessionKey } : {}),
      ...(authContext?.resolvePrincipal !== undefined
        ? { resolvePrincipal: authContext.resolvePrincipal }
        : {}),
      ...(authContext?.verifyAuth !== undefined ? { verifyAuth: authContext.verifyAuth } : {}),
      ...(authContext?.getWorkspaceInfo !== undefined
        ? { getWorkspaceInfo: authContext.getWorkspaceInfo }
        : {}),
    }
    this.connections.add(conn)
    this.onActivityChange?.(this.connections.size)

    ws.on('pong', () => {
      conn.alive = true
    })
    ws.on('message', (data, isBinary) => {
      if (conn.closed) return
      if (!this.refreshConnectionAuth(conn)) return
      conn.alive = true
      if (isBinary) {
        if (conn.principal?.role === 'untrusted' || conn.getWorkspaceInfo?.()?.canWrite === false) {
          return
        }
        this.terminals.handleBinary(conn, rawDataToBytes(data))
      } else {
        this.handleText(conn, data.toString())
      }
    })
    ws.on('close', () => this.dropConnection(conn))
    ws.on('error', error => {
      this.logger.warn(`mesh ui ws error: ${String(error)}`)
    })
  }

  /** 按设备 ID 立即踢断已建立的 UI WebSocket 连接（用于 NS1 成员吊销实时生效）。 */
  disconnectByDeviceId(deviceId: string, reason = 'device_revoked'): number {
    let closed = 0
    for (const conn of [...this.connections]) {
      if (conn.principal?.kind === 'device' && conn.principal.id === deviceId) {
        this.revokeConnection(conn, reason)
        closed += 1
      }
    }
    return closed
  }

  /** 按会话指纹立即踢断已建立的 UI WebSocket 连接（用于 /api/logout 实时失效）。 */
  disconnectBySessionKey(sessionKey: string, reason = 'logged_out'): number {
    let closed = 0
    for (const conn of [...this.connections]) {
      if (conn.sessionKey === sessionKey) {
        this.revokeConnection(conn, reason)
        closed += 1
      }
    }
    return closed
  }

  /** 扫描并踢断全部已失效会话或已降权连接的 UI WebSocket 连接。 */
  disconnectRevokedSessions(reason = 'session_revoked'): number {
    let closed = 0
    for (const conn of [...this.connections]) {
      if (!this.refreshConnectionAuth(conn, reason)) closed += 1
    }
    return closed
  }

  deviceStatus(device: DeviceSummary): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, device.deviceId)) continue
      if (!conn.features.has('engines.v1')) {
        this.sendEvent(conn, 'device.status', projectLegacyDeviceStatusBody({ device }))
        continue
      }
      let next = hasEnginesV2(conn.features)
        ? device
        : projectDeviceSummaryWithoutSystemEngines(device)
      if (!conn.features.has('agentConfig.v3')) next = projectDeviceSummaryWithoutEngineAuth(next)
      if (!hasMeshV1(conn.features)) next = projectDeviceSummaryWithoutMesh(next)
      this.sendEvent(conn, 'device.status', { device: next })
    }
  }

  deviceRemoved(deviceId: string): void {
    for (const conn of this.connections) this.sendEvent(conn, 'device.removed', { deviceId })
  }

  updateStatus(update: UpdateRecord): void {
    for (const conn of this.connections) this.sendEvent(conn, 'update.status', { update })
  }

  projectsChanged(projects: Project[]): void {
    for (const conn of this.connections) this.sendEvent(conn, 'projects', { projects })
  }

  chatsChanged(deviceId: string): void {
    this.clearChatsChangedTimer(deviceId)
    for (const conn of this.connections) {
      if (!conn.features.has('chat.v2') || !this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'chats.changed', { deviceId })
    }
  }

  enginesStatus(deviceId: string, engines: EngineStatusMap): void {
    for (const conn of this.connections) {
      if (!conn.features.has('engines.v1') || !this.subscribes(conn, deviceId)) continue
      let body = hasEnginesV2(conn.features)
        ? { deviceId, engines }
        : projectUiEnginesStatusBodyWithoutSystemEngines({ deviceId, engines })
      if (!conn.features.has('agentConfig.v3')) body = projectUiEnginesStatusBodyWithoutAuth(body)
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
      this.sendEvent(conn, 'exec.output', {
        deviceId,
        execId: body.execId,
        stream: body.stream,
        data: body.data,
        ...(body.truncated === true ? { truncated: true } : {}),
      })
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
      if (!hasTasksV1(conn.features) || !this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.setupProgress', { deviceId, ...body })
    }
  }

  taskRemoteStatus(deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>): void {
    for (const conn of this.connections) {
      if (!hasScmV1(conn.features) || !this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.remoteStatus', { deviceId, ...body })
    }
  }

  hostAgentEvent(deviceId: string, body: BrokerEvtBody<'hostAgent.event'>): void {
    for (const conn of this.connections) {
      if (!hasHostAgentV1(conn.features) || !this.subscribes(conn, deviceId)) continue
      if (body.event.type === 'queue' && !hasHostAgentQueueV1(conn.features)) continue
      if (body.event.type === 'turn_retrying' && !hasHostAgentRetryV1(conn.features)) continue
      let projected = hasHostAgentV2(conn.features)
        ? body
        : projectHostAgentEventWithoutV2(body)
      if (!hasHostAgentProjectVcsV1(conn.features)) {
        projected = projectHostAgentEventWithoutProjectVcsV1(projected)
      }
      if (!hasHostAgentRemoteV1(conn.features)) {
        projected = projectHostAgentEventWithoutRemoteV1(projected)
      }
      this.sendEvent(conn, 'hostAgent.event', { deviceId, ...projected })
    }
  }

  botEvent(hostDeviceId: string, body: BrokerEvtBody<'bot.event'>): void {
    for (const conn of this.connections) {
      if (!hasBotV1(conn.features)) continue
      this.sendEvent(conn, 'bot.event', { botId: body.botId, hostDeviceId, event: body.event })
    }
  }

  botsChanged(body: UiEvtBody<'bots.changed'>): void {
    for (const conn of this.connections) {
      if (!hasBotV1(conn.features)) continue
      this.sendEvent(conn, 'bots.changed', body)
    }
  }

  termClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void {
    this.terminals.termClosed(deviceId, channel, reason, gen)
  }

  terminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void {
    this.terminals.terminalData(deviceId, channel, payload, gen)
  }

  peerDisconnected(deviceId: string, gen: number): void {
    this.clearChatsChangedTimer(deviceId)
    this.chatSummaryTracker.clearPrefix(`${deviceId}\u0000`)
    this.terminals.dropBrokerChannels(deviceId, gen)
    this.subscriptions.dropDeviceChatSubscriptions(deviceId)
    if (this.router.currentGen(deviceId) === undefined) {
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
        conn.ws.close(1001, 'web_shutdown')
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    this.connections.clear()
    this.terminals.clear()
    this.subscriptions.clear()
    this.onActivityChange?.(0)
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

  private refreshConnectionAuth(conn: UiConnection, revokedReason = 'session_revoked'): boolean {
    if (conn.resolvePrincipal !== undefined) {
      const latest = conn.resolvePrincipal()
      if (latest === undefined) {
        this.revokeConnection(conn, revokedReason)
        return false
      }
      conn.principal = latest
      if (latest.role === 'untrusted') {
        this.revokeConnection(conn, 'role_downgraded')
        return false
      }
    }
    if (conn.verifyAuth !== undefined && !conn.verifyAuth()) {
      this.revokeConnection(conn, revokedReason)
      return false
    }
    if (conn.principal?.role === 'untrusted' || conn.getWorkspaceInfo?.()?.role === 'untrusted') {
      this.revokeConnection(conn, 'role_downgraded')
      return false
    }
    return true
  }

  private heartbeat(): void {
    if (this.closing) return
    for (const conn of [...this.connections]) {
      if (conn.closed || conn.ws.readyState !== WS_OPEN) continue
      if (!this.refreshConnectionAuth(conn)) continue
      if (!conn.alive) {
        this.logger.warn('terminating unresponsive ui ws connection')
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

  private handleText(conn: UiConnection, text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok) {
      this.logger.warn(`bad ui frame: ${parsed.error.message}`)
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    const frame = parsed.frame
    if (frame.t !== 'req') {
      this.logger.warn(`browser sent ${frame.t} frame; closing connection`)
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
          router: this.router,
          listUpdates: this.listUpdates,
          ...(this.resolveBot !== undefined ? { resolveBot: this.resolveBot } : {}),
          ...(this.listBots !== undefined ? { listBots: this.listBots } : {}),
          logger: this.logger,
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
    if (!this.router.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    if (!this.router.hasCap(deviceId, cap)) {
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
    return this.router.request(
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
    if (!this.router.hasFeature(deviceId, 'chat.v3')) return rest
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
    const devices = this.router.listSummaries()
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

  private revokeConnection(conn: UiConnection, reason: string): void {
    if (conn.closed) return
    try {
      conn.ws.close(4001, reason)
    } catch {
      try {
        conn.ws.terminate()
      } catch {
        // 连接可能已关闭
      }
    }
    this.dropConnection(conn)
  }

  private dropConnection(conn: UiConnection): void {
    if (conn.closed) return
    conn.closed = true
    this.connections.delete(conn)
    this.subscriptions.dropConnection(conn)
    this.terminals.dropConnection(conn)
    this.onActivityChange?.(this.connections.size)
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
      this.logger.warn(`failed to send ui frame: ${String(error)}`)
    }
  }
}
