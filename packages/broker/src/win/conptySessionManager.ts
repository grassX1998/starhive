import { randomBytes } from 'node:crypto'
import { connect as netConnect, type Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'

import type { SessionInfo } from '@starhive/protocol'

import type { SessionBackend } from '../sessionBackend.js'
import {
  splitCommand,
  TmuxOperationError,
  TmuxServerUnavailableError,
  TmuxSessionNotFoundError,
  type CreateInternalSessionInput,
  type CreateSessionInput,
  type TmuxCommands,
} from '../tmux.js'
import {
  resolvePtyHostEndpoint,
  type PtyHostErrorCode,
  type PtyHostRequest,
  type PtyHostResponse,
} from './ptyHost.js'

const DEFAULT_TIMEOUT_MS = 5_000
const MAX_STREAM_BUFFER_CHARS = 1024 * 1024

export interface WindowsConPtySessionManagerOptions {
  root: string
  endpoint?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
  commands?: TmuxCommands
  managedBinDir?: string
}

export interface AttachedPtyStream {
  readonly replay: Buffer
  write(data: string | Buffer): Promise<void>
  resize(cols: number, rows: number): Promise<void>
  pause(): void
  resume(): void
  detach(): Promise<void>
}

class RpcError extends Error {
  constructor(
    readonly errorCode: PtyHostErrorCode | 'UNAVAILABLE',
    message: string,
  ) {
    super(message)
  }
}

function isUnavailableErrno(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE'
}

function sendControlRpc(
  endpoint: string,
  action: PtyHostRequest['action'],
  params: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<unknown> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      fn()
    }
    const id = randomBytes(8).toString('hex')
    const socket = netConnect(endpoint)
    socket.setTimeout(timeoutMs)
    const decoder = new StringDecoder('utf8')
    let buf = ''

    socket.once('connect', () => {
      const req: PtyHostRequest = params !== undefined ? { id, action, params } : { id, action }
      socket.write(`${JSON.stringify(req)}\n`)
    })
    socket.on('data', (chunk: Buffer) => {
      buf += decoder.write(chunk)
      if (buf.length > MAX_STREAM_BUFFER_CHARS) {
        socket.destroy()
        finish(() => rejectPromise(new RpcError('INTERNAL', 'pty-host reply too large')))
        return
      }
      const idx = buf.indexOf('\n')
      if (idx === -1) return
      const line = buf.slice(0, idx).trim()
      socket.end()
      try {
        const res = JSON.parse(line) as PtyHostResponse
        if (res.ok === true) finish(() => resolvePromise(res.body))
        else {
          finish(() =>
            rejectPromise(
              new RpcError(res.errorCode ?? 'INTERNAL', res.error ?? `pty-host ${action} failed`),
            ),
          )
        }
      } catch {
        finish(() => rejectPromise(new RpcError('INTERNAL', 'invalid JSON reply from pty-host')))
      }
    })
    socket.once('timeout', () => {
      socket.destroy()
      finish(() => rejectPromise(new RpcError('UNAVAILABLE', `pty-host ${action} timed out`)))
    })
    socket.once('error', err => {
      socket.destroy()
      if (isUnavailableErrno(err)) {
        finish(() => rejectPromise(new RpcError('UNAVAILABLE', err.message)))
      } else {
        finish(() => rejectPromise(err))
      }
    })
    socket.once('close', () => {
      finish(() =>
        rejectPromise(new RpcError('UNAVAILABLE', `pty-host closed before replying to ${action}`)),
      )
    })
  })
}

function buildPathOverrideEnv(
  managedBinDir: string | undefined,
  platform: NodeJS.Platform,
): Record<string, string> | undefined {
  if (!managedBinDir) return undefined
  const sep = platform === 'win32' ? ';' : ':'
  let existing = ''
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string') {
      existing = v
      break
    }
  }
  const merged = existing.length > 0 ? `${managedBinDir}${sep}${existing}` : managedBinDir
  return { PATH: merged }
}

/**
 * Windows 原生 ConPTY 会话管理器（实现 `SessionBackend`）：
 * - 通过 Windows Named Pipe 连接独立保活守护进程 `starhive-pty-host`；
 * - 支持全套会话生命周期管理、非 Shell Agent 启动命令透传、标准领域错误映射与流式 attach（含 256 KiB 输出回放恢复与背压控制）。
 */
