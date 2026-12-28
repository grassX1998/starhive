import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, chownSync, existsSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { homedir } from 'node:os'
import { dirname, resolve } from 'node:path'

import type { SudoAuditEntry, SudoExecRequest } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  appendSudoAuditToFile,
  DEFAULT_SUDO_MAX_TIMEOUT_MS,
  DEFAULT_SUDO_TIMEOUT_MS,
  DEFAULT_SUDOD_AUDIT_PATH,
  DEFAULT_SUDOD_POLICY_PATH,
  evaluateSudoPolicy,
  formatSudoCommand,
  loadSudoPolicyFromFile,
  readSudoAuditFromFile,
  redactSudoText,
  summarizeSudoPolicy,
} from './policyAndAudit.js'
import {
  MAX_SUDO_OUTPUT_BYTES,
  MAX_SUDOD_LINE_BYTES,
  resolveSudodSocketPath,
  SUDOD_AUTH_TOKEN_ENV,
  SUDOD_KILL_GRACE_MS,
  verifySudodAuthToken,
  type SudodExecParams,
  type SudodExecResult,
  type SudodRequest,
  type SudodResponse,
  type SudodStatusBody,
} from './sudodClient.js'

export * from './sudodClient.js'

const PEERCRED_TIMEOUT_MS = 2_000

const LINUX_PEERCRED_SCRIPT =
  'import socket,struct;s=socket.fromfd(3,socket.AF_UNIX,socket.SOCK_STREAM);_,u,_=struct.unpack("iII",s.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,struct.calcsize("iII")));print(u)'
const DARWIN_PEERCRED_SCRIPT =
  'import socket,struct;s=socket.fromfd(3,socket.AF_UNIX,socket.SOCK_STREAM);v,u=struct.unpack("=II",s.getsockopt(0,0x001,76)[:8]);print(u if v==0 else "")'

/**
 * 在 Linux（SO_PEERCRED）与 macOS（LOCAL_PEERCRED）上读取 UDS 对端进程 UID。
 * 无法获取时返回 null，由调用方按 fail-closed 策略拒绝连接。
 */
export function resolveSocketPeerUidPosix(socket: Socket): number | null {
  if (process.platform !== 'linux' && process.platform !== 'darwin') return null
  const handle = (socket as unknown as { _handle?: { fd?: number } })._handle
  const fd = handle?.fd
  if (typeof fd !== 'number' || !Number.isInteger(fd) || fd < 0) return null
  const script = process.platform === 'linux' ? LINUX_PEERCRED_SCRIPT : DARWIN_PEERCRED_SCRIPT
  const res = spawnSync('python3', ['-c', script], {
    stdio: ['ignore', 'pipe', 'ignore', fd],
    encoding: 'utf8',
    timeout: PEERCRED_TIMEOUT_MS,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
  })
  if (res.status !== 0) return null
  const trimmed = (res.stdout ?? '').trim()
  if (!/^\d+$/.test(trimmed)) return null
  const uid = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(uid) && uid >= 0 ? uid : null
}

export interface SudodServerOptions {
  socketPath?: string
  allowedUid?: number
  allowedGid?: number
  /** Broker 主进程共享认证密钥（未提供时读取 authTokenPath / 环境变量，否则生成随机密钥并 fail-closed）。 */
  authToken?: string
  /** root-only 认证密钥文件路径（如 `/etc/starhive-sudod/auth.token`）。 */
  authTokenPath?: string
  /** root-only 策略文件路径（默认 `/etc/starhive-sudod/sudo-policy.json`）。 */
  policyPath?: string
  /** root-only 审计日志文件路径（默认 `/var/log/starhive-sudod/sudo-audit.jsonl`）。 */
  auditPath?: string
  /** Broker 根目录（用于在 root 侧保护 `<brokerRoot>/state`）。 */
  brokerRoot?: string
  /** Broker 所属用户 HOME 目录（用于在 root 侧保护 `starhive-net` / `starhive-hub`）。 */
  brokerHome?: string
  /** 可选：单行请求缓冲上限（字节，默认 1 MiB）。 */
  maxLineBytes?: number
  /** 可选：连接受理处对端 UID 探测函数（Linux/macOS 默认启用 SO_PEERCRED/LOCAL_PEERCRED 校验）。 */
  resolvePeerUid?: (socket: Socket) => number | null
  logger?: Logger
}

