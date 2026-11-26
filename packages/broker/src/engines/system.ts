import { spawn } from 'node:child_process'

import { getSystemAgentPlugin, type EngineStatus, type SystemEngine } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { EngineError } from './installer.js'

/**
 * 系统引擎探测（A1/A2）：agy 由设备自己安装并自我更新，broker 只探测、不安装。
 *
 * - 路径：登录 shell（同 `tools.ts` 的 `commandExists`）执行 `command -v agy`；
 *   版本：`<binPath> --version` 首个 `x.y.z`。找到即 `{status:'ready', activeVersion}`，
 *   否则 `{status:'missing'}`；探测出错（超时、版本不可解析）在 `error` 写面向人的原因。
 * - 代理：broker 以 systemd 运行时没有用户的代理变量。用交互登录 shell（`$SHELL -lic`，
 *   无 TTY、stdin /dev/null、5 s 超时），在前后哨兵行之间 `env -0`，只抽取
 *   `http_proxy/https_proxy/all_proxy/no_proxy`（大小写两种）；进程级缓存，失败视为无代理。
 * - 启动时探测，之后每 10 分钟与每次 `resolveRuntime('agy')` 各重探一次；
 *   同时只有一个探测在途，变化经 `onStatus` 交给安装器 `setSystemStatus`（再经 engines.status 上报）。
 */

export interface SystemExecResult {
  /** 退出码；被信号结束或启动失败时为 null。 */
  code: number | null
  stdout: string
  /** 标准错误（仅 `captureStderr: true` 时收集）。 */
  stderr?: string
  /** 启动失败或超时的原因。 */
  error?: string
}

/** 可注入的子进程执行（测试用假实现）；必须无 TTY、stdin 为 /dev/null，并在超时后结束整个进程组。 */
export type SystemExec = (
  file: string,
  args: readonly string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; captureStderr?: boolean },
) => Promise<SystemExecResult>

export interface SystemProbeResult {
  status: EngineStatus
  /** ready 时的绝对路径。 */
  binPath?: string
}

export interface SystemEngineProbe {
  /** 重新探测（合并在途探测）；变化时回调 `onStatus`。 */
  probe(engine: SystemEngine): Promise<SystemProbeResult>
  /** 最近一次探测结果（未探测前为 missing）。 */
  current(engine: SystemEngine): SystemProbeResult
  /** A2 代理变量（进程级缓存；失败为空对象）。 */
  proxyEnv(): Promise<Record<string, string>>
  /** 触发系统引擎自更新（异步后台执行，合并在途更新；结果经 `onStatus` 推送）。 */
  update(engine: SystemEngine): Promise<'accepted'>
  /** 测试辅助：等待后台更新任务结束。 */
  waitForUpdate(): Promise<void>
  /** 启动探测并开始周期重探。 */
  start(): void
  stop(): void
}

export interface SystemEngineProbeOptions {
  /** 探测用环境；默认 process.env（SHELL/HOME/PATH 取自这里）。 */
  env?: NodeJS.ProcessEnv
  exec?: SystemExec
  /** 单条命令超时，默认 5 s。 */
  timeoutMs?: number
  /** 系统引擎自更新命令超时，默认 5 分钟。 */
  updateTimeoutMs?: number
  /** 周期重探间隔，默认 10 分钟。 */
  intervalMs?: number
  onStatus?: (engine: SystemEngine, status: EngineStatus) => void
  /** 自更新完成且就绪时通知调用方（如重探登录态）。 */
  onUpdated?: (engine: SystemEngine) => void
  logger?: Logger
}

export const SYSTEM_PROBE_TIMEOUT_MS = 5_000
export const SYSTEM_UPDATE_TIMEOUT_MS = 5 * 60 * 1000
export const SYSTEM_PROBE_INTERVAL_MS = 10 * 60 * 1000
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024
const BEGIN_SENTINEL = '__STARHIVE_PROBE_BEGIN__'
const END_SENTINEL = '__STARHIVE_PROBE_END__'

/** A2 抽取的代理变量（大小写两种）。 */
export const PROXY_ENV_NAMES: readonly string[] = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]

function binaryNameFor(engine: SystemEngine): string {
  return getSystemAgentPlugin(engine).lifecycle.binary
}

function updateArgsFor(engine: SystemEngine): readonly string[] {
  return getSystemAgentPlugin(engine).lifecycle.updateArgs
}
const VERSION_PATTERN = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/

