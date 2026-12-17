import { execFile } from 'node:child_process'
import { access, constants as fsConstants, stat } from 'node:fs/promises'
import { join } from 'node:path'

import type { DeviceTools } from '@starhive/protocol'

import {
  getEnvCaseInsensitive,
  readWindowsRegistryPathDirs,
  splitWindowsPathEntries,
  type WindowsRegistryPathReader,
} from './shared/windowsPath.js'

export interface DetectToolsOptions {
  /** 检测用环境；默认 process.env。PATH/SHELL 取自这里。 */
  env?: NodeJS.ProcessEnv
  /** 单个探测命令的超时，默认 3s。 */
  timeoutMs?: number
  /** 运行平台；默认 process.platform（测试可注入）。 */
  platform?: NodeJS.Platform
  /** 可选：自定义读取 Windows 注册表最新 PATH（测试可注入以隔离宿主机）。 */
  readWindowsRegistryPath?: WindowsRegistryPathReader
}

const TOOL_NAMES = ['codex', 'claude', 'opencode', 'agy'] as const

type ToolName = (typeof TOOL_NAMES)[number]

const DEFAULT_WIN_PATHEXT = ['.COM', '.EXE', '.BAT', '.CMD']

function windowsPathExts(env: NodeJS.ProcessEnv): string[] {
  const raw = getEnvCaseInsensitive(env, 'PATHEXT')
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_WIN_PATHEXT
  const exts = raw
    .split(';')
    .map(ext => ext.trim())
    .filter(ext => ext.length > 0)
    .map(ext => (ext.startsWith('.') ? ext : `.${ext}`))
  return exts.length > 0 ? exts : DEFAULT_WIN_PATHEXT
}

async function existsWindowsToolInDirs(
  name: ToolName,
  dirs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (dirs.length === 0) return false
  const exts = windowsPathExts(env)
  const seen = new Set<string>()
  for (const dir of dirs) {
    const trimmed = dir.trim()
    if (trimmed.length === 0) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    for (const ext of [...exts, ...exts.map(e => e.toLowerCase()), '']) {
      const candidate = join(trimmed, `${name}${ext}`)
      try {
        const info = await stat(candidate)
        if (!info.isFile()) continue
        await access(candidate, fsConstants.F_OK)
        return true
      } catch {
        // continue
      }
    }
  }
  return false
}

async function commandExistsWindows(
  name: ToolName,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  getRegistryDirs: () => Promise<string[]>,
): Promise<boolean> {
  const fromWhere = await new Promise<boolean>(resolve => {
    execFile('where.exe', [name], { env, timeout: timeoutMs, windowsHide: true }, error =>
      resolve(error === null),
    )
  })
  if (fromWhere) return true
  const processDirs = splitWindowsPathEntries(getEnvCaseInsensitive(env, 'PATH'))
  if (await existsWindowsToolInDirs(name, processDirs, env)) return true
  const registryDirs = await getRegistryDirs()
  return existsWindowsToolInDirs(name, registryDirs, env)
}

function commandExists(
  name: ToolName,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  platform: NodeJS.Platform,
  getRegistryDirs: () => Promise<string[]>,
): Promise<boolean> {
  if (platform === 'win32') {
    return commandExistsWindows(name, env, timeoutMs, getRegistryDirs)
  }
  // 用登录 shell 的 PATH（~/.bash_profile 等可能补充用户级 bin），与用户手工执行一致。
  const shell = env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
  return new Promise(resolve => {
    execFile(
      shell,
      ['-lc', `command -v ${name} >/dev/null 2>&1`],
      { env, timeout: timeoutMs, killSignal: 'SIGKILL' },
      error => resolve(error === null),
    )
  })
}

/**
 * 检测设备上可用的 agent 工具：`codex` / `claude` / `opencode` / `agy` 是否在登录 shell（Windows 为 PATH/where.exe）中可用。
 * 超时、shell 不存在等一律视为不可用，不抛错（hello 不能被工具检测拖垮）。
 */
export async function detectTools(options: DetectToolsOptions = {}): Promise<DeviceTools> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 3_000
  const platform = options.platform ?? process.platform
  const readRegistry = options.readWindowsRegistryPath ?? readWindowsRegistryPathDirs
  let registryPromise: Promise<string[]> | null = null
  const getRegistryDirs = (): Promise<string[]> => {
    registryPromise ??= readRegistry(env, timeoutMs).catch(() => [])
    return registryPromise
  }
  const [codex = false, claude = false, opencode = false, agy = false] = await Promise.all(
    TOOL_NAMES.map(name => commandExists(name, env, timeoutMs, platform, getRegistryDirs)),
  )
  return { codex, claude, opencode, agy }
}
