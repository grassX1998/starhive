import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

import { isNoProxyMatch, isSupportedProxyProtocol, readEnvValue } from './httpProxy.js'

const execFileAsync = promisify(execFile)

const DEFAULT_SYSTEM_PROXY_TTL_MS = 30_000
const DEFAULT_SHELL_PROXY_TTL_MS = 60_000
const DEFAULT_COMMAND_TIMEOUT_MS = 3_000
const BEGIN_SENTINEL = '__STARHIVE_SYS_PROXY_BEGIN__'
const END_SENTINEL = '__STARHIVE_SYS_PROXY_END__'

const PROXY_ENV_KEYS = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
] as const

export interface DetectedSystemProxy {
  httpProxy?: string
  httpsProxy?: string
  socksProxy?: string
  noProxy?: string
}

export type SystemProxyCommandRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<string>

export interface DetectSystemProxyOptions {
  platform?: NodeJS.Platform
  runner?: SystemProxyCommandRunner
  timeoutMs?: number
  bypassCache?: boolean
}

export interface CaptureShellProxyOptions {
  platform?: NodeJS.Platform
  env?: Readonly<Record<string, string | undefined>>
  runner?: SystemProxyCommandRunner
  timeoutMs?: number
  bypassCache?: boolean
}

let cachedSystemProxy: { expiresAt: number; value: DetectedSystemProxy } | null = null
let cachedShellProxy: { expiresAt: number; value: Record<string, string> } | null = null

export function resetSystemProxyCaches(): void {
  cachedSystemProxy = null
  cachedShellProxy = null
}

async function defaultCommandRunner(
  file: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  const { stdout } = await execFileAsync(file, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
  })
  return stdout
}

function defaultLoginShellRunner(
  shell: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false
    const chunks: Buffer[] = []
    let totalBytes = 0
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(shell, [...args], {
        env: process.env,
        stdio: ['ignore', 'pipe', 'ignore'],
        detached: true,
      })
    } catch (error) {
      rejectPromise(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const finish = (err: Error | null, stdout = ''): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err !== null) rejectPromise(err)
      else resolvePromise(stdout)
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // ignore kill error
      }
      finish(new Error(`shell proxy probe timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    timer.unref?.()
    child.stdout?.on('data', (chunk: Buffer) => {
      if (totalBytes >= 512 * 1024) return
      totalBytes += chunk.byteLength
      chunks.push(chunk)
    })
    child.on('error', err => finish(err))
    child.on('close', code => {
      if (code === 0) finish(null, Buffer.concat(chunks).toString('utf8'))
      else finish(new Error(`shell proxy probe exited with code ${String(code)}`))
    })
  })
}

function formatHostPortUrl(scheme: 'http' | 'socks5h', host: string, port: number): string {
  const normalizedHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
  return `${scheme}://${normalizedHost}:${String(port)}`
}

/** 解析 macOS `scutil --proxy` 输出。 */
export function parseMacScutilProxyOutput(stdout: string): DetectedSystemProxy {
  const fields = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    if (line.startsWith('ExceptionsList : <array>')) {
      inExceptions = true
      continue
    }
    if (inExceptions) {
      if (line === '}') {
        inExceptions = false
        continue
      }
      const itemMatch = /^\d+\s*:\s*(.+)$/.exec(line)
      if (itemMatch?.[1] !== undefined) {
        exceptions.push(itemMatch[1].trim())
      }
      continue
    }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (kv?.[1] !== undefined && kv[2] !== undefined) {
      fields.set(kv[1], kv[2].trim())
    }
  }

  const out: DetectedSystemProxy = {}
  const readHostPort = (
    enableKey: string,
    hostKey: string,
    portKey: string,
    scheme: 'http' | 'socks5h',
  ): string | undefined => {
    if (fields.get(enableKey) !== '1') return undefined
    const host = fields.get(hostKey)?.trim()
    const port = Number(fields.get(portKey) ?? '')
    if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return undefined
    return formatHostPortUrl(scheme, host, port)
  }

  const httpProxy = readHostPort('HTTPEnable', 'HTTPProxy', 'HTTPPort', 'http')
  const httpsProxy = readHostPort('HTTPSEnable', 'HTTPSProxy', 'HTTPSPort', 'http')
  const socksProxy = readHostPort('SOCKSEnable', 'SOCKSProxy', 'SOCKSPort', 'socks5h')

  if (httpProxy !== undefined) out.httpProxy = httpProxy
  if (httpsProxy !== undefined) out.httpsProxy = httpsProxy
  if (socksProxy !== undefined) out.socksProxy = socksProxy
  if (exceptions.length > 0) out.noProxy = exceptions.join(',')
  return out
}

