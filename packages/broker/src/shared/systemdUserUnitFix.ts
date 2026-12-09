import { spawnSync } from 'node:child_process'
import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteFileSync } from './atomicFs.js'

const UNIT_NAME_PATTERN = /^starhive-[a-z0-9@._-]+\.service$/i

export interface StripCycleResult {
  content: string
  changed: boolean
}

export interface RepairSystemdUserUnitsOptions {
  unitDir?: string
  env?: NodeJS.ProcessEnv
  runDaemonReload?: () => void
  logger?: Logger
}

export interface RepairSystemdUserUnitsResult {
  repaired: string[]
  reloaded: boolean
}

/** 解析当前用户的 systemd user unit 目录（与 scripts/net/args.mjs 保持一致）。 */
export function resolveSystemdUserDir(env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_CONFIG_HOME?.trim()
  const base = xdg !== undefined && xdg !== '' ? xdg : join(homedir(), '.config')
  return join(base, 'systemd', 'user')
}

/**
 * 消除 systemd user unit 中 `After=default.target` + `WantedBy=default.target` 形成的开机依赖环：
 * - 仅当 `[Install]` 节包含 `WantedBy=...default.target...` 且 `[Unit]` 节包含 `After=...default.target...` 时触发；
 * - 从 `[Unit]` 的 `After=` 中移除 `default.target`（若该行无其余目标则整行移除，否则保留其余目标）；
 * - 保留原文件的换行符及其他所有指令不变。
 */
export function stripDefaultTargetOrderingCycle(content: string): StripCycleResult {
  const eol = content.includes('\r\n') ? '\r\n' : '\n'
  const lines = content.split(/\r?\n/)

  let section = ''
  let wantedByDefault = false
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase()
      continue
    }
    if (section !== 'install' || trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith(';')) {
      continue
    }
    const match = /^WantedBy\s*=\s*(.*)$/.exec(trimmed)
    if (match !== null) {
      const tokens = match[1]!.split(/\s+/).filter(Boolean)
      if (tokens.includes('default.target')) {
        wantedByDefault = true
        break
      }
    }
  }

  if (!wantedByDefault) return { content, changed: false }

  section = ''
  let changed = false
  const out: string[] = []
  for (const line of lines) {
    const trimmed = line.trim()
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1).trim().toLowerCase()
      out.push(line)
      continue
    }
    if (section === 'unit' && trimmed !== '' && !trimmed.startsWith('#') && !trimmed.startsWith(';')) {
      const match = /^(\s*After\s*=\s*)(.*)$/.exec(line)
      if (match !== null) {
        const prefix = match[1]!
        const tokens = match[2]!.trim().split(/\s+/).filter(Boolean)
        if (tokens.includes('default.target')) {
          changed = true
          const remaining = tokens.filter(token => token !== 'default.target')
          if (remaining.length > 0) {
            out.push(`${prefix}${remaining.join(' ')}`)
          }
          continue
        }
      }
    }
    out.push(line)
  }

  if (!changed) return { content, changed: false }
  return { content: out.join(eol), changed: true }
}

function defaultDaemonReload(logger: Logger): void {
  const res = spawnSync('systemctl', ['--user', 'daemon-reload'], {
    encoding: 'utf8',
    timeout: 5_000,
  })
  if (res.error !== undefined) {
    logger.warn(`systemctl --user daemon-reload failed: ${res.error.message}`)
    return
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || '').trim()
    logger.warn(`systemctl --user daemon-reload exited ${String(res.status)}${detail ? `: ${detail}` : ''}`)
  }
}

/**
 * 扫描并幂等修复用户级 `starhive-*.service` 中的 `After=default.target` 开机依赖环。
 * 仅重写命中环路的 unit 文件并执行 `systemctl --user daemon-reload`，绝不重启或停止任何服务（保护 tmux 会话）。
 */
export function repairStarhiveSystemdUserUnits(
  options: RepairSystemdUserUnitsOptions = {},
): RepairSystemdUserUnitsResult {
  const logger = options.logger ?? silentLogger
  const unitDir = options.unitDir ?? resolveSystemdUserDir(options.env)
  let entries: string[]
  try {
    entries = readdirSync(unitDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { repaired: [], reloaded: false }
    }
    logger.warn(`failed to scan systemd user units in ${unitDir}: ${(error as Error).message}`)
    return { repaired: [], reloaded: false }
  }

  const repaired: string[] = []
  for (const name of entries) {
    if (!UNIT_NAME_PATTERN.test(name)) continue
    const filePath = join(unitDir, name)
    try {
      const stat = lstatSync(filePath)
      if (!stat.isFile()) continue
      const raw = readFileSync(filePath, 'utf8')
      const fixed = stripDefaultTargetOrderingCycle(raw)
      if (!fixed.changed) continue
      const mode = (stat.mode & 0o777) || 0o644
      atomicWriteFileSync(filePath, fixed.content, mode)
      repaired.push(name)
      logger.info(`repaired systemd ordering cycle in ${filePath} (removed After=default.target)`)
    } catch (error) {
      logger.warn(`failed to inspect/repair ${filePath}: ${(error as Error).message}`)
    }
  }

  if (repaired.length === 0) return { repaired, reloaded: false }

  try {
    if (options.runDaemonReload !== undefined) {
      options.runDaemonReload()
    } else {
      defaultDaemonReload(logger)
    }
    return { repaired, reloaded: true }
  } catch (error) {
    logger.warn(`systemd daemon-reload failed after repairing ${repaired.join(', ')}: ${(error as Error).message}`)
    return { repaired, reloaded: false }
  }
}
