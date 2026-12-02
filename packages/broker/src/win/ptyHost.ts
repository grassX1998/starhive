import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, statSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import type { SessionInfo, SessionKind } from '@starhive/protocol'

import { resolveWindowsDefaultShell } from '../sessionBackend.js'

export const PTY_HOST_RING_BYTES = 256 * 1024
export const PTY_HOST_MAX_SESSIONS = 128
const MAX_LINE_BUFFER_CHARS = 1024 * 1024

export type PtyHostErrorCode = 'NOT_FOUND' | 'CONFLICT' | 'BAD_REQUEST' | 'INTERNAL'

class PtyHostError extends Error {
  constructor(
    readonly code: PtyHostErrorCode,
    message: string,
  ) {
    super(message)
  }
}

export interface PtyProcessLike {
  readonly pid: number
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(): void
  onData(listener: (data: string) => void): { dispose(): void }
  onExit(listener: (ev: { exitCode: number }) => void): { dispose(): void }
}

export type PtySpawner = (input: {
  file: string
  args: readonly string[]
  cwd: string
  cols: number
  rows: number
  env: Record<string, string>
}) => PtyProcessLike

export interface PtyHostRequest {
  id: string
  action: 'ping' | 'list' | 'create' | 'kill' | 'has' | 'attach' | 'detach' | 'write' | 'resize'
  params?: Record<string, unknown>
}

export interface PtyHostResponse {
  id?: string
  type?: 'res' | 'data' | 'exit'
  ok?: boolean
  body?: unknown
  error?: string
  errorCode?: PtyHostErrorCode
  name?: string
  dataB64?: string
  exitCode?: number
}

interface HostedSession {
  info: SessionInfo
  pty: PtyProcessLike
  ring: Buffer
  subscribers: Set<Socket>
  internal: boolean
}

/** 计算 `starhive-pty-host` 通信管道端点（Windows Named Pipe / POSIX 测试 Unix Socket）。 */
export function resolvePtyHostEndpoint(
  root: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const normalized = resolve(root)
  if (platform === 'win32') {
    const hash = createHash('sha256').update(normalized.toLowerCase()).digest('hex').slice(0, 12)
    return `\\\\.\\pipe\\starhive-pty-host-${hash}`
  }
  return join(normalized, 'state', 'pty-host.sock')
}

function trimLeadingUtf8Continuation(buf: Buffer): Buffer {
  let start = 0
  while (start < buf.byteLength && start < 3 && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start += 1
  }
  return start === 0 ? buf : Buffer.from(buf.subarray(start))
}

function appendRing(existing: Buffer, chunk: Buffer, limit: number): Buffer {
  if (chunk.byteLength >= limit) {
    return trimLeadingUtf8Continuation(Buffer.from(chunk.subarray(chunk.byteLength - limit)))
  }
  const combined = Buffer.concat([existing, chunk])
  if (combined.byteLength <= limit) return combined
  return trimLeadingUtf8Continuation(Buffer.from(combined.subarray(combined.byteLength - limit)))
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.floor(n)))
}

function sanitizeEnv(base: NodeJS.ProcessEnv, extra: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const keyByLower = new Map<string, string>()
  for (const [k, v] of Object.entries(base)) {
    if (typeof v === 'string') {
      out[k] = v
      keyByLower.set(k.toLowerCase(), k)
    }
  }
  if (extra !== undefined && extra !== null && typeof extra === 'object' && !Array.isArray(extra)) {
    for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      const existingKey = keyByLower.get(k.toLowerCase())
      if (existingKey !== undefined && existingKey !== k) {
        delete out[existingKey]
      }
      out[k] = v
      keyByLower.set(k.toLowerCase(), k)
    }
  }
  return out
}

function sendLine(socket: Socket, payload: PtyHostResponse): void {
  if (socket.destroyed || !socket.writable) return
  try {
    socket.write(`${JSON.stringify(payload)}\n`)
  } catch {
    // ignore broken pipe
  }
}

/**
 * Windows 原生 ConPTY 独立保活宿主（`starhive-pty-host`）：
 * - 托管所有 ConPTY 终端进程与 256 KiB UTF-8 安全输出回放环缓冲；
 * - Broker 重启或热更新时独立保活不中断任何运行中的终端与 Agent 会话；
 * - 通过 Windows Named Pipe（`exclusive: true`，测试环境可用 Unix Socket）与 Broker 通信。
 */
export class WindowsPtyHostServer {
  private readonly endpoint: string
  private readonly spawnPty: PtySpawner
  private readonly ringLimit: number
  private readonly maxSessions: number
  private readonly platform: NodeJS.Platform
  private readonly sessions = new Map<string, HostedSession>()
  private readonly sockets = new Set<Socket>()
  private server: Server | null = null