function normalizeWindowsProxyValue(raw: string, defaultScheme: 'http' | 'socks5h'): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const withScheme = trimmed.includes('://') ? trimmed : `${defaultScheme}://${trimmed}`
  try {
    const parsed = new URL(withScheme)
    if (!isSupportedProxyProtocol(parsed.protocol) || parsed.hostname === '') return undefined
    return parsed.toString().replace(/\/$/, '')
  } catch {
    return undefined
  }
}

/** 解析 Windows `reg query ...\Internet Settings` 输出。 */
export function parseWindowsRegProxyOutput(stdout: string): DetectedSystemProxy {
  let proxyEnable = false
  let proxyServer = ''
  let proxyOverride = ''

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    const enableMatch = /^ProxyEnable\s+REG_DWORD\s+(0x[0-9a-fA-F]+|\d+)/i.exec(line)
    if (enableMatch?.[1] !== undefined) {
      proxyEnable = Number.parseInt(enableMatch[1], enableMatch[1].startsWith('0x') ? 16 : 10) !== 0
      continue
    }
    const serverMatch = /^ProxyServer\s+REG_SZ\s+(.+)$/i.exec(line)
    if (serverMatch?.[1] !== undefined) {
      proxyServer = serverMatch[1].trim()
      continue
    }
    const overrideMatch = /^ProxyOverride\s+REG_SZ\s+(.+)$/i.exec(line)
    if (overrideMatch?.[1] !== undefined) {
      proxyOverride = overrideMatch[1].trim()
    }
  }

  if (!proxyEnable || proxyServer === '') return {}

  const out: DetectedSystemProxy = {}
  if (proxyServer.includes('=')) {
    for (const part of proxyServer.split(';')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      const key = part.slice(0, idx).trim().toLowerCase()
      const val = part.slice(idx + 1).trim()
      if (key === 'http') {
        const normalized = normalizeWindowsProxyValue(val, 'http')
        if (normalized !== undefined) out.httpProxy = normalized
      } else if (key === 'https') {
        const normalized = normalizeWindowsProxyValue(val, 'http')
        if (normalized !== undefined) out.httpsProxy = normalized
      } else if (key === 'socks' || key === 'socks5') {
        const normalized = normalizeWindowsProxyValue(val, 'socks5h')
        if (normalized !== undefined) out.socksProxy = normalized
      }
    }
  } else {
    const normalized = normalizeWindowsProxyValue(proxyServer, 'http')
    if (normalized !== undefined) {
      if (normalized.startsWith('socks5')) {
        out.socksProxy = normalized
      } else {
        out.httpProxy = normalized
        out.httpsProxy = normalized
      }
    }
  }

  if (proxyOverride !== '') {
    const entries = proxyOverride
      .split(';')
      .map(item => item.trim())
      .filter(item => item !== '' && item.toLowerCase() !== '<local>')
    if (entries.length > 0) out.noProxy = entries.join(',')
  }
  return out
}

/** 探测当前操作系统的系统代理配置（带 30s 进程级缓存，失败安全降级为空对象）。 */
export async function detectSystemProxy(
  options: DetectSystemProxyOptions = {},
): Promise<DetectedSystemProxy> {
  const useCache = options.bypassCache !== true && options.runner === undefined && options.platform === undefined
  const now = Date.now()
  if (useCache && cachedSystemProxy !== null && cachedSystemProxy.expiresAt > now) {
    return { ...cachedSystemProxy.value }
  }

  const platform = options.platform ?? process.platform
  const runner = options.runner ?? defaultCommandRunner
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS

  let detected: DetectedSystemProxy = {}
  try {
    if (platform === 'darwin') {
      const stdout = await runner('scutil', ['--proxy'], timeoutMs)
      detected = parseMacScutilProxyOutput(stdout)
    } else if (platform === 'win32') {
      const stdout = await runner(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        timeoutMs,
      )
      detected = parseWindowsRegProxyOutput(stdout)
    }
  } catch {
    detected = {}
  }

  if (useCache) {
    cachedSystemProxy = { expiresAt: now + DEFAULT_SYSTEM_PROXY_TTL_MS, value: detected }
  }
  return { ...detected }
}

