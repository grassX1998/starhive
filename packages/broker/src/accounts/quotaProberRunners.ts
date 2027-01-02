import { spawn } from 'node:child_process'

import {
  AGY_DISABLE_AUTO_UPDATE_ENV,
  AGY_DISABLE_AUTO_UPDATE_VALUE,
  AGY_GEMINI_DIR_ENV,
  AGY_HEADLESS_SSH_CLIENT,
  scrubAgyHostEnv,
} from '../chat/adapters/agy/diagnostics.js'
import { AGY_FORCE_FILE_STORAGE_ENV } from '../shared/agyAuth.js'
import { sendOutboundHttp } from '../shared/outboundHttp.js'
import { resolveProxyUrlFromEnv } from './quotaParsers.js'
import { redactAccountSecrets } from './tokenCodec.js'

export {
  parseAgyUsageOutput,
  parseCodexAppServerRateLimits,
  parseCodexWhamUsagePayload,
  parseRetryAfterMs,
  resolveProxyUrlFromEnv,
  type ParsedAgyUsageResult,
} from './quotaParsers.js'

export const CODEX_WHAM_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage'
export const CODEX_WHAM_TIMEOUT_MS = 15_000
export const CODEX_APP_SERVER_QUOTA_TIMEOUT_MS = 15_000
export const AGY_QUOTA_CMD_TIMEOUT_MS = 25_000

const MAX_RESPONSE_BYTES = 512 * 1024

export interface CodexWhamFetchInput {
  accessToken: string
  accountId?: string
  timeoutMs: number
  proxyEnv?: Readonly<Record<string, string>>
  baseEnv?: Readonly<NodeJS.ProcessEnv>
}

export interface CodexWhamFetchOutput {
  status: number
  headers: Record<string, string>
  bodyText: string
}

export interface CodexAppServerRateLimitsInput {
  binPath: string
  codexHomeDir: string
  timeoutMs: number
  proxyEnv?: Readonly<Record<string, string>>
  baseEnv?: Readonly<NodeJS.ProcessEnv>
}

export interface CodexAppServerRateLimitsOutput {
  ok: boolean
  timedOut: boolean
  payload?: unknown
  errorMessage?: string
  stderrTail: string
}

export interface AgyQuotaCommandInput {
  binPath: string
  geminiDir: string
  timeoutMs: number
  proxyEnv?: Readonly<Record<string, string>>
  baseEnv?: Readonly<NodeJS.ProcessEnv>
}

export interface AgyQuotaCommandOutput {
  exitCode: number | null
  timedOut: boolean
  stdout: string
  stderrTail: string
}

export type AgyQuotaLanePriority = 'urgent' | 'waiting'

interface LaneTask<T> {
  run: () => Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

/**
 * 本机单通道串行队列（D3）：同一时刻仅运行 1 个 `agy -p /usage --output-format json` 子进程，
 * 人工刷新 / 限流刷新（`urgent`）优先插队，后台定时轮询（`waiting`）按序错峰执行。
 */
export class AgyQuotaLane {
  private readonly urgentQueue: Array<LaneTask<unknown>> = []
  private readonly waitingQueue: Array<LaneTask<unknown>> = []
  private running = false
  private stopped = false

  get pendingCount(): number {
    return this.urgentQueue.length + this.waitingQueue.length
  }

  get isBusy(): boolean {
    return this.running
  }

  enqueue<T>(priority: AgyQuotaLanePriority, run: () => Promise<T>): Promise<T> {
    if (this.stopped) return Promise.reject(new Error('AgyQuotaLane stopped'))
    return new Promise<T>((resolve, reject) => {
      const task: LaneTask<unknown> = { run, resolve: v => resolve(v as T), reject }
      if (priority === 'urgent') this.urgentQueue.push(task)
      else this.waitingQueue.push(task)
      void this.drain()
    })
  }

  stop(): void {
    this.stopped = true
    const err = new Error('AgyQuotaLane stopped')
    for (const q of [this.urgentQueue, this.waitingQueue]) {
      while (q.length > 0) q.shift()?.reject(err)
    }
  }

