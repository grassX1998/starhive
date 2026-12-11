import { execFile } from 'node:child_process'
import { access, constants as fsConstants, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { GitError } from './env.js'

const DEFAULT_LOCATE_TIMEOUT_MS = 3_000
const DEFAULT_WIN_PATHEXT = ['.EXE', '.CMD', '.BAT', '.COM']

const WIN_REG_MACHINE_ENV = 'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
const WIN_REG_USER_ENV = 'HKCU\\Environment'

export interface LocatedGit {
  /** 解析到的 git 可执行文件绝对路径。 */
  binary: string
  /** Windows 下需补充到子进程 PATH 的目录列表（含 git 所在目录及刷新后的注册表 PATH）。 */
  extraPathDirs: string[]
}

export type WindowsRegistryPathReader = (
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<string[]>

export interface LocateGitOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  timeoutMs?: number
  /** 可选：自定义读取 Windows 注册表最新 PATH（默认查询 HKLM/HKCU；测试可注入）。 */
  readWindowsRegistryPath?: WindowsRegistryPathReader
  /** 可选：覆盖 Windows 常见 Git 安装目录列表（测试可注入以隔离宿主机环境）。 */
  windowsCommonGitDirs?: readonly string[]
  /** 可选：自定义 where.exe 探测（测试可注入）。 */
  execWhereWindows?: (env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<string | null>
}

function shellOf(env: NodeJS.ProcessEnv): string {
  return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string | undefined {
  const direct = env[targetKey]
  if (direct !== undefined) return direct
  const lower = targetKey.toLowerCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && value !== undefined) return value
  }
  return undefined
}

/** 展开 Windows 注册表 REG_EXPAND_SZ 中的 `%VAR%` 占位符（大小写不敏感）。 */
export function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv): string {
  const lowerMap = new Map<string, string>()
  for (const [key, val] of Object.entries(env)) {
    if (val !== undefined) lowerMap.set(key.toLowerCase(), val)
  }
  return value.replace(/%([^%]+)%/g, (full, name: string) => {
    const resolved = lowerMap.get(name.toLowerCase())
    return resolved !== undefined ? resolved : full
  })
}

/** 解析 Windows `reg query ... /v Path` 输出中的 Path 字符串。 */
export function parseWindowsRegPathOutput(stdout: string): string | null {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/i.exec(rawLine)
    if (match?.[1] !== undefined) {
      const value = match[1].trim()
      if (value.length > 0) return value
    }
  }
  return null
}

