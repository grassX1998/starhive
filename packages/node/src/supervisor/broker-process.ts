/**
 * Business broker child process supervision (gateway-plan §7.1, WP06).
 *
 * The supervisor starts/stops the broker launcher as a child, but maintenance
 * availability never depends on the broker: a failed spawn is recorded and the
 * `/maintenance` channel stays up. Broker replacement is a later work package;
 * this module only owns the process handle and honest status.
 *
 * WP08/P2 adds a *restricted* ownership check for crash recovery. After a
 * supervisor restart the in-memory `#child` handle is gone, so "stopped"
 * cannot be inferred from it. `inspectOwned`/`scanOwned`/`stopOwned` only
 * accept a process that proves all of: the recorded PID still has the recorded
 * `/proc` starttime (same boot), its environment carries the nonce this
 * supervisor generated, and its command/cwd lives inside the expected
 * `releases/<digest>` tree. Anything unreadable is `unknown`, which callers
 * must treat as "do not kill, do not checkpoint, do not start a second broker".
 *
 * @module @starhive/node/supervisor/broker-process
 */
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import type { NodeCoreLogger } from '../core/config.js'
import { readProcessStartTime } from './launch-state.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export type BrokerStartResult =
  | { readonly ok: true; readonly pid: number }
  | { readonly ok: false; readonly error: string }

/** Facts required to prove a broker process belongs to this device/operation. */
export interface BrokerOwnershipFacts {
  readonly pid: number
  readonly nonce: string
  /** Absolute `releases/<digest>` directory the process must live under. */
  readonly releaseDir: string
  /** `/proc/<pid>/stat` field 22 recorded at spawn time. */
  readonly startTime?: number
  /** Kernel boot id recorded at spawn time; a different boot proves death. */
  readonly bootId?: string
}

export type BrokerGoneReason = 'exited' | 'pid_reused' | 'boot_changed' | 'nonce_mismatch'

export type BrokerInspection =
  | { readonly status: 'owned'; readonly pid: number; readonly startTime?: number }
  | { readonly status: 'gone'; readonly reason: BrokerGoneReason }
  | { readonly status: 'unknown'; readonly reason: string }

export type BrokerScanResult =
  | { readonly status: 'owned'; readonly pid: number; readonly startTime?: number }
  | { readonly status: 'none' }
  | { readonly status: 'unknown'; readonly reason: string }

export type BrokerStopOwnedResult =
  | { readonly status: 'stopped'; readonly forced: boolean }
  | { readonly status: 'unknown'; readonly reason: string }
  | { readonly status: 'failed'; readonly reason: string }

export interface BrokerProcessOptions {
  /** Absolute path to `current/runtime/launcher/run.sh` (or a configured entry). */
  readonly command: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  /** Grace period before SIGKILL on stop. */
  readonly stopTimeoutMs?: number
  readonly logger?: NodeCoreLogger
  /** `/proc` root (tests); defaults to the real procfs. */
  readonly procRoot?: string
  /** Test seam; production uses node:child_process.spawn. */
  readonly spawn?: (
    command: string,
    args: readonly string[],
    options: SpawnOptions,
  ) => ChildProcess
}

function procRootOf(options: BrokerProcessOptions): string {
  return options.procRoot ?? '/proc'
}

