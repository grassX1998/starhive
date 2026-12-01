import { randomUUID } from 'node:crypto'

import {
  ChatSummaryChangeTracker,
  MAX_WS_BUFFERED_BYTES,
  decodeTerminalFrame,
  downgradeChatEventImages,
  encodeTerminalFrame,
  hasChatChildEventsV1,
  hasChatLazyV1,
  hasEnginesV2,
  hasMeshV1,
  hasScmV1,
  hasSubtasksV1,
  hasTasksV1,
  isChatV3OnlyOp,
  isScmV1OnlyOp,
  isSystemEngine,
  isTasksV1DiffBaseBody,
  isTasksV1OnlyOp,
  isUiOpFrom,
  parseUiFrame,
  projectChatEventWithoutLazy,
  projectChatFrameToV2,
  projectChatListResponseWithoutSystemEngines,
  projectChatSummaryToV2,
  projectChatSummaryWithoutScm,
  projectChatSummaryWithoutSubtasks,
  projectChatSummaryWithoutTasks,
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
  type BrokerResBody,
  type ChatStreamEvent,
  type ChatSummary,
  type DeviceCap,
  type DeviceSummary,
  type EngineStatusMap,
  type FrameId,
  type Project,
  type ProtocolError,
  type ResumeResponse,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiRequestFrame,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'
import type { RawData, WebSocket } from 'ws'

import type { PeerRouter, WebLogger } from './types.js'

const WS_OPEN = 1
const MAX_CHANNEL_ID = 0xffffffff
const DEFAULT_PING_INTERVAL_MS = 25_000
const CHATS_CHANGED_DEBOUNCE_MS = 80

interface UiConn {
  ws: WebSocket
  closed: boolean
  alive: boolean
  subscribedAll: boolean
  features: ReadonlySet<string>
  devices: Set<string>
  channels: Set<number>
  watches: Map<string, { deviceId: string; watchId: string; path: string }>
  chats: Set<string>
  chatSubscriptionIds: Map<string, Set<string>>
  truncatedExecs: Set<string>
}

interface TermChannel {
  id: number
  deviceId: string
  session: string
  gen: number
  owner: UiConn
}

export interface MeshUiHubOptions {
  router: PeerRouter
  listUpdates?: (ids?: readonly string[]) => UpdateRecord[]
  maxBufferedBytes?: () => number
  pingIntervalMs?: number
  onActivityChange?: (activeClients: number) => void
  logger: WebLogger
}

function asProtocolError(error: unknown): ProtocolError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    'message' in error &&
    typeof (error as { code: unknown }).code === 'string' &&
    typeof (error as { message: unknown }).message === 'string'
  ) {
    return error as ProtocolError
  }
  return protocolError('INTERNAL', error instanceof Error ? error.message : String(error))
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function capabilityForOp(op: string): DeviceCap | undefined {
  if (op.startsWith('fs.')) return 'fs'
  if (op.startsWith('git.') || op.startsWith('scm.')) return 'git'
  if (op.startsWith('chat.') || op.startsWith('task.')) return 'chat'
  return undefined
}

function projectChatSummary(conn: UiConn, summary: ChatSummary): ChatSummary {
  if (!conn.features.has('chat.v3')) return projectChatSummaryToV2(summary)
  let next = hasTasksV1(conn.features) ? summary : projectChatSummaryWithoutTasks(summary)
  if (!hasScmV1(conn.features)) next = projectChatSummaryWithoutScm(next)
  if (!hasSubtasksV1(conn.features)) next = projectChatSummaryWithoutSubtasks(next)
  return next
}

function projectChatEvent(
  conn: UiConn,
  frame: { seq: number; event: ChatStreamEvent; subscriptionId?: string },
): ChatStreamEvent {
  let event = conn.features.has('chat.v3')
    ? frame.event
    : projectChatFrameToV2({
        seq: frame.seq,
        event: frame.event,
        ...(frame.subscriptionId === undefined ? {} : { subscriptionId: frame.subscriptionId }),
      }).event
  if (conn.features.has('chat.v3') && !hasChatLazyV1(conn.features)) {
    event = projectChatEventWithoutLazy(frame.seq, event)
  }
  return conn.features.has('chat.images.v1') ? event : downgradeChatEventImages(event)
}

