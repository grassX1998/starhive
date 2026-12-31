import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'

import type {
  DeviceStatus,
  DeviceSummary,
  Metrics,
  PeerLinkMode,
  TailnetInfo,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { restrictFileToCurrentUser } from '../shared/winAcl.js'
import { isTailnetIp } from '../tailnet.js'

export type ControlAction =
  | 'peer.status'
  | 'peer.devices'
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
  | 'workspace.exportMember'
  | 'sudo.status'
  | 'sudo.nodes'
  | 'sudo.exec'
  | 'sudo.audit'

export interface ControlRequest {
  id: string
  action: ControlAction
  params?: Record<string, unknown>
  auth?: string
}

export interface ControlResponse {
  id: string
  ok: boolean
  body?: unknown
  error?: string
}

export interface ControlEndpointDescriptor {
  endpoint: string
  token: string
}

/** `peer.devices` 只读控制命令返回的单节点脱敏摘要（仅白名单运维遥测字段）。 */
export interface ControlPeerDeviceSummary {
  deviceId: string
  hostname: string
  isSelf: boolean
  os: string
  arch: string
  version: string
  status: DeviceStatus
  linkMode?: PeerLinkMode
  lastSeenAt: string | null
  tailnet?: TailnetInfo
  peerPort?: number
  webEnabled?: boolean
  terminalReady?: boolean
  metrics?: Metrics
}

export interface ControlPeerDevicesResponse {
  generatedAt: string
  selfDeviceId: string
  devices: ControlPeerDeviceSummary[]
}

/**
 * 将内存态 `DeviceSummary` 按白名单投影为 `peer.devices` 只读脱敏条目：
 * - 显式剔除 `home`、`engines`（含 `auth.account`/`error`）、`tools`、`configRev`、更新详情与任何公钥/证书/局域网地址/凭据；
 * - `tailnet` 仅保留合法 Tailnet 内网 IP（`100.64.0.0/10` / `fd7a:115c:a1e0::/48`）与节点名，剔除公网或非 Tailnet 地址。
 */
export function sanitizeControlPeerDevice(
  summary: DeviceSummary,
  selfDeviceId: string,
): ControlPeerDeviceSummary {
  const tailnet =
    summary.tailnet !== undefined && isTailnetIp(summary.tailnet.ip)
      ? { ip: summary.tailnet.ip, name: summary.tailnet.name }
      : undefined
  return {
    deviceId: summary.deviceId,
    hostname: summary.hostname,
    isSelf: summary.deviceId === selfDeviceId,
    os: summary.os,
    arch: summary.arch,
    version: summary.version,
    status: summary.status,
    ...(summary.linkMode !== undefined ? { linkMode: summary.linkMode } : {}),
    lastSeenAt: summary.lastSeenAt,
    ...(tailnet !== undefined ? { tailnet } : {}),
    ...(summary.peerPort !== undefined ? { peerPort: summary.peerPort } : {}),
    ...(summary.webEnabled !== undefined ? { webEnabled: summary.webEnabled } : {}),
    ...(summary.terminalReady !== undefined ? { terminalReady: summary.terminalReady } : {}),
    ...(summary.metrics !== undefined ? { metrics: summary.metrics } : {}),
  }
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

export function controlEndpointFilePath(root: string): string {
  return join(resolve(root), 'state', 'control.endpoint.json')
}

export function createRandomControlPipePath(root: string): string {
  const base = controlSocketPath(root, 'win32')
  return `${base}-${randomBytes(8).toString('hex')}`
}

export function isNamedPipeEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('\\\\.\\pipe\\')
}

export function verifyControlToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

export function readControlEndpointFile(root: string): ControlEndpointDescriptor | null {
  const filePath = controlEndpointFilePath(root)
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ControlEndpointDescriptor>
    if (
      typeof parsed.endpoint === 'string' &&
      parsed.endpoint.length > 0 &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return { endpoint: parsed.endpoint, token: parsed.token }
    }
  } catch {
    // 忽略损坏或尚未落盘的描述符。
  }
  return null
}

/**
 * 本机 Unix Domain Socket / Windows Authenticated Named Pipe 控制通道。
 * - POSIX：`<root>/state/control.sock`（权限 0600，父目录 0700）；
 * - Windows：随机 Named Pipe + 32 字节随机 hex token 落盘 `<root>/state/control.endpoint.json`（0600），
 *   每个请求须携带 `auth` 字段并经 `timingSafeEqual` 常量时间校验。
 */
export class LocalControlServer {
  private readonly root: string
  private socketPath: string
  private readonly handler: ControlHandler
  private readonly logger: Logger
  private readonly forceTokenAuth: boolean
  private readonly endpointFile: string
  private authToken: string | null = null
  private wroteEndpointFile = false
  private server: Server | null = null
  private readonly sockets = new Set<Socket>()

