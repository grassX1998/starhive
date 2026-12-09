import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'

import { ENGINE_NAMES, getAgentPlugin, type EngineName, type EngineStatus } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { EngineError } from './installer.js'

/**
 * 统一系统引擎探测与自更新（四引擎统一为本机系统 CLI）：
 * claude / codex / opencode / agy 均由设备自行安装并通过各自原生命令自更新，broker 只探测、不下载 npm 锁表。
 *
 * - 路径：登录 shell（同 `tools.ts` 的 `commandExists`）执行 `command -v <binary>`；
 *   版本：`<binPath> --version` 首个 `x.y.z`。找到即 `{status:'ready', activeVersion}`，
 *   否则 `{status:'missing'}`；探测出错（超时、版本不可解析）在 `error` 写面向人的原因。
 * - 代理：broker 以 systemd 运行时没有用户的代理变量。用交互登录 shell（`$SHELL -lic`，
 *   无 TTY、stdin /dev/null、5 s 超时），在前后哨兵行之间 `env -0`，只抽取
 *   `http_proxy/https_proxy/all_proxy/no_proxy`（大小写两种）；进程级缓存，失败视为无代理。
 * - 启动时探测全部 4 个引擎，之后每 10 分钟与每次 `resolveRuntime(engine)` 各重探一次；
 *   同时对同一引擎只有一个探测在途，变化经 `onStatus` 交给 `EngineManager.setSystemStatus`（再经 engines.status 上报）。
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
  probe(engine: EngineName): Promise<SystemProbeResult>
  /** 最近一次探测结果（未探测前为 missing）。 */
  current(engine: EngineName): SystemProbeResult
  /** A2 代理变量（进程级缓存；失败为空对象）。 */
  proxyEnv(): Promise<Record<string, string>>
  /** 触发系统引擎自更新（异步后台执行，合并在途更新；结果经 `onStatus` 推送）。 */
  update(engine: EngineName): Promise<'accepted'>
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
  /** 运行平台；默认 process.platform（测试可注入）。 */
  platform?: NodeJS.Platform
  /** 单条命令超时，默认 5 s。 */
  timeoutMs?: number
  /** 系统引擎自更新命令超时，默认 5 分钟。 */
  updateTimeoutMs?: number
  /** 周期重探间隔，默认 10 分钟。 */
  intervalMs?: number
  onStatus?: (engine: EngineName, status: EngineStatus, binPath?: string) => void
  /** 自更新完成且就绪时通知调用方（如重探登录态）。 */
  onUpdated?: (engine: EngineName) => void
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

function binaryNameFor(engine: EngineName): string {
  return getAgentPlugin(engine).lifecycle.binary
}

function updateArgsFor(engine: EngineName): readonly string[] {
  return getAgentPlugin(engine).lifecycle.updateArgs
}
const VERSION_PATTERN = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i

/** 抽取的交互登录 shell 环境片段（代理、PATH 与 npm 前缀）。 */
interface CapturedShellEnv {
  proxy: Record<string, string>
  path?: string
  npmConfigPrefix?: string
}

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
    const isWin = process.platform === 'win32'
    try {
      child = spawn(file, [...args], {
        env: options.env,
        stdio: captureStderr ? ['ignore', 'pipe', 'pipe'] : ['ignore', 'pipe', 'ignore'],
        ...(isWin
          ? { windowsHide: true, ...(/\.(cmd|bat)$/i.test(file) ? { shell: true } : {}) }
          : { detached: true }),
      })
    } catch (error) {
      resolve({ code: null, stdout: '', error: (error as Error).message })
      return
    }
    const killGroup = (): void => {
      try {
        if (isWin) {
          child.kill()
        } else if (child.pid !== undefined) {
          process.kill(-child.pid, 'SIGKILL')
        }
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
  return parseShellEnv(block).proxy
}

/** 从 `env -0` 输出抽取代理变量、PATH 与 npm_config_prefix。 */
function parseShellEnv(block: string): CapturedShellEnv {
  const proxy: Record<string, string> = {}
  let pathValue: string | undefined
  let npmConfigPrefix: string | undefined
  for (const entry of block.split('\0')) {
    const index = entry.indexOf('=')
    if (index <= 0) continue
    const name = entry.slice(0, index)
    const value = entry.slice(index + 1)
    if (value.length === 0) continue
    if (PROXY_ENV_NAMES.includes(name)) {
      proxy[name] = value
    } else if (name === 'PATH') {
      pathValue = value
    } else if (name === 'npm_config_prefix' || (name === 'NPM_CONFIG_PREFIX' && npmConfigPrefix === undefined)) {
      npmConfigPrefix = value
    }
  }
  return {
    proxy,
    ...(pathValue !== undefined ? { path: pathValue } : {}),
    ...(npmConfigPrefix !== undefined ? { npmConfigPrefix } : {}),
  }
}

/** 合并两段 PATH，去重并保留前者优先级。 */
function mergePath(primary?: string, fallback?: string, sep = delimiter): string | undefined {
  const parts: string[] = []
  const seen = new Set<string>()
  for (const raw of [primary, fallback]) {
    if (raw === undefined || raw.length === 0) continue
    for (const seg of raw.split(sep)) {
      if (seg.length === 0 || seen.has(seg)) continue
      seen.add(seg)
      parts.push(seg)
    }
  }
  return parts.length > 0 ? parts.join(sep) : undefined
}

const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/
const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com)$/i