export interface SudodServerHandle {
  readonly socketPath: string
  readonly authToken: string
  readonly policyPath: string
  readonly auditPath: string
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
      }, SUDOD_KILL_GRACE_MS)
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

function verifySocketPeerUid(
  socket: Socket,
  allowedUid: number | undefined,
  resolvePeerUid: ((socket: Socket) => number | null) | undefined,
  logger: Logger,
): boolean {
  if (allowedUid === undefined) return true
  if (resolvePeerUid === undefined) {
    logger.warn(
      `sudod audit: rejected connection because peer UID resolver is unavailable (allowed=${allowedUid})`,
    )
    return false
  }
  let peerUid: number | null = null
  try {
    peerUid = resolvePeerUid(socket)
  } catch (err) {
    logger.warn(`sudod audit: peer UID check failed: ${(err as Error).message}`)
    return false
  }
  if (peerUid === null) {
    logger.warn(
      `sudod audit: rejected connection with unresolved peer UID (fail-closed, allowed=${allowedUid})`,
    )
    return false
  }
  if (peerUid !== allowedUid && peerUid !== 0) {
    logger.warn(
      `sudod audit: rejected connection from unauthorized uid=${peerUid} (allowed=${allowedUid})`,
    )
    return false
  }
  return true
}

interface SudodRuntimeContext {
  authToken: string
  policyPath: string
  auditPath: string
  brokerRoot: string
  brokerHome: string
  extraSensitiveDirs: string[]
  logger: Logger
}

function resolveServerAuthToken(options: SudodServerOptions): string {
  const explicit = options.authToken?.trim()
  if (explicit !== undefined && explicit.length > 0) return explicit
  const tokenPath = options.authTokenPath?.trim()
  if (tokenPath !== undefined && tokenPath.length > 0) {
    if (!existsSync(tokenPath)) {
      throw new Error(`sudod auth token file not found: ${tokenPath}`)
    }
    const content = readFileSync(tokenPath, 'utf8').trim()
    if (content.length === 0) {
      throw new Error(`sudod auth token file is empty: ${tokenPath}`)
    }
    return content
  }
  const fromEnv = process.env[SUDOD_AUTH_TOKEN_ENV]?.trim()
  delete process.env[SUDOD_AUTH_TOKEN_ENV]
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  return randomBytes(32).toString('hex')
}

/**
 * 启动独立系统级特权 Helper Daemon（`starhive-sudod`）。
 * 监听受权 Unix Domain Socket（目录 `0700` + listen 前受限 umask `0177` + `0600` + 属主为授权 Broker 用户），
 * 强制校验 Broker 认证凭据、在 root 侧执行策略评估并写入不可跳过审计日志。
 */
