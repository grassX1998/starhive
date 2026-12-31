/**
 * Switch-exit watchdog for the resident launcher.
 *
 * Detects an updating child that hangs instead of completing `exit(75)` via
 * three complementary signals:
 *   1. Immediate IPC `{ type: 'exiting', gen, code?, txnId? }` message (0ms)
 *   2. Child IPC `disconnect` combined with `update-txn.json` (`phase=switched`)
 *   3. Lightweight 5s `statSync(update-txn.json)` poll during `normal` mode
 *      (for older brokers that do not emit `{ type: 'exiting' }`)
 *
 * On timeout, kills the child process group directly with SIGKILL (avoiding
 * SIGTERM re-entrancy into broker graceful shutdown), waits up to 2s for reap,
 * and proceeds to `beginConfirm(txn)` even if the old process is stuck in
 * uninterruptible kernel state (macOS U / Linux D).
 */
import { statSync } from 'node:fs'
import path from 'node:path'

import { killGroup, sleep } from './processControl'
import {
  currentReleasePath,
  sameRelease,
  txnPath,
  type UpdateTxn,
} from './txn'

export const DEFAULT_TXN_POLL_MS = 5_000
export const DEFAULT_REAP_WAIT_MS = 2_000
export const DEFAULT_REAP_POLL_MS = 25

export type WatchRunMode = 'normal' | 'confirming' | 'post_rollback' | 'rolling_back' | 'halted'
export type WatchTrigger = 'ipc_exiting' | 'ipc_disconnect' | 'disk_poll'

export interface WatchedChild {
  pid: number
  gen: number
  entry: string
  exited: boolean
  suppressed: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export interface StatSample {
  mtimeMs: number
  ino?: number
  size?: number
}

export interface SwitchExitWatchOptions<TChild extends WatchedChild> {
  root: string
  exitGraceMs: number
  getMode: () => WatchRunMode
  getCurrentChild: () => TChild | null
  isShuttingDown: () => boolean
  readTxn: (context: string) => UpdateTxn | null
  beginConfirm: (txn: UpdateTxn) => void
  scheduleRestart: (state: TChild) => void
  log: (event: string, fields?: Record<string, unknown>) => void
  warn: (message: string) => void
  onError: (error: unknown) => void
  /** Test hooks (all default to production implementations). */
  pollIntervalMs?: number
  reapWaitMs?: number
  reapPollMs?: number
  now?: () => number
  statSyncImpl?: (filePath: string) => StatSample
  currentReleasePathImpl?: (root: string) => string | null
  killGroupImpl?: (pid: number, signal: NodeJS.Signals) => void
  sleepImpl?: (ms: number) => Promise<void>
}

function resolveDefaultPollIntervalMs(): number {
  const raw = process.env.STARHIVE_LAUNCHER_TXN_POLL_MS?.trim()
  if (raw !== undefined && /^\d+$/.test(raw)) {
    const parsed = Number.parseInt(raw, 10)
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed
  }
  return DEFAULT_TXN_POLL_MS
}

export class SwitchExitWatch<TChild extends WatchedChild = WatchedChild> {
  private readonly root: string
  private readonly exitGraceMs: number
  private readonly pollIntervalMs: number
  private readonly reapWaitMs: number
  private readonly reapPollMs: number
  private readonly now: () => number
  private readonly statSyncImpl: (filePath: string) => StatSample
  private readonly currentReleasePathImpl: (root: string) => string | null
  private readonly killGroupImpl: (pid: number, signal: NodeJS.Signals) => void
  private readonly sleepImpl: (ms: number) => Promise<void>
  private readonly opts: SwitchExitWatchOptions<TChild>

  private exitTimer: NodeJS.Timeout | undefined
  private pollTimer: NodeJS.Timeout | undefined
  private pollChild: TChild | null = null
  private lastTxnStatKey: string | null = null
  private armedChild: TChild | null = null
  private armedTrigger: WatchTrigger | null = null
  private armedExitCode: number | null = null
  private armedTxnId: string | null = null
  private timeoutHandlingChild: TChild | null = null

  constructor(opts: SwitchExitWatchOptions<TChild>) {
    this.opts = opts
    this.root = opts.root
    this.exitGraceMs = Math.max(0, opts.exitGraceMs)
    this.pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? resolveDefaultPollIntervalMs())
    this.reapWaitMs = Math.max(0, opts.reapWaitMs ?? DEFAULT_REAP_WAIT_MS)
    this.reapPollMs = Math.max(1, opts.reapPollMs ?? DEFAULT_REAP_POLL_MS)
    this.now = opts.now ?? (() => Date.now())
    this.statSyncImpl = opts.statSyncImpl ?? ((filePath: string) => statSync(filePath))
    this.currentReleasePathImpl = opts.currentReleasePathImpl ?? currentReleasePath
    this.killGroupImpl = opts.killGroupImpl ?? ((pid, signal) => killGroup(pid, signal))
    this.sleepImpl = opts.sleepImpl ?? sleep
  }