/** 拆分并去重 Windows `;` 分隔的 PATH 目录，去除外层引号与空项。 */
export function splitWindowsPathEntries(rawPath: string | undefined): string[] {
  if (rawPath === undefined || rawPath.length === 0) return []
  const seen = new Set<string>()
  const dirs: string[] = []
  for (const part of rawPath.split(';')) {
    const cleaned = part.trim().replace(/^"+|"+$/g, '').trim()
    if (cleaned.length === 0) continue
    const key = cleaned.replace(/[\\/]+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    dirs.push(cleaned)
  }
  return dirs
}

function parseWindowsPathext(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvCaseInsensitive(env, 'PATHEXT')
  const parsed =
    raw !== undefined && raw.trim().length > 0
      ? raw
          .split(';')
          .map(ext => ext.trim())
          .filter(ext => ext.length > 0)
          .map(ext => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`))
      : DEFAULT_WIN_PATHEXT.map(ext => ext.toLowerCase())
  // 优先匹配 .exe，避免同目录同时存在 git.cmd / git.exe 时选错包装脚本。
  const ordered = ['.exe', ...parsed.filter(ext => ext !== '.exe')]
  return [...new Set(ordered)]
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    await access(filePath, fsConstants.F_OK)
    return true
  } catch {
    return false
  }
}

async function findGitInWindowsDirs(
  dirs: readonly string[],
  exts: readonly string[],
): Promise<string | null> {
  const seen = new Set<string>()
  for (const dir of dirs) {
    const cleaned = dir.trim().replace(/^"+|"+$/g, '').trim()
    if (cleaned.length === 0) continue
    const key = cleaned.replace(/[\\/]+$/, '').toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    for (const ext of exts) {
      const candidate = join(cleaned, `git${ext}`)
      if (await isExistingFile(candidate)) return candidate
    }
  }
  return null
}

/** 返回 Windows 常见 Git 安装目录（用于服务启动后新装 Git 且注册表查询不可用时的回退）。 */
export function defaultWindowsCommonGitDirs(env: NodeJS.ProcessEnv): string[] {
  const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles') ?? 'C:\\Program Files'
  const programFilesX86 =
    getEnvCaseInsensitive(env, 'ProgramFiles(x86)') ?? 'C:\\Program Files (x86)'
  const localAppData = getEnvCaseInsensitive(env, 'LOCALAPPDATA')
  const userProfile = getEnvCaseInsensitive(env, 'USERPROFILE')
  const programData = getEnvCaseInsensitive(env, 'ProgramData') ?? 'C:\\ProgramData'

  const dirs: string[] = [
    join(programFiles, 'Git', 'cmd'),
    join(programFiles, 'Git', 'bin'),
    join(programFilesX86, 'Git', 'cmd'),
    join(programFilesX86, 'Git', 'bin'),
  ]
  if (localAppData !== undefined && localAppData.length > 0) {
    dirs.push(join(localAppData, 'Programs', 'Git', 'cmd'))
    dirs.push(join(localAppData, 'Programs', 'Git', 'bin'))
  } else if (userProfile !== undefined && userProfile.length > 0) {
    dirs.push(join(userProfile, 'AppData', 'Local', 'Programs', 'Git', 'cmd'))
    dirs.push(join(userProfile, 'AppData', 'Local', 'Programs', 'Git', 'bin'))
  }
  if (userProfile !== undefined && userProfile.length > 0) {
    dirs.push(join(userProfile, 'scoop', 'shims'))
  }
  dirs.push(join(programData, 'chocolatey', 'bin'))
  return dirs
}

function queryRegPathKey(
  regBinary: string,
  key: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise(resolve => {
    execFile(
      regBinary,
      ['query', key, '/v', 'Path'],
      { env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          resolve(null)
          return
        }
        resolve(parseWindowsRegPathOutput(stdout))
      },
    )
  })
}

/** 读取 Windows 注册表中最新的 Machine + User PATH 目录列表（无需重启常驻服务）。 */
export async function readWindowsRegistryPathDirs(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string[]> {
  const systemRoot = getEnvCaseInsensitive(env, 'SystemRoot') ?? getEnvCaseInsensitive(env, 'WINDIR')
  const regBinary =
    systemRoot !== undefined && systemRoot.length > 0
      ? join(systemRoot, 'System32', 'reg.exe')
      : 'reg.exe'
  const effectiveReg = (await isExistingFile(regBinary)) ? regBinary : 'reg.exe'

  const [machineRaw, userRaw] = await Promise.all([
    queryRegPathKey(effectiveReg, WIN_REG_MACHINE_ENV, env, timeoutMs),
    queryRegPathKey(effectiveReg, WIN_REG_USER_ENV, env, timeoutMs),
  ])

  const combined: string[] = []
  const seen = new Set<string>()
  for (const raw of [machineRaw, userRaw]) {
    if (raw === null) continue
    const expanded = expandWindowsEnvVars(raw, env)
    for (const dir of splitWindowsPathEntries(expanded)) {
      const key = dir.replace(/[\\/]+$/, '').toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      combined.push(dir)
    }
  }
  return combined
}

function defaultExecWhereWindows(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<string | null> {
  return new Promise(resolve => {
    execFile(
      'where.exe',
      ['git'],
      { env, timeout: timeoutMs, windowsHide: true, encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          resolve(null)
          return
        }
        const candidates = stdout
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(line => line.length > 0)
        if (candidates.length === 0) {
          resolve(null)
          return
        }
        const preferred =
          candidates.find(line => line.toLowerCase().endsWith('.exe')) ??
          candidates.find(line => line.toLowerCase().endsWith('.cmd')) ??
          candidates[0]
        resolve(preferred ?? null)
      },
    )
  })
}

/**
 * 将额外目录合并到环境变量的 PATH 中（幂等去重；Windows 下统一处理 PATH / Path 大小写键）。
 */
export function mergePathIntoEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraDirs: readonly string[],
): NodeJS.ProcessEnv {
  if (extraDirs.length === 0) return { ...base }
  const env: NodeJS.ProcessEnv = { ...base }
  const isWin = platform === 'win32'
  const sep = isWin ? ';' : ':'

  let existingRaw = ''
  if (isWin) {
    for (const [key, value] of Object.entries(env)) {
      if (key.toLowerCase() === 'path') {
        if (existingRaw.length === 0 && value !== undefined) existingRaw = value
        delete env[key]
      }
    }
  } else {
    existingRaw = env.PATH ?? ''
  }

  const normalizeKey = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '')

  const existingEntries = isWin
    ? splitWindowsPathEntries(existingRaw)
    : existingRaw.split(':').filter(part => part.length > 0)
  const seen = new Set(existingEntries.map(normalizeKey))
  const merged = [...existingEntries]

  for (const rawDir of extraDirs) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '').trim()
    if (dir.length === 0) continue
    const key = normalizeKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(dir)
  }

  env.PATH = merged.join(sep)
  return env
}

async function locateGitWindows(
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  options: LocateGitOptions,
): Promise<LocatedGit> {
  const exts = parseWindowsPathext(env)

  // 1. 先检查当前进程 PATH（最快路径，无子进程开销）
  const processPathDirs = splitWindowsPathEntries(getEnvCaseInsensitive(env, 'PATH'))
  const inProcessPath = await findGitInWindowsDirs(processPathDirs, exts)
  if (inProcessPath !== null) {
    return { binary: inProcessPath, extraPathDirs: [dirname(inProcessPath)] }
  }

  // 2. 动态读取 Windows 注册表最新 Machine / User PATH（解决服务运行期间新装 Git 无需重启）
  const readRegistry = options.readWindowsRegistryPath ?? readWindowsRegistryPathDirs
  const registryDirs = await readRegistry(env, timeoutMs).catch(() => [])
  if (registryDirs.length > 0) {
    const inRegistryPath = await findGitInWindowsDirs(registryDirs, exts)
    if (inRegistryPath !== null) {
      return {
        binary: inRegistryPath,
        extraPathDirs: [dirname(inRegistryPath), ...registryDirs],
      }
    }
  }

  // 3. 回退扫描常见 Git 安装路径（winget / Git for Windows / Scoop / Chocolatey）
  const commonDirs = options.windowsCommonGitDirs ?? defaultWindowsCommonGitDirs(env)
  const inCommonDirs = await findGitInWindowsDirs(commonDirs, exts)
  if (inCommonDirs !== null) {
    return {
      binary: inCommonDirs,
      extraPathDirs: [dirname(inCommonDirs), ...registryDirs],
    }
  }

  // 4. 最终回退 where.exe（使用合并了注册表 PATH 的环境，兼容应用执行别名等场景）
  const execWhere = options.execWhereWindows ?? defaultExecWhereWindows
  const whereEnv = mergePathIntoEnv(env, 'win32', registryDirs)
  const fromWhere = await execWhere(whereEnv, timeoutMs).catch(() => null)
  if (fromWhere !== null && (await isExistingFile(fromWhere))) {
    return {
      binary: fromWhere,
      extraPathDirs: [dirname(fromWhere), ...registryDirs],
    }
  }

  throw new GitError(
    'SERVICE_UNAVAILABLE',
    '设备上未安装 git（PATH、系统注册表与常见安装目录中均找不到）',
  )
}

function locateGitPosix(env: NodeJS.ProcessEnv, timeoutMs: number): Promise<LocatedGit> {
  return new Promise<LocatedGit>((resolvePromise, reject) => {
    execFile(
      shellOf(env),
      ['-lc', 'command -v git'],
      { env, timeout: timeoutMs, killSignal: 'SIGKILL', encoding: 'utf8' },
      (error, stdout) => {
        if (error !== null) {
          reject(new GitError('SERVICE_UNAVAILABLE', '设备上未安装 git（登录 shell 中找不到）'))
          return
        }
        const found = stdout
          .split('\n')
          .map(line => line.trim())
          .find(line => line.length > 0)
        if (found === undefined) {
          reject(new GitError('SERVICE_UNAVAILABLE', '设备上未安装 git（登录 shell 中找不到）'))
          return
        }
        resolvePromise({ binary: found, extraPathDirs: [] })
      },
    )
  })
}

/**
 * 跨平台定位 git 可执行文件：
 * - POSIX：通过用户登录 shell 执行 `command -v git`；
 * - Windows：不依赖 `/bin/sh`，依次探测进程 PATH、注册表最新 Machine/User PATH、
 *   常见 Git 安装目录与 `where.exe`，支持运行中服务免重启发现新安装的 Git。
 */
export function locateGitBinary(options: LocateGitOptions = {}): Promise<LocatedGit> {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const timeoutMs = Math.max(1, Math.trunc(options.timeoutMs ?? DEFAULT_LOCATE_TIMEOUT_MS))
  if (platform === 'win32') {
    return locateGitWindows(env, timeoutMs, options)
  }
  return locateGitPosix(env, timeoutMs)
}
