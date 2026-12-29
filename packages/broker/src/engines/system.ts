import { realpath } from 'node:fs/promises'
import { delimiter, dirname, join, win32 } from 'node:path'

import { ENGINE_NAMES, getAgentPlugin, type EngineName, type EngineStatus } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  dedupePathDirs,
  getEnvCaseInsensitive,
  mergePathIntoEnv,
  readWindowsRegistryPathDirs,
  type WindowsRegistryPathReader,
} from '../shared/windowsPath.js'
import { EngineError } from './installer.js'
import {
  PROXY_ENV_NAMES,
  betweenSentinels,
  binaryNameFor,
  defaultSystemExec,
  findExecutableInPath,
  formatUpdateError,
  inferNpmPrefixFromBinPath,
  isWritableDir,
  loginShell,
  mergePath,
  parseProxyEnv,
  parseShellEnv,
  parseVersion,
  pickWindowsWhereCandidate,
  sanitizeUpdateError,
  sentinelScript,
  updateArgsFor,
  type CapturedShellEnv,
  type SystemExec,
  type SystemExecResult,
} from './systemHelpers.js'

export {
  PROXY_ENV_NAMES,
  betweenSentinels,
  defaultSystemExec,
  inferNpmPrefixFromBinPath,
  parseProxyEnv,
  parseVersion,
  type SystemExec,
  type SystemExecResult,
}

/**
 * 统一系统引擎探测与自更新（四引擎统一为本机系统 CLI）：
 * codex / opencode / agy / dsh / omo 均由设备自行安装并通过各自原生命令自更新，broker 只探测、不下载 npm 锁表。
 *
 * - 路径：POSIX 经登录 shell 执行 `command -v <binary>`；Windows 先经 `where.exe` 与当前 `PATH` 查找，
 *   未命中时动态读取注册表最新 Machine/User `PATH`（不缓存失败结果）并透传 `extraPathDirs` 供子进程启动。
 * - 版本：`<binPath> --version` 首个 `x.y.z`。找到即 `{status:'ready', activeVersion}`，
 *   否则 `{status:'missing'}`；探测出错（超时、版本不可解析）在 `error` 写面向人的原因。
 * - 代理：POSIX 用交互登录 shell（`$SHELL -lic`，无 TTY、stdin /dev/null、5 s 超时）在哨兵间 `env -0` 抽取
 *   `http_proxy/https_proxy/all_proxy/no_proxy`（大小写两种）；进程级缓存，失败视为无代理。
 * - 启动时探测全部引擎，之后每 10 分钟与每次 `resolveRuntime(engine)` 各重探一次；
 *   同时对同一引擎只有一个探测在途，变化经 `onStatus` 交给 `EngineManager.setSystemStatus`（再经 engines.status 上报）。
 */

