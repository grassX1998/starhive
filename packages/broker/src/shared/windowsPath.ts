import { execFile } from 'node:child_process'
import { access, constants as fsConstants, stat } from 'node:fs/promises'
import { join } from 'node:path'

export const WIN_REG_MACHINE_ENV =
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
export const WIN_REG_USER_ENV = 'HKCU\\Environment'

export type WindowsRegistryPathReader = (
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<string[]>

/** 大小写不敏感读取环境变量值（兼容 Windows `Path` / `PATH` / `PATHEXT` 混合大小写）。 */
export function getEnvCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetKey: string,
): string | undefined {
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

/** 读取 Windows 注册表中最新的 Machine + User PATH 目录列表（无需重启常驻服务；不缓存失败结果）。 */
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

/** 去重目录列表（Windows 下大小写不敏感并忽略尾部斜杠）。 */
export function dedupePathDirs(dirs: readonly string[], platform: NodeJS.Platform): string[] {
  const isWin = platform === 'win32'
  const normalizeKey = (dir: string): string =>
    isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '')
  const seen = new Set<string>()
  const out: string[] = []
  for (const rawDir of dirs) {
    const dir = isWin ? rawDir.trim().replace(/^"+|"+$/g, '').trim() : rawDir.trim()
    if (dir.length === 0) continue
    const key = normalizeKey(dir)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

/**
 * 将额外目录合并到环境变量的 PATH 中（幂等去重；Windows 下统一处理 PATH / Path 大小写键）。
 * 默认追加到原 PATH 之后；传入 `prepend: true` 时前置到原 PATH 之前。
 */
export function mergePathIntoEnv(
  base: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  extraDirs: readonly string[],
  options: { prepend?: boolean } = {},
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

  const existingEntries = isWin
    ? splitWindowsPathEntries(existingRaw)
    : existingRaw.split(':').filter(part => part.length > 0)
  const ordered =
    options.prepend === true ? [...extraDirs, ...existingEntries] : [...existingEntries, ...extraDirs]
  const merged = dedupePathDirs(ordered, platform)

  env.PATH = merged.join(sep)
  return env
}
