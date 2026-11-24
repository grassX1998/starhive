import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  type TermClosedReason,
  type UiResBody,
} from '@starhive/protocol'

import { terminalKey } from '../state/terminalKey'
import {
  asError,
  isResumable,
  statusForFailedTerminal,
  statusForOpenError,
} from './helpers'
import type { ConnChannelHost, TabStatus, TerminalRegistration } from './types'

interface TerminalEntry extends TerminalRegistration {
  channel: number | null
  status: TabStatus
  opening: boolean
  /** 视图是否已订阅数据（订阅就绪后才发起 attach）。 */
  viewAttached: boolean
  /** 本入口当前 attach 代次：每次发起 open/resume 时刷新。 */
  attachGen: number
  /** 当前 attach 所属的连接代次。 */
  connGen: number
  /** 最近一次已成功下发给当前 channel 的尺寸，用于过滤未变化的冗余 term.resize。 */
  sentCols: number | null
  sentRows: number | null
  /** 最近一次在途 open / resume 请求携带的尺寸，响应返回后用于检测期间是否发生 resize。 */
  requestedCols: number | null
  requestedRows: number | null
}

interface EarlyFrameBucket {
  frames: Uint8Array[]
  bytes: number
  createdAt: number
}

/** 早到二进制帧缓冲上限：覆盖 term.open / resume 响应到达前 tmux 立即吐出的首屏初始化序列。 */
const MAX_EARLY_CHANNELS = 64
const MAX_EARLY_BYTES_PER_CHANNEL = 256 * 1024
const EARLY_FRAME_TTL_MS = 5_000

export interface TerminalManagerHost extends ConnChannelHost {
  isDeviceOnline: (deviceId: string) => boolean | undefined
  sendBinary: (bytes: Uint8Array) => void
}

/** 终端通道注册表：O(1) 二进制帧定向分发、早到首帧缓冲、attach 代次校验与重连 resume。 */
export class TerminalChannelManager {
  private readonly terminalDataListeners = new Map<string, Set<(data: Uint8Array) => void>>()
  private readonly terminals = new Map<string, TerminalEntry>()
  private readonly terminalsByChannel = new Map<number, TerminalEntry>()
  private readonly earlyFrames = new Map<number, EarlyFrameBucket>()
  private pendingOpens = 0
  private resuming = false
  private nextAttachGen = 0

  constructor(private readonly host: TerminalManagerHost) {}

  dispose(): void {
    this.terminalDataListeners.clear()
    this.terminalsByChannel.clear()
    this.earlyFrames.clear()
    this.pendingOpens = 0
    this.resuming = false
  }

  /** 按终端 key 定向订阅高频二进制输出，避免每帧唤醒所有全局事件监听器。 */
  subscribeTerminalData(key: string, listener: (data: Uint8Array) => void): () => void {
    let bucket = this.terminalDataListeners.get(key)
    if (bucket === undefined) {
      bucket = new Set()
      this.terminalDataListeners.set(key, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.terminalDataListeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.terminalDataListeners.delete(key)
    }
  }

  addTerminal(registration: TerminalRegistration): void {
    const existing = this.terminals.get(registration.key)
    if (existing !== undefined) {
      this.terminals.set(registration.key, {
        ...existing,
        cols: registration.cols,
        rows: registration.rows,
      })
      if (existing.channel === null) {
        this.host.emit({ type: 'terminal', key: existing.key, status: existing.status })
      }
      return
    }
    const entry: TerminalEntry = {
      ...registration,
      channel: null,
      status: this.host.isOpen() ? 'connecting' : 'reconnecting',
      opening: false,
      viewAttached: false,
      attachGen: ++this.nextAttachGen,
      connGen: this.host.connGen(),
      sentCols: null,
      sentRows: null,
      requestedCols: null,
      requestedRows: null,
    }
    this.terminals.set(entry.key, entry)
    this.host.emit({ type: 'terminal', key: entry.key, status: entry.status })
  }

  attachTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.viewAttached = true
    if (entry.channel !== null || entry.opening) return
    if (!isResumable(entry.status)) return
    if (!this.host.isOpen() || this.host.isDeviceOnline(entry.deviceId) === false) return
    void this.openTerminal(key)
  }

  detachTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.viewAttached = false
    entry.attachGen = ++this.nextAttachGen
    entry.opening = false
    const channel = entry.channel
    this.setTerminalChannel(entry, null)
    if (channel !== null && this.host.isOpen()) {
      void this.host.request('term.close', { channel }).catch(() => undefined)
    }
  }

  removeTerminal(key: string, sendClose: boolean): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    const channel = entry.channel
    this.setTerminalChannel(entry, null)
    this.terminals.delete(key)
    if (sendClose && channel !== null && this.host.isOpen()) {
      void this.host.request('term.close', { channel }).catch(() => undefined)
    }
  }

  resizeTerminal(
    key: string,
    cols: number,
    rows: number,
    options?: { force?: boolean },
  ): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.cols = Math.max(1, Math.floor(cols))
    entry.rows = Math.max(1, Math.floor(rows))
    if (entry.channel === null || !this.host.isOpen()) return
    if (!options?.force && entry.sentCols === entry.cols && entry.sentRows === entry.rows) return
    this.sendResize(entry)
  }

  writeTerminal(key: string, data: string | Uint8Array): void {
    const entry = this.terminals.get(key)
    if (entry === undefined || entry.channel === null || !this.host.isOpen()) return
    const payload = typeof data === 'string' ? new TextEncoder().encode(data) : data
    try {
      this.host.sendBinary(encodeTerminalFrame(entry.channel, payload))
    } catch {
      // 编码失败（超大帧等）不应打断页面；下一帧继续。
    }
  }

  reopenTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    this.setTerminalChannel(entry, null)
    entry.status = this.host.isOpen() ? 'connecting' : 'reconnecting'
    this.host.emit({ type: 'terminal', key, status: entry.status })
    if (this.host.isOpen()) void this.openTerminal(key)
  }

  openAllAttached(): void {
    for (const entry of this.terminals.values()) {
      if (entry.channel === null && entry.viewAttached) void this.openTerminal(entry.key)
    }
  }

  retryDevice(deviceId: string): void {
    for (const entry of this.terminals.values()) {
      if (
        entry.deviceId === deviceId &&
        entry.viewAttached &&
        entry.channel === null &&
        (entry.status === 'reconnecting' || entry.status === 'offline')
      ) {
        void this.openTerminal(entry.key)
      }
    }
  }

  handleTermClosed(closed: { channel: number; reason: TermClosedReason }): void {
    this.earlyFrames.delete(closed.channel)
    const entry = this.terminalsByChannel.get(closed.channel)
    if (entry === undefined) return
    this.setTerminalChannel(entry, null)
    entry.opening = false
    const status: TabStatus =
      closed.reason === 'slow_consumer'
        ? 'slow'
        : closed.reason === 'session_gone'
          ? 'gone'
          : closed.reason === 'error'
            ? 'error'
            : closed.reason === 'client_closed'
              ? entry.status
              : 'reconnecting'
    entry.status = status
    this.host.emit({ type: 'terminal', key: entry.key, status, reason: closed.reason })
  }

  handleBinary(bytes: Uint8Array): void {
    const decoded = decodeTerminalFrame(bytes)
    if (!decoded.ok) return
    const entry = this.terminalsByChannel.get(decoded.channelId)
    if (entry === undefined) {
      if (this.pendingOpens > 0 || this.resuming) {
        this.bufferEarlyFrame(decoded.channelId, decoded.payload)
      }
      return
    }
    this.deliverData(entry.key, decoded.payload)
  }

  collectForResume(connGen: number): {
    targets: TerminalEntry[]
    generations: Map<string, number>
    terminals: Array<{ deviceId: string; session: string; cols: number; rows: number }>
  } {
    const targets: TerminalEntry[] = []
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status) || !entry.viewAttached) continue
      this.setTerminalChannel(entry, null)
      entry.opening = false
      entry.status = 'reconnecting'
      entry.attachGen = ++this.nextAttachGen
      entry.connGen = connGen
      entry.requestedCols = entry.cols
      entry.requestedRows = entry.rows
      targets.push(entry)
      this.host.emit({ type: 'terminal', key: entry.key, status: entry.status })
    }
    if (targets.length > 0) this.resuming = true
    const terminals = targets.map(entry => ({
      deviceId: entry.deviceId,
      session: entry.session,
      cols: entry.cols,
      rows: entry.rows,
    }))
    const generations = new Map(targets.map(entry => [entry.key, entry.attachGen]))
    return { targets, generations, terminals }
  }

  applyResume(
    body: UiResBody<'resume'>,
    generations: Map<string, number>,
    connGen: number,
  ): void {
    this.resuming = false
    const handled = new Set<string>()
    for (const terminal of body.terminals) {
      const key = terminalKey(terminal.deviceId, terminal.session)
      const entry = this.currentAttach(key, generations, connGen)
      if (entry === undefined) {
        this.closeStaleChannel(terminal.channel, connGen)
        continue
      }
      handled.add(key)
      this.bindChannelAndFlush(
        entry,
        terminal.channel,
        entry.requestedCols ?? entry.cols,
        entry.requestedRows ?? entry.rows,
      )
    }

    for (const terminal of body.failedTerminals ?? []) {
      const key = terminalKey(terminal.deviceId, terminal.session)
      const entry = this.currentAttach(key, generations, connGen)
      if (entry === undefined) continue
      handled.add(key)
      this.setTerminalChannel(entry, null)
      entry.status = statusForFailedTerminal(terminal.error)
      entry.opening = false
      this.host.emit({ type: 'terminal', key, status: entry.status, error: terminal.error })
    }

    for (const [key, attachGen] of generations) {
      const entry = this.terminals.get(key)
      if (entry === undefined || entry.attachGen !== attachGen || entry.connGen !== connGen) continue
      if (handled.has(key)) continue
      this.setTerminalChannel(entry, null)
      entry.status = this.host.isDeviceOnline(entry.deviceId) === false ? 'offline' : 'reconnecting'
      entry.opening = false
      this.host.emit({ type: 'terminal', key, status: entry.status })
      if (
        entry.status === 'reconnecting' &&
        this.host.isDeviceOnline(entry.deviceId) !== false &&
        this.host.connGen() === connGen
      ) {
        void this.openTerminal(key)
      }
    }

    if (this.pendingOpens === 0) this.earlyFrames.clear()
  }

  failResume(targets: readonly TerminalEntry[], generations: Map<string, number>): void {
    this.resuming = false
    for (const entry of targets) {
      const current = this.terminals.get(entry.key)
      if (current !== entry || entry.attachGen !== generations.get(entry.key)) continue
      if (!isResumable(entry.status)) continue
      entry.status = 'reconnecting'
      this.host.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
    }
    if (this.pendingOpens === 0) this.earlyFrames.clear()
  }

  resetOnClose(): void {
    this.earlyFrames.clear()
    this.pendingOpens = 0
    this.resuming = false
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      this.setTerminalChannel(entry, null)
      entry.opening = false
      entry.status = 'reconnecting'
      this.host.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
    }
  }

  private setTerminalChannel(entry: TerminalEntry, channel: number | null): void {
    if (entry.channel !== null && this.terminalsByChannel.get(entry.channel) === entry) {
      this.terminalsByChannel.delete(entry.channel)
    }
    entry.channel = channel
    if (channel === null) {
      entry.sentCols = null
      entry.sentRows = null
    } else {
      this.terminalsByChannel.set(channel, entry)
    }
  }

  private deliverData(key: string, payload: Uint8Array): void {
    const direct = this.terminalDataListeners.get(key)
    if (direct !== undefined && direct.size > 0) {
      for (const listener of [...direct]) listener(payload)
      return
    }
    this.host.emit({ type: 'terminal-data', key, data: payload })
  }

  private bufferEarlyFrame(channelId: number, payload: Uint8Array): void {
    const now = Date.now()
    for (const [id, bucket] of this.earlyFrames) {
      if (now - bucket.createdAt > EARLY_FRAME_TTL_MS) this.earlyFrames.delete(id)
    }
    let bucket = this.earlyFrames.get(channelId)
    if (bucket === undefined) {
      if (this.earlyFrames.size >= MAX_EARLY_CHANNELS) {
        const oldest = this.earlyFrames.keys().next().value
        if (oldest !== undefined) this.earlyFrames.delete(oldest)
      }
      bucket = { frames: [], bytes: 0, createdAt: now }
      this.earlyFrames.set(channelId, bucket)
    }
    if (bucket.bytes + payload.byteLength > MAX_EARLY_BYTES_PER_CHANNEL) return
    bucket.frames.push(payload)
    bucket.bytes += payload.byteLength
  }

  private flushEarlyFrames(key: string, channel: number): void {
    const bucket = this.earlyFrames.get(channel)
    if (bucket === undefined) return
    this.earlyFrames.delete(channel)
    for (const payload of bucket.frames) {
      this.deliverData(key, payload)
    }
  }

  private bindChannelAndFlush(
    entry: TerminalEntry,
    channel: number,
    openedCols: number,
    openedRows: number,
  ): void {
    this.setTerminalChannel(entry, channel)
    entry.status = 'ok'
    entry.opening = false
    entry.sentCols = openedCols
    entry.sentRows = openedRows
    entry.requestedCols = null
    entry.requestedRows = null
    // 先通知视图绑定新通道（重连时视图会先 reset xterm），再按序回放早到的首屏初始化帧。
    this.host.emit({ type: 'terminal', key: entry.key, status: 'ok', channel })
    this.flushEarlyFrames(entry.key, channel)
    if (entry.cols !== openedCols || entry.rows !== openedRows) {
      this.sendResize(entry)
    }
  }

  private sendResize(entry: TerminalEntry): void {
    if (entry.channel === null || !this.host.isOpen()) return
    const channel = entry.channel
    entry.sentCols = entry.cols
    entry.sentRows = entry.rows
    void this.host
      .request('term.resize', {
        channel,
        cols: entry.cols,
        rows: entry.rows,
      })
      .catch(() => undefined)
  }

  private currentAttach(
    key: string,
    generations: Map<string, number>,
    connGen: number,
  ): TerminalEntry | undefined {
    const entry = this.terminals.get(key)
    if (entry === undefined) return undefined
    if (entry.attachGen !== generations.get(key)) return undefined
    if (entry.connGen !== connGen || connGen !== this.host.connGen()) return undefined
    return entry
  }

  private closeStaleChannel(channel: number, connGen: number): void {
    this.earlyFrames.delete(channel)
    if (!this.host.isOpen() || this.host.connGen() !== connGen) return
    void this.host.request('term.close', { channel }).catch(() => undefined)
  }

  private async openTerminal(key: string): Promise<void> {
    const entry = this.terminals.get(key)
    if (entry === undefined || entry.opening || !this.host.isOpen() || !entry.viewAttached) return
    const attachGen = ++this.nextAttachGen
    const connGen = this.host.connGen()
    entry.attachGen = attachGen
    entry.connGen = connGen
    entry.opening = true
    entry.status = 'connecting'
    const openCols = entry.cols
    const openRows = entry.rows
    entry.requestedCols = openCols
    entry.requestedRows = openRows
    this.host.emit({ type: 'terminal', key, status: 'connecting' })
    this.pendingOpens += 1
    try {
      const body = (await this.host.request('term.open', {
        deviceId: entry.deviceId,
        session: entry.session,
        cols: openCols,
        rows: openRows,
      })) as UiResBody<'term.open'>
      const current = this.terminals.get(key)
      const stale =
        current === undefined ||
        current !== entry ||
        current.attachGen !== attachGen ||
        current.connGen !== connGen
      if (stale) {
        this.closeStaleChannel(body.channel, connGen)
        return
      }
      this.bindChannelAndFlush(current, body.channel, openCols, openRows)
    } catch (error) {
      const failure = asError(error)
      const current = this.terminals.get(key)
      const stale =
        current === undefined ||
        current !== entry ||
        current.attachGen !== attachGen ||
        current.connGen !== connGen
      if (stale) return
      current.opening = false
      current.requestedCols = null
      current.requestedRows = null
      this.setTerminalChannel(current, null)
      current.status = statusForOpenError(failure.code)
      this.host.emit({ type: 'terminal', key, status: current.status, error: failure })
    } finally {
      this.pendingOpens = Math.max(0, this.pendingOpens - 1)
      if (!this.resuming && this.pendingOpens === 0) {
        this.earlyFrames.clear()
      }
    }
  }
}