export interface SystemProbeResult {
  status: EngineStatus
  /** ready 时的绝对路径。 */
  binPath?: string
  /** Windows 注册表刷新等探测阶段发现的额外 PATH 目录（供子进程启动透传）。 */
  extraPathDirs?: string[]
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
  /** 可选：自定义读取 Windows 注册表最新 PATH（测试可注入以隔离宿主机）。 */
  readWindowsRegistryPath?: WindowsRegistryPathReader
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

export function createSystemEngineProbe(options: SystemEngineProbeOptions = {}): SystemEngineProbe {
  const env = options.env ?? process.env
  const exec = options.exec ?? defaultSystemExec
  const isWin = (options.platform ?? process.platform) === 'win32'
  const pathSep = isWin ? ';' : delimiter
  const dirOf = (p: string): string => (isWin ? win32.dirname(p) : dirname(p))
  const readWinRegistryPath = options.readWindowsRegistryPath ?? readWindowsRegistryPathDirs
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
    let extraPathDirs: string[] | undefined
    let registryQueried = false
    const pathext = isWin ? getEnvCaseInsensitive(env, 'PATHEXT') : undefined
    const basePath = isWin ? getEnvCaseInsensitive(env, 'PATH') : (env.PATH ?? env.Path)

    if (isWin) {
      const located = await exec('where.exe', [name], { env, timeoutMs })
      if (located.error === undefined && located.code === 0) {
        binPath = pickWindowsWhereCandidate(located.stdout)
      }
      if (binPath === undefined) {
        binPath = await findExecutableInPath(name, basePath, true, pathext)
      }
      if (binPath === undefined) {
        // 服务运行期间新装 CLI 并写入 HKLM/HKCU 注册表 PATH 时，动态刷新免重启发现（不缓存失败结果）。
        registryQueried = true
        const registryDirs = await readWinRegistryPath(env, timeoutMs).catch(() => [])
        if (registryDirs.length > 0) {
          binPath = await findExecutableInPath(name, registryDirs.join(';'), true, pathext)
          if (binPath === undefined) {
            const refreshedEnv = mergePathIntoEnv(env, 'win32', registryDirs)
            const retryLocated = await exec('where.exe', [name], { env: refreshedEnv, timeoutMs })
            if (retryLocated.error === undefined && retryLocated.code === 0) {
              binPath = pickWindowsWhereCandidate(retryLocated.stdout)
            }
          }
          if (binPath !== undefined) {
            extraPathDirs = dedupePathDirs([dirOf(binPath), ...registryDirs], 'win32')
          }
        }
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

    const baseVersionEnv: NodeJS.ProcessEnv = isWin
      ? extraPathDirs !== undefined && extraPathDirs.length > 0
        ? mergePathIntoEnv(env, 'win32', extraPathDirs)
        : env
      : resolvedShellEnv?.path !== undefined
        ? { ...env, PATH: mergePath(dirname(binPath), mergePath(resolvedShellEnv.path, basePath, pathSep), pathSep) }
        : env
    let attempt = await runVersion(baseVersionEnv)
    if (isWin && attempt.version === undefined && !registryQueried) {
      // 包装脚本（如 npm .cmd）在旧 PATH 中，但其依赖的 node.exe 刚写入新注册表 PATH 时补齐重试。
      registryQueried = true
      const registryDirs = await readWinRegistryPath(env, timeoutMs).catch(() => [])
      if (registryDirs.length > 0) {
        const candidateDirs = dedupePathDirs([dirOf(binPath), ...registryDirs], 'win32')
        attempt = await runVersion(mergePathIntoEnv(env, 'win32', candidateDirs))
        if (attempt.version !== undefined) extraPathDirs = candidateDirs
      }
    } else if (!isWin && attempt.version === undefined && resolvedShellEnv === undefined) {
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
    return {
      status: { status: 'ready', activeVersion: attempt.version },
      binPath,
      ...(extraPathDirs !== undefined && extraPathDirs.length > 0 ? { extraPathDirs } : {}),
    }
  }

  function current(engine: EngineName): SystemProbeResult {
    const result = results.get(engine)
    if (result === undefined) return { status: { status: 'missing' } }
    return {
      ...result,
      status: { ...result.status },
      ...(result.extraPathDirs !== undefined ? { extraPathDirs: [...result.extraPathDirs] } : {}),
    }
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
      const knownExtraDirs = results.get(engine)?.extraPathDirs ?? []
      let updateEnv: NodeJS.ProcessEnv = { ...env, ...shellEnv.proxy }
      if (isWin) {
        updateEnv = mergePathIntoEnv(updateEnv, 'win32', [dirOf(binPath), ...knownExtraDirs], { prepend: true })
      } else {
        const mergedPath = mergePath(dirname(binPath), mergePath(shellEnv.path, env.PATH))
        if (mergedPath !== undefined) updateEnv.PATH = mergedPath
      }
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
      const pathValue = getEnvCaseInsensitive(env, 'PATH')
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
