/**
 * Supervisor local IPC (gateway-plan §7.1, WP06).
 *
 * A single 0600 Unix socket lets the local repair CLI ask for status and
 * start/stop the business broker. There is no remote shell, no arbitrary
 * command, and no filesystem path in the request: the op enum is closed.
 *
 * @module @starhive/node/supervisor/ipc
 */
import { chmodSync, mkdirSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'
import type { NodeCoreLogger } from '../core/config.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export const SUPERVISOR_IPC_OPS = ['status', 'broker.start', 'broker.stop'] as const
export type SupervisorIpcOp = (typeof SUPERVISOR_IPC_OPS)[number]

export function isSupervisorIpcOp(value: unknown): value is SupervisorIpcOp {
  return typeof value === 'string' && (SUPERVISOR_IPC_OPS as readonly string[]).includes(value)
}

export interface SupervisorIpcHandlers {
  status(): Promise<unknown> | unknown
  'broker.start'(): Promise<unknown> | unknown
  'broker.stop'(): Promise<unknown> | unknown
}

export interface SupervisorIpcServerOptions {
  readonly path: string
  readonly handlers: SupervisorIpcHandlers
  readonly logger?: NodeCoreLogger
  /** Hard cap per request line; oversized input is refused and closed. */
  readonly maxRequestBytes?: number
}

/** Newline-delimited JSON request/response; closed op enum. */
export class SupervisorIpcServer {
  readonly #options: SupervisorIpcServerOptions
  readonly #logger: NodeCoreLogger
  #server: Server | null = null

  constructor(options: SupervisorIpcServerOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  async start(): Promise<void> {
    if (this.#server !== null) return
    const directory = dirname(this.#options.path)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    // A stale socket node is removed; the directory is user-private so this
    // never targets another user's socket.
    rmSync(this.#options.path, { force: true })
    const server = createServer((socket) => this.#handleConnection(socket))
    this.#server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.#options.path, () => {
        server.removeListener('error', reject)
        resolve()
      })
    })
    // The umask cannot be relied on; pin the socket to owner-only.
    chmodSync(this.#options.path, 0o600)
  }

  async stop(): Promise<void> {
    const server = this.#server
    if (server === null) return
    this.#server = null
    await new Promise<void>((resolve) => server.close(() => resolve()))
    rmSync(this.#options.path, { force: true })
  }

  #handleConnection(socket: Socket): void {
    let buffer = ''
    const maxBytes = this.#options.maxRequestBytes ?? 4_096
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      buffer += chunk
      if (Buffer.byteLength(buffer, 'utf8') > maxBytes) {
        this.#write(socket, { ok: false, error: 'REQUEST_TOO_LARGE' })
        socket.destroy()
        return
      }
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        void this.#handleLine(socket, line)
        newline = buffer.indexOf('\n')
      }
    })
    socket.on('error', () => {
      // A client disappearing is not a supervisor failure.
    })
  }

  async #handleLine(socket: Socket, line: string): Promise<void> {
    let request: unknown
    try {
      request = JSON.parse(line) as unknown
    } catch {
      this.#write(socket, { ok: false, error: 'INVALID_JSON' })
      return
    }
    if (typeof request !== 'object' || request === null) {
      this.#write(socket, { ok: false, error: 'INVALID_REQUEST' })
      return
    }
    const record = request as Record<string, unknown>
    const id = record.id
    const op = record.op
    if (!isSupervisorIpcOp(op)) {
      this.#write(socket, {
        ...(typeof id === 'string' ? { id } : {}),
        ok: false,
        error: 'UNKNOWN_OP',
      })
      return
    }
    try {
      const result = await this.#options.handlers[op]()
      this.#write(socket, { ...(typeof id === 'string' ? { id } : {}), ok: true, result })
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] ipc handler failed', { op })
      this.#write(socket, {
        ...(typeof id === 'string' ? { id } : {}),
        ok: false,
        error: error instanceof Error ? error.message : 'HANDLER_ERROR',
      })
    }
  }

  #write(socket: Socket, frame: unknown): void {
    if (socket.destroyed) return
    socket.write(`${JSON.stringify(frame)}\n`)
  }
}