  /** Begin lightweight 5s `statSync(update-txn.json)` polling while in `normal` mode. */
  startNormalPoll(state: TChild): void {
    this.stopPoll()
    if (this.opts.isShuttingDown() || this.opts.getMode() !== 'normal') return
    if (this.opts.getCurrentChild() !== state || state.exited || state.suppressed) return
    this.pollChild = state
    this.lastTxnStatKey = null
    this.pollTimer = setInterval(() => {
      this.pollTxn(state)
    }, this.pollIntervalMs)
    this.pollTimer.unref?.()
  }

  /** Primary 0ms trigger: child sent `{ type: 'exiting', gen, code?, txnId? }` over IPC. */
  onExitingMessage(state: TChild, message: { gen?: unknown; code?: unknown; txnId?: unknown }): void {
    if (typeof message.gen !== 'number') {
      this.opts.log('exiting_invalid', { expected: state.gen, got: message.gen })
      return
    }
    if (message.gen !== state.gen) {
      this.opts.log('exiting_gen_mismatch', { expected: state.gen, got: message.gen })
      return
    }
    if (this.opts.isShuttingDown() || this.opts.getMode() !== 'normal') return
    if (this.opts.getCurrentChild() !== state || state.exited || state.suppressed) return
    const code = typeof message.code === 'number' ? message.code : null
    const txnId = typeof message.txnId === 'string' && message.txnId !== '' ? message.txnId : null
    this.opts.log('child_exiting', { pid: state.pid, gen: state.gen, code, txnId })
    this.arm(state, this.exitGraceMs, 'ipc_exiting', code, txnId)
  }

  /** Secondary trigger: child IPC channel disconnected while still alive in `normal` mode. */
  onChildDisconnect(state: TChild): void {
    if (this.opts.isShuttingDown() || this.opts.getMode() !== 'normal') return
    if (this.opts.getCurrentChild() !== state || state.exited || state.suppressed) return
    if (this.armedChild === state) return
    const txn = this.opts.readTxn('child_disconnect')
    if (txn === null || txn.phase !== 'switched') return
    this.arm(state, this.exitGraceMs, 'ipc_disconnect', 75, txn.txnId)
  }

  /** Clear timers only if they belong to the given child (protects a newly spawned child). */
  clearFor(state: TChild): void {
    if (this.pollChild === state) this.stopPoll()
    if (this.armedChild === state) this.clearExitTimer()
  }

  /** Unconditionally clear all watchdog timers (shutdown / halt). */
  clear(): void {
    this.stopPoll()
    this.clearExitTimer()
  }

  private stopPoll(): void {
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
    this.pollChild = null
    this.lastTxnStatKey = null
  }

  private clearExitTimer(): void {
    if (this.exitTimer !== undefined) {
      clearTimeout(this.exitTimer)
      this.exitTimer = undefined
    }
    this.armedChild = null
    this.armedTrigger = null
    this.armedExitCode = null
    this.armedTxnId = null
  }

  private readTxnStatKey(): string | null {
    try {
      const st = this.statSyncImpl(txnPath(this.root))
      return `${st.mtimeMs}:${st.ino ?? ''}:${st.size ?? ''}`
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      return null
    }
  }

  private isSwitchedTxnForChild(state: TChild, txn: UpdateTxn): boolean {
    if (txn.phase !== 'switched') return false
    if (txn.gen === state.gen) return true
    if (txn.to === null) return false
    const current = this.currentReleasePathImpl(this.root)
    if (current === null) return false
    const runningDir = path.dirname(state.entry)
    return sameRelease(this.root, current, txn.to) && !sameRelease(this.root, current, runningDir)
  }

