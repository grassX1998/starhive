import { homedir } from 'node:os'

import type { IPty } from 'node-pty'
import * as pty from 'node-pty'

import {
  MAX_BINARY_FRAME_BYTES,
  MAX_WS_BUFFERED_BYTES,
  encodeTerminalFrame,
  type TermClosedReason,
} from '@starhive/protocol'

import { silentLogger, type Logger } from './log.js'
import type { TmuxManager } from './tmux.js'
import type { AttachedPtyStream } from './win/conptySessionManager.js'

/** 会话在 attach 前/后消失。 */
export class TerminalSessionGoneError extends Error {
  readonly code = 'NOT_FOUND' as const

  constructor(session: string) {
    super(`tmux session gone: ${session}`)
    this.name = 'TerminalSessionGoneError'
  }
}

/** 同一 channel 已经打开。 */
export class TerminalChannelBusyError extends Error {
  readonly code = 'CONFLICT' as const

  constructor(channel: number) {
    super(`terminal channel already open: ${channel}`)
    this.name = 'TerminalChannelBusyError'
  }
}

export interface TerminalSink {
  sendBinary(frame: Uint8Array): void
  sendClosed(body: { channel: number; reason: TermClosedReason }): void
  bufferedAmount(): number
}

export interface TerminalManagerOptions {
  tmux: Pick<TmuxManager, 'has' | 'attachArgs' | 'configure'> & {
    attachStream?: (
      name: string,
      handlers: {
        onReplay?: (replay: Buffer) => void
        onData: (chunk: Buffer) => void
        onExit: (exitCode: number) => void
      },
    ) => Promise<AttachedPtyStream>
  }
  sink: TerminalSink
  maxBufferedBytes?: number
  pollIntervalMs?: number
  logger?: Logger
}

export interface OpenTerminalInput {
  channel: number
  session: string
  cols: number
  rows: number
}

export interface TerminalManager {
  open(input: OpenTerminalInput): Promise<void>
  write(channel: number, data: Uint8Array): boolean
  resize(channel: number, cols: number, rows: number): boolean
  close(channel: number, reason?: TermClosedReason): boolean
  /**
   * 关闭全部 pty。`notify` 为 true 时对每个 channel 发 term.closed{reason}，
   * 供 broker 升级时告知 gateway（tmux session 不受影响）。
   */
  closeAll(reason: TermClosedReason, options?: { notify?: boolean }): void
  setMaxBufferedBytes(bytes: number): void
  activeChannels(): number[]
}

interface TerminalRecord {
  channel: number
  session: string
  pty?: IPty
  stream?: AttachedPtyStream
  paused: boolean
  closed: boolean
  closedByUs: boolean
  pollTimer: NodeJS.Timeout | null
}

/** pty 输出按字节切块，保证编码后的二进制帧不超过协议上限（且不会切断 UTF-8 字符）。 */
const MAX_PTY_CHUNK_BYTES = 64 * 1024

function stringEnv(source: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(source)) {
    if (typeof value === 'string') env[key] = value
  }
  return env
}

/**
 * 终端桥：node-pty 跑 `tmux -L <socket> attach -t =<session>`。
 * channel 由 gateway 分配，pty 输出编码成二进制帧，输入直接写回 pty。
 */