/** Linux boot id; undefined when unavailable (containers without procfs). */
export function readBootId(procRoot = '/proc'): string | undefined {
  try {
    const value = readFileSync(`${procRoot}/sys/kernel/random/boot_id`, 'utf8').trim()
    return value.length > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function readProcText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

function readProcLink(path: string): string | undefined {
  try {
    return readlinkSync(path)
  } catch {
    return undefined
  }
}

function readEnvironment(pid: number, procRoot: string): Record<string, string> | undefined {
  const text = readProcText(`${procRoot}/${pid}/environ`)
  if (text === undefined || text.length === 0) return undefined
  const env: Record<string, string> = {}
  for (const entry of text.split('\0')) {
    const equals = entry.indexOf('=')
    if (equals <= 0) continue
    env[entry.slice(0, equals)] = entry.slice(equals + 1)
  }
  return env
}

function readCommandLine(pid: number, procRoot: string): string[] | undefined {
  const text = readProcText(`${procRoot}/${pid}/cmdline`)
  if (text === undefined) return undefined
  return text.split('\0').filter((entry) => entry.length > 0)
}

/** True when at least one executable/cwd token lives under the release tree. */
function livesInRelease(pid: number, releaseDir: string, procRoot: string): boolean | undefined {
  const cmdline = readCommandLine(pid, procRoot)
  const cwd = readProcLink(`${procRoot}/${pid}/cwd`)
  const exe = readProcLink(`${procRoot}/${pid}/exe`)
  const prefix = releaseDir.endsWith('/') ? releaseDir : `${releaseDir}/`
  const evidence = [cwd, exe, ...(cmdline ?? [])]
  if (
    evidence.some(
      (token): boolean =>
        token !== undefined && (token === releaseDir || token.startsWith(prefix)),
    )
  ) {
    return true
  }
  // Without a readable command line we cannot rule out that this PID is the
  // broker; callers must treat that as unknown, not as "someone else".
  return cmdline === undefined ? undefined : false
}

/**
 * Prove ownership of one PID. `gone` is a *positive* fact (the recorded
 * process no longer exists, or the PID now belongs to a different process);
 * `unknown` means the kernel state could not be read and nothing may be killed.
 */
export async function inspectOwnedProcess(
  facts: BrokerOwnershipFacts,
  procRoot = '/proc',
): Promise<BrokerInspection> {
  if (!Number.isSafeInteger(facts.pid) || facts.pid <= 0) {
    return { status: 'unknown', reason: 'invalid pid' }
  }
  if (facts.nonce.length === 0 || !facts.releaseDir.startsWith('/')) {
    return { status: 'unknown', reason: 'incomplete ownership facts' }
  }
  if (facts.bootId !== undefined) {
    const bootId = readBootId(procRoot)
    if (bootId !== undefined && bootId !== facts.bootId) {
      return { status: 'gone', reason: 'boot_changed' }
    }
  }
  const startTime = readProcessStartTime(facts.pid, procRoot)
  if (startTime === undefined) {
    return existsSync(`${procRoot}/${facts.pid}`)
      ? { status: 'unknown', reason: 'starttime unreadable' }
      : { status: 'gone', reason: 'exited' }
  }
  if (facts.startTime !== undefined && facts.startTime !== startTime) {
    // Same boot, different starttime: the PID now belongs to another process.
    return { status: 'gone', reason: 'pid_reused' }
  }
  const environment = readEnvironment(facts.pid, procRoot)
  if (environment === undefined) {
    return { status: 'unknown', reason: 'environment unreadable' }
  }
  if (environment.STARHIVE_BROKER_NONCE !== facts.nonce) {
    return { status: 'gone', reason: 'nonce_mismatch' }
  }
  const inRelease = livesInRelease(facts.pid, facts.releaseDir, procRoot)
  if (inRelease !== true) {
    return {
      status: 'unknown',
      reason: inRelease === false ? 'release path does not match' : 'command line unreadable',
    }
  }
  return { status: 'owned', pid: facts.pid, startTime }
}

/**
 * Bounded `/proc` scan by nonce + release path. Used when a crash happened
 * after the spawn intent was durable but before the PID was recorded: finding
 * exactly one owned process adopts it; zero means spawning is still safe.
 * An *unreadable* candidate is not a negative fact: if any live process cannot
 * be ruled out, the scan reports `unknown` so recovery never starts a second
 * broker next to a possible one.
 */
export async function scanOwnedProcess(
  options: { readonly nonce: string; readonly releaseDir: string; readonly bootId?: string },
  procRoot = '/proc',
): Promise<BrokerScanResult> {
  if (options.nonce.length === 0 || !options.releaseDir.startsWith('/')) {
    return { status: 'unknown', reason: 'incomplete ownership facts' }
  }
  if (options.bootId !== undefined) {
    const bootId = readBootId(procRoot)
    if (bootId !== undefined && bootId !== options.bootId) return { status: 'none' }
  }
  let entries: string[]
  try {
    entries = readdirSync(procRoot)
  } catch {
    return { status: 'unknown', reason: 'procfs unreadable' }
  }
  const matches: { pid: number; startTime?: number }[] = []
  /** An alive process whose release ownership cannot be read. */
  let undetermined: string | undefined
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue
    const pid = Number(entry)
    if (!Number.isSafeInteger(pid) || pid <= 0) continue
    // Cheap pre-filter: only processes whose executable/cwd touches the release.
    const inRelease = livesInRelease(pid, options.releaseDir, procRoot)
    if (inRelease === undefined) {
      // The PID may have exited between `readdir` and the read; only a process
      // that still exists with unreadable facts is an unproven candidate.
      if (existsSync(`${procRoot}/${pid}`)) {
        undetermined ??= `release ownership unreadable for pid ${pid}`
      }
      continue
    }
    if (inRelease === false) continue
    const environment = readEnvironment(pid, procRoot)
    if (environment === undefined) {
      return { status: 'unknown', reason: `environment unreadable for pid ${pid}` }
    }
    if (environment.STARHIVE_BROKER_NONCE !== options.nonce) continue
    const startTime = readProcessStartTime(pid, procRoot)
    if (startTime === undefined) {
      return { status: 'unknown', reason: `starttime unreadable for pid ${pid}` }
    }
    matches.push({ pid, startTime })
  }
  if (matches.length === 0) {
    // Fail closed: an unreadable candidate may be the broker. "No match" is
    // only a positive fact when every candidate could be ruled out.
    return undetermined === undefined
      ? { status: 'none' }
      : { status: 'unknown', reason: undetermined }
  }
  if (matches.length > 1) return { status: 'unknown', reason: 'multiple processes match the nonce' }
  const match = matches[0] as { pid: number; startTime?: number }
  return { status: 'owned', pid: match.pid, startTime: match.startTime }
}

function processStillMatches(facts: BrokerOwnershipFacts, procRoot: string): boolean {
  const startTime = readProcessStartTime(facts.pid, procRoot)
  if (startTime === undefined) return false
  return facts.startTime === undefined || startTime === facts.startTime
}

async function waitForExit(
  facts: BrokerOwnershipFacts,
  timeoutMs: number,
  procRoot: string,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!processStillMatches(facts, procRoot)) return true
    if (Date.now() > deadline) return false
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 25)
      timer.unref?.()
    })
  }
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

  /** Prove that a broker from a previous supervisor run is still ours. */
  inspectOwned(facts: BrokerOwnershipFacts): Promise<BrokerInspection> {
    return inspectOwnedProcess(facts, procRootOf(this.#options))
  }

  /** Find an owned broker when the crash happened before its PID was stored. */
  scanOwned(options: {
    readonly nonce: string
    readonly releaseDir: string
    readonly bootId?: string
  }): Promise<BrokerScanResult> {
    return scanOwnedProcess(options, procRootOf(this.#options))
  }

  /**
   * Stop *only* a process proven owned by the journal facts. An unreadable
   * process is never signalled; callers must fail closed.
   */
  async stopOwned(
    facts: BrokerOwnershipFacts,
    options: { readonly force?: boolean; readonly timeoutMs?: number } = {},
  ): Promise<BrokerStopOwnedResult> {
    const procRoot = procRootOf(this.#options)
    const inspection = await inspectOwnedProcess(facts, procRoot)
    if (inspection.status === 'unknown') return { status: 'unknown', reason: inspection.reason }
    if (inspection.status === 'gone') {
      if (inspection.reason === 'pid_reused' || inspection.reason === 'nonce_mismatch') {
        // The PID is alive but cannot be proven to be our broker. Never signal
        // it; the caller must keep the recovery gate closed.
        return { status: 'unknown', reason: `ownership cannot be established (${inspection.reason})` }
      }
      return { status: 'stopped', forced: false }
    }
    // Pin the observed starttime so a PID reuse during the grace period is
    // treated as "already exited" instead of being signalled.
    const owned: BrokerOwnershipFacts = {
      ...facts,
      ...(inspection.startTime === undefined ? {} : { startTime: inspection.startTime }),
    }
    const force = options.force ?? true
    const timeout = options.timeoutMs ?? this.#options.stopTimeoutMs ?? 5_000
    try {
      process.kill(owned.pid, 'SIGTERM')
    } catch {
      if (!processStillMatches(owned, procRoot)) return { status: 'stopped', forced: false }
      return { status: 'failed', reason: 'SIGTERM could not be delivered' }
    }
    if (await waitForExit(owned, timeout, procRoot)) {
      return { status: 'stopped', forced: false }
    }
    if (!force) {
      // The process may still be committing an external side effect.
      return { status: 'failed', reason: 'broker did not stop within the grace period' }
    }
    try {
      process.kill(owned.pid, 'SIGKILL')
    } catch {
      if (!processStillMatches(owned, procRoot)) return { status: 'stopped', forced: true }
      return { status: 'failed', reason: 'SIGKILL could not be delivered' }
    }
    const exited = await waitForExit(owned, Math.max(timeout, 1_000), procRoot)
    return exited
      ? { status: 'stopped', forced: true }
      : { status: 'failed', reason: 'broker survived SIGKILL' }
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