export async function startSudodServer(options: SudodServerOptions = {}): Promise<SudodServerHandle> {
  const socketPath = resolveSudodSocketPath(options.socketPath)
  const logger = options.logger ?? silentLogger
  const authToken = resolveServerAuthToken(options)
  const policyPath = resolve(options.policyPath ?? DEFAULT_SUDOD_POLICY_PATH)
  const auditPath = resolve(options.auditPath ?? DEFAULT_SUDOD_AUDIT_PATH)
  const brokerRoot = options.brokerRoot?.trim() ? resolve(options.brokerRoot) : ''
  const brokerHome = options.brokerHome?.trim() ? resolve(options.brokerHome) : homedir()
  const extraSensitiveDirs = [
    policyPath,
    auditPath,
    ...(options.authTokenPath?.trim() ? [resolve(options.authTokenPath)] : []),
  ]
  const runtimeCtx: SudodRuntimeContext = {
    authToken,
    policyPath,
    auditPath,
    brokerRoot,
    brokerHome,
    extraSensitiveDirs,
    logger,
  }
  const sockDir = dirname(socketPath)
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

  mkdirSync(sockDir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(sockDir, 0o700)
  } catch (err) {
    logger.warn(`sudod dir chmod failed: ${(err as Error).message}`)
  }
  if (isRoot && options.allowedUid !== undefined && options.allowedGid !== undefined) {
    try {
      chownSync(sockDir, options.allowedUid, options.allowedGid)
    } catch (err) {
      logger.warn(`sudod dir chown failed: ${(err as Error).message}`)
    }
  }
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath)
    } catch {
      // ignore stale socket
    }
  }

  const maxLineBytes = Math.max(1, options.maxLineBytes ?? MAX_SUDOD_LINE_BYTES)
  const peerUidResolver =
    options.resolvePeerUid ??
    (process.platform === 'linux' || process.platform === 'darwin'
      ? resolveSocketPeerUidPosix
      : undefined)

  const sockets = new Set<Socket>()
  const server: Server = createServer(socket => {
    if (!verifySocketPeerUid(socket, options.allowedUid, peerUidResolver, logger)) {
      socket.destroy()
      return
    }
    sockets.add(socket)
    const abort = new AbortController()
    let buf = ''
    let bufBytes = 0

    socket.setEncoding('utf8')
    socket.on('close', () => {
      sockets.delete(socket)
      abort.abort()
    })
    socket.on('error', () => {
      abort.abort()
    })
    socket.on('data', (chunk: string) => {
      if (socket.destroyed) return
      const chunkBytes = Buffer.byteLength(chunk, 'utf8')
      if (bufBytes + chunkBytes > maxLineBytes) {
        logger.warn(
          `sudod audit: closing UDS connection due to line buffer overflow (${bufBytes + chunkBytes} > ${maxLineBytes} bytes)`,
        )
        buf = ''
        bufBytes = 0
        abort.abort()
        socket.destroy()
        return
      }
      buf += chunk
      bufBytes += chunkBytes
      let nl = buf.indexOf('\n')
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim()
        buf = buf.slice(nl + 1)
        bufBytes = Buffer.byteLength(buf, 'utf8')
        nl = buf.indexOf('\n')
        if (line.length === 0) continue
        void handleSudodLine(line, socket, abort.signal, runtimeCtx)
      }
    })
  })

  await new Promise<void>((resolveListen, rejectListen) => {
    // listen 前临时收紧 umask 为 0o177，保证 socket 文件一经创建即为 0o600，消除 listen→chmod TOCTOU。
    const prevUmask = typeof process.umask === 'function' ? process.umask(0o177) : undefined
    const restoreUmask = (): void => {
      if (prevUmask !== undefined && typeof process.umask === 'function') {
        process.umask(prevUmask)
      }
    }
    const onError = (err: Error): void => {
      restoreUmask()
      rejectListen(err)
    }
    server.once('error', onError)
    server.listen(socketPath, () => {
      server.off('error', onError)
      restoreUmask()
      if (isRoot && options.allowedUid !== undefined && options.allowedGid !== undefined) {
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
    authToken,
    policyPath,
    auditPath,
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

function safeAppendSudodAudit(ctx: SudodRuntimeContext, entry: SudoAuditEntry): void {
  try {
    appendSudoAuditToFile(ctx.auditPath, entry)
  } catch (err) {
    ctx.logger.warn(`sudod audit write failed: ${(err as Error).message}`)
  }
}

async function handleSudodLine(
  line: string,
  socket: Socket,
  abortSignal: AbortSignal,
  ctx: SudodRuntimeContext,
): Promise<void> {
  let req: SudodRequest
  try {
    req = JSON.parse(line) as SudodRequest
  } catch {
    sendSudodResponse(socket, { id: '', ok: false, error: 'invalid JSON request' })
    return
  }
  const id = typeof req.id === 'string' ? req.id : ''
  if (!verifySudodAuthToken(req.authToken, ctx.authToken)) {
    const reason = 'sudod 认证失败：缺少或无效的 Broker 认证凭据'
    ctx.logger.warn(`sudod audit: rejected unauthenticated UDS request (op=${String(req.op)})`)
    const cmd =
      req.op === 'exec' && req.params !== undefined
        ? formatSudoCommand({
            ...(req.params.argv !== undefined ? { argv: req.params.argv } : {}),
            ...(req.params.shell !== undefined ? { shell: req.params.shell } : {}),
          })
        : `sudod:${String(req.op)}`
    safeAppendSudodAudit(ctx, {
      id: randomUUID(),
      ts: new Date().toISOString(),
      source: req.meta?.source === 'remote' ? 'remote' : 'local',
      callerDeviceId: 'unauthenticated-uds',
      callerRole: 'unknown',
      backend: 'sudod',
      command: cmd,
      decision: 'denied',
      error: reason,
    })
    sendSudodResponse(socket, { id, ok: false, code: 'UNAUTHORIZED', error: reason })
    socket.destroy()
    return
  }

  try {
    if (req.op === 'ping') {
      sendSudodResponse(socket, {
        id,
        ok: true,
        body: { ok: true, uid: typeof process.getuid === 'function' ? process.getuid() : -1 },
      })
      return
    }
    if (req.op === 'status') {
      const policy = loadSudoPolicyFromFile(ctx.policyPath)
      const body: SudodStatusBody = {
        enabled: policy.enabled,
        allowRemote: policy.allowRemote,
        policySummary: summarizeSudoPolicy(policy),
      }
      sendSudodResponse(socket, { id, ok: true, body })
      return
    }
    if (req.op === 'audit') {
      const entries = readSudoAuditFromFile(ctx.auditPath, req.limit ?? 20)
      sendSudodResponse(socket, { id, ok: true, body: { entries } })
      return
    }
    if (req.op === 'exec' && req.params !== undefined) {
      const policy = loadSudoPolicyFromFile(ctx.policyPath)
      const execReq: SudoExecRequest = {
        ...(req.params.argv !== undefined ? { argv: req.params.argv } : {}),
        ...(req.params.shell !== undefined ? { shell: req.params.shell } : {}),
        ...(req.params.cwd !== undefined ? { cwd: req.params.cwd } : {}),
        ...(req.meta?.reason !== undefined ? { reason: req.meta.reason } : {}),
      }
      const isRemote = req.meta?.source === 'remote'
      const source: 'local' | 'remote' = isRemote ? 'remote' : 'local'
      const auditId = req.meta?.auditId?.trim() || randomUUID()
      const ts = new Date().toISOString()
      const callerDeviceId = req.meta?.callerDeviceId?.trim() || 'direct-uds'
      const callerRole = req.meta?.callerRole?.trim() || 'unknown'
      const command = formatSudoCommand(execReq)
      const baseAudit = {
        id: auditId,
        ts,
        source,
        callerDeviceId,
        callerRole,
        backend: 'sudod' as const,
        command,
        ...(req.params.cwd !== undefined ? { cwd: req.params.cwd } : {}),
        ...(req.meta?.reason !== undefined ? { reason: req.meta.reason } : {}),
      }
      const evalRes = evaluateSudoPolicy(
        policy,
        execReq,
        isRemote,
        ctx.brokerRoot,
        ctx.brokerHome,
        ctx.extraSensitiveDirs,
      )
      if (!evalRes.allowed) {
        const reason = evalRes.reason ?? '策略拒绝'
        safeAppendSudodAudit(ctx, { ...baseAudit, decision: 'denied', error: reason })
        sendSudodResponse(socket, { id, ok: false, code: 'UNAUTHORIZED', error: reason })
        return
      }

      const defaultTimeout = policy.defaultTimeoutMs ?? DEFAULT_SUDO_TIMEOUT_MS
      const maxTimeout = Math.max(defaultTimeout, policy.maxTimeoutMs ?? DEFAULT_SUDO_MAX_TIMEOUT_MS)
      const timeoutMs = Math.min(maxTimeout, Math.max(1_000, req.params.timeoutMs || defaultTimeout))
      try {
        const raw = await runPrivilegedChild({ ...req.params, timeoutMs }, abortSignal)
        const result: SudodExecResult = {
          ...raw,
          stdout: redactSudoText(raw.stdout),
          stderr: redactSudoText(raw.stderr),
        }
        safeAppendSudodAudit(ctx, {
          ...baseAudit,
          decision: 'allowed',
          exitCode: result.exitCode,
          signal: result.signal,
          durationMs: result.durationMs,
        })
        sendSudodResponse(socket, { id, ok: true, body: result })
      } catch (err) {
        safeAppendSudodAudit(ctx, { ...baseAudit, decision: 'allowed', error: (err as Error).message })
        throw err
      }
      return
    }
    sendSudodResponse(socket, { id, ok: false, error: `unsupported sudod op: ${String(req.op)}` })
  } catch (error) {
    ctx.logger.warn(`sudod request failed: ${(error as Error).message}`)
    sendSudodResponse(socket, { id, ok: false, code: 'INTERNAL', error: (error as Error).message })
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