/**
 * 分布式节点共享的浏览器实时通道（`/ws/ui`）：
 * 完全基于 `PeerRouter` 抽象工作，无需感知底层是进程内零拷贝还是 Tailnet mTLS 直连。
 */
export class MeshUiHub {
  private readonly router: PeerRouter
  private readonly listUpdates: (ids?: readonly string[]) => UpdateRecord[]
  private readonly maxBufferedBytes: () => number
  private readonly onActivityChange?: (activeClients: number) => void
  private readonly logger: WebLogger
  private readonly connections = new Set<UiConn>()
  private readonly channels = new Map<number, TermChannel>()
  private readonly watches = new Map<string, { deviceId: string; watchId: string; path: string; owners: Set<UiConn> }>()
  private readonly chatSubscriptions = new Map<string, Set<UiConn>>()
  private readonly subscriptionOwners = new Map<string, UiConn>()
  private readonly chatSummaryTracker = new ChatSummaryChangeTracker()
  private readonly chatsChangedTimers = new Map<string, NodeJS.Timeout>()
  private nextChannel = 0
  private pingTimer: NodeJS.Timeout | null = null
  private closing = false

  constructor(options: MeshUiHubOptions) {
    this.router = options.router
    this.listUpdates = options.listUpdates ?? (() => [])
    this.maxBufferedBytes = options.maxBufferedBytes ?? (() => MAX_WS_BUFFERED_BYTES)
    this.onActivityChange = options.onActivityChange
    this.logger = options.logger
    const pingIntervalMs = options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS
    if (pingIntervalMs > 0) {
      this.pingTimer = setInterval(() => this.heartbeat(), pingIntervalMs)
      this.pingTimer.unref()
    }
  }

  get clientCount(): number {
    return this.connections.size
  }

  attach(ws: WebSocket, features: readonly string[] = []): void {
    const conn: UiConn = {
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
    this.onActivityChange?.(this.connections.size)

    ws.on('pong', () => {
      conn.alive = true
    })
    ws.on('message', (data, isBinary) => {
      if (conn.closed) return
      conn.alive = true
      if (isBinary) this.handleBinary(conn, rawDataToBytes(data))
      else this.handleText(conn, data.toString())
    })
    ws.on('close', () => this.dropConnection(conn))
    ws.on('error', error => {
      this.logger.warn(`mesh ui ws error: ${String(error)}`)
    })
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
      if (!conn.features.has('engines.v1') || !this.subscribes(conn, deviceId)) continue
      let body = hasEnginesV2(conn.features)
        ? { deviceId, engines }
        : projectUiEnginesStatusBodyWithoutSystemEngines({ deviceId, engines })
      if (!conn.features.has('agentConfig.v3')) body = projectUiEnginesStatusBodyWithoutAuth(body)
      this.sendEvent(conn, 'engines.status', body)
    }
  }

  execOutput(deviceId: string, body: BrokerEvtBody<'exec.output'>): void {
    const limit = this.maxBufferedBytes()
    for (const conn of this.connections) {
      if (!this.subscribes(conn, deviceId)) continue
      const key = `${deviceId}\u0000${body.execId}`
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
      conn.truncatedExecs.delete(`${deviceId}\u0000${body.execId}`)
      this.sendEvent(conn, 'exec.exit', { deviceId, ...body })
    }
  }

  fsChanged(deviceId: string, body: BrokerEvtBody<'fs.changed'>): void {
    const key = `${deviceId}\u0000${body.watchId}`
    for (const conn of this.connections) {
      if (!conn.watches.has(key)) continue
      this.sendEvent(conn, 'fs.changed', { deviceId, ...body })
    }
  }

  chatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void {
    const key = `${deviceId}\u0000${body.chatId}`
    if (body.subscriptionId !== undefined) {
      const owner = this.subscriptionOwners.get(body.subscriptionId)
      if (owner === undefined || owner.closed) return
      if (!owner.features.has('chat.v2') || !owner.chats.has(key)) return
      this.sendEvent(owner, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: projectChatEvent(owner, body),
        subscriptionId: body.subscriptionId,
      })
      return
    }
    for (const conn of this.connections) {
      if (!conn.features.has('chat.v2') || !conn.chats.has(key)) continue
      this.sendEvent(conn, 'chat.event', {
        deviceId,
        chatId: body.chatId,
        seq: body.seq,
        event: projectChatEvent(conn, body),
      })
    }
    if (this.chatSummaryTracker.observe(key, body.event)) {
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

  terminalData(deviceId: string, channelId: number, payload: Uint8Array, gen: number): void {
    const existing = this.channels.get(channelId)
    if (existing === undefined) return
    if (existing.deviceId !== deviceId || existing.gen !== gen) {
      this.closeChannel(existing, 'error', true, false)
      return
    }
    const owner = existing.owner
    if (owner.closed || owner.ws.readyState !== WS_OPEN) {
      this.closeChannel(existing, 'client_closed', false, false)
      return
    }
    if (owner.ws.bufferedAmount > this.maxBufferedBytes()) {
      this.closeChannel(existing, 'slow_consumer', true, true)
      return
    }
    try {
      owner.ws.send(encodeTerminalFrame(channelId, payload))
    } catch {
      this.closeChannel(existing, 'error', true, true)
    }
  }

  termClosed(deviceId: string, channelId: number, reason: TermClosedReason, gen: number): void {
    const existing = this.channels.get(channelId)
    if (existing === undefined || existing.deviceId !== deviceId || existing.gen !== gen) return
    this.closeChannel(existing, reason, true, false)
  }

  peerDisconnected(deviceId: string, gen: number): void {
    this.clearChatsChangedTimer(deviceId)
    this.chatSummaryTracker.clearPrefix(`${deviceId}\u0000`)
    for (const ch of [...this.channels.values()]) {
      if (ch.deviceId === deviceId && ch.gen === gen) {
        this.closeChannel(ch, 'broker_offline', true, false)
      }
    }
    const prefix = `${deviceId}\u0000`
    for (const conn of this.connections) {
      for (const key of [...conn.chats]) {
        if (!key.startsWith(prefix)) continue
        conn.chats.delete(key)
        this.clearChatSubIds(conn, key)
        const owners = this.chatSubscriptions.get(key)
        owners?.delete(conn)
        if (owners?.size === 0) this.chatSubscriptions.delete(key)
      }
      if (!this.router.isOnline(deviceId)) {
        for (const key of [...conn.watches.keys()]) {
          if (!key.startsWith(prefix)) continue
          conn.watches.delete(key)
          const entry = this.watches.get(key)
          entry?.owners.delete(conn)
          if (entry?.owners.size === 0) this.watches.delete(key)
        }
      }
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
        conn.ws.close(1001, 'web_server_shutdown')
      } catch {
        // ignore
      }
    }
    this.connections.clear()
    this.channels.clear()
    this.watches.clear()
    this.chatSubscriptions.clear()
    this.subscriptionOwners.clear()
    this.onActivityChange?.(0)
  }

  private heartbeat(): void {
    if (this.closing) return
    for (const conn of [...this.connections]) {
      if (conn.closed || conn.ws.readyState !== WS_OPEN) continue
      if (!conn.alive) {
        try {
          conn.ws.terminate()
        } catch {
          // ignore
        }
        this.dropConnection(conn)
        continue
      }
      conn.alive = false
      try {
        conn.ws.ping()
      } catch {
        // ignore
      }
    }
  }