  constructor(options: {
    root: string
    handler: ControlHandler
    logger?: Logger
    /** 仅测试：在 POSIX 环境下强制启用 token 认证与 endpoint.json 协议。 */
    requireTokenAuth?: boolean
  }) {
    this.root = resolve(options.root)
    this.socketPath = controlSocketPath(this.root)
    this.endpointFile = controlEndpointFilePath(this.root)
    this.forceTokenAuth = options.requireTokenAuth === true
    this.handler = options.handler
    this.logger = options.logger ?? silentLogger
  }

  get path(): string {
    return this.socketPath
  }

  get token(): string | null {
    return this.authToken
  }

  async listen(): Promise<void> {
    const isPipe = isNamedPipeEndpoint(this.socketPath)
    if (isPipe) {
      this.socketPath = createRandomControlPipePath(this.root)
    } else {
      mkdirSync(dirname(this.socketPath), { recursive: true, mode: 0o700 })
      if (existsSync(this.socketPath)) {
        try {
          unlinkSync(this.socketPath)
        } catch {
          // 清理上次进程残留的套接字文件。
        }
      }
    }
    const useAuth = isPipe || this.forceTokenAuth
    this.authToken = useAuth ? randomBytes(32).toString('hex') : null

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
        if (this.authToken !== null) {
          atomicWriteJsonSync(
            this.endpointFile,
            { endpoint: this.socketPath, token: this.authToken },
            0o600,
          )
          restrictFileToCurrentUser(this.endpointFile)
          this.wroteEndpointFile = true
        }
        this.server = server
        resolveListen()
      })
    })
  }

  async close(): Promise<void> {
    for (const sock of this.sockets) {
      try {
        sock.destroy()
      } catch {
        // ignore
      }
    }
    this.sockets.clear()
    const server = this.server
    this.server = null
    if (server !== null) {
      await new Promise<void>(resolveClose => {
        server.close(() => resolveClose())
      })
    }
    if (this.wroteEndpointFile && existsSync(this.endpointFile)) {
      try {
        unlinkSync(this.endpointFile)
      } catch {
        // ignore
      }
    }
    this.wroteEndpointFile = false
    this.authToken = null
    if (!isNamedPipeEndpoint(this.socketPath) && existsSync(this.socketPath)) {
      try {
        unlinkSync(this.socketPath)
      } catch {
        // ignore
      }
    }
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket)
    const untrack = (): void => {
      this.sockets.delete(socket)
    }
    socket.on('close', untrack)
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
      this.sockets.delete(socket)
      this.logger.debug(`control socket error: ${String(error)}`)
    })
  }

  private async processLine(socket: Socket, line: string): Promise<void> {
    let req: ControlRequest
    try {
      req = JSON.parse(line) as ControlRequest
    } catch {
      this.reply(socket, { id: '', ok: false, error: 'invalid JSON' })
      if (this.authToken !== null) socket.end()
      return
    }
    const id = typeof req.id === 'string' ? req.id : ''
    if (this.authToken !== null && !verifyControlToken(req.auth, this.authToken)) {
      this.reply(socket, { id, ok: false, error: 'UNAUTHORIZED' })
      socket.end()
      return
    }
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

/** CLI 侧向常驻节点发送一条控制指令（Windows 管道模式下自动读取 control.endpoint.json 并附带 auth token）。 */
export function sendControlCommand<T = unknown>(
  root: string,
  action: ControlAction,
  params: Record<string, unknown> = {},
  timeoutMs = 5_000,
): Promise<T> {
  const defaultPath = controlSocketPath(root)
  const descriptor = readControlEndpointFile(root)
  let socketPath = defaultPath
  let authToken: string | undefined
  if (isNamedPipeEndpoint(defaultPath)) {
    if (descriptor === null) {
      return Promise.reject(
        new Error(`control endpoint file not found: ${controlEndpointFilePath(root)}`),
      )
    }
    socketPath = descriptor.endpoint
    authToken = descriptor.token
  } else if (descriptor !== null && descriptor.endpoint === defaultPath) {
    authToken = descriptor.token
  }

  return new Promise<T>((resolvePromise, reject) => {
    const socket = connect(socketPath)
    let settled = false
    let buffer = ''
    const finish = (error: Error | null, value?: T): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      if (error !== null) reject(error)
      else resolvePromise(value as T)
    }
    const timer = setTimeout(() => {
      finish(new Error(`control command ${action} timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    socket.setEncoding('utf8')
    socket.once('connect', () => {
      const req: ControlRequest = {
        id: '1',
        action,
        params,
        ...(authToken !== undefined ? { auth: authToken } : {}),
      }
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
