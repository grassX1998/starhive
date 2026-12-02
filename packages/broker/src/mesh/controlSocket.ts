import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'

import { silentLogger, type Logger } from '../log.js'

export type ControlAction =
  | 'peer.status'
  | 'web.status'
  | 'web.enable'
  | 'web.disable'
  | 'web.open'
  | 'web.desktopAttach'
  | 'workspace.status'
  | 'workspace.invite'
  | 'workspace.members'
  | 'workspace.approve'
  | 'workspace.revoke'

export interface ControlRequest {
  id: string
  action: ControlAction
  params?: Record<string, unknown>
}

export interface ControlResponse {
  id: string
  ok: boolean
  body?: unknown
  error?: string
}

export type ControlHandler = (
  action: ControlAction,
  params: Record<string, unknown>,
) => Promise<unknown> | unknown

/** 解析本机控制通道地址：POSIX 为 `<root>/state/control.sock`，Windows 为 Named Pipe（与桌面壳一致）。 */
export function controlSocketPath(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalizedRoot = resolve(root)
  if (platform === 'win32') {
    const hash = createHash('sha256').update(normalizedRoot.toLowerCase()).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\starhive-control-${hash}`
  }
  return join(normalizedRoot, 'state', 'control.sock')
}

function isNamedPipeEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('\\\\.\\pipe\\')
}

/**
 * 本机 Unix Domain Socket 控制通道（`<root>/state/control.sock`，权限 0600）。
 * 用于本机 CLI (`starhive web enable|disable|status|open`) 无感热控制常驻节点，不暴露任何 TCP 端口。
 */
export class LocalControlServer {
  private readonly socketPath: string
  private readonly handler: ControlHandler
  private readonly logger: Logger
  private server: Server | null = null

  constructor(options: { root: string; handler: ControlHandler; logger?: Logger }) {
    this.socketPath = controlSocketPath(options.root)
    this.handler = options.handler
    this.logger = options.logger ?? silentLogger
  }

  get path(): string {
    return this.socketPath
  }

  async listen(): Promise<void> {
    const isPipe = isNamedPipeEndpoint(this.socketPath)
    if (!isPipe) {
      mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 })
      if (existsSync(this.socketPath)) {
        try {
          unlinkSync(this.socketPath)
        } catch {
          // 清理上次进程残留的套接字文件。
        }
      }
    }
    await new Promise<void>((resolveListen, reject) => {
      const server = createServer(socket => this.handleConnection(socket))
      server.once('error', reject)
      const listenOpts = isPipe ? { path: this.socketPath, exclusive: true } : this.socketPath
      server.listen(listenOpts, () => {
        server.off('error', reject)
        if (!isPipe) {
          try {
            chmodSync(this.socketPath, 0o600)
          } catch {
            // 某些文件系统可能不支持 socket chmod；父目录已是 0700。
          }
        }
        this.server = server
        resolveListen()
      })
    })
  }

  async close(): Promise<void> {
    const server = this.server
    this.server = null
    if (server !== null) {
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
      })
    }
    if (!isNamedPipeEndpoint(this.socketPath) && existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath)
      } catch {
        // ignore
      }
    }
  }

  private handleConnection(socket: Socket): void {
    let buffer = ''
    socket.setEncoding('utf8')
    socket.on('data', chunk => {
      buffer += chunk
      if (buffer.length > 64 * 1024) {
        socket.destroy()
        return
      }
      let newlineIdx = buffer.indexOf('\n')
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx).trim()
        buffer = buffer.slice(newlineIdx + 1)
        if (line.length > 0) void this.processLine(socket, line)
        newlineIdx = buffer.indexOf('\n')
      }
    })
    socket.on('error', error => {
      this.logger.debug(`control socket error: ${String(error)}`)
    })
  }

  private async processLine(socket: Socket, line: string): Promise<void> {
    let req: ControlRequest
    try {
      req = JSON.parse(line) as ControlRequest
    } catch {
      this.reply(socket, { id: '', ok: false, error: 'invalid JSON' })
      return
    }
    const id = typeof req.id === 'string' ? req.id : ''
    try {
      const body = await this.handler(req.action, req.params ?? {})
      this.reply(socket, { id, ok: true, body })
    } catch (error) {
      this.reply(socket, {
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private reply(socket: Socket, res: ControlResponse): void {
    if (socket.destroyed) return
    try {
      socket.write(`${JSON.stringify(res)}\n`)
    } catch {
      // ignore
    }
  }
}

/** CLI 侧向常驻节点发送一条控制指令。 */
export function sendControlCommand<T = unknown>(
  root: string,
  action: ControlAction,
  params: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<T> {
  const socketPath = controlSocketPath(root)
  return new Promise<T>((resolve, reject) => {
    const socket = connect(socketPath)
    let settled = false
    let buffer = ''
    const finish = (error: Error | null, value?: T): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error !== null) reject(error)
      else resolve(value as T)
    }
    const timer = setTimeout(() => {
      finish(new Error(`control command ${action} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    socket.setEncoding('utf8')
    socket.once('connect', () => {
      const req: ControlRequest = { id: '1', action, params }
      socket.write(`${JSON.stringify(req)}\n`)
    })
    socket.on('data', chunk => {
      buffer += chunk
      const idx = buffer.indexOf('\n')
      if (idx === -1) return
      const line = buffer.slice(0, idx).trim()
      try {
        const res = JSON.parse(line) as ControlResponse
        if (!res.ok) finish(new Error(res.error ?? 'control command failed'))
        else finish(null, res.body as T)
      } catch {
        finish(new Error('invalid control response'))
      }
    })
    socket.once('error', error => finish(error))
    socket.once('end', () => finish(new Error('control socket closed before response')))
  })
}
