/**
 * starhive resident launcher.
 *
 * Runs `<root>/current/main.mjs` as a detached child with an IPC channel and
 * owns the update transaction state machine described in
 * docs/architecture.md §3. The built file is a single self-contained
 * `lib/launcher.mjs` with no external dependencies, meant to be copied to
 * `<root>/launcher.mjs`.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, renameSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { parseArgs, USAGE, type LauncherOptions } from './cli'
import { SwitchExitWatch } from './exitWatch'
import {
  installStdioErrorGuards, killGroup, openChildStdio, safeWriteStderr, sleep,
} from './processControl'
import { runRollbackHook } from './rollbackHook'
import {
  allocateGen, clearChildPid, killStaleChild, readPersistedGen, writeChildPid,
} from './staleChild'
import {
  currentLink, currentReleasePath, readTxn, releasePath, sameRelease, setCurrentLink,
  stateDir, TxnCorruptError, txnPath, updateLogPath, writeTxn, type UpdateTxn,
} from './txn'

export { parseArgs, USAGE, type LauncherOptions }

/** launcher 进入 halted 时的专用退出码（systemd RestartPreventExitStatus=78）。 */
const EXIT_HALTED = 78
/** launchd 的 KeepAlive=SuccessfulExit:false 不重启成功退出的进程，halted 时退 0。 */
const EXIT_HALTED_LAUNCHD = 0

type RunMode = 'normal' | 'confirming' | 'post_rollback' | 'rolling_back' | 'halted'

