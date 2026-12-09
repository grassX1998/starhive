import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { dirname } from 'node:path'

import { silentLogger, type Logger } from '../log.js'

export const DEFAULT_SUDOD_SOCKET_PATH = '/run/starhive-sudod/sudod.sock'
export const MAX_SUDO_OUTPUT_BYTES = 2 * 1024 * 1024
const KILL_GRACE_MS = 5_000
const PING_TIMEOUT_MS = 2_000

export function resolveSudodSocketPath(override?: string): string {
  const fromArg = override?.trim()
  if (fromArg !== undefined && fromArg.length > 0) return fromArg
  const fromEnv = process.env['STARHIVE_SUDOD_SOCKET']?.trim()
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return DEFAULT_SUDOD_SOCKET_PATH
}

export interface SudodExecParams {
  argv?: string[]
  shell?: string
  cwd?: string
  timeoutMs: number
}

export interface SudodExecResult {
  exitCode: number | null
  signal: string | null
  stdout: string
  stderr: string
  truncated: boolean
  durationMs: number
}

interface SudodRequest {
  id: string
  op: 'ping' | 'exec'
  params?: SudodExecParams
}

interface SudodResponse {
  id: string
  ok: boolean
  body?: unknown
  error?: string
}

export interface SudodServerOptions {
  socketPath?: string
  allowedUid?: number
  allowedGid?: number
  logger?: Logger
}

export interface SudodServerHandle {
  readonly socketPath: string
  close(): Promise<void>
}

function buildCleanRootEnv(): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/root',
    LANG: process.env['LANG'] ?? 'C.UTF-8',
    LC_ALL: process.env['LC_ALL'] ?? process.env['LANG'] ?? 'C.UTF-8',
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (pid === undefined || pid <= 0) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch {
      // 进程已退出。
    }
  }
}

/** 在当前进程直接执行命令（供 sudod 或单测复用，独立进程组 + 输出上限 + 超时强杀）。 */
export function runPrivilegedChild(
  params: SudodExecParams,
  abortSignal?: AbortSignal,
): Promise<SudodExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    let file: string
    let args: string[]
    if (params.argv !== undefined && params.argv.length > 0) {
      file = params.argv[0]!
      args = params.argv.slice(1)
    } else if (params.shell !== undefined && params.shell.length > 0) {
      file = '/bin/sh'
      args = ['-c', params.shell]
    } else {
      rejectPromise(new Error('invalid exec params: argv or shell required'))
      return
    }

    const child = spawn(file, args, {
      cwd: params.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      env: buildCleanRootEnv(),
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const triggerKill = (): void => {
      killProcessGroup(child.pid, 'SIGTERM')
      killTimer = setTimeout(() => {
        killProcessGroup(child.pid, 'SIGKILL')
      }, KILL_GRACE_MS)
      killTimer.unref()
    }

    const timeoutHandle = setTimeout(() => {
      triggerKill()
    }, Math.max(1_000, params.timeoutMs))
    timeoutHandle.unref()

    const onAbort = (): void => triggerKill()
    abortSignal?.addEventListener('abort', onAbort, { once: true })

    const cleanup = (): void => {
      clearTimeout(timeoutHandle)
      if (killTimer !== null) clearTimeout(killTimer)
      abortSignal?.removeEventListener('abort', onAbort)
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (outBytes >= MAX_SUDO_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_SUDO_OUTPUT_BYTES - outBytes
      if (chunk.byteLength > remaining) {
        outChunks.push(chunk.subarray(0, remaining))
        outBytes = MAX_SUDO_OUTPUT_BYTES
        truncated = true
      } else {
        outChunks.push(chunk)
        outBytes += chunk.byteLength
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      if (errBytes >= MAX_SUDO_OUTPUT_BYTES) {
        truncated = true
        return
      }
      const remaining = MAX_SUDO_OUTPUT_BYTES - errBytes
      if (chunk.byteLength > remaining) {
        errChunks.push(chunk.subarray(0, remaining))
        errBytes = MAX_SUDO_OUTPUT_BYTES
        truncated = true
      } else {
        errChunks.push(chunk)
        errBytes += chunk.byteLength
      }
    })

    child.once('error', error => {
      if (settled) return
      settled = true
      cleanup()
      rejectPromise(error)
    })

    child.once('close', (code, sig) => {
      if (settled) return
      settled = true
      cleanup()
      resolvePromise({
        exitCode: code,
        signal: sig,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        truncated,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    })
  })
}

/**
 * 启动独立系统级特权 Helper Daemon（`starhive-sudod`）。
 * 监听受权 Unix Domain Socket（`0600` + 属主为授权 Broker 用户），绕开 Linux `NoNewPrivileges=true`。
 */
export async function startSudodServer(options: SudodServerOptions = {}): Promise<SudodServerHandle> {
  const socketPath = resolveSudodSocketPath(options.socketPath)
  const logger = options.logger ?? silentLogger
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o755 })
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath)
    } catch {
      // ignore stale socket
    }
  }

  const sockets = new Set<Socket>()
  const server: Server = createServer(socket => {
    sockets.add(socket)
    const abort = new AbortController()
    let buf = ''

    socket.setEncoding('utf8')
    socket.on('close', () => {
      sockets.delete(socket)
      abort.abort()
    })
    socket.on('error', () => {
      abort.abort()
    })
    socket.on('data', (chunk: string) => {
      buf += chunk
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        nl = buf.indexOf('\n')
        if (line.length === 0) continue
        void handleSudodLine(line, socket, abort.signal, logger)
      }
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(socketPath, () => {
      server.off('error', rejectListen)
      if (
        options.allowedUid !== undefined &&
        options.allowedGid !== undefined &&
        typeof process.getuid === 'function' &&
        process.getuid() === 0
      ) {
        try {
          chownSync(socketPath, options.allowedUid, options.allowedGid)
        } catch (err) {
          logger.warn(`sudod chown failed: ${(err as Error).message}`)
        }
      }
      try {
        chmodSync(socketPath, 0o600)
      } catch (err) {
        logger.warn(`sudod chmod failed: ${(err as Error).message}`)
      }
      resolveListen()
    })
  })

  return {
    socketPath,
    async close(): Promise<void> {
      for (const sock of sockets) {
        try {
          sock.destroy()
        } catch {
          // ignore
        }
      }
      sockets.clear()
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
      try {
        if (existsSync(socketPath)) unlinkSync(socketPath)
      } catch {
        // ignore
      }
    },
  }
}