  private async drain(): Promise<void> {
    if (this.running) return
    this.running = true
    try {
      while (!this.stopped) {
        const next = this.urgentQueue.shift() ?? this.waitingQueue.shift()
        if (next === undefined) break
        try {
          next.resolve(await next.run())
        } catch (error) {
          next.reject(error)
        }
      }
    } finally {
      this.running = false
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function appendBoundedTail(prev: string, chunk: string, maxChars: number): string {
  const combined = prev + chunk
  return combined.length <= maxChars ? combined : combined.slice(combined.length - maxChars)
}

/** 复用 `outboundHttp.ts` 向 ChatGPT `wham/usage` 发起 GET 请求（默认超时 15s）。 */
export async function defaultFetchCodexWhamUsage(
  input: CodexWhamFetchInput,
): Promise<CodexWhamFetchOutput> {
  const mergedEnv: Record<string, string | undefined> = {
    ...(input.baseEnv ?? process.env),
    ...(input.proxyEnv ?? {}),
  }
  const headers: Record<string, string> = {
    Authorization: `Bearer ${input.accessToken}`,
    Accept: 'application/json',
    'User-Agent': 'starhive-broker/quota-prober',
  }
  if (input.accountId !== undefined && input.accountId.trim().length > 0) {
    headers['ChatGPT-Account-Id'] = input.accountId.trim()
  }
  const res = await sendOutboundHttp({
    method: 'GET',
    url: CODEX_WHAM_USAGE_URL,
    headers,
    timeoutMs: input.timeoutMs,
    maxBytes: MAX_RESPONSE_BYTES,
    resolveProxyForUrl: targetUrl => resolveProxyUrlFromEnv(targetUrl, mergedEnv),
  })
  return { status: res.status, headers: res.headers, bodyText: res.body.toString('utf8') }
}

/** 兜底路径：拉起轻量 `codex app-server` 执行 `account/rateLimits/read`（超时 15s）。 */
export async function defaultFetchCodexAppServerRateLimits(
  input: CodexAppServerRateLimitsInput,
): Promise<CodexAppServerRateLimitsOutput> {
  const env: NodeJS.ProcessEnv = {
    ...(input.baseEnv ?? process.env),
    ...(input.proxyEnv ?? {}),
    CODEX_HOME: input.codexHomeDir,
  }
  delete env.OPENAI_API_KEY
  delete env.MAGPIE_API_KEY
  delete env.CODEX_API_KEY

  return await new Promise<CodexAppServerRateLimitsOutput>((resolve, reject) => {
    const child = spawn(input.binPath, ['app-server'], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stderrTail = ''
    let stdoutBuf = ''
    let timedOut = false
    let settled = false
    let stage: 'init' | 'rate_limits' | 'done' = 'init'

    const shutdown = (): void => {
      try { child.stdin.end() } catch { /* ignore */ }
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 1_000)
      killTimer.unref?.()
    }

    const done = (result: CodexAppServerRateLimitsOutput): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      shutdown()
      resolve({
        ...result,
        stderrTail: redactAccountSecrets(result.stderrTail),
        ...(result.errorMessage !== undefined
          ? { errorMessage: redactAccountSecrets(result.errorMessage) }
          : {}),
      })
    }

    const sendJson = (payload: Record<string, unknown>): void => {
      try {
        child.stdin.write(`${JSON.stringify(payload)}\n`)
      } catch (error) {
        done({ ok: false, timedOut: false, errorMessage: (error as Error).message, stderrTail })
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      done({
        ok: false,
        timedOut: true,
        errorMessage: `codex app-server rateLimits timed out after ${input.timeoutMs}ms`,
        stderrTail,
      })
    }, input.timeoutMs)
    timer.unref?.()

    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendBoundedTail(stderrTail, chunk.toString('utf8'), 16 * 1024)
    })
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBuf += chunk.toString('utf8')
      let idx = stdoutBuf.indexOf('\n')
      while (idx !== -1) {
        const line = stdoutBuf.slice(0, idx).trim()
        stdoutBuf = stdoutBuf.slice(idx + 1)
        idx = stdoutBuf.indexOf('\n')
        if (line.length === 0) continue
        let msg: unknown
        try { msg = JSON.parse(line) } catch { continue }
        if (!isRecord(msg)) continue
        if (stage === 'init' && msg.id === 1) {
          if (msg.error !== undefined) {
            done({ ok: false, timedOut: false, errorMessage: 'codex initialize failed', stderrTail })
            return
          }
          stage = 'rate_limits'
          sendJson({ jsonrpc: '2.0', method: 'initialized', params: {} })
          sendJson({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} })
          return
        }
        if (stage === 'rate_limits' && msg.id === 2) {
          stage = 'done'
          if (msg.error !== undefined) {
            const errObj = isRecord(msg.error) ? msg.error : {}
            const msgPart =
              typeof errObj.message === 'string'
                ? errObj.message
                : 'codex account/rateLimits/read failed'
            done({ ok: false, timedOut: false, errorMessage: msgPart, stderrTail })
            return
          }
          done({ ok: true, timedOut: false, payload: msg.result, stderrTail })
          return
        }
      }
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => {
      if (settled) return
      done({
        ok: false,
        timedOut,
        errorMessage: `codex app-server exited unexpectedly (code=${String(code)})`,
        stderrTail,
      })
    })
    sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: { name: 'starhive-quota-prober', version: '1.0.0' },
        capabilities: {},
      },
    })
  })
}

/** 默认 Agy Quota 执行器：隔离 `--gemini-dir` + env scrub 执行 `agy -p /usage --output-format json`。 */
export async function defaultRunAgyQuotaCommand(
  input: AgyQuotaCommandInput,
): Promise<AgyQuotaCommandOutput> {
  const env: NodeJS.ProcessEnv = {
    ...scrubAgyHostEnv(input.baseEnv ?? process.env),
    ...(input.proxyEnv ?? {}),
    [AGY_GEMINI_DIR_ENV]: input.geminiDir,
    [AGY_FORCE_FILE_STORAGE_ENV]: '1',
    [AGY_DISABLE_AUTO_UPDATE_ENV]: AGY_DISABLE_AUTO_UPDATE_VALUE,
    SSH_CLIENT: AGY_HEADLESS_SSH_CLIENT,
  }
  const args = ['--gemini-dir', input.geminiDir, '-p', '/usage', '--output-format', 'json']

  return await new Promise<AgyQuotaCommandOutput>((resolve, reject) => {
    const child = spawn(input.binPath, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    let stdout = ''
    let stderrTail = ''
    let timedOut = false
    let settled = false

    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, timedOut, stdout, stderrTail: redactAccountSecrets(stderrTail) })
    }

    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }, 1_500)
      killTimer.unref?.()
    }, input.timeoutMs)
    timer.unref?.()

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = appendBoundedTail(stdout, chunk.toString('utf8'), MAX_RESPONSE_BYTES)
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderrTail = appendBoundedTail(stderrTail, chunk.toString('utf8'), 16 * 1024)
    })
    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', code => finish(code))
  })
}