export function createTerminalManager(options: TerminalManagerOptions): TerminalManager {
  const logger = options.logger ?? silentLogger
  const pollIntervalMs = Math.max(1, Math.floor(options.pollIntervalMs ?? 50))
  let maxBufferedBytes = Math.max(1, Math.floor(options.maxBufferedBytes ?? MAX_WS_BUFFERED_BYTES))
  const terminals = new Map<number, TerminalRecord>()

  function clearPoll(record: TerminalRecord): void {
    if (record.pollTimer !== null) {
      clearInterval(record.pollTimer)
      record.pollTimer = null
    }
  }

  function resumeWhenDrained(record: TerminalRecord): void {
    if (record.pollTimer !== null || record.closed) return
    record.pollTimer = setInterval(() => {
      if (record.closed) {
        clearPoll(record)
        return
      }
      if (options.sink.bufferedAmount() <= maxBufferedBytes) {
        clearPoll(record)
        record.paused = false
        if (!record.closed) {
          record.pty?.resume()
          record.stream?.resume()
        }
      }
    }, pollIntervalMs)
  }

  function pause(record: TerminalRecord): void {
    if (record.paused || record.closed) return
    if (record.pty === undefined && record.stream === undefined) return
    record.paused = true
    record.pty?.pause()
    record.stream?.pause()
    resumeWhenDrained(record)
  }

  function handleBytes(record: TerminalRecord, bytes: Buffer): void {
    if (record.closed || bytes.byteLength === 0) return
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_PTY_CHUNK_BYTES) {
      const piece = bytes.subarray(offset, offset + MAX_PTY_CHUNK_BYTES)
      const frame = encodeTerminalFrame(record.channel, piece)
      if (frame.byteLength > MAX_BINARY_FRAME_BYTES) {
        logger.error(`terminal frame unexpectedly too large: ${frame.byteLength}`)
        continue
      }
      options.sink.sendBinary(frame)
    }
    if (options.sink.bufferedAmount() > maxBufferedBytes) pause(record)
  }

  function handleData(record: TerminalRecord, data: string): void {
    handleBytes(record, Buffer.from(data, 'utf8'))
  }

  async function reportExit(record: TerminalRecord): Promise<void> {
    let reason: TermClosedReason = 'error'
    try {
      reason = (await options.tmux.has(record.session)) ? 'error' : 'session_gone'
    } catch {
      reason = 'error'
    }
    options.sink.sendClosed({ channel: record.channel, reason })
  }

  function handleExit(record: TerminalRecord): void {
    if (record.closed) return
    record.closed = true
    clearPoll(record)
    terminals.delete(record.channel)
    if (record.closedByUs) return
    logger.debug(`terminal pty exited: channel=${record.channel} session=${record.session}`)
    void reportExit(record)
  }

  async function open(input: OpenTerminalInput): Promise<void> {
    if (terminals.has(input.channel)) {
      throw new TerminalChannelBusyError(input.channel)
    }
    const record: TerminalRecord = {
      channel: input.channel,
      session: input.session,
      paused: false,
      closed: false,
      closedByUs: false,
      pollTimer: null,
    }
    // 入口同步占位，防止并发 open 或期间 close/closeAll 产生 TOCTOU 泄漏孤儿 pty。
    terminals.set(input.channel, record)
    try {
      // 已有会话（例如 broker 重启前创建）也在这里关掉 tmux 状态栏。
      try {
        await options.tmux.configure()
      } catch {
        // 状态栏配置失败不应阻止用户打开终端。
        logger.debug(`tmux configure failed before attach: session=${input.session}`)
      }
      if (record.closed) return

      if (!(await options.tmux.has(input.session))) {
        throw new TerminalSessionGoneError(input.session)
      }
      if (record.closed) return

      if (typeof options.tmux.attachStream === 'function') {
        const stream = await options.tmux.attachStream(input.session, {
          onReplay: replay => handleBytes(record, replay),
          onData: chunk => handleBytes(record, chunk),
          onExit: () => handleExit(record),
        })
        if (record.closed) {
          void stream.detach().catch(() => undefined)
          return
        }
        record.stream = stream
        void stream.resize(input.cols, input.rows).catch(() => undefined)
        logger.debug(
          `terminal opened (conpty stream): channel=${input.channel} session=${input.session}`,
        )
        return
      }

      const child = pty.spawn('tmux', options.tmux.attachArgs(input.session), {
        name: 'xterm-256color',
        cols: input.cols,
        rows: input.rows,
        cwd: homedir(),
        env: { ...stringEnv(process.env), TERM: 'xterm-256color' },
      })
      if (record.closed) {
        try {
          child.kill()
        } catch {
          // ignore
        }
        return
      }
      record.pty = child
      child.onData(data => handleData(record, data))
      child.onExit(() => handleExit(record))
      logger.debug(`terminal opened: channel=${input.channel} session=${input.session}`)
    } catch (err) {
      clearPoll(record)
      if (terminals.get(input.channel) === record) {
        terminals.delete(input.channel)
      }
      throw err
    }
  }

  function write(channel: number, data: Uint8Array): boolean {
    const record = terminals.get(channel)
    if (record === undefined || record.closed) return false
    try {
      if (record.stream !== undefined) {
        void record.stream.write(Buffer.from(data)).catch(() => undefined)
        return true
      }
      record.pty?.write(Buffer.from(data).toString('utf8'))
      return true
    } catch (error) {
      logger.warn(`terminal write failed: channel=${channel}: ${(error as Error).message}`)
      return false
    }
  }

  function resize(channel: number, cols: number, rows: number): boolean {
    const record = terminals.get(channel)
    if (record === undefined || record.closed) return false
    try {
      if (record.stream !== undefined) {
        void record.stream.resize(cols, rows).catch(() => undefined)
        return true
      }
      record.pty?.resize(cols, rows)
      return true
    } catch (error) {
      logger.warn(`terminal resize failed: channel=${channel}: ${(error as Error).message}`)
      return false
    }
  }

  function close(channel: number, reason?: TermClosedReason): boolean {
    const record = terminals.get(channel)
    if (record === undefined || record.closed) return false
    record.closed = true
    record.closedByUs = true
    clearPoll(record)
    terminals.delete(channel)
    try {
      if (record.stream !== undefined) {
        void record.stream.detach().catch(() => undefined)
      } else {
        record.pty?.kill()
      }
    } catch (error) {
      logger.debug(`terminal kill failed: channel=${channel}: ${(error as Error).message}`)
    }
    if (reason !== undefined) options.sink.sendClosed({ channel, reason })
    return true
  }

  function closeAll(reason: TermClosedReason, options: { notify?: boolean } = {}): void {
    for (const channel of [...terminals.keys()]) {
      close(channel, options.notify === true ? reason : undefined)
    }
  }

  function setMaxBufferedBytes(bytes: number): void {
    maxBufferedBytes = Math.max(1, Math.floor(bytes))
  }

  return {
    open,
    write,
    resize,
    close,
    closeAll,
    setMaxBufferedBytes,
    activeChannels: () => [...terminals.keys()],
  }
}