async function handleSudodLine(
  line: string,
  socket: Socket,
  abortSignal: AbortSignal,
  logger: Logger,
): Promise<void> {
  let req: SudodRequest
  try {
    req = JSON.parse(line) as SudodRequest
  } catch {
    sendSudodResponse(socket, { id: '', ok: false, error: 'invalid JSON request' })
    return
  }
  const id = typeof req.id === 'string' ? req.id : ''
  try {
    if (req.op === 'ping') {
      sendSudodResponse(socket, {
        id,
        ok: true,
        body: { ok: true, uid: typeof process.getuid === 'function' ? process.getuid() : -1 },
      })
      return
    }
    if (req.op === 'exec' && req.params !== undefined) {
      const result = await runPrivilegedChild(req.params, abortSignal)
      sendSudodResponse(socket, { id, ok: true, body: result })
      return
    }
    sendSudodResponse(socket, { id, ok: false, error: `unsupported sudod op: ${String(req.op)}` })
  } catch (error) {
    logger.warn(`sudod request failed: ${(error as Error).message}`)
    sendSudodResponse(socket, { id, ok: false, error: (error as Error).message })
  }
}

function sendSudodResponse(socket: Socket, res: SudodResponse): void {
  if (socket.destroyed) return
  try {
    socket.write(`${JSON.stringify(res)}\n`)
  } catch {
    // ignore write after close
  }
}

function callSudod(
  socketPath: string,
  req: SudodRequest,
  timeoutMs: number,
): Promise<SudodResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = connect(socketPath)
    let buf = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      socket.destroy()
      rejectPromise(new Error(`sudod request timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref()

    const done = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.end()
      fn()
    }

    socket.setEncoding('utf8')
    socket.once('error', error => {
      done(() => rejectPromise(error))
    })
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(req)}\n`)
    })
    socket.on('data', (chunk: string) => {
      buf += chunk
      const nl = buf.indexOf('\n')
      if (nl === -1) return
      const line = buf.slice(0, nl).trim()
      try {
        const res = JSON.parse(line) as SudodResponse
        done(() => resolvePromise(res))
      } catch (error) {
        done(() => rejectPromise(error))
      }
    })
    socket.once('close', () => {
      if (!settled) {
        done(() => rejectPromise(new Error('sudod socket closed before response')))
      }
    })
  })
}

export async function pingSudod(socketPath: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false
  try {
    const res = await callSudod(socketPath, { id: randomUUID(), op: 'ping' }, PING_TIMEOUT_MS)
    return res.ok
  } catch {
    return false
  }
}

export async function execViaSudod(
  socketPath: string,
  params: SudodExecParams,
): Promise<SudodExecResult> {
  const res = await callSudod(
    socketPath,
    { id: randomUUID(), op: 'exec', params },
    params.timeoutMs + KILL_GRACE_MS + 3_000,
  )
  if (!res.ok) {
    throw new Error(res.error ?? 'sudod exec failed')
  }
  return res.body as SudodExecResult
}