/** 默认执行：独立进程组，stdin /dev/null，超时 SIGKILL 整组（交互 shell 可能留下子进程）。 */
export const defaultSystemExec: SystemExec = (file, args, options) =>
  new Promise(resolve => {
    let settled = false
    let size = 0
    let stderrSize = 0
    const chunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    const captureStderr = options.captureStderr === true
    const buildResult = (code: number | null, error?: string): SystemExecResult => {
      const stderrText =
        captureStderr && stderrChunks.length > 0
          ? Buffer.concat(stderrChunks).toString('utf8')
          : undefined
      return {
        code,
        stdout: Buffer.concat(chunks).toString('utf8'),
        ...(stderrText !== undefined ? { stderr: stderrText } : {}),
        ...(error !== undefined ? { error } : {}),
      }
    }
    const finish = (result: SystemExecResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(file, [...args], {
        env: options.env,
        stdio: captureStderr ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'ignore'],
        detached: true,
      })
    } catch (error) {
      resolve({ code: null, stdout: '', error: (error as Error).message })
      return
    }
    const killGroup = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // 已经退出。
      }
    }
    const timer = setTimeout(() => {
      killGroup()
      finish(buildResult(null, `超时（${options.timeoutMs} ms）`))
    }, options.timeoutMs)
    child.stdout?.on('data', (chunk: Buffer) => {
      if (size >= MAX_EXEC_OUTPUT_BYTES) return
      size += chunk.byteLength
      chunks.push(chunk)
    })
    if (captureStderr) {
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderrSize >= MAX_EXEC_OUTPUT_BYTES) return
        stderrSize += chunk.byteLength
        stderrChunks.push(chunk)
      })
    }
    child.on('error', error => finish(buildResult(null, error.message)))
    child.on('close', code => finish(buildResult(code)))
  })

/** 取前后哨兵行之间的输出（登录 shell 的 rc 文件可能往 stdout 打印杂项）。 */
export function betweenSentinels(stdout: string): string | null {
  const begin = stdout.indexOf(`${BEGIN_SENTINEL}\n`)
  if (begin < 0) return null
  const start = begin + BEGIN_SENTINEL.length + 1
  const end = stdout.indexOf(`\n${END_SENTINEL}`, start)
  if (end < 0) return null
  return stdout.slice(start, end)
}

/** 从 `env -0` 输出抽取 A2 代理变量（NUL 分隔，值里可能有换行）。 */
export function parseProxyEnv(block: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const entry of block.split('\0')) {
    const index = entry.indexOf('=')
    if (index <= 0) continue
    const name = entry.slice(0, index)
    if (!PROXY_ENV_NAMES.includes(name)) continue
    const value = entry.slice(index + 1)
    if (value.length > 0) result[name] = value
  }
  return result
}

export function parseVersion(stdout: string): string | undefined {
  const match = VERSION_PATTERN.exec(stdout)
  return match?.[1]?.slice(0, 64)
}

function loginShell(env: NodeJS.ProcessEnv): string {
  return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
}

function sentinelScript(body: string): string {
  return `printf '\\n%s\\n' '${BEGIN_SENTINEL}'; ${body}; printf '\\n%s\\n' '${END_SENTINEL}'`
}

const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g
const SECRET_BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
const SECRET_KV_RE = /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi

function sanitizeUpdateError(raw: string): string {
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(SECRET_BEARER_RE, '$1***')
    .replace(SECRET_KV_RE, '$1***')
    .trim()
  return cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned
}

function formatUpdateError(engine: SystemEngine, res: SystemExecResult): string {
  const detail = [res.error, res.stderr, res.stdout]
    .map(part => (part === undefined ? '' : sanitizeUpdateError(part)))
    .find(part => part.length > 0)
  if (detail !== undefined) return detail
  return `${binaryNameFor(engine)} update 失败（退出码 ${res.code ?? '未知'}）`
}