function pickWindowsWhereCandidate(stdout: string): string | undefined {
  const lines = stdout
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => WIN_ABS_PATH_RE.test(line))
  return lines.find(line => WIN_EXEC_EXT_RE.test(line)) ?? lines[0]
}

function parseWindowsPathext(raw: string | undefined): string[] {
  const exts = (raw ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map(ext => ext.trim())
    .filter(ext => ext.length > 0)
    .map(ext => (ext.startsWith('.') ? ext : `.${ext}`))
  return exts.length > 0 ? exts : ['.COM', '.EXE', '.BAT', '.CMD']
}

/** 推断 npm 全局前缀（如 `~/.local/lib/node_modules/...`）。 */
export function inferNpmPrefixFromBinPath(resolvedPath: string): string | undefined {
  const prefix = /^(.+?)\/lib\/node_modules\/.+$/.exec(resolvedPath)?.[1]
  return prefix !== undefined && prefix.length > 0 ? prefix : undefined
}

async function isExecutableFile(filePath: string, isWin = process.platform === 'win32'): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, isWin ? fsConstants.F_OK : fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

async function findExecutableInPath(
  name: string,
  pathValue: string | undefined,
  isWin = process.platform === 'win32',
  pathext?: string,
): Promise<string | undefined> {
  if (pathValue === undefined || pathValue.length === 0) return undefined
  const sep = isWin ? ';' : delimiter
  const seen = new Set<string>()
  const suffixes = isWin
    ? [...new Set([...parseWindowsPathext(pathext), ...parseWindowsPathext(pathext).map(e => e.toLowerCase()), ''])]
    : ['']
  for (const dir of pathValue.split(sep)) {
    if (dir.length === 0 || seen.has(dir)) continue
    seen.add(dir)
    for (const suffix of suffixes) {
      const candidate = join(dir, `${name}${suffix}`)
      if (await isExecutableFile(candidate, isWin)) return candidate
    }
  }
  return undefined
}

async function isWritableDir(dirPath: string): Promise<boolean> {
  try {
    await access(dirPath, fsConstants.W_OK)
    return true
  } catch {
    return false
  }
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

const PERMISSION_ERROR_RE = /\bEACCES\b|permission denied|insufficient permissions/i

function permissionErrorHint(engine: EngineName, readonlyDir?: string): string {
  const binary = binaryNameFor(engine)
  const where = readonlyDir !== undefined ? `（${readonlyDir}）` : ''
  if (engine === 'claude') {
    return `权限不足：${binary} 安装在系统只读目录${where}，broker 无 sudo 权限。建议在设备终端执行 \`claude install\` 切换到用户级安装，或手动 sudo 更新。详情：`
  }
  return `权限不足：${binary} 安装在系统只读目录${where}，broker 无 sudo 权限。建议在设备终端改用用户级安装（如 \`npm config set prefix ~/.local\` 后重装），或手动 sudo 更新。详情：`
}

function formatUpdateError(engine: EngineName, res: SystemExecResult, readonlyDir?: string): string {
  const detail = [res.error, res.stderr, res.stdout]
    .map(part => (part === undefined ? '' : sanitizeUpdateError(part)))
    .find(part => part.length > 0)
  if (detail !== undefined) {
    if (PERMISSION_ERROR_RE.test(detail)) {
      const hint = permissionErrorHint(engine, readonlyDir)
      const combined = `${hint}${detail}`
      return combined.length > 600 ? `${combined.slice(0, 599)}…` : combined
    }
    return detail
  }
  const cmd = getAgentPlugin(engine).lifecycle.updateCommandDisplay
  return `${cmd} 失败（退出码 ${res.code ?? '未知'}）`
}

export function createSystemEngineProbe(options: SystemEngineProbeOptions = {}): SystemEngineProbe {
  const env = options.env ?? process.env
  const exec = options.exec ?? defaultSystemExec
  const isWin = (options.platform ?? process.platform) === 'win32'
  const pathSep = isWin ? ';' : delimiter
  const timeoutMs = options.timeoutMs ?? SYSTEM_PROBE_TIMEOUT_MS
  const updateTimeoutMs = options.updateTimeoutMs ?? SYSTEM_UPDATE_TIMEOUT_MS
  const intervalMs = options.intervalMs ?? SYSTEM_PROBE_INTERVAL_MS
  const logger = options.logger ?? silentLogger

  const results = new Map<EngineName, SystemProbeResult>()
  const inflight = new Map<EngineName, Promise<SystemProbeResult>>()
  const updating = new Map<EngineName, Promise<void>>()
  let shellEnvCache: Promise<CapturedShellEnv> | null = null
  let timer: NodeJS.Timeout | null = null

  function publishResult(engine: EngineName, result: SystemProbeResult): void {
    const previous = results.get(engine)
    results.set(engine, result)
    if (previous === undefined || JSON.stringify(previous) !== JSON.stringify(result)) {
      logger.info(`system engine ${engine}: ${JSON.stringify(result.status)}`)
      options.onStatus?.(engine, { ...result.status }, result.binPath)
    }
  }

  async function resolveBinary(engine: EngineName): Promise<SystemProbeResult> {
    const name = binaryNameFor(engine)
    let binPath: string | undefined
    let resolvedShellEnv: CapturedShellEnv | undefined
    if (isWin) {
      const located = await exec('where.exe', [name], { env, timeoutMs })
      if (located.error === undefined && located.code === 0) {
        binPath = pickWindowsWhereCandidate(located.stdout)
      }
      if (binPath === undefined) {
        binPath = await findExecutableInPath(name, env.PATH ?? env.Path, true, env.PATHEXT ?? env.Pathext)
      }
    } else {
      const shell = loginShell(env)
      const located = await exec(shell, ['-lc', sentinelScript(`command -v ${name}`)], { env, timeoutMs })
      if (located.error !== undefined) {
        return { status: { status: 'missing', error: `登录 shell 探测 ${name} 失败：${located.error}` } }
      }
      const block = betweenSentinels(located.stdout)
      binPath = block
        ?.split('\n')
        .map(line => line.trim())
        .find(line => line.startsWith('/'))
      if (binPath === undefined) {
        // macOS ~/.zshrc 与 Ubuntu ~/.bashrc 中的 PATH 不会在非交互 -lc 中生效，回退到缓存的交互登录 shell PATH。
        resolvedShellEnv = await capturedShellEnv()
        binPath = await findExecutableInPath(name, resolvedShellEnv.path, false)
      }
    }
    if (binPath === undefined) return { status: { status: 'missing' } }

    const runVersion = async (execEnv: NodeJS.ProcessEnv): Promise<{ version?: string; result: SystemExecResult }> => {
      const reported = await exec(binPath, ['--version'], { env: execEnv, timeoutMs })
      const version = reported.code === 0 ? parseVersion(reported.stdout) : undefined
      return { ...(version !== undefined ? { version } : {}), result: reported }
    }

    const basePath = env.PATH ?? env.Path
    const baseVersionEnv: NodeJS.ProcessEnv =
      resolvedShellEnv?.path !== undefined
        ? { ...env, PATH: mergePath(dirname(binPath), mergePath(resolvedShellEnv.path, basePath, pathSep), pathSep) }
        : env
    let attempt = await runVersion(baseVersionEnv)
    if (!isWin && attempt.version === undefined && resolvedShellEnv === undefined) {
      // systemd / LaunchDaemon 默认 PATH 可能缺少 node（如 Homebrew / nvm），补齐交互登录 shell PATH 重试一次。
      resolvedShellEnv = await capturedShellEnv()
      if (resolvedShellEnv.path !== undefined) {
        const enrichedPath = mergePath(dirname(binPath), mergePath(resolvedShellEnv.path, basePath, pathSep), pathSep)
        if (enrichedPath !== basePath) {
          attempt = await runVersion({ ...env, PATH: enrichedPath })
        }
      }
    }
    if (attempt.version === undefined) {
      const reason =
        attempt.result.error ??
        (attempt.result.code === 0
          ? `无法从输出解析版本（${attempt.result.stdout.trim().slice(0, 80) || '空输出'}）`
          : `退出码 ${attempt.result.code ?? '未知'}`)
      return { status: { status: 'missing', error: `${name} --version 失败：${reason}`.slice(0, 4000) } }
    }
    return { status: { status: 'ready', activeVersion: attempt.version }, binPath }
  }

  function current(engine: EngineName): SystemProbeResult {
    const result = results.get(engine)
    return result === undefined ? { status: { status: 'missing' } } : { ...result, status: { ...result.status } }
  }

  function probe(engine: EngineName): Promise<SystemProbeResult> {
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
    engine: EngineName,
    binPath: string,
    prevVersion: string | undefined,
  ): Promise<void> {
    try {
      const shellEnv = await capturedShellEnv()
      const updateEnv: NodeJS.ProcessEnv = { ...env, ...shellEnv.proxy }
      const mergedPath = mergePath(dirname(binPath), mergePath(shellEnv.path, env.PATH))
      if (mergedPath !== undefined) updateEnv.PATH = mergedPath
      if (shellEnv.npmConfigPrefix !== undefined && updateEnv.npm_config_prefix === undefined) {
        updateEnv.npm_config_prefix = shellEnv.npmConfigPrefix
      }
      let readonlyDir: string | undefined
      try {
        const real = await realpath(binPath)
        const inferredPrefix = inferNpmPrefixFromBinPath(real)
        if (inferredPrefix !== undefined) {
          const nodeModulesDir = join(inferredPrefix, 'lib', 'node_modules')
          const binDir = join(inferredPrefix, 'bin')
          if ((await isWritableDir(nodeModulesDir)) && (await isWritableDir(binDir))) {
            // 二进制安装在用户可写的 npm 前缀（如 ~/.local、~/.nvm/...、/opt/homebrew）下时，
            // 显式指定 npm_config_prefix 避免 `codex update` 等调用 `npm install -g` 误写 /usr/lib/node_modules。
            updateEnv.npm_config_prefix = inferredPrefix
            delete updateEnv.NPM_CONFIG_PREFIX
            const withPrefixBin = mergePath(binDir, updateEnv.PATH)
            if (withPrefixBin !== undefined) updateEnv.PATH = withPrefixBin
          } else {
            readonlyDir = nodeModulesDir
          }
        }
      } catch {
        // 真实路径不可解析（如虚拟测试路径）时跳过前缀推断。
      }
      const res = await exec(binPath, updateArgsFor(engine), {
        env: updateEnv,
        timeoutMs: updateTimeoutMs,
        captureStderr: true,
      })
      if (res.error !== undefined || res.code !== 0) {
        const error = formatUpdateError(engine, res, readonlyDir)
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
          error: reason || `${getAgentPlugin(engine).lifecycle.updateCommandDisplay} failed`,
        },
        binPath,
      })
      logger.warn(`system engine ${engine} update threw: ${reason}`)
    }
  }

  async function update(engine: EngineName): Promise<'accepted'> {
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

  async function captureShellEnv(): Promise<CapturedShellEnv> {
    if (isWin) {
      const proxy: Record<string, string> = {}
      for (const name of PROXY_ENV_NAMES) {
        const value = env[name]
        if (value !== undefined && value.length > 0) proxy[name] = value
      }
      const pathValue = env.PATH ?? env.Path
      const npmConfigPrefix = env.npm_config_prefix ?? env.NPM_CONFIG_PREFIX
      return {
        proxy,
        ...(pathValue !== undefined && pathValue.length > 0 ? { path: pathValue } : {}),
        ...(npmConfigPrefix !== undefined && npmConfigPrefix.length > 0 ? { npmConfigPrefix } : {}),
      }
    }
    const shell = loginShell(env)
    const captured = await exec(shell, ['-lic', sentinelScript('env -0')], { env, timeoutMs })
    if (captured.error !== undefined) {
      logger.warn(`shell env capture failed: ${captured.error}`)
      return { proxy: {} }
    }
    const block = betweenSentinels(captured.stdout)
    if (block === null) {
      logger.warn('shell env capture failed: sentinel lines not found')
      return { proxy: {} }
    }
    return parseShellEnv(block)
  }

  function capturedShellEnv(): Promise<CapturedShellEnv> {
    shellEnvCache ??= captureShellEnv().catch(() => ({ proxy: {} }))
    return shellEnvCache
  }

  function proxyEnv(): Promise<Record<string, string>> {
    return capturedShellEnv().then(value => ({ ...value.proxy }))
  }

  function probeAll(): void {
    for (const engine of ENGINE_NAMES) {
      void probe(engine)
    }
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