  constructor(options: {
    endpoint: string
    spawnPty: PtySpawner
    ringLimitBytes?: number
    maxSessions?: number
    platform?: NodeJS.Platform
  }) {
    this.endpoint = options.endpoint
    this.spawnPty = options.spawnPty
    this.ringLimit = Math.max(1024, options.ringLimitBytes ?? PTY_HOST_RING_BYTES)
    this.maxSessions = Math.max(1, options.maxSessions ?? PTY_HOST_MAX_SESSIONS)
    this.platform = options.platform ?? process.platform
  }

  get address(): string {
    return this.endpoint
  }

  async listen(): Promise<void> {
    const isNamedPipe = this.endpoint.startsWith('\\\\.\\pipe\\')
    if (!isNamedPipe) {
      mkdirSync(dirname(this.endpoint), { recursive: true, mode: 0o700 })
      if (existsSync(this.endpoint)) {
        try {
          unlinkSync(this.endpoint)
        } catch {
          // ignore stale socket
        }
      }
    }
    await new Promise<void>((resolveListen, rejectListen) => {
      const server = createServer(socket => this.handleSocket(socket))
      server.once('error', rejectListen)
      const target = isNamedPipe ? { path: this.endpoint, exclusive: true } : this.endpoint
      server.listen(target, () => {
        server.off('error', rejectListen)
        this.server = server
        resolveListen()
      })
    })
  }

  async close(killSessions = false): Promise<void> {
    if (killSessions) {
      for (const s of this.sessions.values()) {
        try {
          s.pty.kill()
        } catch {
          // ignore
        }
      }
      this.sessions.clear()
    }
    // 主动销毁所有已连接客户端 socket，避免存在活跃 attach 时 srv.close() 永久挂死。
    for (const sock of this.sockets) {
      try {
        sock.destroy()
      } catch {
        // ignore
      }
    }
    this.sockets.clear()

    const srv = this.server
    this.server = null
    if (srv !== null) {
      await new Promise<void>(r => srv.close(() => r()))
    }
    if (!this.endpoint.startsWith('\\\\.\\pipe\\') && existsSync(this.endpoint)) {
      try {
        unlinkSync(this.endpoint)
      } catch {
        // ignore
      }
    }
  }

  private handleSocket(socket: Socket): void {
    this.sockets.add(socket)
    const decoder = new StringDecoder('utf8')
    let buf = ''
    socket.on('data', (chunk: Buffer) => {
      buf += decoder.write(chunk)
      if (buf.length > MAX_LINE_BUFFER_CHARS) {
        socket.destroy()
        return
      }
      let idx = buf.indexOf('\n')
      while (idx !== -1) {
        const line = buf.slice(0, idx).trim()
        buf = buf.slice(idx + 1)
        if (line.length > 0) this.dispatch(socket, line)
        idx = buf.indexOf('\n')
      }
    })
    const detachAll = (): void => {
      this.sockets.delete(socket)
      for (const s of this.sessions.values()) {
        if (s.subscribers.delete(socket)) {
          s.info.attachedClients = s.subscribers.size
        }
      }
    }
    socket.on('close', detachAll)
    socket.on('error', detachAll)
  }

