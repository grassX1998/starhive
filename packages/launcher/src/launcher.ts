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
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs, USAGE, type LauncherOptions } from './cli'
import {
  captureChildIdentity,
  isDarwinProcessModel,
  isOurChild,
  isPidAlive,
  killGroup,
  readChildIdentity,
  sleep,
} from './processControl'
import {
  atomicSymlink,
  atomicWriteFile,
  currentLink,
  currentReleasePath,
  readTxn,
  releasePath,
  sameRelease,
  stateDir,
  toLinkTarget,
  TxnCorruptError,
  txnPath,
  updateLogPath,
  writeTxn,
  type UpdateTxn,
} from './txn'

export { parseArgs, USAGE, type LauncherOptions }

/** launcher 进入 halted 时的专用退出码（systemd RestartPreventExitStatus=78）。 */
const EXIT_HALTED = 78
/** launchd 的 KeepAlive=SuccessfulExit:false 不重启成功退出的进程，halted 时退 0。 */
const EXIT_HALTED_LAUNCHD = 0

const CHILD_PID_FILE = 'launcher-child.json'
const GEN_FILE = 'launch-gen.json'

type RunMode = 'normal' | 'confirming' | 'post_rollback' | 'rolling_back' | 'halted'

interface ChildState {
  child: ChildProcess
  pid: number
  gen: number
  entry: string
  ready: boolean
  exited: boolean
  exitCode: number | null
  signal: NodeJS.Signals | null
}

export class Launcher {
  private readonly root: string
  private readonly options: LauncherOptions
  private child: ChildState | null = null
  private mode: RunMode = 'normal'
  private confirmTimer: NodeJS.Timeout | undefined
  private restartTimer: NodeJS.Timeout | undefined
  private stableTimer: NodeJS.Timeout | undefined
  private shuttingDown = false
  private suppressExit = false
  private crashCount = 0

  constructor(options: LauncherOptions) {
    this.root = path.resolve(options.root)
    this.options = options
  }

  // ---------------------------------------------------------------------------
  // logging
  // ---------------------------------------------------------------------------

