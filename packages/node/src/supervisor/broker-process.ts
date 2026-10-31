/**
 * Business broker child process supervision (gateway-plan §7.1, WP06).
 *
 * The supervisor starts/stops the broker launcher as a child, but maintenance
 * availability never depends on the broker: a failed spawn is recorded and the
 * `/maintenance` channel stays up. Broker replacement is a later work package;
 * this module only owns the process handle and honest status.
 *
 * @module @starhive/node/supervisor/broker-process
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import type { NodeCoreLogger } from '../core/config.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export type BrokerStartResult =
  | { readonly ok: true; readonly pid: number }
  | { readonly ok: false; readonly error: string }

export interface BrokerProcessOptions {
  /** Absolute path to `current/runtime/launcher/run.sh` (or a configured entry). */
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  /** Grace period before SIGKILL on stop. */
  readonly stopTimeoutMs?: number
  readonly logger?: NodeCoreLogger
  /** Test seam; production uses node:child_process.spawn. */
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess
}

export class BrokerProcess {
  readonly #options: BrokerProcessOptions
  readonly #logger: NodeCoreLogger
  #child: ChildProcess | null = null
  #lastExit: { code: number | null; signal: string | null } | undefined

  constructor(options: BrokerProcessOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  get pid(): number | undefined {
    return this.#child?.pid
  }

  get running(): boolean {
    return this.#child !== null && this.#child.exitCode === null && !this.#child.killed
  }

  get lastExit(): { code: number | null; signal: string | null } | undefined {
    return this.#lastExit
  }

  /** Spawn and resolve once the OS reports spawn success/failure. */
  start(
    commandOverride?: string,
    envOverride?: NodeJS.ProcessEnv,
  ): Promise<BrokerStartResult> {
    if (this.#child !== null) {
      return Promise.resolve({ ok: false, error: 'broker already started' })
    }
    const spawnImpl = this.#options.spawn ?? spawn
    const command = commandOverride ?? this.#options.command
    const env =
      envOverride === undefined
        ? this.#options.env ?? process.env
        : { ...(this.#options.env ?? process.env), ...envOverride }
    const child = spawnImpl(command, [...(this.#options.args ?? [])], {
      cwd: this.#options.cwd,
      env,
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: false,
    })
    this.#child = child
    child.once('exit', (code, signal) => {
      this.#lastExit = { code, signal }
      if (this.#child === child) this.#child = null
      this.#logger.warn('[starhive-supervisor] broker exited', { code, signal })
    })
    return new Promise<BrokerStartResult>((resolve) => {
      let settled = false
      child.once('spawn', () => {
        if (settled) return
        settled = true
        resolve({ ok: true, pid: child.pid ?? -1 })
      })
      child.once('error', (error: Error) => {
        this.#lastExit = { code: null, signal: null }
        if (this.#child === child) this.#child = null
        if (settled) {
          this.#logger.error('[starhive-supervisor] broker process error', error)
          return
        }
        settled = true
        resolve({ ok: false, error: error.message })
      })
    })
  }

  /**
   * Stop the broker. `force` defaults to true to keep the WP06 semantics; an
   * OTA quiesce passes `force: false` so a timeout reports `stopped: false`
   * instead of SIGKILLing an exec that may still be committing.
   */
  async stop(
    options: { readonly force?: boolean; readonly timeoutMs?: number } = {},
  ): Promise<{ readonly stopped: boolean; readonly forced: boolean }> {
    const child = this.#child
    if (child === null) return { stopped: true, forced: false }
    const force = options.force ?? true
    const timeout = options.timeoutMs ?? this.#options.stopTimeoutMs ?? 5_000
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve())
    })
    try {
      child.kill('SIGTERM')
    } catch {
      this.#child = null
      return { stopped: true, forced: false }
    }
    const timedOut = await Promise.race([
      exited.then(() => false),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(true), timeout)
        timer.unref?.()
      }),
    ])
    if (timedOut) {
      if (!force) {
        // The child may still be committing an external side effect. Leave it
        // running and let the caller report OPERATION_BUSY / uncertain.
        return { stopped: false, forced: false }
      }
      try {
        child.kill('SIGKILL')
      } catch {
        // already gone
      }
      await exited
      if (this.#child === child) this.#child = null
      return { stopped: true, forced: true }
    }
    if (this.#child === child) this.#child = null
    return { stopped: true, forced: false }
  }
}

/** Default broker entry inside an installed release. */
export function defaultBrokerCommand(brokerRoot: string): string {
  return `${brokerRoot}/current/runtime/launcher/run.sh`
}