  private dispatch(socket: Socket, line: string): void {
    let req: PtyHostRequest
    try {
      req = JSON.parse(line) as PtyHostRequest
    } catch {
      sendLine(socket, {
        type: 'res',
        id: '',
        ok: false,
        errorCode: 'BAD_REQUEST',
        error: 'invalid JSON',
      })
      return
    }
    const id = typeof req.id === 'string' ? req.id : ''
    const p = req.params ?? {}
    try {
      const body = this.handleAction(socket, req.action, p)
      sendLine(socket, { type: 'res', id, ok: true, body })
    } catch (error) {
      const errorCode: PtyHostErrorCode =
        error instanceof PtyHostError ? error.code : 'INTERNAL'
      sendLine(socket, {
        type: 'res',
        id,
        ok: false,
        errorCode,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private handleAction(
    socket: Socket,
    action: PtyHostRequest['action'],
    params: Record<string, unknown>,
  ): unknown {
    switch (action) {
      case 'ping':
        return { ok: true, sessions: this.sessions.size }
      case 'list':
        return {
          sessions: [...this.sessions.values()]
            .filter(s => !s.internal)
            .map(s => ({ ...s.info, attachedClients: s.subscribers.size })),
        }
      case 'has': {
        const name = String(params['name'] ?? '')
        return { exists: this.sessions.has(name) }
      }
      case 'create': {
        const name = String(params['name'] ?? '').trim()
        if (!name) throw new PtyHostError('BAD_REQUEST', 'session name required')
        if (this.sessions.has(name)) {
          throw new PtyHostError('CONFLICT', `session already exists: ${name}`)
        }
        if (this.sessions.size >= this.maxSessions) {
          throw new PtyHostError('BAD_REQUEST', `session limit exceeded (${this.maxSessions})`)
        }
        const cwd = String(params['cwd'] ?? process.cwd())
        try {
          if (!statSync(cwd).isDirectory()) {
            throw new PtyHostError('BAD_REQUEST', `cwd is not a directory: ${cwd}`)
          }
        } catch (err) {
          if (err instanceof PtyHostError) throw err
          throw new PtyHostError('BAD_REQUEST', `cwd does not exist: ${cwd}`)
        }
        const kind = (params['kind'] as SessionKind | undefined) ?? 'shell'
        const internal = params['internal'] === true
        const cols = clampInt(params['cols'], 10, 500, 120)
        const rows = clampInt(params['rows'], 4, 200, 32)
        const command = typeof params['command'] === 'string' ? params['command'] : undefined
        const explicitArgs = params['args']
        if (
          explicitArgs !== undefined &&
          (!Array.isArray(explicitArgs) || !explicitArgs.every(a => typeof a === 'string'))
        ) {
          throw new PtyHostError('BAD_REQUEST', 'args must be a string array')
        }

        let file: string
        let args: string[]
        if (typeof params['file'] === 'string' && params['file'].length > 0) {
          file = params['file']
          args = explicitArgs ? [...explicitArgs] : []
        } else if (this.platform === 'win32') {
          const shell = resolveWindowsDefaultShell(process.env)
          file = shell.exe
          args = explicitArgs
            ? [...explicitArgs]
            : command !== undefined
              ? [...shell.execArgs(command)]
              : [...shell.interactiveArgs]
        } else {
          file = 'sh'
          args = explicitArgs ? [...explicitArgs] : command !== undefined ? ['-c', command] : []
        }

        const pty = this.spawnPty({
          file,
          args,
          cwd,
          cols,
          rows,
          env: sanitizeEnv(process.env, params['env']),
        })

        const info: SessionInfo = {
          name,
          kind,
          cwd,
          createdAt: new Date().toISOString(),
          pid: pty.pid,
          attachedClients: 0,
        }
        const entry: HostedSession = {
          info,
          pty,
          ring: Buffer.alloc(0),
          subscribers: new Set(),
          internal,
        }
        this.sessions.set(name, entry)

        pty.onData(data => {
          const buf = Buffer.from(data, 'utf8')
          entry.ring = appendRing(entry.ring, buf, this.ringLimit)
          const b64 = buf.toString('base64')
          for (const sub of entry.subscribers) {
            sendLine(sub, { type: 'data', name, dataB64: b64 })
          }
        })
        pty.onExit(({ exitCode }) => {
          this.sessions.delete(name)
          for (const sub of entry.subscribers) {
            sendLine(sub, { type: 'exit', name, exitCode })
          }
          entry.subscribers.clear()
        })
        return { session: info }
      }
      case 'kill': {
        const name = String(params['name'] ?? '')
        const entry = this.sessions.get(name)
        if (!entry) throw new PtyHostError('NOT_FOUND', `session not found: ${name}`)
        this.sessions.delete(name)
        try {
          entry.pty.kill()
        } catch {
          // ignore
        }
        return { ok: true }
      }
      case 'attach': {
        const name = String(params['name'] ?? '')
        const entry = this.sessions.get(name)
        if (!entry) throw new PtyHostError('NOT_FOUND', `session not found: ${name}`)
        entry.subscribers.add(socket)
        entry.info.attachedClients = entry.subscribers.size
        return { replayB64: entry.ring.toString('base64') }
      }
      case 'detach': {
        const name = String(params['name'] ?? '')
        const entry = this.sessions.get(name)
        if (entry) {
          entry.subscribers.delete(socket)
          entry.info.attachedClients = entry.subscribers.size
        }
        return { ok: true }
      }
      case 'write': {
        const name = String(params['name'] ?? '')
        const entry = this.sessions.get(name)
        if (!entry) throw new PtyHostError('NOT_FOUND', `session not found: ${name}`)
        const data = Buffer.from(String(params['dataB64'] ?? ''), 'base64').toString('utf8')
        entry.pty.write(data)
        return { ok: true }
      }
      case 'resize': {
        const name = String(params['name'] ?? '')
        const entry = this.sessions.get(name)
        if (!entry) throw new PtyHostError('NOT_FOUND', `session not found: ${name}`)
        const cols = clampInt(params['cols'], 10, 500, 80)
        const rows = clampInt(params['rows'], 4, 200, 24)
        entry.pty.resize(cols, rows)
        return { ok: true }
      }
      default:
        throw new PtyHostError('BAD_REQUEST', `unknown action: ${String(action)}`)
    }
  }
}
