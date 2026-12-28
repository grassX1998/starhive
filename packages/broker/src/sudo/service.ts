import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import type {
  SudoAuditResponse,
  SudoBackendKind,
  SudoExecRequest,
  SudoExecResponse,
  SudoStatusResponse,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  appendSudoAudit,
  DEFAULT_SUDO_MAX_TIMEOUT_MS,
  DEFAULT_SUDO_TIMEOUT_MS,
  evaluateSudoPolicy,
  formatSudoCommand,
  loadSudoPolicy,
  readSudoAudit,
  redactSudoText,
  summarizeSudoPolicy,
} from './policyAndAudit.js'
import {
  consumeSudodAuthTokenFromEnv,
  execViaSudod,
  getSudodStatus,
  MAX_SUDO_OUTPUT_BYTES,
  pingSudod,
  readAuditViaSudod,
  resolveSudodSocketPath,
  SudodError,
  type SudodExecResult,
} from './sudod.js'

const KILL_GRACE_MS = 5_000

export interface SudoCallerContext {
  deviceId: string
  role: string
  isRemote: boolean
}

export interface SudoServiceOptions {
  root: string
  socketPath?: string
  /** Broker 与 `starhive-sudod` 通信的专属认证凭据（未传时自动消费并清除进程环境变量）。 */
  authToken?: string
  platform?: NodeJS.Platform
  logger?: Logger
  /** 测试可注入：覆盖 NoNewPrivs 检测。 */
  detectNoNewPrivs?: () => boolean
  /** 测试可注入：覆盖 `sudo -n true` 检测。 */
  probeSudoNonInteractive?: () => boolean
  /** 测试可注入：覆盖 `sudo -n` 执行器。 */
  runSudoNonInteractive?: (params: {
    argv?: string[]
    shell?: string
    cwd?: string
    timeoutMs: number
  }) => Promise<SudodExecResult>
}

export function isLinuxNoNewPrivsEnabled(): boolean {
  if (process.platform !== 'linux') return false
  try {
    const status = readFileSync('/proc/self/status', 'utf8')
    return /^NoNewPrivs:\s*1$/m.test(status)
  } catch {
    return false
  }
}

export function defaultProbeSudoNonInteractive(): boolean {
  try {
    const res = spawnSync('sudo', ['-n', 'true'], {
      stdio: 'ignore',
      timeout: 3_000,
    })
    return res.status === 0
  } catch {
    return false
  }
}

