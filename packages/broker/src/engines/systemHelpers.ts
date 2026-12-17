import { spawn } from 'node:child_process'
import { constants as fsConstants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { delimiter, join } from 'node:path'

import { getAgentPlugin, type EngineName } from '@starhive/protocol'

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

/** 抽取的交互登录 shell 环境片段（代理、PATH 与 npm 前缀）。 */
export interface CapturedShellEnv {
  proxy: Record<string, string>
  path?: string
  npmConfigPrefix?: string
}

const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024
const BEGIN_SENTINEL = '__STARHIVE_PROBE_BEGIN__'
const END_SENTINEL = '__STARHIVE_PROBE_END__'
const VERSION_PATTERN = /\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/i
const WIN_ABS_PATH_RE = /^(?:[A-Za-z]:[\\/]|\\\\)/
const WIN_EXEC_EXT_RE = /\.(?:exe|cmd|bat|com)$/i
const ANSI_ESCAPE_RE = /\u001b\[[0-9;]*[A-Za-z]/g
const SECRET_BEARER_RE = /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi
const SECRET_KV_RE = /((?:api[_-]?key|token|secret|password)\s*[:=]\s*)[^\s,;]+/gi
const PERMISSION_ERROR_RE = /\bEACCES\b|permission denied|insufficient permissions/i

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

export function binaryNameFor(engine: EngineName): string {
  return getAgentPlugin(engine).lifecycle.binary
}

export function updateArgsFor(engine: EngineName): readonly string[] {
  return getAgentPlugin(engine).lifecycle.updateArgs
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
export function parseShellEnv(block: string): CapturedShellEnv {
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
export function mergePath(primary?: string, fallback?: string, sep = delimiter): string | undefined {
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

export function pickWindowsWhereCandidate(stdout: string): string | undefined {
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

export async function findExecutableInPath(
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
    const cleaned = isWin ? dir.trim().replace(/^"+|"+$/g, '').trim() : dir.trim()
    if (cleaned.length === 0) continue
    const key = isWin ? cleaned.replace(/[\\/]+$/, '').toLowerCase() : cleaned
    if (seen.has(key)) continue
    seen.add(key)
    for (const suffix of suffixes) {
      const candidate = join(cleaned, `${name}${suffix}`)
      if (await isExecutableFile(candidate, isWin)) return candidate
    }
  }
  return undefined
}

export async function isWritableDir(dirPath: string): Promise<boolean> {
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

export function loginShell(env: NodeJS.ProcessEnv): string {
  return env.SHELL !== undefined && env.SHELL.length > 0 ? env.SHELL : '/bin/sh'
}

export function sentinelScript(body: string): string {
  return `printf '\\n%s\\n' '${BEGIN_SENTINEL}'; ${body}; printf '\\n%s\\n' '${END_SENTINEL}'`
}

export function sanitizeUpdateError(raw: string): string {
  const cleaned = raw
    .replace(ANSI_ESCAPE_RE, '')
    .replace(/[\r\n]+/g, ' ')
    .replace(SECRET_BEARER_RE, '$1***')
    .replace(SECRET_KV_RE, '$1***')
    .trim()
  return cleaned.length > 500 ? `${cleaned.slice(0, 499)}…` : cleaned
}

function permissionErrorHint(engine: EngineName, readonlyDir?: string): string {
  const binary = binaryNameFor(engine)
  const where = readonlyDir !== undefined ? `（${readonlyDir}）` : ''
  if (engine === 'claude') {
    return `权限不足：${binary} 安装在系统只读目录${where}，broker 无 sudo 权限。建议在设备终端执行 \`claude install\` 切换到用户级安装，或手动 sudo 更新。详情：`
  }
  return `权限不足：${binary} 安装在系统只读目录${where}，broker 无 sudo 权限。建议在设备终端改用用户级安装（如 \`npm config set prefix ~/.local\` 后重装），或手动 sudo 更新。详情：`
}

export function formatUpdateError(engine: EngineName, res: SystemExecResult, readonlyDir?: string): string {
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