export function createSystemEngineProbe(options: SystemEngineProbeOptions = {}): SystemEngineProbe {
  const env = options.env ?? process.env
  const exec = options.exec ?? defaultSystemExec
  const timeoutMs = options.timeoutMs ?? SYSTEM_PROBE_TIMEOUT_MS
  const updateTimeoutMs = options.updateTimeoutMs ?? SYSTEM_UPDATE_TIMEOUT_MS
  const intervalMs = options.intervalMs ?? SYSTEM_PROBE_INTERVAL_MS
  const logger = options.logger ?? silentLogger

  const results = new Map<SystemEngine, SystemProbeResult>()
  const inflight = new Map<SystemEngine, Promise<SystemProbeResult>>()
  const updating = new Map<SystemEngine, Promise<void>>()
  let proxyCache: Promise<Record<string, string>> | null = null
  let timer: NodeJS.Timeout | null = null

  function publishResult(engine: SystemEngine, result: SystemProbeResult): void {
    const previous = results.get(engine)
    results.set(engine, result)
    if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(result)) {
      logger.info(`system engine ${engine}: ${JSON.stringify(result.status)}`)
      options.onStatus?.(engine, { ...result.status })
    }
  }

  async function resolveBinary(engine: SystemEngine): Promise<SystemProbeResult> {
    const name = binaryNameFor(engine)
    const shell = loginShell(env)
    const located = await exec(shell, ['-lc', sentinelScript(`command -v ${name}`)], { env, timeoutMs })
    if (located.error !== undefined) {
      return { status: { status: 'missing', error: `登录 shell 探测 ${name} 失败：${located.error}` } }
    }
    const block = betweenSentinels(located.stdout)
    const binPath = block
      ?.split('\n')
      .map(line => line.trim())
      .find(line => line.startsWith('/'))
    if (binPath === undefined) return { status: { status: 'missing' } }

    const reported = await exec(binPath, ['--version'], { env, timeoutMs })
    const version = reported.code === 0 ? parseVersion(reported.stdout) : undefined
    if (version === undefined) {
      const reason = reported.error ?? `退出码 ${reported.code ?? '未知'}`
      return { status: { status: 'missing', error: `${name} --version 失败：${reason}`.slice(0, 4000) } }
    }
    return { status: { status: 'ready', activeVersion: version }, binPath }
  }

  function current(engine: SystemEngine): SystemProbeResult {
    const result = results.get(engine)
    return result === undefined ? { status: { status: 'missing' } } : { ...result, status: { ...result.status } }
  }

  function probe(engine: SystemEngine): Promise<SystemProbeResult> {
    if (updating.has(engine)) return Promise.resolve(current(engine))
    const running = inflight.get(engine)
    if (running !== undefined) return running
    const next = resolveBinary(engine)
      .catch((error: unknown): SystemProbeResult => ({
        status: { status: 'missing', error: `探测失败：${(error as Error).message}` },
      }))
      .then(result => {
        if (updating.has(engine)) return current(engine)
        publishResult(engine, result)
        return current(engine)
      })
      .finally(() => inflight.delete(engine))
    inflight.set(engine, next)
    return next
  }

  async function performUpdate(
    engine: SystemEngine,
    binPath: string,
    prevVersion: string | undefined,
  ): Promise<void> {
    try {
      const proxy = await proxyEnv()
      const updateEnv = { ...env, ...proxy }
      const res = await exec(binPath, updateArgsFor(engine), {
        env: updateEnv,
        timeoutMs: updateTimeoutMs,
        captureStderr: true,
      })
      if (res.error !== undefined || res.code !== 0) {
        const error = formatUpdateError(engine, res)
        publishResult(engine, {
          status: {
            status: 'failed',
            ...(prevVersion !== undefined ? { activeVersion: prevVersion } : {}),
            error,
          },
          binPath,
        })
        logger.warn(`system engine ${engine} update failed: ${error}`)
        return
      }
      const fresh = await resolveBinary(engine)
      publishResult(engine, fresh)
      if (fresh.status.status === 'ready') {
        options.onUpdated?.(engine)
      }
    } catch (error) {
      const reason = sanitizeUpdateError(error instanceof Error ? error.message : String(error))
      publishResult(engine, {
        status: {
          status: 'failed',
          ...(prevVersion !== undefined ? { activeVersion: prevVersion } : {}),
          error: reason || `${binaryNameFor(engine)} update failed`,
        },
        binPath,
      })
      logger.warn(`system engine ${engine} update threw: ${reason}`)
    }
  }

  async function update(engine: SystemEngine): Promise<'accepted'> {
    if (updating.has(engine)) return 'accepted'
    let known = results.get(engine)
    if (known?.binPath === undefined) {
      known = await probe(engine)
    }
    const binPath = known.binPath
    if (binPath === undefined) {
      throw new EngineError('BAD_REQUEST', `未在设备上检测到 ${binaryNameFor(engine)}，请先安装后再更新`)
    }
    if (updating.has(engine)) return 'accepted'

    const prevVersion = known.status.activeVersion
    const installing: EngineStatus = {
      status: 'installing',
      ...(prevVersion !== undefined ? { activeVersion: prevVersion } : {}),
      progress: 0,
    }
    publishResult(engine, { status: installing, binPath })

    const task = performUpdate(engine, binPath, prevVersion).finally(() => {
      updating.delete(engine)
    })
    updating.set(engine, task)
    return 'accepted'
  }

  async function waitForUpdate(): Promise<void> {
    while (updating.size > 0) {
      await Promise.allSettled([...updating.values()])
    }
  }

  async function captureProxyEnv(): Promise<Record<string, string>> {
    const shell = loginShell(env)
    const captured = await exec(shell, ['-lic', sentinelScript('env -0')], { env, timeoutMs })
    if (captured.error !== undefined) {
      logger.warn(`proxy env capture failed: ${captured.error}`)
      return {}
    }
    const block = betweenSentinels(captured.stdout)
    if (block === null) {
      logger.warn('proxy env capture failed: sentinel lines not found')
      return {}
    }
    return parseProxyEnv(block)
  }

  function proxyEnv(): Promise<Record<string, string>> {
    proxyCache ??= captureProxyEnv().catch(() => ({}))
    return proxyCache.then(value => ({ ...value }))
  }

  function probeAll(): void {
    void probe('agy')
  }

  return {
    probe,
    current,
    proxyEnv,
    update,
    waitForUpdate,
    start() {
      if (timer !== null) return
      probeAll()
      timer = setInterval(probeAll, intervalMs)
      timer.unref()
    },
    stop() {
      if (timer !== null) clearInterval(timer)
      timer = null
    },
  }
}