function defaultRunSudoNonInteractive(params: {
  argv?: string[]
  shell?: string
  cwd?: string
  timeoutMs: number
}): Promise<SudodExecResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now()
    const sudoArgs =
      params.argv !== undefined && params.argv.length > 0
        ? ['-n', '--', ...params.argv]
        : ['-n', '--', '/bin/sh', '-c', params.shell ?? '']

    const child = spawn('sudo', sudoArgs, {
      cwd: params.cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const killGroup = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined || child.pid <= 0) return
      try {
        process.kill(-child.pid, sig)
      } catch {
        try {
          process.kill(child.pid, sig)
        } catch {
          // ignore
        }
      }
    }

    const timeoutHandle = setTimeout(() => {
      killGroup('SIGTERM')
      killTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS)
      killTimer.unref()
    }, Math.max(1_000, params.timeoutMs))
    timeoutHandle.unref()

    const cleanup = (): void => {
      clearTimeout(timeoutHandle)
      if (killTimer !== null) clearTimeout(killTimer)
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
 * 节点受控免密 Sudo 核心服务：
 * - 优先通过独立系统级 Helper Daemon（`starhive-sudod` UDS）执行，绕开 Linux `NoNewPrivileges=true`；
 * - 未安装 `sudod` 时自动回退原生 `sudo -n`；
 * - 强制校验节点本地 Opt-in 策略并写入不可跳过的脱敏审计日志。
 */
export class SudoService {
  private readonly root: string
  private readonly socketPath: string
  private readonly authToken: string | undefined
  private readonly platform: NodeJS.Platform
  private readonly logger: Logger
  private readonly detectNoNewPrivs: () => boolean
  private readonly probeSudoNonInteractive: () => boolean
  private readonly runSudoNonInteractive: NonNullable<SudoServiceOptions['runSudoNonInteractive']>

  constructor(options: SudoServiceOptions) {
    this.root = resolve(options.root)
    this.socketPath = resolveSudodSocketPath(options.socketPath)
    this.authToken = options.authToken ?? consumeSudodAuthTokenFromEnv()
    this.platform = options.platform ?? process.platform
    this.logger = options.logger ?? silentLogger
    this.detectNoNewPrivs = options.detectNoNewPrivs ?? isLinuxNoNewPrivsEnabled
    this.probeSudoNonInteractive = options.probeSudoNonInteractive ?? defaultProbeSudoNonInteractive
    this.runSudoNonInteractive = options.runSudoNonInteractive ?? defaultRunSudoNonInteractive
  }

  async getStatus(): Promise<SudoStatusResponse> {
    if (this.platform === 'win32') {
      const policy = loadSudoPolicy(this.root)
      return {
        supported: false,
        platform: this.platform,
        enabled: false,
        allowRemote: false,
        backend: 'none',
        daemonConnected: false,
        sudoersReady: false,
        noNewPrivilegesBlocked: false,
        policySummary: summarizeSudoPolicy(policy),
      }
    }

    const sudodStatus = await getSudodStatus(this.socketPath, this.authToken)
    const daemonConnected = sudodStatus !== null
    const noNewPrivilegesBlocked = this.detectNoNewPrivs()
    const sudoersReady = !noNewPrivilegesBlocked && this.probeSudoNonInteractive()
    const backend: SudoBackendKind = daemonConnected
      ? 'sudod'
      : sudoersReady
        ? 'sudo-n'
        : 'none'
    const fallbackPolicy = daemonConnected ? null : loadSudoPolicy(this.root)

    return {
      supported: true,
      platform: this.platform,
      enabled: sudodStatus?.enabled ?? fallbackPolicy!.enabled,
      allowRemote: sudodStatus?.allowRemote ?? fallbackPolicy!.allowRemote,
      backend,
      daemonConnected,
      sudoersReady,
      noNewPrivilegesBlocked,
      socketPath: this.socketPath,
      policySummary: sudodStatus?.policySummary ?? summarizeSudoPolicy(fallbackPolicy!),
    }
  }

  async exec(req: SudoExecRequest, caller: SudoCallerContext): Promise<SudoExecResponse> {
    if (this.platform === 'win32') {
      throw new BrokerRequestError(
        'UNSUPPORTED_BY_DEVICE',
        'Windows 节点暂不支持 POSIX 免密 sudo',
      )
    }

    const auditId = randomUUID()
    const ts = new Date().toISOString()
    const source = caller.isRemote ? 'remote' : 'local'
    const command = formatSudoCommand(req)

    const daemonConnected = await pingSudod(this.socketPath, this.authToken)
    if (daemonConnected) {
      const execParams = {
        ...(req.argv !== undefined ? { argv: req.argv } : {}),
        ...(req.shell !== undefined ? { shell: req.shell } : {}),
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        timeoutMs: Math.max(1_000, req.timeoutMs ?? DEFAULT_SUDO_TIMEOUT_MS),
      }
      try {
        const res = await execViaSudod(this.socketPath, execParams, {
          ...(this.authToken !== undefined ? { authToken: this.authToken } : {}),
          meta: {
            auditId,
            source,
            callerDeviceId: caller.deviceId,
            callerRole: caller.role,
            ...(req.reason !== undefined ? { reason: req.reason } : {}),
          },
        })
        return {
          auditId,
          exitCode: res.exitCode,
          signal: res.signal,
          stdout: redactSudoText(res.stdout),
          stderr: redactSudoText(res.stderr),
          truncated: res.truncated,
          durationMs: res.durationMs,
          backend: 'sudod',
        }
      } catch (error) {
        if (error instanceof SudodError && error.code === 'UNAUTHORIZED') {
          throw new BrokerRequestError('UNAUTHORIZED', error.message)
        }
        const message = (error as Error).message
        this.logger.warn(`sudo exec failed (sudod): ${message}`)
        throw new BrokerRequestError('INTERNAL', `sudo 执行失败: ${message}`)
      }
    }

    const policy = loadSudoPolicy(this.root)
    const evalRes = evaluateSudoPolicy(policy, req, caller.isRemote, this.root)
    if (!evalRes.allowed) {
      const reason = evalRes.reason ?? '策略拒绝'
      appendSudoAudit(this.root, {
        id: auditId,
        ts,
        source,
        callerDeviceId: caller.deviceId,
        callerRole: caller.role,
        backend: 'none',
        command,
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        decision: 'denied',
        error: reason,
      })
      throw new BrokerRequestError('UNAUTHORIZED', reason)
    }

    const noNewPrivs = this.detectNoNewPrivs()
    if (noNewPrivs || !this.probeSudoNonInteractive()) {
      const errMsg = noNewPrivs
        ? '当前 Linux Broker 进程启用了 NoNewPrivileges=true 且未检测到 starhive-sudod，无法直接调用 sudo。请在该节点运行：sudo node <root>/current/main.mjs sudo setup'
        : '未检测到可用的免密 sudo 后端（starhive-sudod 未运行且 sudo -n 不可用）。请在该节点运行：sudo node <root>/current/main.mjs sudo setup'
      appendSudoAudit(this.root, {
        id: auditId,
        ts,
        source,
        callerDeviceId: caller.deviceId,
        callerRole: caller.role,
        backend: 'none',
        command,
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        decision: 'denied',
        error: errMsg,
      })
      throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', errMsg)
    }

    const defaultTimeout = policy.defaultTimeoutMs ?? DEFAULT_SUDO_TIMEOUT_MS
    const maxTimeout = Math.max(defaultTimeout, policy.maxTimeoutMs ?? DEFAULT_SUDO_MAX_TIMEOUT_MS)
    const timeoutMs = Math.min(maxTimeout, Math.max(1_000, req.timeoutMs ?? defaultTimeout))

    const execParams = {
      ...(req.argv !== undefined ? { argv: req.argv } : {}),
      ...(req.shell !== undefined ? { shell: req.shell } : {}),
      ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
      timeoutMs,
    }

    try {
      const res = await this.runSudoNonInteractive(execParams)
      const stdout = redactSudoText(res.stdout)
      const stderr = redactSudoText(res.stderr)

      appendSudoAudit(this.root, {
        id: auditId,
        ts,
        source,
        callerDeviceId: caller.deviceId,
        callerRole: caller.role,
        backend: 'sudo-n',
        command,
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        decision: 'allowed',
        exitCode: res.exitCode,
        signal: res.signal,
        durationMs: res.durationMs,
      })

      return {
        auditId,
        exitCode: res.exitCode,
        signal: res.signal,
        stdout,
        stderr,
        truncated: res.truncated,
        durationMs: res.durationMs,
        backend: 'sudo-n',
      }
    } catch (error) {
      const message = (error as Error).message
      this.logger.warn(`sudo exec failed (sudo-n): ${message}`)
      appendSudoAudit(this.root, {
        id: auditId,
        ts,
        source,
        callerDeviceId: caller.deviceId,
        callerRole: caller.role,
        backend: 'sudo-n',
        command,
        ...(req.cwd !== undefined ? { cwd: req.cwd } : {}),
        ...(req.reason !== undefined ? { reason: req.reason } : {}),
        decision: 'allowed',
        error: message,
      })
      throw new BrokerRequestError('INTERNAL', `sudo 执行失败: ${message}`)
    }
  }

  async listAudit(limit = 20): Promise<SudoAuditResponse> {
    if (this.platform !== 'win32') {
      const fromSudod = await readAuditViaSudod(this.socketPath, limit, this.authToken)
      if (fromSudod !== null) return { entries: fromSudod }
    }
    return { entries: readSudoAudit(this.root, limit) }
  }
}
