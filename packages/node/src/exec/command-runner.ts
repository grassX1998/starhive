/**
 * Supervised command execution for `runtime: command` tasks (docs/21 §1.2, §4.3).
 *
 * The executor consumes `{command, args?, cwd?}` from {@link ExecInput}, spawns
 * without a shell (argv is explicit, no interpolation), and treats the child's
 * `close` event as the supervised exit evidence. Cancellation is
 * SIGTERM → grace → SIGKILL; only a confirmed exit may become
 * `stop(process_exit)`. If the child cannot be confirmed dead, the caller records
 * `uncertainty` instead of claiming a stop.
 *
 * @module @starhive/node/exec/command-runner
 */
import { spawn, type ChildProcess } from 'node:child_process'

/** One supervised process outcome. */
export interface CommandExit {
  exitCode: number | null
  signal: string | null
  /** False when the process did not close within the confirm window. */
  confirmed: boolean
  stdout: string
  stderr: string
  /** Spawn failure (ENOENT, EACCES, ...). */
  error?: string
}

export interface CommandSpec {
  command: string
  args: readonly string[]
  cwd: string
  env?: NodeJS.ProcessEnv
}

export interface CommandRunnerOptions {
  /** Grace period between SIGTERM and SIGKILL. */
  killTimeoutMs: number
  /** Window to observe `close` after SIGKILL. */
  confirmTimeoutMs: number
  /** Keep at most this many bytes of stdout/stderr in the summary. */
  maxOutputBytes?: number
}

const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024

function appendBounded(current: string, chunk: Buffer, limit: number): string {
  if (current.length >= limit) return current
  const next = current + chunk.toString('utf8')
  return next.length > limit ? `${next.slice(0, limit)}…` : next
}

export class CommandRunner {
  private readonly spec: CommandSpec
  private readonly options: CommandRunnerOptions
  private readonly maxOutputBytes: number
  private child: ChildProcess | undefined
  private stdout = ''
  private stderr = ''
  private settled = false
  private result: CommandExit | undefined
  private resolveExit: ((exit: CommandExit) => void) | undefined
  private readonly exitPromise: Promise<CommandExit>
  private killTimer: ReturnType<typeof setTimeout> | undefined

  constructor(spec: CommandSpec, options: CommandRunnerOptions) {
    this.spec = spec
    this.options = options
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.exitPromise = new Promise<CommandExit>((resolve) => {
      this.resolveExit = resolve
    })
  }

  /** Spawn synchronously and resolve when the supervised child closes. */
  start(): Promise<CommandExit> {
    try {
      const child = spawn(this.spec.command, [...this.spec.args], {
        cwd: this.spec.cwd,
        env: this.spec.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      })
      this.child = child
      child.stdout?.on('data', (chunk: Buffer) => {
        this.stdout = appendBounded(this.stdout, chunk, this.maxOutputBytes)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        this.stderr = appendBounded(this.stderr, chunk, this.maxOutputBytes)
      })
      child.on('error', (error: Error) => {
        this.settle({
          exitCode: null,
          signal: null,
          confirmed: true,
          stdout: this.stdout,
          stderr: this.stderr,
          error: error.message,
        })
      })
      child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
        this.settle({
          exitCode: code,
          signal: signal ?? null,
          confirmed: true,
          stdout: this.stdout,
          stderr: this.stderr,
        })
      })
    } catch (error) {
      this.settle({
        exitCode: null,
        signal: null,
        confirmed: true,
        stdout: '',
        stderr: '',
        error: error instanceof Error ? error.message : String(error),
      })
    }
    return this.exitPromise
  }

  /** Await the child's supervised exit (may already be settled). */
  wait(): Promise<CommandExit> {
    return this.exitPromise
  }

  /**
   * Request termination and wait for the supervised close.
   *
   * Returns the exit when confirmed; `undefined` means no exit evidence arrived
   * inside `killTimeoutMs + confirmTimeoutMs` and the caller must report
   * uncertainty. The exit promise itself is settled with `confirmed: false` so
   * a concurrent `wait()` cannot hang forever.
   */
  async cancel(): Promise<CommandExit | undefined> {
    if (this.settled) return this.result?.confirmed === true ? this.result : undefined
    const child = this.child
    if (child === undefined) return undefined

    try {
      child.kill('SIGTERM')
    } catch {
      // The close/error handlers still drive settlement.
    }
    this.killTimer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, this.options.killTimeoutMs)
    this.killTimer.unref?.()

    const confirmed = await new Promise<CommandExit | undefined>((resolve) => {
      const timer = setTimeout(() => {
        this.settle({
          exitCode: null,
          signal: null,
          confirmed: false,
          stdout: this.stdout,
          stderr: this.stderr,
          error: 'process exit was not observed after SIGKILL',
        })
        resolve(undefined)
      }, this.options.killTimeoutMs + this.options.confirmTimeoutMs)
      timer.unref?.()
      void this.exitPromise.then((result) => {
        clearTimeout(timer)
        resolve(result.confirmed ? result : undefined)
      })
    })
    this.clearKillTimer()
    return confirmed
  }

  /** Best-effort synchronous teardown (plugin unload / test cleanup). */
  terminate(): void {
    this.clearKillTimer()
    try {
      this.child?.kill('SIGKILL')
    } catch {
      // Already gone.
    }
  }

  private settle(exit: CommandExit): void {
    if (this.settled) return
    this.settled = true
    this.result = exit
    this.resolveExit?.(exit)
  }

  private clearKillTimer(): void {
    if (this.killTimer === undefined) return
    clearTimeout(this.killTimer)
    this.killTimer = undefined
  }
}