function extractSentinelBlock(stdout: string): string | null {
  const begin = stdout.indexOf(`${BEGIN_SENTINEL}\n`)
  if (begin < 0) return null
  const start = begin + BEGIN_SENTINEL.length + 1
  const end = stdout.indexOf(`\n${END_SENTINEL}`, start)
  if (end < 0) return null
  return stdout.slice(start, end)
}

/**
 * 探测用户交互登录 shell 的代理环境变量（解决 systemd / LaunchDaemon 下常驻服务不继承 ~/.zshrc / ~/.bashrc 代理变量的问题）。
 */
export async function captureLoginShellProxyEnv(
  options: CaptureShellProxyOptions = {},
): Promise<Record<string, string>> {
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return {}

  const useCache = options.bypassCache !== true && options.runner === undefined && options.platform === undefined
  const now = Date.now()
  if (useCache && cachedShellProxy !== null && cachedShellProxy.expiresAt > now) {
    return { ...cachedShellProxy.value }
  }

  const env = options.env ?? process.env
  const shell = env.SHELL !== undefined && env.SHELL.trim() !== '' ? env.SHELL.trim() : '/bin/sh'
  const timeoutMs = options.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS
  const runner = options.runner ?? defaultLoginShellRunner
  const script = `printf '\\n%s\\n' '${BEGIN_SENTINEL}'; env -0; printf '\\n%s\\n' '${END_SENTINEL}'`

  const captured: Record<string, string> = {}
  try {
    const stdout = await runner(shell, ['-lic', script], timeoutMs)
    const block = extractSentinelBlock(stdout)
    if (block !== null) {
      for (const entry of block.split('\0')) {
        const idx = entry.indexOf('=')
        if (idx <= 0) continue
        const key = entry.slice(0, idx)
        const val = entry.slice(idx + 1).trim()
        if (val !== '' && (PROXY_ENV_KEYS as readonly string[]).includes(key)) {
          captured[key] = val
        }
      }
    }
  } catch {
    // 探测失败视作无登录 shell 代理，绝不阻断主请求。
  }

  if (useCache) {
    cachedShellProxy = { expiresAt: now + DEFAULT_SHELL_PROXY_TTL_MS, value: captured }
  }
  return { ...captured }
}

/** 根据目标 URL 协议从探测到的 OS 系统代理中挑选匹配代理（遵守例外列表）。 */
export function resolveSystemProxyForUrl(
  targetUrl: string,
  systemProxy: DetectedSystemProxy,
): string | undefined {
  const parsed = new URL(targetUrl)
  if (isNoProxyMatch(parsed.hostname, systemProxy.noProxy)) return undefined
  const candidate =
    parsed.protocol === 'https:'
      ? systemProxy.httpsProxy ?? systemProxy.httpProxy ?? systemProxy.socksProxy
      : systemProxy.httpProxy ?? systemProxy.socksProxy
  if (candidate === undefined) return undefined
  try {
    const parsedProxy = new URL(candidate)
    return isSupportedProxyProtocol(parsedProxy.protocol) ? candidate : undefined
  } catch {
    return undefined
  }
}

/** 判断给定 env 对象中是否已配置任一代理变量。 */
export function hasAnyProxyEnv(env: Readonly<Record<string, string | undefined>> | undefined): boolean {
  return (
    readEnvValue(
      env,
      'https_proxy',
      'HTTPS_PROXY',
      'http_proxy',
      'HTTP_PROXY',
      'all_proxy',
      'ALL_PROXY',
    ) !== undefined
  )
}
