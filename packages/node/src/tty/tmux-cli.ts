/**
 * Non-control tmux CLI calls used by node-tty (docs/21 §4.4).
 *
 * `resize`/`capture`/`send-keys` go through the control client so they are
 * ordered with output notifications; only pane resolution and `kill-session`
 * (which terminates the control client itself) use a separate short-lived CLI
 * invocation.
 *
 * @module @starhive/node/tty/tmux-cli
 */
import { spawnSync } from 'node:child_process'

export interface TtyPaneLocation {
  sessionName: string
  sessionId: string
  paneId: string
}

export interface TtyTmuxCli {
  resolvePane(paneId: string): TtyPaneLocation
  killSession(sessionId: string): void
}

export class TtyError extends Error {
  readonly code:
    | 'not_claimed'
    | 'stale_generation'
    | 'stale_input_generation'
    | 'connection_epoch_stale'
    | 'input_expired'
    | 'unknown_stream'
    | 'invalid_stream'
    | 'invalid_input'
    | 'control_unavailable'
    | 'tmux_failed'

  constructor(code: TtyError['code'], message: string) {
    super(message)
    this.name = 'TtyError'
    this.code = code
  }
}

export interface TmuxCliTtyOptions {
  socket: string
  binary?: string
}

export class TmuxCliTty implements TtyTmuxCli {
  private readonly socket: string
  private readonly binary: string

  constructor(options: TmuxCliTtyOptions) {
    this.socket = options.socket
    this.binary = options.binary ?? 'tmux'
  }

  resolvePane(paneId: string): TtyPaneLocation {
    const result = this.run([
      '-L',
      this.socket,
      '-f',
      '/dev/null',
      'display-message',
      '-p',
      '-t',
      paneId,
      '#{session_name}\t#{session_id}\t#{pane_id}',
    ])
    if (result.status !== 0) {
      throw new TtyError(
        'invalid_stream',
        `cannot resolve tmux pane ${paneId}: ${result.stderr.trim()}`,
      )
    }
    const [sessionName, sessionId, resolvedPaneId] = result.stdout.trim().split('\t')
    if (sessionName === undefined || sessionId === undefined || resolvedPaneId === undefined) {
      throw new TtyError('invalid_stream', `unexpected tmux pane identity for ${paneId}`)
    }
    return { sessionName, sessionId, paneId: resolvedPaneId }
  }

  killSession(sessionId: string): void {
    const result = this.run([
      '-L',
      this.socket,
      '-f',
      '/dev/null',
      'kill-session',
      '-t',
      sessionId,
    ])
    if (result.status !== 0) {
      const stderr = result.stderr.trim()
      // Already gone is the desired end state.
      if (/can't find session|no server running/i.test(stderr)) return
      throw new TtyError('tmux_failed', `tmux kill-session failed: ${stderr}`)
    }
  }

  private run(args: readonly string[]): {
    status: number | null
    stdout: string
    stderr: string
  } {
    const result = spawnSync(this.binary, args, { encoding: 'utf8', timeout: 10_000 })
    return {
      status: result.status,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }
}
