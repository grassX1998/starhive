/**
 * One tmux control-mode client bound to one session (docs/21 §4.4).
 *
 * Spawned with `tmux -u -L <socket> -f /dev/null -C attach-session -t <name>`.
 * Commands are serialized by the parser's cmdnum queue; stdout is fed to the
 * byte-level parser. A client exit is a binding break: the bridge increments the
 * generation and next attach does reset + snapshot (never replay).
 *
 * @module @starhive/node/tty/control
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import {
  TmuxControlParser,
  type TmuxCommandBlock,
  type TmuxNotification,
  type TmuxOutput,
} from './parser.js'

export interface TmuxControlHandlers {
  onOutput?: (output: TmuxOutput) => void
  onNotification?: (notification: TmuxNotification) => void
  onBlock?: (block: TmuxCommandBlock) => void
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | null; reason: string }) => void
}

export interface TmuxControlOptions {
  socket: string
  sessionName: string
  binary?: string
  handlers?: TmuxControlHandlers
  /** Resolve once `%session-changed` arrives; rejects on early exit/timeout. */
  startTimeoutMs?: number
  commandTimeoutMs?: number
}

export interface TmuxControlHandle {
  readonly sessionName: string
  readonly alive: boolean
  start(): Promise<void>
  sendCommand(command: string, timeoutMs?: number): Promise<string>
  close(): void
}

export class TmuxControl implements TmuxControlHandle {
  readonly sessionName: string

  private readonly socket: string
  private readonly binary: string
  private readonly handlers: TmuxControlHandlers
  private readonly startTimeoutMs: number
  private readonly commandTimeoutMs: number
  private readonly parser: TmuxControlParser
  private child: ChildProcessWithoutNullStreams | null = null
  private state: 'idle' | 'starting' | 'open' | 'closed' = 'idle'
  private startPromise: Promise<void> | null = null
  private resolveStart: (() => void) | null = null
  private rejectStart: ((error: Error) => void) | null = null
  private startTimer: ReturnType<typeof setTimeout> | null = null
  private stderrTail = ''

  constructor(options: TmuxControlOptions) {
    this.socket = options.socket
    this.sessionName = options.sessionName
    this.binary = options.binary ?? 'tmux'
    this.handlers = options.handlers ?? {}
    this.startTimeoutMs = options.startTimeoutMs ?? 10_000
    this.commandTimeoutMs = options.commandTimeoutMs ?? 10_000
    this.parser = new TmuxControlParser({
      write: (line) => this.write(line),
      handlers: {
        onOutput: (output) => this.handlers.onOutput?.(output),
        onNotification: (notification) => {
          if (notification.type === 'session-changed' && this.state === 'starting') {
            this.state = 'open'
            this.settleStart()
          }
          this.handlers.onNotification?.(notification)
        },
        onBlock: (block) => this.handlers.onBlock?.(block),
      },
    })
  }

  get alive(): boolean {
    return this.state === 'open'
  }

  start(): Promise<void> {
    if (this.state === 'open') return Promise.resolve()
    if (this.state === 'starting' && this.startPromise !== null) return this.startPromise
    if (this.state !== 'idle') {
      return Promise.reject(new Error(`tmux control already ${this.state}`))
    }

    this.state = 'starting'
    this.startPromise = new Promise<void>((resolve, reject) => {
      this.resolveStart = resolve
      this.rejectStart = reject
    })

    const child = spawn(
      this.binary,
      [
        '-u',
        '-L',
        this.socket,
        '-f',
        '/dev/null',
        '-C',
        'attach-session',
        '-t',
        this.sessionName,
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )
    this.child = child
    child.stdout.on('data', (chunk: Buffer) => {
      // A close can race one last stdout chunk; the parser is already shut down.
      if (this.state === 'closed') return
      try {
        this.parser.feed(chunk)
      } catch (error) {
        this.handlers.onNotification?.({
          type: 'parser-error',
          args: [error instanceof Error ? error.message : String(error)],
          raw: '',
        })
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = `${this.stderrTail}${chunk}`.slice(-4096)
    })
    child.on('error', (error) => {
      this.failStart(error)
      this.handleExit(null, null, `spawn-error:${error.message}`)
    })
    child.on('close', (code, signal) => {
      const wasStarting = this.state === 'starting'
      if (wasStarting) {
        this.failStart(
          new Error(
            `tmux control exited before ready (${code ?? signal ?? 'unknown'}): ${this.stderrTail.trim()}`,
          ),
        )
      }
      this.handleExit(code, signal, `control-close:${code ?? signal ?? 'unknown'}`)
    })
    child.stdin.on('error', () => {
      /* EPIPE after close; the close handler reports it. */
    })

    this.startTimer = setTimeout(() => {
      this.rejectStart?.(
        new Error(`tmux control did not report %session-changed for ${this.sessionName}`),
      )
      this.clearStartHandles()
    }, this.startTimeoutMs)
    this.startTimer.unref?.()

    return this.startPromise
  }

  sendCommand(command: string, timeoutMs = this.commandTimeoutMs): Promise<string> {
    if (this.state !== 'open') {
      return Promise.reject(new Error(`tmux control is ${this.state}`))
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // Never echo the whole command: input commands carry typed text.
        const name = command.trim().split(/\s+/)[0] ?? 'tmux'
        reject(new Error(`tmux command timed out: ${name}`))
      }, timeoutMs)
      timer.unref?.()
      this.parser.sendCommand(command).then(
        (output) => {
          clearTimeout(timer)
          resolve(output)
        },
        (error: unknown) => {
          clearTimeout(timer)
          reject(error instanceof Error ? error : new Error(String(error)))
        },
      )
    })
  }

  close(): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    this.parser.close(new Error(`tmux control for ${this.sessionName} closed`))
    this.clearStartHandles()
    const child = this.child
    this.child = null
    if (child !== null) {
      child.removeAllListeners('close')
      child.removeAllListeners('error')
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500)
      timer.unref?.()
    }
  }

  private write(line: string): void {
    const child = this.child
    if (child === null || this.state === 'closed') {
      throw new Error('tmux control stdin is closed')
    }
    child.stdin.write(`${line}\n`)
  }

  private settleStart(): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    this.resolveStart?.()
    this.clearStartHandles()
  }

  private failStart(error: Error): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    this.rejectStart?.(error)
    this.clearStartHandles()
  }

  private clearStartHandles(): void {
    if (this.startTimer !== null) {
      clearTimeout(this.startTimer)
      this.startTimer = null
    }
    this.resolveStart = null
    this.rejectStart = null
  }

  private handleExit(
    code: number | null,
    signal: NodeJS.Signals | null,
    reason: string,
  ): void {
    const wasOpen = this.state === 'open'
    this.state = 'closed'
    this.parser.close(new Error(`tmux control exited: ${reason}`))
    this.clearStartHandles()
    if (wasOpen) this.handlers.onExit?.({ code, signal, reason })
  }
}