  private pollTxn(state: TChild): void {
    if (
      this.opts.isShuttingDown() ||
      this.opts.getMode() !== 'normal' ||
      this.opts.getCurrentChild() !== state ||
      state.exited ||
      state.suppressed
    ) {
      this.stopPoll()
      return
    }
    if (this.armedChild === state) return

    const statKey = this.readTxnStatKey()
    if (statKey === null) {
      this.lastTxnStatKey = null
      return
    }
    if (statKey === this.lastTxnStatKey) return
    this.lastTxnStatKey = statKey

    const txn = this.opts.readTxn('txn_poll')
    if (txn === null || !this.isSwitchedTxnForChild(state, txn)) return

    const updatedMs = Date.parse(txn.updatedAt ?? txn.startedAt)
    const remainingMs = Number.isFinite(updatedMs)
      ? Math.max(0, Math.min(this.exitGraceMs, updatedMs + this.exitGraceMs - this.now()))
      : this.exitGraceMs
    this.arm(state, remainingMs, 'disk_poll', 75, txn.txnId)
  }

  private arm(
    state: TChild,
    delayMs: number,
    trigger: WatchTrigger,
    code: number | null,
    txnId: string | null,
  ): void {
    if (this.armedChild === state || this.timeoutHandlingChild === state) return
    this.armedChild = state
    this.armedTrigger = trigger
    this.armedExitCode = code
    this.armedTxnId = txnId
    this.opts.log('switch_exit_watch_armed', {
      pid: state.pid,
      gen: state.gen,
      trigger,
      delayMs,
      code,
      txnId,
    })
    if (delayMs <= 0) {
      void this.onSwitchExitTimeout(state).catch(error => this.opts.onError(error))
      return
    }
    this.exitTimer = setTimeout(() => {
      this.exitTimer = undefined
      void this.onSwitchExitTimeout(state).catch(error => this.opts.onError(error))
    }, delayMs)
  }

  private async onSwitchExitTimeout(state: TChild): Promise<void> {
    if (this.timeoutHandlingChild === state) return
    const trigger = this.armedTrigger
    const exitCode = this.armedExitCode
    const armedTxnId = this.armedTxnId
    this.clearFor(state)

    if (
      this.opts.isShuttingDown() ||
      this.opts.getCurrentChild() !== state ||
      state.exited ||
      state.suppressed
    ) {
      return
    }
    this.timeoutHandlingChild = state
    try {
      const txn = this.opts.readTxn('switch_exit_timeout')
      if (txn !== null && txn.phase === 'switched' && txn.to !== null) {
        this.opts.log('switch_exit_timeout', {
          pid: state.pid,
          gen: state.gen,
          txnId: txn.txnId,
          exitGraceMs: this.exitGraceMs,
          trigger,
        })
        state.suppressed = true
        this.killGroupImpl(state.pid, 'SIGKILL')
        const deadline = this.now() + this.reapWaitMs
        while (!state.exited && !this.opts.isShuttingDown() && this.now() < deadline) {
          await this.sleepImpl(this.reapPollMs)
        }
        if (this.opts.isShuttingDown()) return
        if (state.exited) {
          this.opts.log('switch_exit_sigkill_reaped', {
            pid: state.pid,
            gen: state.gen,
            txnId: txn.txnId,
          })
        } else {
          this.opts.log('switch_exit_sigkill_unreaped', {
            pid: state.pid,
            gen: state.gen,
            txnId: txn.txnId,
            reapWaitMs: this.reapWaitMs,
          })
          this.opts.warn(
            `switch exit SIGKILL did not reap pid ${state.pid} (gen=${state.gen}, txnId=${txn.txnId}) within ${this.reapWaitMs}ms; launching new version`,
          )
        }
        this.opts.beginConfirm(txn)
        return
      }

      // Non-switched exiting (e.g. irreversible hostAgent drain failure exit(1)):
      // force-kill the hung child and recover through normal restart backoff.
      this.opts.log('exiting_timeout', {
        pid: state.pid,
        gen: state.gen,
        code: exitCode,
        txnId: armedTxnId,
        exitGraceMs: this.exitGraceMs,
        trigger,
      })
      state.suppressed = true
      this.killGroupImpl(state.pid, 'SIGKILL')
      const deadline = this.now() + this.reapWaitMs
      while (!state.exited && !this.opts.isShuttingDown() && this.now() < deadline) {
        await this.sleepImpl(this.reapPollMs)
      }
      if (this.opts.isShuttingDown()) return
      if (!state.exited) {
        this.opts.log('exiting_sigkill_unreaped', {
          pid: state.pid,
          gen: state.gen,
          code: exitCode,
          reapWaitMs: this.reapWaitMs,
        })
        this.opts.warn(
          `exiting SIGKILL did not reap pid ${state.pid} (gen=${state.gen}) within ${this.reapWaitMs}ms; scheduling restart`,
        )
      }
      this.opts.scheduleRestart(state)
    } finally {
      if (this.timeoutHandlingChild === state) this.timeoutHandlingChild = null
    }
  }
}
