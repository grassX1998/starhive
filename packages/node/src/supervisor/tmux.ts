/**
 * Managed tmux server isolation (gateway-plan §7.1, WP06).
 *
 * The persistent tmux server must live outside the broker main unit's cgroup or
 * a broker/supervisor restart tears live sessions down. `KillMode=mixed` on the
 * broker unit is not a guarantee, so callers verify `/proc/<pid>/cgroup`
 * membership rather than trusting `detached`/`setsid`.
 *
 * This module provides the supervisor-side start/stop seam and the cgroup check;
 * the actual user unit template lives under `scripts/deploy/supervisor/`. No
 * business tty code changes here.
 *
 * @module @starhive/node/supervisor/tmux
 */
import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'

/** Stable managed socket name shared with the existing broker launcher. */
export const MANAGED_TMUX_SOCKET = 'starhive'
export const MANAGED_TMUX_SESSION = 'starhive-managed'
export const MANAGED_TMUX_UNIT = 'starhive-broker-tmux.service'

export type TmuxRunner = (args: readonly string[]) => void | Promise<void>

function runTmux(args: readonly string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile('tmux', [...args], { env: { ...process.env } }, (error) => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

/** Argument list for starting the isolated server; `-f /dev/null` is mandatory. */
export function tmuxServerStartArgs(socket = MANAGED_TMUX_SOCKET): string[] {
  return ['-f', '/dev/null', '-L', socket, 'new-session', '-d', '-s', MANAGED_TMUX_SESSION]
}

/** Argument list for stopping the isolated server (never the user's server). */
export function tmuxServerStopArgs(socket = MANAGED_TMUX_SOCKET): string[] {
  return ['-L', socket, 'kill-server']
}

export async function startTmuxServer(options: {
  readonly socket?: string
  readonly runner?: TmuxRunner
} = {}): Promise<void> {
  const runner = options.runner ?? runTmux
  await runner(tmuxServerStartArgs(options.socket))
}

export async function stopTmuxServer(options: {
  readonly socket?: string
  readonly runner?: TmuxRunner
} = {}): Promise<void> {
  const runner = options.runner ?? runTmux
  await runner(tmuxServerStopArgs(options.socket))
}

/**
 * Parse a cgroup file into normalised membership paths.
 * v2: `0::/user.slice/...`; v1: one `hierarchy:controllers:/path` per line.
 */
export function parseCgroupMembership(text: string): string[] {
  const paths = new Set<string>()
  for (const line of text.split('\n')) {
    if (line.length === 0) continue
    const lastColon = line.lastIndexOf(':')
    if (lastColon < 0) continue
    const path = line.slice(lastColon + 1).trim()
    if (path.startsWith('/')) paths.add(path)
  }
  return [...paths].sort()
}

export type CgroupCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string; readonly detail?: string }

/**
 * Assert the tmux pid is not inside the broker main unit's cgroup.
 * Equal or descendant paths mean a broker restart can kill the server.
 */
export function assertTmuxOutsideBrokerCgroup(options: {
  readonly tmuxPid: number
  readonly brokerPid: number
  readonly readFile?: (path: string) => string
}): CgroupCheck {
  const readFile = options.readFile ?? ((path: string) => readFileSync(path, 'utf8'))
  try {
    const tmux = parseCgroupMembership(readFile(`/proc/${options.tmuxPid}/cgroup`))
    const broker = parseCgroupMembership(readFile(`/proc/${options.brokerPid}/cgroup`))
    if (tmux.length === 0 || broker.length === 0) {
      return { ok: false, code: 'CGROUP_UNREADABLE' }
    }
    for (const brokerPath of broker) {
      for (const tmuxPath of tmux) {
        if (tmuxPath === brokerPath || tmuxPath.startsWith(`${brokerPath}/`)) {
          return {
            ok: false,
            code: 'TMUX_INSIDE_BROKER_CGROUP',
            detail: `${tmuxPath} ⊂ ${brokerPath}`,
          }
        }
      }
    }
    return { ok: true }
  } catch (error) {
    return {
      ok: false,
      code: 'CGROUP_UNREADABLE',
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}
