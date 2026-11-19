import { execFile } from 'node:child_process'

import type { TailnetInfo } from '@starhive/protocol'

export interface DetectTailnetOptions {
  /** 命令环境；默认 process.env。 */
  env?: NodeJS.ProcessEnv
  /** 超时，默认 2s。 */
  timeoutMs?: number
}

interface TailscaleStatusSelf {
  HostName?: unknown
  DNSName?: unknown
  TailscaleIPs?: unknown
}

/**
 * 读取 `tailscale status --json` 的 Self。
 * 命令不存在、未安装、未入网、超时或输出不可解析时返回 null，绝不让 hello 失败。
 */
export function detectTailnet(options: DetectTailnetOptions = {}): Promise<TailnetInfo | null> {
  const env = options.env ?? process.env
  const timeoutMs = options.timeoutMs ?? 2_000
  return new Promise(resolve => {
    execFile(
      'tailscale',
      ['status', '--json'],
      { env, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error !== null) {
          resolve(null)
          return
        }
        try {
          const parsed = JSON.parse(stdout) as { Self?: TailscaleStatusSelf }
          const self = parsed.Self
          if (typeof self !== 'object' || self === null) {
            resolve(null)
            return
          }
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
          if (ip === undefined || rawName === '') {
            resolve(null)
            return
          }
          resolve({ ip, name: rawName })
        } catch {
          resolve(null)
        }
      },
    )
  })
}
