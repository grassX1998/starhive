/**
 * tmux CLI adapter for node-agentd (docs/21 §1.2, §4.4).
 *
 * node-agentd observes sessions with `list-panes -a` and creates them with
 * `new-session -d`. It deliberately uses its own `-L <socket>` and `-f /dev/null`
 * so the product never inherits a user's tmux configuration.
 *
 * @module @starhive/node/agentd/tmux
 */
import { spawnSync } from 'node:child_process'
import type { AgentInstanceDeclaration, AgentdTmux, ObservedSession } from './types.js'

export interface TmuxCliOptions {
  socket: string
  binary?: string
  /** Session dimensions for newly created sessions. */
  cols?: number
  rows?: number
}

interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
}

export class AgentdError extends Error {
  readonly code: 'tmux_failed' | 'tmux_conflict' | 'invalid_declaration'

  constructor(code: AgentdError['code'], message: string) {
    super(message)
    this.name = 'AgentdError'
    this.code = code
  }
}

/**
 * Query all panes in one call so a session and its panes cannot be observed in
 * two different tmux states. A not-yet-started server (`status !== 0`) is an
 * empty observation, not an error.
 */
export class TmuxCli implements AgentdTmux {
  private readonly socket: string
  private readonly binary: string
  private readonly cols: number
  private readonly rows: number

  constructor(options: TmuxCliOptions) {
    this.socket = options.socket
    this.binary = options.binary ?? 'tmux'
    this.cols = options.cols ?? 120
    this.rows = options.rows ?? 30
  }

  listSessions(): ObservedSession[] {
    const result = this.run([
      '-L',
      this.socket,
      '-f',
      '/dev/null',
      'list-panes',
      '-a',
      '-F',
      '#{session_name}\t#{session_id}\t#{pane_id}',
    ])
    if (result.status !== 0) return []

    const sessions = new Map<string, ObservedSession>()
    for (const line of result.stdout.split('\n')) {
      if (line.length === 0) continue
      const [sessionName, sessionId, paneId] = line.split('\t')
      if (sessionName === undefined || sessionId === undefined || paneId === undefined) {
        continue
      }
      const existing = sessions.get(sessionId)
      if (existing === undefined) {
        sessions.set(sessionId, {
          sessionName,
          sessionId,
          paneIds: [paneId],
        })
      } else {
        existing.paneIds.push(paneId)
      }
    }
    return [...sessions.values()]
  }

  createSession(declaration: AgentInstanceDeclaration): ObservedSession {
    if (this.listSessions().some((s) => s.sessionName === declaration.sessionName)) {
      throw new AgentdError(
        'tmux_conflict',
        `session ${declaration.sessionName} already exists but has no matching binding`,
      )
    }

    const args = [
      '-L',
      this.socket,
      '-f',
      '/dev/null',
      'new-session',
      '-d',
      '-s',
      declaration.sessionName,
      '-x',
      String(this.cols),
      '-y',
      String(this.rows),
    ]
    if (declaration.command !== undefined) args.push(declaration.command)

    const result = this.run(args)
    if (result.status !== 0) {
      throw new AgentdError(
        'tmux_failed',
        `tmux new-session failed for ${declaration.sessionName}: ${result.stderr.trim()}`,
      )
    }

    const observed = this.listSessions().find(
      (session) => session.sessionName === declaration.sessionName,
    )
    if (observed === undefined) {
      throw new AgentdError(
        'tmux_failed',
        `tmux reported success but ${declaration.sessionName} is not observable`,
      )
    }
    return observed
  }

  private run(args: readonly string[]): CommandResult {
    const result = spawnSync(this.binary, args, {
      encoding: 'utf8',
      timeout: 10_000,
    })
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }
}
