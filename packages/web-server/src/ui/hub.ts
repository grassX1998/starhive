import type { WebSocket } from 'ws'

import {
  ChatSummaryChangeTracker,
  MAX_WS_BUFFERED_BYTES,
  MAX_WS_PAYLOAD_BYTES,
  isUiOpFrom,
  parseUiFrame,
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
import { dispatchUiRequest, shouldPushBotsSnapshot } from './dispatch.js'
import { UiSubscriptionManager } from './subscriptions.js'
import { UiTerminalManager } from './terminals.js'
import {
  DEFAULT_ACTIVE_FG_STALE_MS,
  WS_OPEN,
  asProtocolError,
  capabilityForOp,
  chatKey,
  execTruncationKey,
  isActiveForegroundDeviceConnection,
  isReadOnlyUiConnection,
  rawDataToBytes,
  type MeshUiHubOptions,
  type UiConnection,
  type UiConnectionAuthContext,
  type UiConnectionMode,
} from './types.js'

export type { MeshUiHubOptions } from './types.js'

const DEFAULT_PING_INTERVAL_MS = 25_000
const BACKGROUND_PING_INTERVAL_MS = 60_000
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
  private readonly setBotDefaultEngine?: (
    botId: string,
    defaultEngine: import('@starhive/protocol').EngineName | null,
  ) => Promise<BotDefinition>
  private readonly maxBufferedBytes: () => number
  private readonly activeFgStaleMs: number
  private readonly now: () => number
  private readonly onActivityChange?: (activeClients: number) => void
  private readonly logger: WebLogger
  private readonly connections = new Set<UiConnection>()
  private readonly terminals: UiTerminalManager
  private readonly subscriptions: UiSubscriptionManager
  private readonly chatSummaryTracker = new ChatSummaryChangeTracker()
  private readonly chatsChangedTimers = new Map<string, NodeJS.Timeout>()
  private pingTimer: NodeJS.Timeout | null = null
  private bgPingTimer: NodeJS.Timeout | null = null
  private closing = false

  constructor(options: MeshUiHubOptions) {
    this.router = options.router
    this.listUpdates = options.listUpdates ?? (() => [])
    if (options.resolveBot !== undefined) this.resolveBot = options.resolveBot
    if (options.listBots !== undefined) this.listBots = options.listBots
    if (options.setBotDefaultEngine !== undefined) {
      this.setBotDefaultEngine = options.setBotDefaultEngine
    }
    this.maxBufferedBytes = options.maxBufferedBytes ?? (() => MAX_WS_BUFFERED_BYTES)
    this.activeFgStaleMs = options.activeFgStaleMs ?? DEFAULT_ACTIVE_FG_STALE_MS
    this.now = options.now ?? (() => Date.now())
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
      sendEvent: (conn, op, body) => this.sendEvent(conn, op, body),
    })
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => this.heartbeat('fg'), pingIntervalMs)
      this.pingTimer.unref()
    }
    const bgPingIntervalMs =
      options.backgroundPingIntervalMs ??
      (pingIntervalMs > 0 ? BACKGROUND_PING_INTERVAL_MS : 0)
    if (bgPingIntervalMs > 0) {
      this.bgPingTimer = setInterval(() => this.heartbeat('bg'), bgPingIntervalMs)
      this.bgPingTimer.unref()
    }
  }

  get clientCount(): number {
    return this.connections.size
  }

  /** 判断指定设备当前是否存在活跃的 `mode=fg` `/ws/ui` 前台连接（仅活跃前台连接抑制 FCM 唤醒）。 */
  hasActiveDeviceConnection(deviceId: string): boolean {
    const nowMs = this.now()
    for (const conn of this.connections) {
      if (conn.principal?.id === deviceId && isActiveForegroundDeviceConnection(conn, nowMs, this.activeFgStaleMs)) return true
    }
    return false
  }

  /** 返回当前持有活跃前台 `/ws/ui` 连接的设备 ID 集合。 */
  listActiveUiDeviceIds(): ReadonlySet<string> {
    const ids = new Set<string>()
    const nowMs = this.now()
    for (const conn of this.connections) {
      if (isActiveForegroundDeviceConnection(conn, nowMs, this.activeFgStaleMs)) ids.add(conn.principal!.id)
    }
    return ids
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
      lastActivityAtMs: this.now(),
      mode: authContext?.mode ?? 'fg',
      subscribedAll: true,
      features: new Set(features),
      devices: new Set(),
      channels: new Set(),
      watches: new Map(),
      chats: new Set(),
      chatSubscriptionIds: new Map(),
      bots: new Set(),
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
      ...(authContext?.requireWorkspaceWrite !== undefined
        ? { requireWorkspaceWrite: authContext.requireWorkspaceWrite }
        : {}),
    }
    this.connections.add(conn)
    this.onActivityChange?.(this.connections.size)

    ws.on('pong', () => { conn.alive = true; conn.lastActivityAtMs = this.now() })
    ws.on('message', (data, isBinary) => {
      if (conn.closed || !this.refreshConnectionAuth(conn)) return
      conn.alive = true
      conn.lastActivityAtMs = this.now()
      if (isBinary) {
        if (!isReadOnlyUiConnection(conn)) this.terminals.handleBinary(conn, rawDataToBytes(data))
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
      this.sendEvent(conn, 'device.status', { device })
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
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'chats.changed', { deviceId })
    }
  }

  enginesStatus(deviceId: string, engines: EngineStatusMap): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'engines.status', { deviceId, engines })
    }
  }

  agentConfigChanged(rev: number): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'agentConfig.changed', { rev })
    }
  }

  agentConfigDeviceStatus(body: UiEvtBody<'agentConfig.deviceStatus'>): void {
    for (const conn of this.connections) {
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
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.setupProgress', { deviceId, ...body })
    }
  }

  taskRemoteStatus(deviceId: string, body: BrokerEvtBody<'task.remoteStatus'>): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      this.sendEvent(conn, 'task.remoteStatus', { deviceId, ...body })
    }
  }

  botEvent(hostDeviceId: string, body: BrokerEvtBody<'bot.event'>): void {
    this.subscriptions.botEvent(hostDeviceId, body)
  }

  botsChanged(body: UiEvtBody<'bots.changed'>): void {
    for (const conn of this.connections) {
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
    if (this.pingTimer !== null) { clearInterval(this.pingTimer); this.pingTimer = null }
    if (this.bgPingTimer !== null) { clearInterval(this.bgPingTimer); this.bgPingTimer = null }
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
    }
    if (conn.verifyAuth !== undefined && !conn.verifyAuth()) {
      this.revokeConnection(conn, revokedReason)
      return false
    }
    return true
  }

  private heartbeat(mode: UiConnectionMode): void {
    if (this.closing) return
    for (const conn of [...this.connections]) {
      if ((conn.mode ?? 'fg') !== mode) continue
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
      if (parsed.unknownOp !== undefined) {
        const { t, op, id } = parsed.unknownOp
        if (t === 'req' && id !== undefined) {
          this.logger.warn(`ui client sent unsupported req op ${op}; replying UNSUPPORTED_BY_DEVICE without closing ws`)
          this.sendResponse(conn, id, {
            ok: false,
            error: protocolError('UNSUPPORTED_BY_DEVICE', parsed.error.message),
          })
        } else {
          this.logger.warn(`ignoring unsupported ui ${t} op ${op}`)
        }
        return
      }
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
          ...(this.setBotDefaultEngine !== undefined
            ? {
                setBotDefaultEngine: async (botId, defaultEngine) => {
                  const bot = await this.setBotDefaultEngine!(botId, defaultEngine)
                  if (this.listBots !== undefined) {
                    this.botsChanged({ bots: this.listBots() })
                  }
                  return bot
                },
              }
            : {}),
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
      if (this.listBots !== undefined && shouldPushBotsSnapshot(frame.op, conn)) {
        this.sendEvent(conn, 'bots.changed', { bots: this.listBots().filter(b => b.archived !== true) })
      }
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
    _conn: UiConnection,
    deviceId: string,
    op: BrokerReqOp,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const cap = capabilityForOp(op)
    if (cap === undefined) {
      throw protocolError('BAD_REQUEST', `op ${op} is not forwardable`)
    }
    this.requireCapability(deviceId, cap)
    return this.router.request(deviceId, op, body as BrokerReqBody<BrokerReqOp>)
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
    return conn.subscribedAll
      ? devices
      : devices.filter(device => conn.devices.has(device.deviceId))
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
    if (this.closing || conn.closed || conn.ws.readyState !== WS_OPEN) return
    const serialized = JSON.stringify({ t: 'res', id, ...response })
    const bytes = Buffer.byteLength(serialized, 'utf8')
    if (bytes > MAX_WS_PAYLOAD_BYTES) {
      this.logger.warn(
        `blocked oversized ui ws response (id=${String(id)}, bytes=${bytes}, max=${MAX_WS_PAYLOAD_BYTES})`,
      )
      this.sendJson(conn, {
        t: 'res',
        id,
        ok: false,
        error: protocolError(
          'BAD_REQUEST',
          `响应帧体积 ${bytes} 字节超过单帧上限 ${MAX_WS_PAYLOAD_BYTES} 字节`,
        ),
      })
      return
    }
    try {
      conn.ws.send(serialized)
    } catch (error) {
      this.logger.warn(`failed to send ui frame: ${String(error)}`)
    }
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
