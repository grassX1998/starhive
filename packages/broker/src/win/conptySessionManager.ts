import { randomBytes } from 'node:crypto'
import { connect as netConnect, type Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'

import type { ChatEngine, SessionInfo } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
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
  isNamedPipeEndpoint,
  ptyHostEndpointFilePath,
  readPtyHostEndpointFile,
  resolvePtyHostEndpoint,
  type PtyHostErrorCode,
  type PtyHostRequest,
  type PtyHostResponse,
} from './ptyHost.js'
import {
  formatWindowsPtyHostUnavailableMessage,
  type PtyHostRecoveryAttempt,
  type WindowsPtyHostRecoveryController,
} from './ptyHostRecovery.js'

const DEFAULT_TIMEOUT_MS = 5_000
const DEFAULT_RECOVERY_WAIT_MS = 2_500
const DEFAULT_RECOVERY_COOLDOWN_WAIT_MS = 1_000
const DEFAULT_RECOVERY_POLL_INTERVAL_MS = 200
const MAX_STREAM_BUFFER_CHARS = 1024 * 1024

export interface WindowsConPtySessionManagerOptions {
  root: string
  endpoint?: string
  endpointFilePath?: string
  authToken?: string
  platform?: NodeJS.Platform
  timeoutMs?: number
  commands?: TmuxCommands
  managedBinDir?: string
  logger?: Logger
  /** 可选：受控 `StarhivePtyHost` 恢复器（遇 UNAVAILABLE 时冷却节流拉起并短时等待重试）。 */
  recovery?: WindowsPtyHostRecoveryController
  /** 触发恢复后最多等待 `pty-host` 管道就绪的毫秒数（默认 2500ms）。 */
  recoveryWaitMs?: number
  /** 恢复轮询间隔毫秒数（默认 200ms）。 */
  recoveryPollIntervalMs?: number
  /** 可选：终端服务可用态变化回调（用于实时更新本机 `terminalReady` 摘要）。 */
  onAvailabilityChange?: (ready: boolean) => void
  /** 可选：返回指定引擎的运行时环境变量（仅内存注入 ConPTY 会话环境，不写磁盘或历史）。 */
  resolveEngineEnv?: (
    kind: ChatEngine,
  ) => Promise<Record<string, string> | null> | Record<string, string> | null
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

function unavailableErrnoCode(err: unknown): string | null {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'EPIPE' ? code : null
}

function delayMs(ms: number): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function sendControlRpc(
  endpoint: string,
  authToken: string | undefined,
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
      const req: PtyHostRequest = {
        id,
        action,
        ...(params !== undefined ? { params } : {}),
        ...(authToken !== undefined ? { auth: authToken } : {}),
      }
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
      finish(() =>
        rejectPromise(new RpcError('UNAVAILABLE', `pty-host ${action} timed out after ${timeoutMs}ms`)),
      )
    })
    socket.once('error', err => {
      socket.destroy()
      const errno = unavailableErrnoCode(err)
      if (errno !== null) {
        finish(() => rejectPromise(new RpcError('UNAVAILABLE', `named pipe ${errno}: ${err.message}`)))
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
  private readonly explicitEndpoint: string | undefined
  private readonly endpointFilePath: string
  private readonly explicitAuthToken: string | undefined
  private readonly timeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly commands: TmuxCommands
  private readonly managedBinDir: string | undefined
  private readonly logger: Logger
  private readonly recovery: WindowsPtyHostRecoveryController | undefined
  private readonly recoveryWaitMs: number
  private readonly recoveryPollIntervalMs: number
  private readonly onAvailabilityChange: ((ready: boolean) => void) | undefined
  private readonly resolveEngineEnv: WindowsConPtySessionManagerOptions['resolveEngineEnv']

  constructor(options: WindowsConPtySessionManagerOptions) {
    this.platform = options.platform ?? process.platform
    this.explicitEndpoint = options.endpoint
    this.endpoint = options.endpoint ?? resolvePtyHostEndpoint(options.root, this.platform)
    this.endpointFilePath = options.endpointFilePath ?? ptyHostEndpointFilePath(options.root)
    this.explicitAuthToken = options.authToken
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.commands = options.commands ?? {}
    this.managedBinDir = options.managedBinDir
    this.logger = options.logger ?? silentLogger
    this.recovery = options.recovery
    this.recoveryWaitMs = Math.max(0, options.recoveryWaitMs ?? DEFAULT_RECOVERY_WAIT_MS)
    this.recoveryPollIntervalMs = Math.max(
      10,
      options.recoveryPollIntervalMs ?? DEFAULT_RECOVERY_POLL_INTERVAL_MS,
    )
    this.onAvailabilityChange = options.onAvailabilityChange
    this.resolveEngineEnv = options.resolveEngineEnv
  }

  private resolveTarget(): { endpoint: string; authToken: string | undefined } {
    const desc = readPtyHostEndpointFile(this.endpointFilePath)
    if (this.explicitEndpoint !== undefined) {
      const token =
        this.explicitAuthToken ?? (desc !== null && desc.endpoint === this.explicitEndpoint ? desc.token : undefined)
      return { endpoint: this.explicitEndpoint, authToken: token }
    }
    if (isNamedPipeEndpoint(this.endpoint)) {
      if (desc === null) {
        throw new RpcError('UNAVAILABLE', `pty-host endpoint file not found: ${this.endpointFilePath}`)
      }
      return { endpoint: desc.endpoint, authToken: this.explicitAuthToken ?? desc.token }
    }
    const token =
      this.explicitAuthToken ?? (desc !== null && desc.endpoint === this.endpoint ? desc.token : undefined)
    return { endpoint: this.endpoint, authToken: token }
  }

  private rpc(
    action: PtyHostRequest['action'],
    params: Record<string, unknown> | undefined,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    let target: { endpoint: string; authToken: string | undefined }
    try {
      target = this.resolveTarget()
    } catch (error) {
      return Promise.reject(error)
    }
    return sendControlRpc(target.endpoint, target.authToken, action, params, timeoutMs)
  }

  private notifyAvailability(ready: boolean): void {
    try {
      this.onAvailabilityChange?.(ready)
    } catch {
      // ignore availability listener error
    }
  }

  private async waitForServerReady(waitMs: number): Promise<boolean> {
    if (waitMs <= 0) return this.hasServer()
    const deadline = Date.now() + waitMs
    while (Date.now() < deadline) {
      if (await this.hasServer()) return true
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      await delayMs(Math.min(this.recoveryPollIntervalMs, remaining))
    }
    return this.hasServer()
  }

  private buildUnavailableError(
    action: string,
    cause: string,
    attempt: PtyHostRecoveryAttempt | null,
  ): TmuxServerUnavailableError {
    const recoveryMeta =
      attempt === null
        ? 'recovery=disabled'
        : `recovery=${attempt.status}${attempt.previousStatus !== undefined ? ` prev=${attempt.previousStatus}` : ''}${attempt.cooldownRemainingMs !== undefined ? ` cooldownMs=${attempt.cooldownRemainingMs}` : ''}${attempt.detail !== undefined ? ` detail=${attempt.detail}` : ''}`
    this.logger.warn(
      `windows pty-host unavailable during ${action}: cause=${cause}; ${recoveryMeta}`,
    )
    return new TmuxServerUnavailableError(formatWindowsPtyHostUnavailableMessage(attempt))
  }

  private async tryRecover(
    action: string,
    cause: string,
  ): Promise<{ recovered: true } | { recovered: false; error: TmuxServerUnavailableError }> {
    this.notifyAvailability(false)
    if (this.recovery === undefined) {
      return { recovered: false, error: this.buildUnavailableError(action, cause, null) }
    }
    const attempt = await this.recovery.recover(action)
    const waitMs = attempt.triggered
      ? this.recoveryWaitMs
      : attempt.status === 'cooldown' && attempt.previousStatus === 'triggered'
        ? Math.min(this.recoveryWaitMs, DEFAULT_RECOVERY_COOLDOWN_WAIT_MS)
        : 0
    if (waitMs > 0 && (await this.waitForServerReady(waitMs))) {
      this.logger.info(`windows pty-host recovered during ${action}; retrying operation`)
      return { recovered: true }
    }
    return { recovered: false, error: this.buildUnavailableError(action, cause, attempt) }
  }

  private async withUnavailableRecovery<T>(action: string, op: () => Promise<T>): Promise<T> {
    try {
      const res = await op()
      this.notifyAvailability(true)
      return res
    } catch (err) {
      if (!(err instanceof RpcError && err.errorCode === 'UNAVAILABLE')) throw err
      const rec = await this.tryRecover(action, err.message)
      if (!rec.recovered) throw rec.error
      try {
        const res = await op()
        this.notifyAvailability(true)
        return res
      } catch (retryErr) {
        if (retryErr instanceof RpcError && retryErr.errorCode === 'UNAVAILABLE') {
          this.notifyAvailability(false)
          throw this.buildUnavailableError(action, retryErr.message, this.recovery?.lastAttempt() ?? null)
        }
        throw retryErr
      }
    }
  }

  private rpcWithRecovery(
    action: PtyHostRequest['action'],
    params: Record<string, unknown> | undefined,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    return this.withUnavailableRecovery(action, () => this.rpc(action, params, timeoutMs))
  }

  async configure(): Promise<void> {
    // Windows ConPTY 无需额外全局服务器选项配置。
  }

  async hasServer(): Promise<boolean> {
    try {
      await this.rpc('ping', undefined, Math.min(this.timeoutMs, 1_500))
      this.notifyAvailability(true)
      return true
    } catch {
      this.notifyAvailability(false)
      return false
    }
  }

  async list(): Promise<SessionInfo[]> {
    try {
      const res = (await this.rpc('list', undefined)) as {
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
      const res = (await this.rpc('has', { name })) as {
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
    let engineEnv: Record<string, string> | null = null
    if (input.kind !== 'shell' && this.resolveEngineEnv !== undefined) {
      try {
        engineEnv = (await this.resolveEngineEnv(input.kind)) ?? null
      } catch {
        // 环境变量读取失败不阻塞打开终端。
      }
    }
    const envOverride: Record<string, string> = {
      ...(buildPathOverrideEnv(this.managedBinDir, this.platform) ?? {}),
    }
    if (engineEnv !== null) {
      for (const [key, value] of Object.entries(engineEnv)) {
        if (
          key.toUpperCase() === 'PATH' ||
          !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ||
          /[\0\r\n]/.test(value)
        ) {
          continue
        }
        envOverride[key] = value
      }
    }
    if (Object.keys(envOverride).length > 0) params['env'] = envOverride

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
      const res = (await this.rpcWithRecovery('create', params)) as {
        session: SessionInfo
      }
      return res.session
    } catch (err) {
      if (err instanceof TmuxServerUnavailableError) throw err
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
    await this.rpcWithRecovery('create', {
      name: input.name,
      kind: 'shell',
      cwd: input.cwd,
      file,
      args,
      internal: true,
      ...(envOverride !== undefined ? { env: envOverride } : {}),
    })
  }

  async kill(name: string): Promise<void> {
    try {
      await this.rpcWithRecovery('kill', { name })
    } catch (err) {
      if (err instanceof RpcError && err.errorCode === 'NOT_FOUND') {
        throw new TmuxSessionNotFoundError(name)
      }
      throw err
    }
  }

  /**
   * 建立长连接流式 attach 到指定 ConPTY 会话：
   * - 保证 `onReplay` 严格早于任何同包/后续 `onData`/`onExit` 回调执行；
   * - 支持握手超时、1 MiB 行缓冲防 DoS 与 `pause()`/`resume()` 背压；
   * - 遇管道不可达时自动触发受控恢复并在短时就绪后重试一次。
   */
  attachStream(
    name: string,
    handlers: {
      onReplay?: (replay: Buffer) => void
      onData: (chunk: Buffer) => void
      onExit: (exitCode: number) => void
    },
  ): Promise<AttachedPtyStream> {
    return this.withUnavailableRecovery('attach', () => this.attachStreamOnce(name, handlers))
  }

  private attachStreamOnce(
    name: string,
    handlers: {
      onReplay?: (replay: Buffer) => void
      onData: (chunk: Buffer) => void
      onExit: (exitCode: number) => void
    },
  ): Promise<AttachedPtyStream> {
    let target: { endpoint: string; authToken: string | undefined }
    try {
      target = this.resolveTarget()
    } catch (err) {
      return Promise.reject(err)
    }
    return new Promise((resolveStream, rejectStream) => {
      const socket: Socket = netConnect(target.endpoint)
      const attachId = randomBytes(8).toString('hex')
      const decoder = new StringDecoder('utf8')
      let attached = false, exited = false, detached = false, settled = false, buf = ''

      const handshakeTimer = setTimeout(() => {
        if (!attached) {
          socket.destroy()
          if (!settled) {
            settled = true
            rejectStream(new RpcError('UNAVAILABLE', `pty-host attach timed out after ${this.timeoutMs}ms`))
          }
        }
      }, this.timeoutMs)
      const clearHandshake = (): void => clearTimeout(handshakeTimer)
      const emitExitOnce = (code: number): void => {
        if (!exited) { exited = true; handlers.onExit(code) }
      }
      const sendRaw = (req: PtyHostRequest): boolean => {
        if (socket.destroyed || !socket.writable) return false
        socket.write(`${JSON.stringify(target.authToken !== undefined ? { ...req, auth: target.authToken } : req)}\n`)
        return true
      }

      socket.once('connect', () => { sendRaw({ id: attachId, action: 'attach', params: { name } }) })
      socket.on('data', (chunk: Buffer) => {
        buf += decoder.write(chunk)
        if (buf.length > MAX_STREAM_BUFFER_CHARS) {
          clearHandshake(); socket.destroy()
          if (!attached && !settled) { settled = true; rejectStream(new Error('pty-host stream buffer exceeded')) }
          else if (attached && !detached) emitExitOnce(-1)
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
                    rejectStream(msg.errorCode === 'NOT_FOUND' ? new TmuxSessionNotFoundError(name) : new Error(msg.error ?? 'attach failed'))
                  }
                  return
                }
                attached = true
                const replay = Buffer.from((msg.body as { replayB64?: string } | undefined)?.replayB64 ?? '', 'base64')
                // 严格保证历史回放先于同包中紧随其后的实时 data/exit 帧。
                if (replay.byteLength > 0) handlers.onReplay?.(replay)
                if (!settled) {
                  settled = true
                  resolveStream({
                    replay,
                    write: async data => {
                      const b64 = Buffer.isBuffer(data) ? data.toString('base64') : Buffer.from(data, 'utf8').toString('base64')
                      if (!sendRaw({ id: randomBytes(6).toString('hex'), action: 'write', params: { name, dataB64: b64 } })) {
                        throw new Error('pty-host stream is not writable')
                      }
                    },
                    resize: async (cols, rows) => {
                      if (!sendRaw({ id: randomBytes(6).toString('hex'), action: 'resize', params: { name, cols, rows } })) {
                        throw new Error('pty-host stream is not writable')
                      }
                    },
                    pause: () => socket.pause(),
                    resume: () => socket.resume(),
                    detach: async () => {
                      detached = true
                      sendRaw({ id: randomBytes(6).toString('hex'), action: 'detach', params: { name } })
                      socket.end()
                    },
                  })
                }
              } else if (attached && msg.type === 'data' && msg.name === name && typeof msg.dataB64 === 'string') {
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
          const errno = unavailableErrnoCode(err)
          rejectStream(errno !== null ? new RpcError('UNAVAILABLE', `named pipe ${errno}: ${err.message}`) : err)
        } else if (attached && !detached) emitExitOnce(-1)
      })
      socket.once('close', () => {
        clearHandshake()
        if (!attached && !settled) { settled = true; rejectStream(new Error('pty-host closed before attach completed')) }
        else if (attached && !detached) emitExitOnce(-1)
      })
    })
  }
}
