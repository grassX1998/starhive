import type { RawData, WebSocket } from 'ws'

import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  isUiOpFrom,
  MAX_WS_BUFFERED_BYTES,
  parseUiFrame,
  protocolError,
  type BrokerEvtBody,
  type DeviceSummary,
  type FrameId,
  type ProtocolError,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiRequestFrame,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import type { BrokerConfig } from './config.js'
import { asProtocolError, type Logger } from './types.js'

const WS_OPEN = 1

export interface UiHubDeps {
  brokerHub: BrokerHub
  getConfig: () => BrokerConfig
  /** resume 时回填升级记录；ids 省略表示最近的记录。 */
  listUpdates: (ids?: string[]) => UpdateRecord[]
  logger: Logger
}

interface UiConnection {
  ws: WebSocket
  closed: boolean
  subscribedAll: boolean
  devices: Set<string>
  channels: Set<number>
  /** 因背压被截断过的 exec，避免重复推送 truncated 标记。 */
  truncatedExecs: Set<string>
}

interface TerminalChannel {
  id: number
  deviceId: string
  session: string
  gen: number
  owner: UiConnection
}

function rawDataToBytes(data: RawData): Uint8Array {
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}

function execTruncationKey(deviceId: string, execId: string): string {
  return `${deviceId}\u0000${execId}`
}

/**
 * 浏览器实时通道。
 *
 * channel 由 gateway 分配并登记归属（ui 连接 + 设备 + 会话 + connGen）；
 * 每帧校验归属，不匹配即丢弃并关闭该 channel。
 */
export class UiHub {
  private readonly deps: UiHubDeps
  private readonly connections = new Set<UiConnection>()
  private readonly channels = new Map<number, TerminalChannel>()
  private nextChannel = 0
  private closing = false

  constructor(deps: UiHubDeps) {
    this.deps = deps
  }

  attach(ws: WebSocket): void {
    const conn: UiConnection = {
      ws,
      closed: false,
      subscribedAll: true,
      devices: new Set(),
      channels: new Set(),
      truncatedExecs: new Set(),
    }
    this.connections.add(conn)

    ws.on('message', (data, isBinary) => {
      if (conn.closed) return
      if (isBinary) this.handleBinary(conn, rawDataToBytes(data))
      else this.handleText(conn, data.toString())
    })
    ws.on('close', () => this.dropConnection(conn))
    ws.on('error', error => {
      this.deps.logger.warn(`ui ws error: ${String(error)}`)
    })
  }

  deviceStatus(device: DeviceSummary): void {
    for (const conn of this.connections) {
      if (!this.subscribes(conn, device.deviceId)) continue
      this.sendEvent(conn, 'device.status', { device })
    }
  }

  /** 当前打开的终端 channel 数（诊断/测试用）。 */
  channelCount(): number {
    return this.channels.size
  }

  hasChannel(channel: number): boolean {
    return this.channels.has(channel)
  }

  /** 升级状态变化：广播给所有浏览器连接（updates 不按设备订阅过滤）。 */
  updateStatus(update: UpdateRecord): void {
    for (const conn of this.connections) {
      this.sendEvent(conn, 'update.status', { update })
    }
  }

  /**
   * 设备被移除：推 `device.removed`。
   * 协议 uiOps 尚无该事件（不改 protocol 的约束），web 端当前会因 parseUiFrame
   * 拒绝未知 op 而忽略；服务端语义（列表移除、凭据吊销）已生效。协议增补见回报。
   */
  deviceRemoved(deviceId: string): void {
    for (const conn of this.connections) {
      this.sendJson(conn, { t: 'evt', op: 'device.removed', body: { deviceId } })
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

  /** broker 主动发 term.closed：关闭对应 channel 并通知浏览器。 */
  termClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) return
    if (existing.deviceId !== deviceId || existing.gen !== gen) return
    this.closeChannel(existing, reason, true, false)
  }

