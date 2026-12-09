import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  protocolError,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
} from '@starhive/protocol'

import type { PeerRouter, WebLogger } from '../types.js'
import {
  MAX_CHANNEL_ID,
  MAX_CHANNEL_SCAN,
  WS_OPEN,
  type TerminalChannel,
  type UiConnection,
} from './types.js'

export interface TerminalManagerDeps {
  router: PeerRouter
  logger: WebLogger
  maxBufferedBytes: () => number
  sendEvent: <T extends UiEvtOp>(conn: UiConnection, op: T, body: UiEvtBody<T>) => void
}

/** 管理 UI ↔ Peer 终端通道分配、归属校验、二进制帧转发与断线关闭。 */
export class UiTerminalManager {
  private readonly channels = new Map<number, TerminalChannel>()
  private nextChannel = 0

  constructor(private readonly deps: TerminalManagerDeps) {}

  channelCount(): number {
    return this.channels.size
  }

  hasChannel(channel: number): boolean {
    return this.channels.has(channel)
  }

  clear(): void {
    this.channels.clear()
  }

  async openTerminal(
    conn: UiConnection,
    deviceId: string,
    session: string,
    cols: number,
    rows: number,
  ): Promise<number> {
    if (conn.closed) {
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed')
    }
    const gen = this.deps.router.currentGen(deviceId)
    if (gen === undefined) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    const channelId = this.allocateChannel()
    const channel: TerminalChannel = { id: channelId, deviceId, session, gen, owner: conn }
    this.channels.set(channelId, channel)
    conn.channels.add(channelId)
    try {
      await this.deps.router.request(deviceId, 'term.open', { channel: channelId, session, cols, rows })
    } catch (error) {
      if (this.channels.get(channelId) === channel) {
        this.channels.delete(channelId)
        conn.channels.delete(channelId)
      }
      throw error
    }
    if (conn.closed || this.channels.get(channelId) !== channel) {
      if (this.channels.get(channelId) === channel) {
        this.channels.delete(channelId)
        conn.channels.delete(channelId)
      }
      if (this.deps.router.currentGen(deviceId) === gen) {
        void this.deps.router.request(deviceId, 'term.close', { channel: channelId }).catch(() => {
          // 补偿关闭失败时忽略。
        })
      }
      throw protocolError('BROKER_DISCONNECTED', 'ui connection closed during term.open')
    }
    return channelId
  }

  requireOwnedChannel(conn: UiConnection, channelId: number): TerminalChannel {
    const channel = this.channels.get(channelId)
    if (channel === undefined) {
      throw protocolError('NOT_FOUND', `unknown terminal channel ${channelId}`)
    }
    if (channel.owner !== conn) {
      throw protocolError('NOT_FOUND', `terminal channel ${channelId} is not owned by this connection`)
    }
    return channel
  }

  handleBinary(conn: UiConnection, frame: Uint8Array): void {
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
        `dropping unauthorized ui binary frame for channel ${decoded.channelId} owned by another connection`,
      )
      return
    }
    const gen = this.deps.router.currentGen(channel.deviceId)
    if (gen === undefined || gen !== channel.gen) {
      this.closeChannel(channel, 'broker_offline', true, false)
      return
    }
    if (!this.deps.router.sendTerminalFrame(channel.deviceId, channel.id, decoded.payload, channel.gen)) {
      this.closeChannel(channel, 'broker_offline', true, false)
    }
  }

  termClosed(deviceId: string, channel: number, reason: TermClosedReason, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) return
    if (existing.deviceId !== deviceId || existing.gen !== gen) return
    this.closeChannel(existing, reason, true, false)
  }

  terminalData(deviceId: string, channel: number, payload: Uint8Array, gen: number): void {
    const existing = this.channels.get(channel)
    if (existing === undefined) {
      this.deps.logger.warn(`dropping peer terminal frame for unknown channel ${channel}`)
      return
    }
    if (existing.deviceId !== deviceId || existing.gen !== gen) {
      this.deps.logger.warn(`dropping peer terminal frame for mismatched channel ${channel}`)
      return
    }
    const owner = existing.owner
    if (owner.closed || owner.ws.readyState !== WS_OPEN) {
      this.closeChannel(existing, 'client_closed', false, this.deps.router.isOnline(existing.deviceId))
      return
    }
    if (owner.ws.bufferedAmount > this.deps.maxBufferedBytes()) {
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

  closeChannel(
    channel: TerminalChannel,
    reason: TermClosedReason,
    notifyUi: boolean,
    notifyPeer: boolean,
  ): void {
    if (this.channels.get(channel.id) !== channel) return
    this.channels.delete(channel.id)
    channel.owner.channels.delete(channel.id)

    if (notifyUi && !channel.owner.closed) {
      this.deps.sendEvent(channel.owner, 'term.closed', { channel: channel.id, reason })
    }
    if (notifyPeer) {
      void this.deps.router
        .request(channel.deviceId, 'term.close', { channel: channel.id })
        .catch(() => {
          // peer 已离线时 channel 已在断线路径释放。
        })
    }
  }

  dropBrokerChannels(deviceId: string, gen: number): void {
    for (const channel of [...this.channels.values()]) {
      if (channel.deviceId !== deviceId || channel.gen !== gen) continue
      this.closeChannel(channel, 'broker_offline', true, false)
    }
  }

  dropConnection(conn: UiConnection): void {
    for (const channelId of [...conn.channels]) {
      const channel = this.channels.get(channelId)
      if (channel === undefined) continue
      this.channels.delete(channelId)
      conn.channels.delete(channelId)
      if (this.deps.router.isOnline(channel.deviceId)) {
        void this.deps.router
          .request(channel.deviceId, 'term.close', { channel: channelId })
          .catch(() => {
            // peer 已离线；pty attach 会随连接断开清理。
          })
      }
    }
  }

  private allocateChannel(): number {
    for (let attempt = 0; attempt <= MAX_CHANNEL_SCAN; attempt += 1) {
      this.nextChannel = this.nextChannel >= MAX_CHANNEL_ID ? 1 : this.nextChannel + 1
      if (!this.channels.has(this.nextChannel)) return this.nextChannel
    }
    throw protocolError('INTERNAL', 'no free terminal channel id')
  }
}