  private log(event: string, fields: Record<string, unknown> = {}): void {
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      event,
      launcherPid: process.pid,
      ...fields,
    })}\n`
    try {
      mkdirSync(stateDir(this.root), { recursive: true })
      appendFileSync(updateLogPath(this.root), line)
    } catch (error) {
      process.stderr.write(`[starhive-launcher] cannot write update log: ${String(error)}\n`)
    }
  }

  private warn(message: string): void {
    process.stderr.write(`[starhive-launcher] ${message}\n`)
  }

  /** Report a fatal startup/event-loop error (public: used by the entrypoint). */
  fatal(error: unknown): void {
    this.log('launcher_error', { error: String(error) })
    this.warn(`fatal: ${String(error)}`)
  }

  // ---------------------------------------------------------------------------
  // generation / pid bookkeeping
  // ---------------------------------------------------------------------------

  private genFile(): string {
    return path.join(stateDir(this.root), GEN_FILE)
  }

  private childPidFile(): string {
    return path.join(stateDir(this.root), CHILD_PID_FILE)
  }

  private readPersistedGen(): number {
    try {
      const parsed = JSON.parse(readFileSync(this.genFile(), 'utf8')) as { gen?: unknown }
      return typeof parsed.gen === 'number' && Number.isFinite(parsed.gen) && parsed.gen >= 0
        ? parsed.gen
        : 0
    } catch {
      return 0
    }
  }

  private allocateGen(floor = 0): number {
    const gen = Math.max(this.readPersistedGen(), Number.isFinite(floor) ? floor : 0) + 1
    atomicWriteFile(this.genFile(), `${JSON.stringify({ gen })}\n`, { mode: 0o600 })
    return gen
  }

  private writeChildPid(state: ChildState): void {
    const identity = captureChildIdentity(state.pid)
    const record: Record<string, unknown> = {
      pid: state.pid,
      gen: state.gen,
      entry: state.entry,
      // 仅用于展示/日志；进程身份判断只认 bootId + pidStart。
      startedAt: new Date().toISOString(),
    }
    if (identity !== null) {
      record.bootId = identity.bootId
      record.pidStart = identity.pidStart
    }
    atomicWriteFile(this.childPidFile(), `${JSON.stringify(record)}\n`, { mode: 0o600 })
  }

  private clearChildPid(pid: number): void {
    try {
      const parsed = JSON.parse(readFileSync(this.childPidFile(), 'utf8')) as { pid?: unknown }
      if (parsed.pid === pid) unlinkSync(this.childPidFile())
    } catch {
      // missing or unreadable: nothing to clear
    }
  }

  /** 身份无法确认：不发信号也不重复启动，记告警后等待它自己退出。 */
  private async waitForUnknownStaleChild(pid: number): Promise<void> {
    this.log('stale_child_unknown_identity', { pid, reason: 'identity_unverifiable' })
    this.warn(
      `cannot verify stale child pid ${pid}; not signalling it and not starting a duplicate`,
    )
    while (!this.shuttingDown && isPidAlive(pid)) await sleep(250)
    if (this.shuttingDown) return
    try {
      unlinkSync(this.childPidFile())
    } catch {
      // ignore
    }
  }

  /** Kill a child left behind when the previous launcher was SIGKILLed. */
  private async killStaleChild(): Promise<void> {
    let record: { pid?: unknown; bootId?: unknown; pidStart?: unknown }
    try {
      record = JSON.parse(readFileSync(this.childPidFile(), 'utf8')) as typeof record
    } catch {
      return
    }
    const pid = typeof record.pid === 'number' ? record.pid : 0
    if (pid <= 0) {
      try {
        unlinkSync(this.childPidFile())
      } catch {
        // ignore
      }
      return
    }
    if (pid === process.pid || !isPidAlive(pid)) {
      try {
        unlinkSync(this.childPidFile())
      } catch {
        // ignore
      }
      return
    }
    const persistedBootId =
      typeof record.bootId === 'string' && record.bootId !== '' ? record.bootId : null
    const persistedPidStart =
      typeof record.pidStart === 'string' && record.pidStart !== '' ? record.pidStart : null

    let ours = false
    if (persistedBootId !== null && persistedPidStart !== null) {
      const identity = readChildIdentity(pid)
      if (identity === null) {
        // 无法读取当前身份：既不能确认也不能否认，等待而不是猜测。
        await this.waitForUnknownStaleChild(pid)
        return
      }
      if (identity.bootId !== persistedBootId) {
        this.log('stale_child_skipped', { pid, reason: 'boot_mismatch' })
        try {
          unlinkSync(this.childPidFile())
        } catch {
          // ignore
        }
        return
      }
      if (identity.pidStart !== persistedPidStart) {
        this.log('stale_child_skipped', { pid, reason: 'pid_start_mismatch' })
        try {
          unlinkSync(this.childPidFile())
        } catch {
          // ignore
        }
        return
      }
      ours = true
    } else if (isDarwinProcessModel()) {
      // 旧记录没有身份信息，darwin 上又没有 /proc 可佐证：按身份不明处理。
      await this.waitForUnknownStaleChild(pid)
      return
    } else {
      // Linux 兼容旧记录：仍用 /proc cmdline 判定（旧 launcher 的行为）。
      ours = isOurChild(pid, this.root)
    }
    if (!ours) {
      this.log('stale_child_skipped', { pid, reason: 'not_our_child' })
      try {
        unlinkSync(this.childPidFile())
      } catch {
        // ignore
      }
      return
    }
    this.log('stale_child_kill', { pid })
    killGroup(pid, 'SIGTERM')
    const deadline = Date.now() + this.options.termGraceMs
    while (Date.now() < deadline && isPidAlive(pid)) await sleep(25)
    if (isPidAlive(pid)) {
      killGroup(pid, 'SIGKILL')
      const hardDeadline = Date.now() + 1_000
      while (Date.now() < hardDeadline && isPidAlive(pid)) await sleep(25)
    }
    try {
      unlinkSync(this.childPidFile())
    } catch {
      // ignore
    }
  }

  // ---------------------------------------------------------------------------
  // transaction reads
  // ---------------------------------------------------------------------------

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

  // ---------------------------------------------------------------------------
  // lifecycle
  // ---------------------------------------------------------------------------

  async start(): Promise<void> {
    mkdirSync(stateDir(this.root), { recursive: true })
    this.log('launcher_start', {
      root: this.root,
      confirmMs: this.options.confirmMs,
      termGraceMs: this.options.termGraceMs,
      backoffMs: this.options.backoffMs,
      backoffMaxMs: this.options.backoffMaxMs,
    })
    await this.killStaleChild()
    if (this.shuttingDown) return

    let txn: UpdateTxn | null
    try {
      txn = readTxn(this.root)
    } catch (error) {
      if (error instanceof TxnCorruptError) {
        this.quarantineTxn()
        this.halt(`txn_corrupt: ${error.message}`, null)
      }
      throw error
    }

    if (txn !== null) {
      this.log('resume_txn', { txnId: txn.txnId, phase: txn.phase, gen: txn.gen })
    }

    if (txn?.phase === 'halted') {
      this.warn(`refusing to start: transaction ${txn.txnId} is halted (${txn.reason ?? 'no reason'})`)
      this.log('halt_resume', {
        txnId: txn.txnId,
        supervisor: process.env.STARHIVE_SUPERVISOR ?? null,
      })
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
      atomicSymlink(toLinkTarget(this.root, to), currentLink(this.root))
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
      atomicSymlink(toLinkTarget(this.root, expected), currentLink(this.root))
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
    const gen = this.allocateGen(txn.gen)
    const next = writeTxn(this.root, { ...txn, phase: 'confirming', gen })
    this.spawnCurrent('confirming', { gen, txn: next })
    this.armConfirmTimer()
  }

  private armConfirmTimer(): void {
    this.clearConfirmTimer()
    this.confirmTimer = setTimeout(() => {
      void this.onConfirmTimeout()
    }, this.options.confirmMs)
  }

  private clearConfirmTimer(): void {
    if (this.confirmTimer !== undefined) {
      clearTimeout(this.confirmTimer)
      this.confirmTimer = undefined
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== undefined) {
      clearTimeout(this.restartTimer)
      this.restartTimer = undefined
    }
  }

  private clearStableTimer(): void {
    if (this.stableTimer !== undefined) {
      clearTimeout(this.stableTimer)
      this.stableTimer = undefined
    }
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

  // ---------------------------------------------------------------------------
  // child process
  // ---------------------------------------------------------------------------

  private spawnCurrent(
    mode: 'normal' | 'confirming' | 'post_rollback',
    opts: { gen?: number; txn?: UpdateTxn | null } = {},
  ): ChildState {
    const txn = opts.txn ?? null
    const entry = path.join(currentLink(this.root), 'main.mjs')
    if (!existsSync(entry)) {
      this.halt('no_current_entry', txn)
    }
    const gen = opts.gen ?? this.allocateGen(txn?.gen ?? 0)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      STARHIVE_ROOT: this.root,
      STARHIVE_LAUNCH_GEN: String(gen),
    }
    let child: ChildProcess
    try {
      child = spawn(process.execPath, [entry, ...this.options.childArgs], {
        cwd: this.root,
        env,
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      })
    } catch (error) {
      this.halt(`spawn_failed: ${String(error)}`, txn)
    }
    const pid = child.pid ?? -1
    const state: ChildState = {
      child,
      pid,
      gen,
      entry,
      ready: false,
      exited: false,
      exitCode: null,
      signal: null,
    }
    this.child = state
    this.mode = mode
    if (pid > 0) {
      try {
        this.writeChildPid(state)
      } catch (error) {
        this.log('child_pid_write_failed', { pid, error: String(error) })
      }
    }
    this.log('spawn', { pid, gen, mode, entry, txnId: txn?.txnId ?? null })
    child.on('message', (message: unknown) => {
      this.onChildMessage(state, message)
    })
    child.on('exit', (code, signal) => {
      void this.onChildExit(state, code, signal)
    })
    child.on('error', (error) => {
      this.log('child_error', { pid, gen, error: String(error) })
      if (this.child === state && !this.shuttingDown) {
        this.halt(`child_error: ${String(error)}`, txn)
      }
    })
    return state
  }

  private onChildMessage(state: ChildState, message: unknown): void {
    if (typeof message !== 'object' || message === null) return
    const record = message as { type?: unknown; gen?: unknown }
    if (record.type !== 'ready') return
    if (typeof record.gen !== 'number') {
      this.log('ready_invalid', { expected: state.gen, got: record.gen })
      return
    }
    if (record.gen !== state.gen) {
      this.log('ready_gen_mismatch', { expected: state.gen, got: record.gen })
      return
    }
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
      if (txn.phase !== 'confirming' && txn.phase !== 'switched') {
        this.halt(`ready_bad_phase:${txn.phase}`, txn)
      }
      writeTxn(this.root, { ...txn, phase: 'committed', gen: state.gen })
      this.mode = 'normal'
      this.crashCount = 0
      this.log('committed', { txnId: txn.txnId, gen: state.gen })
      return
    }
    if (this.mode === 'post_rollback') {
      this.mode = 'normal'
      this.crashCount = 0
      this.log('rollback_target_ready', { gen: state.gen })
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
    this.clearStableTimer()
    if (this.child === state) this.child = null
    if (state.pid > 0) this.clearChildPid(state.pid)
    const suppressed = this.suppressExit
    this.log('child_exited', { pid: state.pid, gen: state.gen, code, signal, suppressed })
    if (suppressed) return
    if (this.shuttingDown) return

    const mode = this.mode
    if (mode === 'confirming' && !state.ready) {
      await this.rollback(
        `candidate_exited_before_ready (code=${String(code)}, signal=${String(signal)})`,
        code,
      )
      return
    }
    if (code === 75) {
      await this.handleExit75(state)
      return
    }
    if (mode === 'post_rollback' && !state.ready) {
      this.halt(
        `rollback_target_failed (code=${String(code)}, signal=${String(signal)})`,
        this.readTxnOrHalt('rollback_target_failed'),
      )
    }
    this.scheduleRestart(state)
  }

  /** A child exited 75: it wrote phase=switched. Relaunch current and confirm. */
  private async handleExit75(state: ChildState): Promise<void> {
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
      pid: state.pid,
      code: state.exitCode,
      signal: state.signal,
      crashCount: this.crashCount,
      delay,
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
    this.suppressExit = true
    try {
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
    } finally {
      this.suppressExit = false
    }
  }

  // ---------------------------------------------------------------------------
  // confirm timeout / rollback
  // ---------------------------------------------------------------------------

  private async onConfirmTimeout(): Promise<void> {
    if (this.mode !== 'confirming') return
    const state = this.child
    if (state === null || state.ready) return
    this.log('confirm_timeout', { gen: state.gen, confirmMs: this.options.confirmMs })
    this.clearConfirmTimer()
    this.mode = 'rolling_back'
    await this.stopChild(state)
    await this.rollback('confirm_timeout', null)
  }

  private async rollback(reason: string, exitCode: number | null): Promise<void> {
    this.clearConfirmTimer()
    this.mode = 'rolling_back'
    const txn = this.readTxnOrHalt('rollback')
    if (txn === null) this.halt('rollback_without_txn', null)
    const from = txn.from
    if (from === null) this.halt('from_missing', txn)
    if (!existsSync(releasePath(this.root, from))) this.halt('from_missing', txn)

    this.log('rollback_start', { txnId: txn.txnId, reason, exitCode })
    const rolling = writeTxn(this.root, { ...txn, phase: 'rolling_back', reason })
    await this.runRollbackHook(rolling)
    if (!existsSync(releasePath(this.root, from))) {
      this.halt('from_missing_during_rollback', rolling)
    }
    atomicSymlink(toLinkTarget(this.root, from), currentLink(this.root))
    const rolled = writeTxn(this.root, { ...rolling, phase: 'rolled_back' })
    this.log('rolled_back', { txnId: rolled.txnId })
    this.mode = 'post_rollback'
    this.spawnCurrent('post_rollback', { txn: rolled })
  }

  /**
   * Hook convention: `<from>/rollback-hook.mjs` first (the old, known-good
   * release owns the DB snapshot restore), falling back to
   * `<root>/current/rollback-hook.mjs` (the failed candidate) for older
   * releases that predate the convention.
   */
  private resolveRollbackHook(txn: UpdateTxn): string | null {
    if (txn.from !== null) {
      const candidate = path.join(releasePath(this.root, txn.from), 'rollback-hook.mjs')
      if (existsSync(candidate)) return candidate
    }
    const current = path.join(currentLink(this.root), 'rollback-hook.mjs')
    if (existsSync(current)) return current
    return null
  }

  private async runRollbackHook(txn: UpdateTxn): Promise<void> {
    const hook = this.resolveRollbackHook(txn)
    if (hook === null) {
      this.log('rollback_hook_absent', { txnId: txn.txnId })
      return
    }
    this.log('rollback_hook_start', { hook, txnId: txn.txnId })
    const context = {
      root: this.root,
      txn,
      from: txn.from,
      to: txn.to,
      log: (event: string, fields: Record<string, unknown> = {}) => {
        this.log(`hook:${event}`, fields)
      },
    }
    let timer: NodeJS.Timeout | undefined
    try {
      const mod = (await import(`${pathToFileURL(hook).href}?t=${Date.now()}`)) as {
        default?: unknown
        onRollback?: unknown
      }
      const fn = typeof mod.default === 'function' ? mod.default : mod.onRollback
      if (typeof fn !== 'function') {
        this.log('rollback_hook_invalid', { hook })
        return
      }
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`rollback hook timed out after ${this.options.hookTimeoutMs}ms`))
        }, this.options.hookTimeoutMs)
      })
      await Promise.race([(fn as (ctx: typeof context) => unknown)(context), timeout])
      this.log('rollback_hook_done', { hook })
    } catch (error) {
      this.log('rollback_hook_error', { hook, error: String(error) })
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  // ---------------------------------------------------------------------------
  // halt / shutdown
  // ---------------------------------------------------------------------------

  /**
   * halted 的退出码：systemd 下用 78 配合 RestartPreventExitStatus，
   * launchd 下用 0 配合 KeepAlive={SuccessfulExit:false}。
   */
  private haltExitCode(): number {
    return process.env.STARHIVE_SUPERVISOR === 'launchd' ? EXIT_HALTED_LAUNCHD : EXIT_HALTED
  }

  private halt(reason: string, txn: UpdateTxn | null): never {
    this.mode = 'halted'
    this.clearConfirmTimer()
    this.clearRestartTimer()
    this.clearStableTimer()
    const record: UpdateTxn = txn ?? {
      txnId: `halt-${Date.now()}`,
      from: null,
      to: null,
      phase: 'halted',
      gen: this.readPersistedGen(),
      startedAt: new Date().toISOString(),
    }
    const halted: UpdateTxn = { ...record, phase: 'halted', reason }
    try {
      writeTxn(this.root, halted)
    } catch (error) {
      this.log('halt_write_failed', { reason, error: String(error) })
    }
    this.log('halt', {
      reason,
      txnId: halted.txnId,
      from: halted.from,
      to: halted.to,
      supervisor: process.env.STARHIVE_SUPERVISOR ?? null,
    })
    this.warn(`HALTED: ${reason}`)
    const state = this.child
    if (state !== null && !state.exited) {
      this.suppressExit = true
      killGroup(state.pid, 'SIGKILL')
    }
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
    this.clearConfirmTimer()
    this.clearRestartTimer()
    this.clearStableTimer()
    const state = this.child
    if (state !== null && !state.exited) {
      await this.stopChild(state)
    }
    this.log('shutdown_complete', { signal })
    process.exit(0)
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1]
  if (entry === undefined || entry === '') return false
  return pathToFileURL(path.resolve(entry)).href === import.meta.url
}

if (isMainModule()) {
  const parsed = (() => {
    try {
      return parseArgs(process.argv.slice(2))
    } catch (error) {
      process.stderr.write(`[starhive-launcher] ${(error as Error).message}\n\n${USAGE}`)
      process.exit(2)
    }
  })()

  if (parsed.help) {
    process.stdout.write(USAGE)
    process.exit(0)
  }

  const launcher = new Launcher(parsed)
  process.on('SIGTERM', () => {
    void launcher.shutdown('SIGTERM')
  })
  process.on('SIGINT', () => {
    void launcher.shutdown('SIGINT')
  })
  process.on('SIGHUP', () => {
    launcher.forwardSignal('SIGHUP')
  })

  launcher.start().catch((error: unknown) => {
    launcher.fatal(error)
    process.exit(1)
  })
}
