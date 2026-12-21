import { execFile } from 'node:child_process'
import { join } from 'node:path'

import type { TailnetInfo } from '@starhive/protocol'

export interface DetectTailnetOptions {
  /** 命令环境；默认 process.env。 */
  env?: NodeJS.ProcessEnv
  /** 超时，默认 2s（每个候选单独计时）。 */
  timeoutMs?: number
  /** 平台判定；默认 process.platform。测试可注入 darwin。 */
  platform?: NodeJS.Platform
  /** PATH 里找不到 tailscale 时依次尝试的绝对路径；默认 macOS 用 /usr/local/bin。 */
  fallbackPaths?: readonly string[]
  /** 默认 socket 连不上时的兜底 socket；默认 macOS 用 /var/run/tailscaled.socket。 */
  fallbackSocketPath?: string
}

interface TailscaleStatusSelf {
  HostName?: unknown
  DNSName?: unknown
  TailscaleIPs?: unknown
}

interface TailscaleCandidate {
  command: string
  args: string[]
}

function getEnvCaseInsensitive(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const direct = env[key]
  if (direct !== undefined) return direct
  const lower = key.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && v !== undefined) return v
  }
  return undefined
}

function defaultCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): TailscaleCandidate[] {
  const base = ['status', '--json']
  const candidates: TailscaleCandidate[] = [{ command: 'tailscale', args: base }]
  if (platform === 'darwin') {
    candidates.push({ command: '/usr/local/bin/tailscale', args: base })
    // daemon 的 socket 不在默认位置时（例如安装方式不同），显式指定兜底。
    candidates.push({
      command: 'tailscale',
      args: [...base, '--socket', '/var/run/tailscaled.socket'],
    })
  } else if (platform === 'win32') {
    const programFiles = getEnvCaseInsensitive(env, 'ProgramFiles') ?? 'C:\\Program Files'
    const programFilesX86 = getEnvCaseInsensitive(env, 'ProgramFiles(x86)')
    candidates.push({ command: join(programFiles, 'Tailscale', 'tailscale.exe'), args: base })
    if (programFilesX86 !== undefined && programFilesX86 !== programFiles) {
      candidates.push({ command: join(programFilesX86, 'Tailscale', 'tailscale.exe'), args: base })
    }
  }
  return candidates
}

function parseStatus(stdout: string): TailnetInfo | null {
  try {
    const parsed = JSON.parse(stdout) as { Self?: TailscaleStatusSelf }
    const self = parsed.Self
    if (typeof self !== 'object' || self === null) return null
    const ips = Array.isArray(self.TailscaleIPs)
      ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === 'string' && ip !== '')
      : []
    const ip = ips[0]
    const rawName =
      typeof self.HostName === 'string' && self.HostName !== ''
        ? self.HostName
        : typeof self.DNSName === 'string'
          ? self.DNSName.replace(/\.$/, '')
          : ''
    if (ip === undefined || rawName === '') return null
    return { ip, name: rawName }
  } catch {
    return null
  }
}

function runCandidate(
  candidate: TailscaleCandidate,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<TailnetInfo | null> {
  return new Promise(resolve => {
    execFile(
      candidate.command,
      candidate.args,
      { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(null)
          return
        }
        resolve(parseStatus(stdout))
      },
    )
  })
}

/**
 * 判断 IP 字符串是否为回环地址（127.0.0.0/8、::1、0:0:0:0:0:0:0:1 及 ::ffff:127.*）。
 * 用于防止冷启动仅监听回环口时把 127.0.0.1 写入 NS4 lanIps 或被目录回退选为跨机拨号地址。
 */
export function isLoopbackIp(ip: string): boolean {
  const trimmed = ip.trim().toLowerCase()
  if (trimmed === '') return false
  if (trimmed === '::1' || trimmed === '0:0:0:0:0:0:0:1') return true
  if (/^127(?:\.\d{1,3}){3}$/.test(trimmed)) return true
  if (/^(?:::ffff:|0:0:0:0:0:ffff:)127(?:\.\d{1,3}){3}$/.test(trimmed)) return true
  return false
}

/** 过滤列表中的回环地址，仅保留可跨机路由的地址。 */
export function filterNonLoopbackIps(ips: readonly string[]): string[] {
  return ips.filter(ip => !isLoopbackIp(ip))
}

/**
 * 读取 `tailscale status --json` 的 Self。
 * 命令不存在、未安装、未入网、超时或输出不可解析时返回 null，绝不让 hello 失败。
 *
 * macOS 上依次尝试：PATH 里的 `tailscale` → `/usr/local/bin/tailscale` →
 * 默认 socket 失败时再带 `--socket /var/run/tailscaled.socket`。
 */
export async function detectTailnet(options: DetectTailnetOptions = {}): Promise<TailnetInfo | null> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 2_000
  const platform = options.platform ?? process.platform
  const candidates = defaultCandidates(platform, env)
  for (const path of options.fallbackPaths ?? []) {
    candidates.push({ command: path, args: ['status', '--json'] })
  }
  if (options.fallbackSocketPath !== undefined) {
    candidates.push({
      command: 'tailscale',
      args: ['status', '--json', '--socket', options.fallbackSocketPath],
    })
  }

  for (const candidate of candidates) {
    const info = await runCandidate(candidate, env, timeoutMs)
    if (info !== null) return info
  }
  return null
}