  private handleText(conn: UiConn, text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok || parsed.frame.t !== 'req') {
      conn.ws.close(1002, 'BAD_REQUEST')
      return
    }
    const frame = parsed.frame
    if (!isUiOpFrom(frame.op, 'browser')) {
      this.sendResponse(conn, frame.id, {
        ok: false,
        error: protocolError('BAD_REQUEST', `op ${frame.op} is not initiated by browser`),
      })
      return
    }
    void this.dispatch(conn, frame)
      .then(body => this.sendResponse(conn, frame.id, { ok: true, body }))
      .catch(error => this.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) }))
  }

  private async dispatch(conn: UiConn, frame: UiRequestFrame): Promise<unknown> {
    switch (frame.op) {
      case 'devices.subscribe': {
        this.updateSubscription(conn, frame.body.deviceIds)
        return { devices: this.visibleDevices(conn) }
      }
      case 'resume': {
        return this.handleResume(conn, frame)
      }
      case 'term.open': {
        const channel = await this.openTerminal(
          conn,
          frame.body.deviceId,
          frame.body.session,
          frame.body.cols,
          frame.body.rows,
        )
        return { channel }
      }
      case 'term.resize': {
        const ch = this.requireOwnedChannel(conn, frame.body.channel)
        await this.router.request(ch.deviceId, 'term.resize', {
          channel: ch.id,
          cols: frame.body.cols,
          rows: frame.body.rows,
        })
        return {}
      }
      case 'term.close': {
        const ch = this.requireOwnedChannel(conn, frame.body.channel)
        this.closeChannel(ch, 'client_closed', false, true)
        return {}
      }
      case 'fs.watch': {
        const body = frame.body as unknown as { deviceId: string; path: string }
        const watchId = await this.openWatch(conn, body.deviceId, body.path)
        return { watchId }
      }
      case 'fs.unwatch': {
        const body = frame.body as unknown as { deviceId: string; watchId: string }
        this.releaseWatch(conn, `${body.deviceId}\u0000${body.watchId}`, true)
        return {}
      }
      case 'chat.subscribe': {
        const body = frame.body as unknown as { deviceId: string; chatId: string; fromSeq: number }
        if (!conn.features.has('chat.v2')) return {}
        const sub = await this.subscribeChat(conn, body.deviceId, body.chatId, body.fromSeq)
        return { ...sub, summary: projectChatSummary(conn, sub.summary) }
      }
      case 'chat.unsubscribe': {
        const body = frame.body as unknown as { deviceId: string; chatId: string }
        this.removeChatOwner(conn, `${body.deviceId}\u0000${body.chatId}`, true)
        return {}
      }
      default: {
        return this.forwardOp(conn, frame)
      }
    }
  }

  private async handleResume(
    conn: UiConn,
    frame: Extract<UiRequestFrame, { op: 'resume' }>,
  ): Promise<UiResBody<'resume'>> {
    this.updateSubscription(conn, frame.body.deviceIds)
    const watches: { deviceId: string; path: string; watchId: string }[] = []
    const failedWatches: { deviceId: string; path: string; error: ProtocolError }[] = []
    for (const w of frame.body.watches ?? []) {
      try {
        const watchId = await this.openWatch(conn, w.deviceId, w.path)
        watches.push({ deviceId: w.deviceId, path: w.path, watchId })
      } catch (error) {
        failedWatches.push({ deviceId: w.deviceId, path: w.path, error: asProtocolError(error) })
      }
    }
    const chats: NonNullable<ResumeResponse['chats']> = []
    const failedChats: NonNullable<ResumeResponse['failedChats']> = []
    for (const c of frame.body.chats ?? []) {
      try {
        const res = await this.subscribeChat(conn, c.deviceId, c.chatId, c.fromSeq)
        chats.push({
          deviceId: c.deviceId,
          chatId: c.chatId,
          subscriptionId: res.subscriptionId,
          summary: projectChatSummary(conn, res.summary),
          replayTo: res.replayTo,
        })
      } catch (error) {
        failedChats.push({ deviceId: c.deviceId, chatId: c.chatId, error: asProtocolError(error) })
      }
    }
    const terminals: { deviceId: string; session: string; channel: number }[] = []
    const failedTerminals: { deviceId: string; session: string; error: ProtocolError }[] = []
    for (const t of frame.body.terminals ?? []) {
      try {
        const channel = await this.openTerminal(conn, t.deviceId, t.session, t.cols, t.rows)
        terminals.push({ deviceId: t.deviceId, session: t.session, channel })
      } catch (error) {
        failedTerminals.push({ deviceId: t.deviceId, session: t.session, error: asProtocolError(error) })
      }
    }
    const response: ResumeResponse = {
      devices: this.visibleDevices(conn),
      updates: this.listUpdates(frame.body.updateIds),
      terminals,
      ...(failedTerminals.length > 0 ? { failedTerminals } : {}),
      ...(frame.body.watches !== undefined ? { watches } : {}),
      ...(frame.body.watches !== undefined && failedWatches.length > 0 ? { failedWatches } : {}),
      ...(frame.body.chats !== undefined ? { chats } : {}),
      ...(frame.body.chats !== undefined && failedChats.length > 0 ? { failedChats } : {}),
    }
    return response as unknown as UiResBody<'resume'>
  }

  private async forwardOp(conn: UiConn, frame: UiRequestFrame): Promise<unknown> {
    const cap = capabilityForOp(frame.op)
    if (cap === undefined) {
      throw protocolError('BAD_REQUEST', `unsupported ui op: ${frame.op}`)
    }
    const { deviceId, ...body } = frame.body as unknown as {
      deviceId: string
      [key: string]: unknown
    }
    if (isChatV3OnlyOp(frame.op) && !conn.features.has('chat.v3')) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate chat.v3 for ${frame.op}`)
    }
    if (
      (isTasksV1OnlyOp(frame.op) || (frame.op === 'git.diffBase' && isTasksV1DiffBaseBody(body))) &&
      !hasTasksV1(conn.features)
    ) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate tasks.v1 for ${frame.op}`)
    }
    if (isScmV1OnlyOp(frame.op) && !hasScmV1(conn.features)) {
      throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate scm.v1 for ${frame.op}`)
    }
    this.requireCapability(deviceId, cap)
    const result = await this.router.request(
      deviceId,
      frame.op as BrokerReqOp,
      this.withClientProto(conn, deviceId, frame.op, body) as BrokerReqBody<BrokerReqOp>,
    )
    if (frame.op === 'chat.list') {
      const list = result as BrokerResBody<'chat.list'>
      const projected = hasEnginesV2(conn.features)
        ? list
        : projectChatListResponseWithoutSystemEngines(list)
      return {
        ...projected,
        chats: projected.chats.map(c => projectChatSummary(conn, c)),
      }
    }
    if (frame.op === 'chat.history') {
      const historyResult = result as BrokerResBody<'chat.history'>
      if (!hasChatLazyV1(conn.features) || !conn.features.has('chat.images.v1')) {
        return {
          ...historyResult,
          events: historyResult.events.map(entry => ({
            seq: entry.seq,
            event: projectChatEvent(conn, entry),
          })),
        }
      }
      return historyResult
    }
    if (frame.op === 'chat.childHistory') {
      const childResult = result as BrokerResBody<'chat.childHistory'>
      if (childResult.events === undefined) return childResult
      if (!hasChatChildEventsV1(conn.features)) {
        const { events: _events, ...rest } = childResult
        return rest
      }
      if (!hasChatLazyV1(conn.features) || !conn.features.has('chat.images.v1')) {
        return {
          ...childResult,
          events: childResult.events.map((event, index) =>
            projectChatEvent(conn, { seq: index + 1, event }),
          ),
        }
      }
      return childResult
    }
    if (
      frame.op === 'chat.create' ||
      frame.op === 'chat.close' ||
      frame.op === 'chat.setMode' ||
      frame.op === 'chat.rename' ||
      frame.op === 'chat.archive' ||
      frame.op === 'chat.fork' ||
      frame.op === 'chat.stopTask' ||
      frame.op === 'task.create' ||
      frame.op === 'scm.prCreate' ||
      frame.op === 'task.deliveryUpdate' ||
      (frame.op === 'task.archive' && (result as { archived?: boolean }).archived === true)
    ) {
      this.chatsChanged(deviceId)
    }
    return result
  }

  private withClientProto(
    conn: UiConn,
    deviceId: string,
    op: string,
    body: Record<string, unknown>,
  ): Record<string, unknown> {
    const { clientProto: _cp, ...rest } = body
    if (!op.startsWith('chat.') && op !== 'task.create' && op !== 'task.archive') return rest
    if (!this.router.hasFeature(deviceId, 'chat.v3')) return rest
    return { ...rest, clientProto: conn.features.has('chat.v3') ? 3 : 2 }
  }

  private requireCapability(deviceId: string, cap: DeviceCap): void {
    if (!this.router.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    if (!this.router.hasCap(deviceId, cap)) {
      throw protocolError('UNSUPPORTED_BY_DEVICE', `device ${deviceId} does not support ${cap}`)
    }
  }

  private async openTerminal(
    conn: UiConn,
    deviceId: string,
    session: string,
    cols: number,
    rows: number,
  ): Promise<number> {
    const gen = this.router.currentGen(deviceId)
    if (gen === undefined) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    this.nextChannel = this.nextChannel >= MAX_CHANNEL_ID ? 1 : this.nextChannel + 1
    const channelId = this.nextChannel
    const ch: TermChannel = { id: channelId, deviceId, session, gen, owner: conn }
    this.channels.set(channelId, ch)
    conn.channels.add(channelId)
    try {
      await this.router.request(deviceId, 'term.open', { channel: channelId, session, cols, rows })
    } catch (error) {
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      throw error
    }
    return channelId
  }

  private requireOwnedChannel(conn: UiConn, channelId: number): TermChannel {
    const ch = this.channels.get(channelId)
    if (ch === undefined || ch.owner !== conn) {
      throw protocolError('NOT_FOUND', `unknown terminal channel ${channelId}`)
    }
    return ch
  }

  private handleBinary(conn: UiConn, frame: Uint8Array): void {
    const decoded = decodeTerminalFrame(frame)
    if (!decoded.ok) return
    const ch = this.channels.get(decoded.channelId)
    if (ch === undefined || ch.owner !== conn) return
    const gen = this.router.currentGen(ch.deviceId)
    if (gen === undefined || gen !== ch.gen) {
      this.closeChannel(ch, 'broker_offline', true, false)
      return
    }
    if (!this.router.sendTerminalFrame(ch.deviceId, ch.id, decoded.payload, ch.gen)) {
      this.closeChannel(ch, 'broker_offline', true, false)
    }
  }

  private closeChannel(
    ch: TermChannel,
    reason: TermClosedReason,
    notifyUi: boolean,
    notifyPeer: boolean,
  ): void {
    if (this.channels.get(ch.id) !== ch) return
    this.channels.delete(ch.id)
    ch.owner.channels.delete(ch.id)
    if (notifyUi && !ch.owner.closed) {
      this.sendEvent(ch.owner, 'term.closed', { channel: ch.id, reason })
    }
    if (notifyPeer && this.router.isOnline(ch.deviceId)) {
      void this.router.request(ch.deviceId, 'term.close', { channel: ch.id }).catch(() => undefined)
    }
  }

  private async openWatch(conn: UiConn, deviceId: string, path: string): Promise<string> {
    this.requireCapability(deviceId, 'fs')
    const { watchId } = await this.router.request(deviceId, 'fs.watch', { path })
    const key = `${deviceId}\u0000${watchId}`
    let entry = this.watches.get(key)
    if (entry === undefined) {
      entry = { deviceId, watchId, path, owners: new Set() }
      this.watches.set(key, entry)
    }
    entry.owners.add(conn)
    conn.watches.set(key, { deviceId, watchId, path })
    return watchId
  }

  private releaseWatch(conn: UiConn, key: string, notifyPeer: boolean): void {
    if (!conn.watches.has(key)) return
    conn.watches.delete(key)
    const entry = this.watches.get(key)
    if (entry === undefined) return
    entry.owners.delete(conn)
    if (entry.owners.size > 0) return
    this.watches.delete(key)
    if (notifyPeer && this.router.isOnline(entry.deviceId)) {
      void this.router.request(entry.deviceId, 'fs.unwatch', { watchId: entry.watchId }).catch(() => undefined)
    }
  }

  private async subscribeChat(
    conn: UiConn,
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<BrokerResBody<'chat.subscribe'>> {
    this.requireCapability(deviceId, 'chat')
    const key = `${deviceId}\u0000${chatId}`
    conn.chats.add(key)
    let owners = this.chatSubscriptions.get(key)
    if (owners === undefined) {
      owners = new Set()
      this.chatSubscriptions.set(key, owners)
    }
    owners.add(conn)
    const subscriptionId = randomUUID()
    try {
      const response = await this.router.request(
        deviceId,
        'chat.subscribe',
        this.withClientProto(conn, deviceId, 'chat.subscribe', {
          chatId,
          fromSeq,
          subscriptionId,
        }) as BrokerReqBody<'chat.subscribe'>,
      )
      if (isSystemEngine(response.summary.engine) && !hasEnginesV2(conn.features)) {
        this.removeChatOwner(conn, key, true)
        throw protocolError('PROTOCOL_UNSUPPORTED', `UI did not negotiate engines.v2`)
      }
      let ids = conn.chatSubscriptionIds.get(key)
      if (ids === undefined) {
        ids = new Set()
        conn.chatSubscriptionIds.set(key, ids)
      }
      ids.add(response.subscriptionId)
      this.subscriptionOwners.set(response.subscriptionId, conn)
      return response
    } catch (error) {
      if (conn.chats.has(key)) this.removeChatOwner(conn, key, false)
      throw error
    }
  }

  private clearChatSubIds(conn: UiConn, key: string): void {
    const ids = conn.chatSubscriptionIds.get(key)
    if (ids === undefined) return
    for (const id of ids) {
      if (this.subscriptionOwners.get(id) === conn) this.subscriptionOwners.delete(id)
    }
    conn.chatSubscriptionIds.delete(key)
  }

  private removeChatOwner(conn: UiConn, key: string, notifyPeer: boolean): void {
    conn.chats.delete(key)
    this.clearChatSubIds(conn, key)
    const owners = this.chatSubscriptions.get(key)
    if (owners === undefined) return
    owners.delete(conn)
    if (owners.size > 0) return
    this.chatSubscriptions.delete(key)
    if (!notifyPeer) return
    const sep = key.indexOf('\u0000')
    const deviceId = key.slice(0, sep)
    const chatId = key.slice(sep + 1)
    if (!this.router.isOnline(deviceId)) return
    void this.router
      .request(
        deviceId,
        'chat.unsubscribe',
        this.withClientProto(conn, deviceId, 'chat.unsubscribe', { chatId }) as BrokerReqBody<'chat.unsubscribe'>,
      )
      .catch(() => undefined)
  }

  private dropConnection(conn: UiConn): void {
    if (conn.closed) return
    conn.closed = true
    this.connections.delete(conn)
    for (const chId of [...conn.channels]) {
      const ch = this.channels.get(chId)
      if (ch !== undefined) this.closeChannel(ch, 'client_closed', false, true)
    }
    for (const key of [...conn.watches.keys()]) this.releaseWatch(conn, key, true)
    for (const key of [...conn.chats]) this.removeChatOwner(conn, key, true)
    this.onActivityChange?.(this.connections.size)
  }

  private updateSubscription(conn: UiConn, deviceIds: string[] | undefined): void {
    if (deviceIds === undefined || deviceIds.length === 0) {
      conn.subscribedAll = true
      conn.devices.clear()
      return
    }
    conn.subscribedAll = false
    conn.devices = new Set(deviceIds)
  }

  private visibleDevices(conn: UiConn): DeviceSummary[] {
    const devices = this.router.listSummaries()
    const visible = conn.subscribedAll
      ? devices
      : devices.filter(d => conn.devices.has(d.deviceId))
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

  private subscribes(conn: UiConn, deviceId: string): boolean {
    return conn.subscribedAll || conn.devices.has(deviceId)
  }

  private sendResponse(
    conn: UiConn,
    id: FrameId,
    response: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    this.sendJson(conn, { t: 'res', id, ...response })
  }

  private sendEvent<T extends UiEvtOp>(conn: UiConn, op: T, body: UiEvtBody<T>): void {
    this.sendJson(conn, { t: 'evt', op, body })
  }

  private sendJson(conn: UiConn, frame: unknown): void {
    if (this.closing || conn.closed || conn.ws.readyState !== WS_OPEN) return
    try {
      conn.ws.send(JSON.stringify(frame))
    } catch {
      // ignore
    }
  }
}
