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

function normalizeIpHost(ip: string): string {
  return ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
}

function parseIpv4Octets(normalized: string): [number, number, number, number] | null {
  const ipv4 = normalized.replace(/^(?:::ffff:|0:0:0:0:0:ffff:)/, '')
  const parts = ipv4.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (!Number.isInteger(n) || n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!]
}

/**
 * 判断 IP 字符串是否为回环地址（127.0.0.0/8、::1、0:0:0:0:0:0:0:1 及 ::ffff:127.*）。
 * 用于防止冷启动仅监听回环口时把 127.0.0.1 写入 NS4 lanIps 或被目录回退选为跨机拨号地址。
 */
export function isLoopbackIp(ip: string): boolean {
  const trimmed = normalizeIpHost(ip)
  if (trimmed === '') return false
  if (trimmed === '::1' || trimmed === '0:0:0:0:0:0:0:1') return true
  const octets = parseIpv4Octets(trimmed)
  if (octets !== null) return octets[0] === 127
  return false
}

/**
 * 判断 IP 是否属于 Tailnet 地址段：
 * - IPv4 CGNAT `100.64.0.0/10`（含 IPv4-mapped IPv6 `::ffff:100.64.x.x`）；
 * - Tailscale IPv6 ULA `fd7a:115c:a1e0::/48`。
 */
export function isTailnetIp(ip: string): boolean {
  const normalized = normalizeIpHost(ip)
  if (normalized === '') return false
  const octets = parseIpv4Octets(normalized)
  if (octets !== null) {
    return octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127
  }
  return normalized.startsWith('fd7a:115c:a1e0:')
}

/** 判断 IP 是否为链路本地地址（IPv4 `169.254.0.0/16` 或 IPv6 `fe80::/10`）。 */
export function isLinkLocalIp(ip: string): boolean {
  const normalized = normalizeIpHost(ip)
  if (normalized === '') return false
  const octets = parseIpv4Octets(normalized)
  if (octets !== null) {
    return octets[0] === 169 && octets[1] === 254
  }
  return /^fe[89ab][0-9a-f]:/.test(normalized)
}

/** 判断 IP 是否为通配符绑定地址（`0.0.0.0`、`::`、`0:0:0:0:0:0:0:0`）。 */
export function isWildcardBindIp(ip: string): boolean {
  const normalized = normalizeIpHost(ip)
  return normalized === '0.0.0.0' || normalized === '::' || normalized === '0:0:0:0:0:0:0:0'
}

/** 过滤列表中的回环地址，仅保留可跨机路由的地址。 */
export function filterNonLoopbackIps(ips: readonly string[]): string[] {
  return ips.filter(ip => !isLoopbackIp(ip))
}

/**
 * 过滤并去重可用于 NS4 `lanIps` 的真实局域网地址：
 * 排除空串、回环、Tailnet（100.64.0.0/10 与 fd7a:115c:a1e0::/48）、链路本地与通配符地址。
 */
export function filterLanIps(ips: readonly string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of ips) {
    const ip = raw.trim()
    if (
      ip === '' ||
      isLoopbackIp(ip) ||
      isTailnetIp(ip) ||
      isLinkLocalIp(ip) ||
      isWildcardBindIp(ip) ||
      seen.has(ip)
    ) {
      continue
    }
    seen.add(ip)
    out.push(ip)
  }
  return out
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
