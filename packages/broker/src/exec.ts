import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import type { BrokerEvtBody, ExecExitReason, ExecStream } from '@starhive/protocol'

import { silentLogger, type Logger } from './log.js'
import { resolveWindowsDefaultShell } from './sessionBackend.js'

const SENSITIVE_EXEC_ENV_RE =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|API_KEY|PRIVATE_KEY|COOKIE|AUTH_TOKEN|AUTH_HEADER|ACCESS_KEY|SESSION_KEY)(?:$|_)/i
const SENSITIVE_STARHIVE_ENV_RE = /^STARHIVE_.*(?:KEY|TOKEN|SECRET|AUTH|CREDENTIAL|PASS)/i

/**
 * 构造 `exec.start` 子进程环境变量：
 * 从 `baseEnv` 剥离 broker 内部凭据与高危密钥变量，同时保留常规基础环境与调用方显式传入的 `extraEnv`。
 */
export function buildSanitizedExecEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_STARHIVE_ENV_RE.test(key) || SENSITIVE_EXEC_ENV_RE.test(key)) continue
    sanitized[key] = value
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      sanitized[key] = value
    }
  }
  return sanitized
}

/** 按平台解析 exec 命令行：POSIX 走 `bash -lc`，Windows 原生走 `pwsh`/`powershell`/`cmd`。 */
export function resolveExecShellCommand(
  cmd: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { file: string; args: string[]; detached: boolean } {
  if (platform === 'win32') {
    const shell = resolveWindowsDefaultShell(env)
    return {
      file: shell.exe,
      args: [...shell.execArgs(cmd)],
      detached: false,
    }
  }
  return {
    file: 'bash',
    args: ['-lc', cmd],
    detached: true,
  }
}

export interface ExecEventSink {
  output(body: BrokerEvtBody<'exec.output'>): void
  exit(body: BrokerEvtBody<'exec.exit'>): void
}

export interface StartExecInput {
  execId: string
  cmd: string
  cwd?: string
  timeoutMs?: number
  env?: Record<string, string>
}

export interface ExecManagerOptions {
  send: ExecEventSink
  /** 单个 exec 的 stdout+stderr 总输出上限，默认 4MiB。 */
  maxOutputBytes?: number
  /** SIGTERM 之后等待多久发 SIGKILL，默认 2s。 */
  killGraceMs?: number
  /** 请求未带 timeoutMs 时的默认超时；0 表示不限时（默认）。 */
  defaultTimeoutMs?: number
  logger?: Logger
}

export interface ExecManager {
  start(input: StartExecInput): void
  kill(execId: string, reason?: ExecExitReason): boolean
  killAll(reason: ExecExitReason): void
  has(execId: string): boolean
  activeCount(): number
}

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024
const DEFAULT_KILL_GRACE_MS = 2_000

interface ExecRecord {
  execId: string
  child: ChildProcess
  pgid: number | null
  stdout: StringDecoder
  stderr: StringDecoder
  totalBytes: number
  truncationAnnounced: boolean
  killReason: ExecExitReason | null
  spawnError: Error | null
  timeoutTimer: NodeJS.Timeout | null
  killTimer: NodeJS.Timeout | null
  finished: boolean
}

function ignoreMissingProcess(error: unknown): void {
  const code = (error as NodeJS.ErrnoException).code
  if (code !== 'ESRCH') throw error
}

function isProcessAlive(pgid: number | null): pgid is number {
  return pgid !== null && pgid > 0
}

/**
 * exec 管理器：spawn `bash -lc <cmd>`（detached，即独立进程组），
 * stdout/stderr 分块作为 exec.output 事件发出，结束时发 exec.exit。
 */
export function createExecManager(options: ExecManagerOptions): ExecManager {
  const send = options.send
  const logger = options.logger ?? silentLogger
  const maxOutputBytes = Math.max(1, Math.floor(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES))
  const killGraceMs = Math.max(0, Math.floor(options.killGraceMs ?? DEFAULT_KILL_GRACE_MS))
  const defaultTimeoutMs = Math.max(0, Math.floor(options.defaultTimeoutMs ?? 0))
  const active = new Map<string, ExecRecord>()

  function sendOutput(
    record: ExecRecord,
    stream: ExecStream,
    data: string,
    truncated: boolean,
  ): void {
    if (data.length === 0 && !truncated) return
    const body: BrokerEvtBody<'exec.output'> = {
      execId: record.execId,
      stream,
      data,
      ...(truncated ? { truncated: true } : {}),
    }
    send.output(body)
  }

  function announceTruncation(record: ExecRecord, stream: ExecStream): void {
    if (record.truncationAnnounced) return
    record.truncationAnnounced = true
    sendOutput(record, stream, '', true)
  }

  function emitChunk(record: ExecRecord, stream: ExecStream, chunk: Buffer): void {
    if (record.finished) return
    const remaining = maxOutputBytes - record.totalBytes
    if (remaining <= 0) {
      if (chunk.byteLength > 0) announceTruncation(record, stream)
      return
    }

    let payload = chunk
    let truncated = false
    if (payload.byteLength > remaining) {
      payload = payload.subarray(0, remaining)
      truncated = true
    }
    record.totalBytes += payload.byteLength
    const decoder = stream === 'stdout' ? record.stdout : record.stderr
    sendOutput(record, stream, decoder.write(payload), truncated)
    if (truncated) record.truncationAnnounced = true
  }

  function flushDecoders(record: ExecRecord): void {
    for (const stream of ['stdout', 'stderr'] as const) {
      const decoder = stream === 'stdout' ? record.stdout : record.stderr
      const rest = decoder.end()
      if (rest.length === 0) continue
      const remaining = maxOutputBytes - record.totalBytes
      if (remaining <= 0) {
        announceTruncation(record, stream)
        continue
      }
      const bytes = Buffer.from(rest, 'utf8')
      if (bytes.byteLength <= remaining) {
        record.totalBytes += bytes.byteLength
        sendOutput(record, stream, rest, false)
      } else {
        const cut = bytes.subarray(0, remaining).toString('utf8')
        record.totalBytes += Buffer.byteLength(cut, 'utf8')
        sendOutput(record, stream, cut, true)
        record.truncationAnnounced = true
      }
    }
  }

  function clearTimers(record: ExecRecord): void {
    if (record.timeoutTimer !== null) {
      clearTimeout(record.timeoutTimer)
      record.timeoutTimer = null
    }
    if (record.killTimer !== null) {
      clearTimeout(record.killTimer)
      record.killTimer = null
    }
  }

  function finish(record: ExecRecord, code: number | null, signal: string | null): void {
    if (record.finished) return
    record.finished = true
    clearTimers(record)
    flushDecoders(record)
    active.delete(record.execId)

    const reason: ExecExitReason =
      record.killReason ?? (record.spawnError !== null ? 'error' : 'exited')
    send.exit({
      execId: record.execId,
      code: record.spawnError !== null ? null : code,
      signal: record.spawnError !== null ? null : signal,
      reason,
    })
  }

  function signalProcessGroup(record: ExecRecord, signal: NodeJS.Signals): void {
    if (!isProcessAlive(record.pgid)) return
    if (process.platform === 'win32') {
      // Windows 不支持负 PID 进程组信号：SIGTERM 先温柔终止子进程树，SIGKILL 带 /F 强杀。
      const args =
        signal === 'SIGKILL'
          ? ['/PID', String(record.pgid), '/T', '/F']
          : ['/PID', String(record.pgid), '/T']
      execFile('taskkill', args, { windowsHide: true, timeout: 3_000 }, () => undefined)
      return
    }
    try {
      process.kill(-record.pgid, signal)
    } catch (error) {
      ignoreMissingProcess(error)
    }
  }

  function terminate(record: ExecRecord): void {
    if (record.finished) return
    signalProcessGroup(record, 'SIGTERM')
    if (record.killTimer !== null) clearTimeout(record.killTimer)
    record.killTimer = setTimeout(() => {
      record.killTimer = null
      if (!record.finished) signalProcessGroup(record, 'SIGKILL')
    }, killGraceMs)
    record.killTimer.unref?.()
  }

  function start(input: StartExecInput): void {
    if (active.has(input.execId)) {
      throw new Error(`exec already running: ${input.execId}`)
    }

    const mergedEnv = buildSanitizedExecEnv(process.env, input.env)
    const shellCmd = resolveExecShellCommand(input.cmd, process.platform, mergedEnv)
    const child = spawn(shellCmd.file, shellCmd.args, {
      detached: shellCmd.detached,
      cwd: input.cwd,
      env: mergedEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const stdout = child.stdout
    const stderr = child.stderr
    if (stdout === null || stderr === null) {
      child.kill('SIGKILL')
      throw new Error('failed to pipe exec output')
    }

    const record: ExecRecord = {
      execId: input.execId,
      child,
      pgid: child.pid ?? null,
      stdout: new StringDecoder('utf8'),
      stderr: new StringDecoder('utf8'),
      totalBytes: 0,
      truncationAnnounced: false,
      killReason: null,
      spawnError: null,
      timeoutTimer: null,
      killTimer: null,
      finished: false,
    }
    active.set(record.execId, record)

    stdout.on('data', (chunk: Buffer) => emitChunk(record, 'stdout', chunk))
    stderr.on('data', (chunk: Buffer) => emitChunk(record, 'stderr', chunk))

    child.on('error', (error: Error) => {
      record.spawnError = error
      logger.warn(`exec ${record.execId} spawn error: ${error.message}`)
      finish(record, null, null)
    })

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish(record, code, signal)
    })

    const timeoutMs = Math.max(0, Math.floor(input.timeoutMs ?? defaultTimeoutMs))
    if (timeoutMs > 0) {
      record.timeoutTimer = setTimeout(() => {
        record.timeoutTimer = null
        if (record.finished) return
        record.killReason ??= 'timeout'
        terminate(record)
      }, timeoutMs)
      record.timeoutTimer.unref?.()
    }
  }

  function kill(execId: string, reason: ExecExitReason = 'killed'): boolean {
    const record = active.get(execId)
    if (record === undefined || record.finished || record.killReason !== null) return false
    record.killReason = reason
    terminate(record)
    return true
  }

  function killAll(reason: ExecExitReason): void {
    for (const record of active.values()) {
      if (record.finished) continue
      record.killReason ??= reason
      terminate(record)
    }
  }

  return {
    start,
    kill,
    killAll,
    has: execId => active.has(execId),
    activeCount: () => active.size,
  }
}
