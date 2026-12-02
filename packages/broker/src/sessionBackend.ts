import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { SessionInfo } from '@starhive/protocol'

import type { CreateInternalSessionInput, CreateSessionInput } from './tmux.js'

/**
 * 跨平台终端会话后端契约：
 * - POSIX（Linux / macOS）由 `TmuxManager`（`-L starhive2`）实现；
 * - Windows（`win32-x64`）由 `WindowsConPtySessionManager` + 独立保活进程 `starhive-pty-host` 实现。
 */
export interface SessionBackend {
  create(input: CreateSessionInput): Promise<SessionInfo>
  createInternal(input: CreateInternalSessionInput): Promise<void>
  list(): Promise<SessionInfo[]>
  kill(name: string): Promise<void>
  has(name: string): Promise<boolean>
  configure(): Promise<void>
  hasServer(): Promise<boolean>
}

export interface WindowsShellCandidate {
  exe: string
  interactiveArgs: readonly string[]
  execArgs: (cmd: string) => readonly string[]
}

function readEnvCaseInsensitive(env: NodeJS.ProcessEnv, targetKey: string): string {
  const lower = targetKey.toLowerCase()
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower && typeof v === 'string') return v
  }
  return ''
}

const PS_UTF8_PREFIX =
  '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;'

/**
 * 按优先级推导 Windows 原生 Shell（免 WSL / tmux）：
 * `pwsh.exe` (PowerShell 7+) → `powershell.exe` (Windows PowerShell 5.1) → `cmd.exe`。
 */
export function resolveWindowsDefaultShell(
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (p: string) => boolean = existsSync,
): WindowsShellCandidate {
  const pathEntries = readEnvCaseInsensitive(env, 'PATH')
    .split(';')
    .map(p => p.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean)

  const findOnPath = (exe: string): string | null => {
    for (const dir of pathEntries) {
      const full = join(dir, exe)
      if (fileExists(full)) return full
    }
    return null
  }

  const pwsh = findOnPath('pwsh.exe')
  if (pwsh !== null) {
    return {
      exe: pwsh,
      interactiveArgs: ['-NoLogo'],
      execArgs: cmd => ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', `${PS_UTF8_PREFIX}${cmd}`],
    }
  }

  const powershell = findOnPath('powershell.exe')
  if (powershell !== null) {
    return {
      exe: powershell,
      interactiveArgs: ['-NoLogo'],
      execArgs: cmd => ['-NoLogo', '-NonInteractive', '-NoProfile', '-Command', `${PS_UTF8_PREFIX}${cmd}`],
    }
  }

  const comspec = readEnvCaseInsensitive(env, 'ComSpec').trim() || 'cmd.exe'
  return {
    exe: comspec,
    interactiveArgs: [],
    execArgs: cmd => ['/d', '/s', '/c', cmd],
  }
}
