import { randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { connect } from 'node:net'

import type { SudoAuditEntry, SudoOsIsolation, SudoPolicySummary } from '@starhive/protocol'

export const DEFAULT_SUDOD_SOCKET_PATH = '/run/starhive-sudod/sudod.sock'
export const SUDOD_AUTH_TOKEN_ENV = 'STARHIVE_SUDOD_AUTH_TOKEN'
export const SUDOD_AUTH_TOKEN_FILE_ENV = 'STARHIVE_SUDOD_AUTH_TOKEN_FILE'
export const MAX_SUDO_OUTPUT_BYTES = 2 * 1024 * 1024
export const MAX_SUDOD_LINE_BYTES = 1024 * 1024
export const SUDOD_KILL_GRACE_MS = 5_000
const PING_TIMEOUT_MS = 2_000

let consumedBrokerAuthToken: string | undefined

/**
 * 读取并立即从 `process.env` 清除 Broker 专属 sudod 认证凭据，
 * 确保后续派生的 Agent / exec / tmux 子进程不会继承该密钥。
 */
export function consumeSudodAuthTokenFromEnv(): string | undefined {
  const fromEnv = process.env[SUDOD_AUTH_TOKEN_ENV]?.trim()
  const fromFileEnv = process.env[SUDOD_AUTH_TOKEN_FILE_ENV]?.trim()
  delete process.env[SUDOD_AUTH_TOKEN_ENV]
  delete process.env[SUDOD_AUTH_TOKEN_FILE_ENV]
  if (fromEnv !== undefined && fromEnv.length > 0) {
    consumedBrokerAuthToken = fromEnv
    return consumedBrokerAuthToken
  }
  if (fromFileEnv !== undefined && fromFileEnv.length > 0 && existsSync(fromFileEnv)) {
    try {
      const fromFile = readFileSync(fromFileEnv, 'utf8').trim()
      if (fromFile.length > 0) {
        consumedBrokerAuthToken = fromFile
        return consumedBrokerAuthToken
      }
    } catch {
      // ignore unreadable token file
    }
  }
  return consumedBrokerAuthToken
}

/** 恒定时间比对 sudod Broker 认证凭据。 */
export function verifySudodAuthToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string' || provided.length === 0 || expected.length === 0) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

export class SudodError extends Error {
  readonly code: 'UNAUTHORIZED' | 'INTERNAL'
  constructor(code: 'UNAUTHORIZED' | 'INTERNAL', message: string) {
    super(message)
    this.name = 'SudodError'
    this.code = code
  }
}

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

export interface SudodExecMeta {
  auditId?: string
  source?: 'local' | 'remote'
  callerDeviceId?: string
  callerRole?: string
  reason?: string
}

export interface SudodStatusBody {
  enabled: boolean
  allowRemote: boolean
  osIsolation: SudoOsIsolation
  unitNeedsRefresh: boolean
  legacyUnrestrictedRemoteBlocked: boolean
  policySummary: SudoPolicySummary
}

export interface SudodRequest {
  id: string
  authToken?: string
  op: 'ping' | 'status' | 'exec' | 'audit'
  params?: SudodExecParams
  meta?: SudodExecMeta
  limit?: number
}

export interface SudodResponse {
  id: string
  ok: boolean
  code?: 'UNAUTHORIZED' | 'INTERNAL'
  body?: unknown
  error?: string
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

export async function pingSudod(socketPath: string, authToken?: string): Promise<boolean> {
  if (!existsSync(socketPath)) return false
  try {
    const res = await callSudod(
      socketPath,
      { id: randomUUID(), ...(authToken !== undefined ? { authToken } : {}), op: 'ping' },
      PING_TIMEOUT_MS,
    )
    return res.ok
  } catch {
    return false
  }
}

export async function getSudodStatus(
  socketPath: string,
  authToken?: string,
): Promise<SudodStatusBody | null> {
  if (!existsSync(socketPath)) return null
  try {
    const res = await callSudod(
      socketPath,
      { id: randomUUID(), ...(authToken !== undefined ? { authToken } : {}), op: 'status' },
      PING_TIMEOUT_MS,
    )
    return res.ok ? (res.body as SudodStatusBody) : null
  } catch {
    return null
  }
}

export async function readAuditViaSudod(
  socketPath: string,
  limit = 20,
  authToken?: string,
): Promise<SudoAuditEntry[] | null> {
  if (!existsSync(socketPath)) return null
  try {
    const res = await callSudod(
      socketPath,
      { id: randomUUID(), ...(authToken !== undefined ? { authToken } : {}), op: 'audit', limit },
      PING_TIMEOUT_MS,
    )
    return res.ok ? ((res.body as { entries: SudoAuditEntry[] }).entries ?? []) : null
  } catch {
    return null
  }
}

export async function execViaSudod(
  socketPath: string,
  params: SudodExecParams,
  opts?: { authToken?: string; meta?: SudodExecMeta },
): Promise<SudodExecResult> {
  const res = await callSudod(
    socketPath,
    {
      id: randomUUID(),
      ...(opts?.authToken !== undefined ? { authToken: opts.authToken } : {}),
      op: 'exec',
      params,
      ...(opts?.meta !== undefined ? { meta: opts.meta } : {}),
    },
    params.timeoutMs + SUDOD_KILL_GRACE_MS + 3_000,
  )
  if (!res.ok) {
    throw new SudodError(res.code ?? 'INTERNAL', res.error ?? 'sudod exec failed')
  }
  return res.body as SudodExecResult
}