interface ChildState {
  child: ChildProcess
  pid: number
  gen: number
  entry: string
  ready: boolean
  exited: boolean
  suppressed: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export class Launcher {
  private readonly root: string
  private readonly options: LauncherOptions
  private readonly exitWatch: SwitchExitWatch<ChildState>
  private child: ChildState | null = null
  private mode: RunMode = 'normal'
  private confirmTxn: UpdateTxn | null = null
  private confirmTimer: NodeJS.Timeout | undefined
  private postRollbackTimer: NodeJS.Timeout | undefined
  private restartTimer: NodeJS.Timeout | undefined
  private stableTimer: NodeJS.Timeout | undefined
  private shuttingDown = false
  private rollbackPromise: Promise<void> | null = null
  private crashCount = 0

  constructor(options: LauncherOptions) {
    this.root = path.resolve(options.root)
    this.options = options
    this.exitWatch = new SwitchExitWatch<ChildState>({
      root: this.root,
      exitGraceMs: options.exitGraceMs,
      getMode: () => this.mode,
      getCurrentChild: () => this.child,
      isShuttingDown: () => this.shuttingDown,
      readTxn: context => this.readTxnOrHalt(context),
      beginConfirm: txn => this.beginConfirm(txn),
      scheduleRestart: state => this.scheduleRestart(state),
      log: (event, fields) => this.log(event, fields),
      warn: msg => this.warn(msg),
      onError: error => this.fatal(error),
    })
  }

  private log(event: string, fields: Record<string, unknown> = {}): void {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), event, launcherPid: process.pid, ...fields })}\n`
    try {
      mkdirSync(stateDir(this.root), { recursive: true })
      appendFileSync(updateLogPath(this.root), line)
    } catch (error) {
      safeWriteStderr(`[starhive-launcher] cannot write update log: ${String(error)}\n`)
    }
  }

  private warn(message: string): void {
    safeWriteStderr(`[starhive-launcher] ${message}\n`)
  }

  /** Report a fatal startup/event-loop error (public: used by the entrypoint). */
  fatal(error: unknown): void {
    this.log('launcher_error', { error: String(error) })
    this.warn(`fatal: ${String(error)}`)
  }

  /** Read the transaction, quarantining and halting on corruption. */
  private readTxnOrHalt(context: string): UpdateTxn | null {
    try {
      return readTxn(this.root)
    } catch (error) {
      if (error instanceof TxnCorruptError) {
        this.quarantineTxn()
        this.halt(`txn_corrupt (${context}): ${error.message}`, null)
      }
      throw error
    }
  }

  private quarantineTxn(): void {
    const source = txnPath(this.root)
    const dest = path.join(stateDir(this.root), `update-txn.corrupt-${Date.now()}.json`)
    try {
      renameSync(source, dest)
      this.log('txn_quarantined', { dest })
    } catch (error) {
      this.log('txn_quarantine_failed', { error: String(error) })
    }
  }

  async start(): Promise<void> {
    mkdirSync(stateDir(this.root), { recursive: true })
    this.log('launcher_start', {
      root: this.root, confirmMs: this.options.confirmMs, termGraceMs: this.options.termGraceMs,
      exitGraceMs: this.options.exitGraceMs, backoffMs: this.options.backoffMs, backoffMaxMs: this.options.backoffMaxMs,
    })
    await killStaleChild({
      root: this.root, termGraceMs: this.options.termGraceMs,
      isShuttingDown: () => this.shuttingDown,
      log: (event, fields) => this.log(event, fields),
      warn: msg => this.warn(msg),
    })
    if (this.shuttingDown) return

    const txn = this.readTxnOrHalt('start')

    if (txn !== null) {
      this.log('resume_txn', { txnId: txn.txnId, phase: txn.phase, gen: txn.gen })
    }

    if (txn?.phase === 'halted') {
      this.warn(`refusing to start: transaction ${txn.txnId} is halted (${txn.reason ?? 'no reason'})`)
      this.log('halt_resume', { txnId: txn.txnId, supervisor: process.env.STARHIVE_SUPERVISOR ?? null })
      // launchd 用 KeepAlive={SuccessfulExit:false}：halted 必须以 0 退出才不会被反复拉起。
      // systemd 用 RestartPreventExitStatus=78 阻止无意义的重启循环。
      process.exit(this.haltExitCode())
    }

    if (txn?.phase === 'rolling_back') {
      await this.rollback('resume_rolling_back', null)
      return
    }

    if (txn?.phase === 'switched' || txn?.phase === 'confirming') {
      this.resumeConfirm(txn)
      return
    }

    if (txn?.phase === 'prepared') {
      if (txn.to === null) this.halt('txn_missing_to', txn)
      const current = currentReleasePath(this.root)
      if (current !== null && sameRelease(this.root, current, txn.to)) {
        this.beginConfirm(txn)
        return
      }
      await this.rollback('prepared_not_switched', null)
      return
    }

    if (txn?.phase === 'committed' || txn?.phase === 'rolled_back') {
      this.runKnownVersion(txn)
      return
    }

    this.runCurrent(null)
  }

  /** Resume a switched/confirming transaction after a launcher restart. */
  private resumeConfirm(txn: UpdateTxn): void {
    if (txn.to === null) this.halt('txn_missing_to', txn)
    const to = txn.to
    if (!existsSync(releasePath(this.root, to))) this.halt('candidate_missing', txn)
    const current = currentReleasePath(this.root)
    if (!sameRelease(this.root, current, to)) {
      this.log('current_relinked', { from: current, to })
      setCurrentLink(this.root, to)
    }
    this.beginConfirm(txn)
  }

  /** Spawn a committed/rolled_back version, verifying current matches txn. */
  private runKnownVersion(txn: UpdateTxn): void {
    const expected = txn.phase === 'committed' ? txn.to : txn.from
    const current = currentReleasePath(this.root)
    if (current === null) this.halt('current_missing', txn)
    if (expected !== null && !sameRelease(this.root, current, expected)) {
      if (!existsSync(releasePath(this.root, expected))) {
        this.halt('expected_release_missing', txn)
      }
      this.log('current_relinked', { from: current, to: expected })
      setCurrentLink(this.root, expected)
    }
    this.runCurrent(txn)
  }

  private runCurrent(txn: UpdateTxn | null): void {
    if (currentReleasePath(this.root) === null) this.halt('no_current', txn)
    this.spawnCurrent('normal', { txn })
  }

  /**
   * Enter the confirmation window for `txn.to`: allocate a fresh generation,
   * persist phase=confirming, spawn current, arm the timer.
   */
  private beginConfirm(txn: UpdateTxn): void {
    if (txn.to === null) this.halt('txn_missing_to', txn)
    if (!existsSync(releasePath(this.root, txn.to))) this.halt('candidate_missing', txn)
    const gen = allocateGen(this.root, txn.gen)
    const next = writeTxn(this.root, { ...txn, phase: 'confirming', gen })
    this.confirmTxn = next
    this.spawnCurrent('confirming', { gen, txn: next })
    this.armConfirmTimer()
  }

  private armConfirmTimer(): void {
    this.clearConfirmTimer()
    this.confirmTimer = setTimeout(() => {
      void this.onConfirmTimeout().catch(error => this.fatal(error))
    }, this.options.confirmMs)
  }

  private clearConfirmTimer(): void {
    if (this.confirmTimer !== undefined) { clearTimeout(this.confirmTimer); this.confirmTimer = undefined }
  }

  private armPostRollbackTimer(txn: UpdateTxn): void {
    this.clearPostRollbackTimer()
    this.postRollbackTimer = setTimeout(() => {
      void this.onPostRollbackTimeout(txn).catch(error => this.fatal(error))
    }, this.options.confirmMs)
  }

  private clearPostRollbackTimer(): void {
    if (this.postRollbackTimer !== undefined) { clearTimeout(this.postRollbackTimer); this.postRollbackTimer = undefined }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== undefined) { clearTimeout(this.restartTimer); this.restartTimer = undefined }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== undefined) { clearTimeout(this.stableTimer); this.stableTimer = undefined }
  }

  private clearAllTimers(): void {
    this.clearConfirmTimer(); this.clearPostRollbackTimer(); this.clearRestartTimer(); this.clearStableTimer(); this.exitWatch.clear()
  }

  /**
   * Reset the crash backoff only after the child has stayed alive for the
   * backoff ceiling, so a ready-then-crash loop still backs off exponentially.
   */
  private armStableReset(state: ChildState): void {
    this.clearStableTimer()
    this.stableTimer = setTimeout(() => {
      this.stableTimer = undefined
      if (this.child === state && !state.exited) this.crashCount = 0
    }, this.options.backoffMaxMs)
  }

  private spawnCurrent(
    mode: 'normal' | 'confirming' | 'post_rollback',
    opts: { gen?: number; txn?: UpdateTxn | null } = {},
  ): ChildState {
    const txn = opts.txn ?? null
    const currentDir = currentReleasePath(this.root) ?? currentLink(this.root)
    const entry = path.join(currentDir, 'main.mjs')
    if (!existsSync(entry)) {
      this.halt('no_current_entry', txn)
    }
    const gen = opts.gen ?? allocateGen(this.root, txn?.gen ?? 0)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STARHIVE_ROOT: this.root,
      STARHIVE_LAUNCH_GEN: String(gen),
    }
    const childStdio = openChildStdio(this.root, error => {
      this.log('child_log_open_failed', { error: String(error) })
    })
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [entry, ...this.options.childArgs], {
        cwd: this.root,
        env,
        detached: true,
        windowsHide: true,
        stdio: childStdio.stdio,
      })
    } catch (error) {
      this.halt(`spawn_failed: ${String(error)}`, txn)
    } finally {
      childStdio.close()
    }
    const pid = child.pid ?? -1
    const state: ChildState = {
      child, pid, gen, entry, ready: false, exited: false, suppressed: false, exitCode: null, signal: null,
    }
    this.child = state
    this.mode = mode
    // 先绑定事件监听器再同步采集/落盘子进程身份，避免 Windows 下 PowerShell 查询延迟期间遗漏事件挂载。
    child.on('message', (message: unknown) => { this.onChildMessage(state, message) })
    child.on('disconnect', () => { this.exitWatch.onChildDisconnect(state) })
    child.on('exit', (code, signal) => {
      void this.onChildExit(state, code, signal).catch(error => this.fatal(error))
    })
    child.on('error', error => {
      this.log('child_error', { pid, gen, error: String(error) })
      if (this.child === state && !this.shuttingDown) this.halt(`child_error: ${String(error)}`, txn)
    })
    if (pid > 0) {
      try { writeChildPid(this.root, state) } catch (error) { this.log('child_pid_write_failed', { pid, error: String(error) }) }
    }
    this.log('spawn', { pid, gen, mode, entry, txnId: txn?.txnId ?? null })
    if (mode === 'normal') this.exitWatch.startNormalPoll(state)
    return state
  }

  private onChildMessage(state: ChildState, message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const record = message as { type?: unknown; gen?: unknown; code?: unknown; txnId?: unknown }
    if (record.type === 'exiting') { this.exitWatch.onExitingMessage(state, record); return }
    if (record.type !== 'ready') return
    if (typeof record.gen !== 'number') { this.log('ready_invalid', { expected: state.gen, got: record.gen }); return }
    if (record.gen !== state.gen) { this.log('ready_gen_mismatch', { expected: state.gen, got: record.gen }); return }
    if (this.mode === 'rolling_back' || this.mode === 'halted') {
      this.log('ready_ignored_phase', { gen: record.gen, mode: this.mode })
      return
    }
    if (state.ready) return
    state.ready = true
    this.log('ready', { gen: state.gen, mode: this.mode })

    if (this.mode === 'confirming') {
      this.clearConfirmTimer()
      const txn = this.readTxnOrHalt('ready')
      if (txn === null) this.halt('txn_missing_on_ready', null)
      let commitBase = txn
      if (txn.phase !== 'confirming' && txn.phase !== 'switched') {
        const expected = this.confirmTxn
        const current = currentReleasePath(this.root)
        const canRecoverPrepared =
          txn.phase === 'prepared' &&
          expected?.to !== null &&
          expected?.to !== undefined &&
          current !== null &&
          sameRelease(this.root, current, expected.to)
        if (canRecoverPrepared) {
          this.log('ready_recovered_prepared', {
            confirmTxnId: expected.txnId, overwrittenTxnId: txn.txnId, gen: state.gen,
          })
          this.warn(`recovered confirming txn ${expected.txnId} overwritten as prepared (${txn.txnId}) before ready`)
          commitBase = expected
        } else {
          this.halt(`ready_bad_phase:${txn.phase}`, txn)
        }
      }
      writeTxn(this.root, { ...commitBase, phase: 'committed', gen: state.gen })
      this.confirmTxn = null
      this.mode = 'normal'
      this.crashCount = 0
      this.log('committed', { txnId: commitBase.txnId, gen: state.gen })
      this.exitWatch.startNormalPoll(state)
      return
    }
    if (this.mode === 'post_rollback') {
      this.clearPostRollbackTimer()
      this.mode = 'normal'
      this.crashCount = 0
      this.log('rollback_target_ready', { gen: state.gen })
      this.exitWatch.startNormalPoll(state)
      return
    }
    this.armStableReset(state)
  }

  private async onChildExit(
    state: ChildState,
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> {
    state.exited = true
    state.exitCode = code
    state.signal = signal
    if (this.child === state) {
      this.child = null
      this.clearPostRollbackTimer()
      this.clearStableTimer()
      this.exitWatch.clearFor(state)
    }
    if (state.pid > 0) clearChildPid(this.root, state.pid)
    const suppressed = state.suppressed
    this.log('child_exited', { pid: state.pid, gen: state.gen, code, signal, suppressed })
    if (suppressed || this.shuttingDown) return

    const mode = this.mode
    if (mode === 'confirming' && !state.ready) {
      await this.rollback(
        `candidate_exited_before_ready (code=${String(code)}, signal=${String(signal)})`,
        code,
      )
      return
    }
    if (code === 75) {
      this.handleExit75(state)
      return
    }
    if (mode === 'post_rollback' && !state.ready) {
      this.halt(
        `rollback_target_failed (code=${String(code)}, signal=${String(signal)})`,
        this.readTxnOrHalt('rollback_target_failed'),
      )
    }
    if (mode === 'normal') {
      const txn = this.readTxnOrHalt('normal_exit')
      const switched = txn?.phase === 'switched' || (txn?.phase === 'prepared' && txn.to !== null && sameRelease(this.root, currentReleasePath(this.root), txn.to))
      if (txn !== null && switched) {
        this.log('switched_non75_exit', { pid: state.pid, gen: state.gen, code, signal, txnId: txn.txnId })
        this.resumeConfirm(txn)
        return
      }
    }
    this.scheduleRestart(state)
  }

  /** A child exited 75: it wrote phase=switched. Relaunch current and confirm. */
  private handleExit75(state: ChildState): void {
    this.log('exit75', { pid: state.pid, gen: state.gen })
    const txn = this.readTxnOrHalt('exit75')
    if (txn === null) this.halt('exit75_without_txn', null)
    if (txn.phase !== 'switched') this.halt(`exit75_bad_phase:${txn.phase}`, txn)
    if (txn.to === null) this.halt('txn_missing_to', txn)
    if (!existsSync(releasePath(this.root, txn.to))) this.halt('candidate_missing', txn)
    this.beginConfirm(txn)
  }

  private scheduleRestart(state: ChildState): void {
    if (this.shuttingDown) return
    this.crashCount += 1
    const exponent = Math.min(this.crashCount - 1, 30)
    const delay = Math.min(this.options.backoffMaxMs, this.options.backoffMs * 2 ** exponent)
    this.log('restart_scheduled', {
      pid: state.pid, code: state.exitCode, signal: state.signal, crashCount: this.crashCount, delay,
    })
    this.clearRestartTimer()
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined
      if (this.shuttingDown) return
      this.mode = 'normal'
      this.spawnCurrent('normal')
    }, delay)
  }

  /** SIGTERM then SIGKILL the child's process group; suppress exit handling. */
  private async stopChild(state: ChildState): Promise<void> {
    if (state.exited) return
    state.suppressed = true
    this.log('child_stop', { pid: state.pid, gen: state.gen })
    killGroup(state.pid, 'SIGTERM')
    const deadline = Date.now() + this.options.termGraceMs
    while (!state.exited && Date.now() < deadline) await sleep(20)
    if (!state.exited) {
      this.log('child_sigkill', { pid: state.pid, gen: state.gen })
      killGroup(state.pid, 'SIGKILL')
      const hardDeadline = Date.now() + 1_000
      while (!state.exited && Date.now() < hardDeadline) await sleep(20)
    }
  }

  private async onConfirmTimeout(): Promise<void> {
    if (this.shuttingDown || this.mode !== 'confirming') return
    const state = this.child
    if (state === null || state.ready) return
    this.log('confirm_timeout', { gen: state.gen, confirmMs: this.options.confirmMs })
    this.clearConfirmTimer()
    this.mode = 'rolling_back'
    await this.stopChild(state)
    if (this.shuttingDown) return
    await this.rollback('confirm_timeout', null)
  }

  private async onPostRollbackTimeout(txn: UpdateTxn): Promise<void> {
    if (this.shuttingDown || this.mode !== 'post_rollback') return
    const state = this.child
    if (state === null || state.ready || state.exited) return
    this.clearPostRollbackTimer()
    this.log('post_rollback_timeout', {
      pid: state.pid, gen: state.gen, txnId: txn.txnId, confirmMs: this.options.confirmMs,
    })
    await this.stopChild(state)
    if (this.shuttingDown) return
    this.halt('post_rollback_timeout', this.readTxnOrHalt('post_rollback_timeout') ?? txn)
  }

  private rollback(reason: string, exitCode: number | null): Promise<void> {
    if (this.rollbackPromise !== null) return this.rollbackPromise
    const promise = this.runRollback(reason, exitCode).finally(() => {
      if (this.rollbackPromise === promise) this.rollbackPromise = null
    })
    this.rollbackPromise = promise
    return promise
  }

  private async runRollback(reason: string, exitCode: number | null): Promise<void> {
    if (this.shuttingDown) return
    this.clearConfirmTimer()
    this.mode = 'rolling_back'
    const confirmSnapshot = this.confirmTxn
    this.confirmTxn = null
    const diskTxn = this.readTxnOrHalt('rollback')
    const txn =
      diskTxn !== null &&
      diskTxn.phase === 'prepared' &&
      confirmSnapshot !== null &&
      diskTxn.txnId !== confirmSnapshot.txnId
        ? confirmSnapshot
        : diskTxn
    if (txn === null) this.halt('rollback_without_txn', null)
    const from = txn.from
    if (from === null) this.halt('from_missing', txn)
    if (!existsSync(releasePath(this.root, from))) this.halt('from_missing', txn)

    this.log('rollback_start', { txnId: txn.txnId, reason, exitCode })
    const rolling = writeTxn(this.root, { ...txn, phase: 'rolling_back', reason })
    await runRollbackHook({
      root: this.root,
      txn: rolling,
      hookTimeoutMs: this.options.hookTimeoutMs,
      log: (event, fields) => this.log(event, fields),
    })
    if (!existsSync(releasePath(this.root, from))) {
      this.halt('from_missing_during_rollback', rolling)
    }
    setCurrentLink(this.root, from)
    const rolled = writeTxn(this.root, { ...rolling, phase: 'rolled_back' })
    this.log('rolled_back', { txnId: rolled.txnId })
    if (this.shuttingDown) {
      this.log('rollback_spawn_skipped_shutdown', { txnId: rolled.txnId })
      return
    }
    this.mode = 'post_rollback'
    this.spawnCurrent('post_rollback', { txn: rolled })
    this.armPostRollbackTimer(rolled)
  }

  /**
   * halted 的退出码：systemd 下用 78 配合 RestartPreventExitStatus，
   * launchd 下用 0 配合 KeepAlive={SuccessfulExit:false}。
   */
  private haltExitCode(): number {
    return process.env.STARHIVE_SUPERVISOR === 'launchd' ? EXIT_HALTED_LAUNCHD : EXIT_HALTED
  }

  private halt(reason: string, txn: UpdateTxn | null): never {
    this.mode = 'halted'
    this.confirmTxn = null
    this.clearAllTimers()
    const record: UpdateTxn = txn ?? {
      txnId: `halt-${Date.now()}`,
      from: null,
      to: null,
      phase: 'halted',
      gen: readPersistedGen(this.root),
      startedAt: new Date().toISOString(),
    }
    const halted: UpdateTxn = { ...record, phase: 'halted', reason }
    try {
      writeTxn(this.root, halted)
    } catch (error) {
      this.log('halt_write_failed', { reason, error: String(error) })
    }
    this.log('halt', { reason, txnId: halted.txnId, from: halted.from, to: halted.to, supervisor: process.env.STARHIVE_SUPERVISOR ?? null })
    this.warn(`HALTED: ${reason}`)
    const state = this.child
    if (state !== null && !state.exited) { state.suppressed = true; killGroup(state.pid, 'SIGKILL') }
    process.exit(this.haltExitCode())
  }

  /**
   * 把信号转发给当前子进程（SIGHUP：gateway/broker 重新加载配置与证书）。
   * 不改变 launcher 自身的生命周期。
   */
  forwardSignal(signal: NodeJS.Signals): void {
    const state = this.child
    if (state === null || state.exited) {
      this.log('signal_forward_skipped', { signal, reason: 'no_child' })
      return
    }
    this.log('signal_forward', { signal, pid: state.pid, gen: state.gen })
    killGroup(state.pid, signal)
  }

  async shutdown(signal: NodeJS.Signals): Promise<void> {
    if (this.shuttingDown) return
    this.shuttingDown = true
    this.log('shutdown_signal', { signal })
    this.clearAllTimers()
    const state = this.child
    if (state !== null && !state.exited) await this.stopChild(state)
    if (this.rollbackPromise !== null) await this.rollbackPromise.catch(() => undefined)
    const lingering = this.child
    if (lingering !== null && !lingering.exited) await this.stopChild(lingering)
    this.log('shutdown_complete', { signal })
    process.exit(0)
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined || entry === '') return false
  const entryHref = pathToFileURL(path.resolve(entry)).href
  return process.platform === 'win32'
    ? entryHref.toLowerCase() === import.meta.url.toLowerCase()
    : entryHref === import.meta.url
}

if (isMainModule()) {
  installStdioErrorGuards()
  const parsed = (() => {
    try { return parseArgs(process.argv.slice(2)) }
    catch (error) { safeWriteStderr(`[starhive-launcher] ${(error as Error).message}\n\n${USAGE}`); process.exit(2) }
  })()
  if (parsed.help) { process.stdout.write(USAGE); process.exit(0) }
  const launcher = new Launcher(parsed)
  process.on('SIGTERM', () => { void launcher.shutdown('SIGTERM') })
  process.on('SIGINT', () => { void launcher.shutdown('SIGINT') })
  process.on('SIGHUP', () => { launcher.forwardSignal('SIGHUP') })
  launcher.start().catch((error: unknown) => { launcher.fatal(error); process.exit(1) })
}