export class WindowsConPtySessionManager implements SessionBackend {
  readonly endpoint: string
  private readonly timeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly commands: TmuxCommands
  private readonly managedBinDir: string | undefined

  constructor(options: WindowsConPtySessionManagerOptions) {
    this.platform = options.platform ?? process.platform
    this.endpoint = options.endpoint ?? resolvePtyHostEndpoint(options.root, this.platform)
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.commands = options.commands ?? {}
    this.managedBinDir = options.managedBinDir
  }

  async configure(): Promise<void> {
    // Windows ConPTY 无需额外全局服务器选项配置。
  }

  async hasServer(): Promise<boolean> {
    try {
      await sendControlRpc(this.endpoint, 'ping', undefined, Math.min(this.timeoutMs, 1_500))
      return true
    } catch {
      return false
    }
  }

  async list(): Promise<SessionInfo[]> {
    try {
      const res = (await sendControlRpc(this.endpoint, 'list', undefined, this.timeoutMs)) as {
        sessions?: SessionInfo[]
      }
      return res.sessions ?? []
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'UNAVAILABLE') return []
      throw err
    }
  }

  async has(name: string): Promise<boolean> {
    try {
      const res = (await sendControlRpc(this.endpoint, 'has', { name }, this.timeoutMs)) as {
        exists?: boolean
      }
      return res.exists === true
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'UNAVAILABLE') return false
      throw err
    }
  }

  async create(input: CreateSessionInput): Promise<SessionInfo> {
    const name = input.name ?? `${input.kind}-${randomBytes(4).toString('hex')}`
    const params: Record<string, unknown> = {
      name,
      kind: input.kind,
      cwd: input.cwd,
      internal: false,
    }
    const envOverride = buildPathOverrideEnv(this.managedBinDir, this.platform)
    if (envOverride !== undefined) params['env'] = envOverride

    if (input.kind !== 'shell') {
      const configured = this.commands[input.kind]?.trim()
      const rawCmd = configured && configured.length > 0 ? configured : input.kind
      const parts = splitCommand(rawCmd)
      if (parts.length > 0 && parts[0]) {
        params['file'] = parts[0]
        params['args'] = parts.slice(1)
      }
    }

    try {
      const res = (await sendControlRpc(this.endpoint, 'create', params, this.timeoutMs)) as {
        session: SessionInfo
      }
      return res.session
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'UNAVAILABLE') {
        throw new TmuxServerUnavailableError()
      }
      throw new TmuxOperationError(err instanceof Error ? err.message : String(err))
    }
  }

  attachArgs(_session: string): string[] {
    return []
  }

  async createInternal(input: CreateInternalSessionInput): Promise<void> {
    const [file, ...args] = input.command
    if (file === undefined || file.length === 0) {
      throw new Error('createInternal requires a non-empty command argv')
    }
    const envOverride = buildPathOverrideEnv(this.managedBinDir, this.platform)
    try {
      await sendControlRpc(
        this.endpoint,
        'create',
        {
          name: input.name,
          kind: 'shell',
          cwd: input.cwd,
          file,
          args,
          internal: true,
          ...(envOverride !== undefined ? { env: envOverride } : {}),
        },
        this.timeoutMs,
      )
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'UNAVAILABLE') {
        throw new TmuxServerUnavailableError()
      }
      throw err
    }
  }

  async kill(name: string): Promise<void> {
    try {
      await sendControlRpc(this.endpoint, 'kill', { name }, this.timeoutMs)
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'NOT_FOUND') {
        throw new TmuxSessionNotFoundError(name)
      }
      if (err instanceof RpcError && err.errorCode === 'UNAVAILABLE') {
        throw new TmuxServerUnavailableError()
      }
      throw err
    }
  }

  /**
   * 建立长连接流式 attach 到指定 ConPTY 会话：
   * - 保证 `onReplay` 严格早于任何同包/后续 `onData`/`onExit` 回调执行；
   * - 支持握手超时、1 MiB 行缓冲防 DoS 与 `pause()`/`resume()` 背压。
   */
  attachStream(
    name: string,
    handlers: {
      onReplay?: (replay: Buffer) => void
      onData: (chunk: Buffer) => void
      onExit: (exitCode: number) => void
    },
  ): Promise<AttachedPtyStream> {
    return new Promise((resolveStream, rejectStream) => {
      const socket: Socket = netConnect(this.endpoint)
      const attachId = randomBytes(8).toString('hex')
      const decoder = new StringDecoder('utf8')
      let attached = false
      let exited = false
      let detached = false
      let settled = false
      let buf = ''

      const handshakeTimer = setTimeout(() => {
        if (!attached) {
          socket.destroy()
          if (!settled) {
            settled = true
            rejectStream(new TmuxServerUnavailableError())
          }
        }
      }, this.timeoutMs)

      const clearHandshake = (): void => {
        clearTimeout(handshakeTimer)
      }

      const emitExitOnce = (code: number): void => {
        if (exited) return
        exited = true
        handlers.onExit(code)
      }

      const sendRaw = (req: PtyHostRequest): void => {
        if (!socket.destroyed && socket.writable) {
          socket.write(`${JSON.stringify(req)}\n`)
        }
      }

      socket.once('connect', () => {
        sendRaw({ id: attachId, action: 'attach', params: { name } })
      })

      socket.on('data', (chunk: Buffer) => {
        buf += decoder.write(chunk)
        if (buf.length > MAX_STREAM_BUFFER_CHARS) {
          clearHandshake()
          socket.destroy()
          if (!attached && !settled) {
            settled = true
            rejectStream(new Error('pty-host stream buffer exceeded'))
          } else if (attached && !detached) {
            emitExitOnce(-1)
          }
          return
        }
        let idx = buf.indexOf('\n')
        while (idx !== -1) {
          const line = buf.slice(0, idx).trim()
          buf = buf.slice(idx + 1)
          if (line.length > 0) {
            try {
              const msg = JSON.parse(line) as PtyHostResponse
              if (!attached && msg.type === 'res' && msg.id === attachId) {
                clearHandshake()
                if (msg.ok !== true) {
                  socket.destroy()
                  if (!settled) {
                    settled = true
                    rejectStream(
                      msg.errorCode === 'NOT_FOUND'
                        ? new TmuxSessionNotFoundError(name)
                        : new Error(msg.error ?? 'attach failed'),
                    )
                  }
                  return
                }
                attached = true
                const body = msg.body as { replayB64?: string } | undefined
                const replay = Buffer.from(body?.replayB64 ?? '', 'base64')
                // 严格保证历史回放先于同包中紧随其后的实时 data/exit 帧。
                if (replay.byteLength > 0) handlers.onReplay?.(replay)
                if (!settled) {
                  settled = true
                  resolveStream({
                    replay,
                    write: async data => {
                      const b64 = Buffer.isBuffer(data)
                        ? data.toString('base64')
                        : Buffer.from(data, 'utf8').toString('base64')
                      sendRaw({
                        id: randomBytes(6).toString('hex'),
                        action: 'write',
                        params: { name, dataB64: b64 },
                      })
                    },
                    resize: async (cols, rows) => {
                      sendRaw({
                        id: randomBytes(6).toString('hex'),
                        action: 'resize',
                        params: { name, cols, rows },
                      })
                    },
                    pause: () => {
                      socket.pause()
                    },
                    resume: () => {
                      socket.resume()
                    },
                    detach: async () => {
                      detached = true
                      sendRaw({
                        id: randomBytes(6).toString('hex'),
                        action: 'detach',
                        params: { name },
                      })
                      socket.end()
                    },
                  })
                }
              } else if (
                attached &&
                msg.type === 'data' &&
                msg.name === name &&
                typeof msg.dataB64 === 'string'
              ) {
                handlers.onData(Buffer.from(msg.dataB64, 'base64'))
              } else if (attached && msg.type === 'exit' && msg.name === name) {
                emitExitOnce(msg.exitCode ?? 0)
                socket.end()
              }
            } catch {
              // ignore malformed stream line
            }
          }
          idx = buf.indexOf('\n')
        }
      })

      socket.once('error', err => {
        clearHandshake()
        if (!attached && !settled) {
          settled = true
          rejectStream(isUnavailableErrno(err) ? new TmuxServerUnavailableError() : err)
        } else if (attached && !detached) {
          emitExitOnce(-1)
        }
      })
      socket.once('close', () => {
        clearHandshake()
        if (!attached && !settled) {
          settled = true
          rejectStream(new Error('pty-host closed before attach completed'))
        } else if (attached && !detached) {
          emitExitOnce(-1)
        }
      })
    })
  }
}