  /** broker 的二进制帧转发给 channel 所属浏览器；归属/gen 不匹配则丢弃。 */
  terminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) {
      this.deps.logger.warn(`dropping broker terminal frame for unknown channel ${channel}`)
      return
    }
    if (existing.deviceId !== deviceId || existing.gen !== gen) {
      this.deps.logger.warn(`dropping broker terminal frame for mismatched channel ${channel}`)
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
      owner.ws.send(encodeTerminalFrame(channel, payload))
    } catch (error) {
      this.deps.logger.warn(`failed to forward terminal frame on channel ${channel}: ${String(error)}`)
      this.closeChannel(existing, 'error', true, true)
    }
  }

  /** broker 断线：该 gen 下所有 channel 以 broker_offline 关闭（不重放）。 */
  brokerDisconnected(deviceId: string, gen: number): void {
    for (const channel of [...this.channels.values()]) {
      if (channel.deviceId !== deviceId || channel.gen !== gen) continue
      this.closeChannel(channel, 'broker_offline', true, false)
    }
  }

  close(): void {
    this.closing = true
    for (const conn of this.connections) {
      conn.closed = true
      try {
        conn.ws.close(1001, 'gateway_shutdown')
      } catch {
        // 已关闭的连接无需处理。
      }
    }
    this.connections.clear()
    this.channels.clear()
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
      const body = await this.dispatch(conn, frame)
      this.sendResponse(conn, frame.id, { ok: true, body })
    } catch (error) {
      this.sendResponse(conn, frame.id, { ok: false, error: asProtocolError(error) })
    }
  }

  private async dispatch(conn: UiConnection, frame: UiRequestFrame): Promise<UiResBody<typeof frame.op>> {
    switch (frame.op) {
      case 'devices.subscribe': {
        this.updateSubscription(conn, frame.body.deviceIds)
        return { devices: this.visibleDevices(conn) }
      }
      case 'resume': {
        this.updateSubscription(conn, frame.body.deviceIds)
        const terminals: { deviceId: string; session: string; channel: number }[] = []
        const failedTerminals: {
          deviceId: string
          session: string
          error: ProtocolError
        }[] = []
        for (const terminal of frame.body.terminals ?? []) {
          try {
            const channel = await this.openTerminal(
              conn,
              terminal.deviceId,
              terminal.session,
              terminal.cols,
              terminal.rows,
            )
            terminals.push({
              deviceId: terminal.deviceId,
              session: terminal.session,
              channel,
            })
          } catch (error) {
            const protocolError = asProtocolError(error)
            failedTerminals.push({
              deviceId: terminal.deviceId,
              session: terminal.session,
              error: protocolError,
            })
            this.deps.logger.warn(
              `resume term.open failed for ${terminal.deviceId}/${terminal.session}: ${protocolError.message}`,
            )
          }
        }
        return {
          devices: this.visibleDevices(conn),
          updates: this.deps.listUpdates(frame.body.updateIds),
          terminals,
          ...(failedTerminals.length > 0 ? { failedTerminals } : {}),
        }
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
        const channel = this.requireOwnedChannel(conn, frame.body.channel)
        if (!this.deps.brokerHub.isOnline(channel.deviceId)) {
          throw protocolError('BROKER_DISCONNECTED', `device ${channel.deviceId} is not online`)
        }
        await this.deps.brokerHub.request(channel.deviceId, 'term.resize', {
          channel: channel.id,
          cols: frame.body.cols,
          rows: frame.body.rows,
        })
        return {}
      }
      case 'term.close': {
        const channel = this.requireOwnedChannel(conn, frame.body.channel)
        this.closeChannel(channel, 'client_closed', false, true)
        return {}
      }
    }
  }

  private async openTerminal(
    conn: UiConnection,
    deviceId: string,
    session: string,
    cols: number,
    rows: number,
  ): Promise<number> {
    const gen = this.deps.brokerHub.currentGen(deviceId)
    if (gen === undefined) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    const channelId = this.allocateChannel()
    const channel: TerminalChannel = { id: channelId, deviceId, session, gen, owner: conn }
    this.channels.set(channelId, channel)
    conn.channels.add(channelId)
    try {
      await this.deps.brokerHub.request(deviceId, 'term.open', { channel: channelId, session, cols, rows })
    } catch (error) {
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      throw error
    }
    return channelId
  }

  private handleBinary(conn: UiConnection, frame: Uint8Array): void {
    const decoded = decodeTerminalFrame(frame)
    if (!decoded.ok) {
      this.deps.logger.warn(`bad ui binary frame: ${decoded.error.message}`)
      return
    }
    const channel = this.channels.get(decoded.channelId)
    if (channel === undefined) {
      this.deps.logger.warn(`ui binary frame for unknown channel ${decoded.channelId}`)
      return
    }
    if (channel.owner !== conn) {
      this.deps.logger.warn(
        `ui binary frame for channel ${decoded.channelId} owned by another connection; dropping and closing`,
      )
      this.closeChannel(channel, 'error', true, true)
      return
    }
    const gen = this.deps.brokerHub.currentGen(channel.deviceId)
    if (gen === undefined || gen !== channel.gen) {
      this.closeChannel(channel, 'broker_offline', true, false)
      return
    }
    if (!this.deps.brokerHub.sendTerminalFrame(channel.deviceId, channel.id, decoded.payload, channel.gen)) {
      this.closeChannel(channel, 'broker_offline', true, false)
    }
  }

  private requireOwnedChannel(conn: UiConnection, channelId: number): TerminalChannel {
    const channel = this.channels.get(channelId)
    if (channel === undefined) {
      throw protocolError('NOT_FOUND', `unknown terminal channel ${channelId}`)
    }
    if (channel.owner !== conn) {
      throw protocolError('NOT_FOUND', `terminal channel ${channelId} is not owned by this connection`)
    }
    return channel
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
    if (conn.subscribedAll) return devices
    return devices.filter(device => conn.devices.has(device.deviceId))
  }

  private subscribes(conn: UiConnection, deviceId: string): boolean {
    return conn.subscribedAll || conn.devices.has(deviceId)
  }

  private allocateChannel(): number {
    for (let attempt = 0; attempt <= MAX_CHANNEL_SCAN; attempt++) {
      this.nextChannel = this.nextChannel >= MAX_CHANNEL_ID ? 1 : this.nextChannel + 1
      if (!this.channels.has(this.nextChannel)) return this.nextChannel
    }
    throw protocolError('INTERNAL', 'no free terminal channel id')
  }

  private closeChannel(
    channel: TerminalChannel,
    reason: TermClosedReason,
    notifyUi: boolean,
    notifyBroker: boolean,
  ): void {
    if (this.channels.get(channel.id) !== channel) return
    this.channels.delete(channel.id)
    channel.owner.channels.delete(channel.id)

    if (notifyUi && !channel.owner.closed) {
      this.sendEvent(channel.owner, 'term.closed', { channel: channel.id, reason })
    }
    if (notifyBroker) {
      void this.deps.brokerHub
        .request(channel.deviceId, 'term.close', { channel: channel.id })
        .catch(() => {
          // broker 已离线时 channel 已在断线路径释放。
        })
    }
  }

  private dropConnection(conn: UiConnection): void {
    if (conn.closed) return
    conn.closed = true
    this.connections.delete(conn)
    for (const channelId of [...conn.channels]) {
      const channel = this.channels.get(channelId)
      if (channel === undefined) continue
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      if (this.deps.brokerHub.isOnline(channel.deviceId)) {
        void this.deps.brokerHub
          .request(channel.deviceId, 'term.close', { channel: channelId })
          .catch(() => {
            // broker 已离线；pty attach 会随连接断开清理。
          })
      }
    }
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

const MAX_CHANNEL_ID = 0xffffffff
const MAX_CHANNEL_SCAN = 100_000
