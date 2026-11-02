/**
 * Non-retreating control clock guard (GW-P2 §1).
 *
 * The guard keeps one trusted "security time" per store:
 *
 *   securityTime = max(persisted watermark, anchorWall + monotonic elapsed)
 *
 * `process.hrtime.bigint()` supplies the monotonic term, so a wall clock that
 * steps backwards never rewinds security decisions. A forward wall step is
 * accepted (and advances the watermark); a backwards step smaller than the
 * threshold keeps the trusted time without pausing, a larger step pauses every
 * authorization in the scope documented by the plan.
 *
 * Persistence is deliberately independent of business transactions: the only
 * write path is {@link ClockStorePort.commit}, which the store implements as
 * its own `withTx()`. A pause marker therefore survives a business rollback and
 * a process restart. A load or write failure refuses new authorization.
 *
 * A detection found by {@link ClockGuard.assertStillSafe} is committed on the
 * next microtask, i.e. after the synchronous business transaction has rolled
 * back. A process kill between that rollback and the microtask would lose the
 * detection, so {@link ClockGuard.assertSafe} pre-writes an in-flight fence in
 * its own commit and {@link ClockGuard.settle} clears it after the transaction.
 * Startup that finds an uncleared fence pauses with `FENCE_UNCLEARED` and only
 * clears it through the normal healthy-observation window.
 *
 * This is **not** an NTP client and never claims the clock is synchronized:
 * the very first deployment only starts observing (`observing: true`).
 *
 * @module @starhive/control/core/store/clock-guard
 */

/** Stable failure code shared with contracts and bootstrap/management APIs. */
export const CLOCK_UNSAFE = 'CLOCK_UNSAFE'

/** Severe backwards step; the wall clock is "behind the reference" by this. */
export const DEFAULT_ROLLBACK_THRESHOLD_MS = 60_000
/** Continuous healthy observation required before a persisted pause clears. */
export const DEFAULT_RELEASE_WINDOW_MS = 60_000
/** Deviation allowed during the release observation window. */
export const DEFAULT_RELEASE_TOLERANCE_MS = 1_000
/** Idle watermark sampling cadence (the plan requires <= 30 s). */
export const DEFAULT_SAMPLE_INTERVAL_MS = 15_000
/** Rejection audit rows are rate-limited to one per interval. */
export const DEFAULT_REFUSAL_AUDIT_INTERVAL_MS = 60_000

/** Why the guard is refusing new authorization. */
export type ClockGuardReason =
  | 'CLOCK_ROLLBACK'
  | 'FUTURE_WATERMARK'
  | 'FENCE_UNCLEARED'
  | 'STATE_UNREADABLE'
  | 'STATE_WRITE_FAILED'

/** Durable guard state; `id = 1` in `clock_guard_state`. */
export interface ClockGuardState {
  /** Highest trusted security time observed by this store. */
  readonly watermarkMs: number
  /** Persisted pause marker; never cleared by a business transaction. */
  readonly paused: boolean
  readonly reason?: ClockGuardReason
  readonly pausedAt?: string
  /**
   * Start of an authorization window written by {@link ClockGuard.assertSafe}.
   * A row that still carries it at startup never reached `settle()`.
   */
  readonly fenceAt?: string
  /** Diagnostic label of the open window (never sensitive material). */
  readonly fenceCtx?: string
  readonly updatedAt: string
}

/** Audit-safe facts; never carries tickets, tokens, PEM or private material. */
export interface ClockAuditDetail {
  readonly instanceId: string
  readonly rawWallMs: number
  readonly referenceMs: number
  readonly deviationMs: number
  readonly reason?: ClockGuardReason
  readonly context?: string
  readonly rejections?: number
}

export type ClockAuditAction =
  | 'clock.unsafe.detected'
  | 'clock.unsafe.cleared'
  | 'clock.unsafe.rejected'

export interface ClockGuardAudit {
  readonly action: ClockAuditAction
  readonly detail: ClockAuditDetail
}

/**
 * Structured persistence port owned by the store.
 *
 * `commit` must run in its own transaction (state + optional audit atomically)
 * and must never be called from inside a business transaction.
 */
export interface ClockStorePort {
  load(): ClockGuardState | undefined
  commit(state: ClockGuardState, audit?: ClockGuardAudit): void
}

/**
 * Narrow guard surface injected into authorization boundaries.
 *
 * `assertSafe` commits its own transaction and must be called outside a
 * business transaction. `assertStillSafe` runs inside the caller's transaction
 * (it never writes through that connection); when it detects a new unsafe
 * state it schedules an independent commit that runs immediately after the
 * synchronous transaction has rolled back, and fails closed if that write
 * fails.
 */
export interface ClockGuardPort {
  /** Persist the high-water mark; throw `ClockUnsafeError` when refusing. */
  assertSafe(context: string): number
  /** Re-check immediately before a commit; may persist a new detection outside it. */
  assertStillSafe(context: string): number
  /**
   * Close an authorization window after its business transaction settled
   * (success and rollback). Runs outside the transaction, commits pending
   * pause/clear state and clears the in-flight fence; a failed write keeps
   * every later authorization refused. Never throws, so it is safe in
   * `finally` without masking the original error.
   */
  settle(context?: string): void
  /** Non-retreating security time for persisted deadlines. */
  now(): number
  /** Monotonic elapsed milliseconds since guard construction. */
  monotonicMs(): number
}

export interface ClockGuardOptions {
  readonly port: ClockStorePort
  /** Diagnostic instance label; the store sets the real control instance id. */
  readonly instanceId?: string
  readonly wall?: () => number
  readonly monotonicNs?: () => bigint
  readonly rollbackThresholdMs?: number
  readonly releaseWindowMs?: number
  readonly releaseToleranceMs?: number
  readonly sampleIntervalMs?: number
  readonly refusalAuditIntervalMs?: number
}

/** Observable state for diagnostics; never claims external clock verification. */
export interface ClockGuardStatus {
  readonly paused: boolean
  readonly reason?: ClockGuardReason
  /** True on the first deployment until the first durable observation lands. */
  readonly observing: boolean
  readonly securityTimeMs: number
  readonly rawWallMs: number
  readonly deviationMs: number
  readonly watermarkMs: number
}

/** Stable guard failure mapped by bootstrap/identity/devices to their errors. */
export class ClockUnsafeError extends Error {
  readonly code = CLOCK_UNSAFE
  readonly status = 503
  readonly retryable = false
  readonly reason: ClockGuardReason

  constructor(reason: ClockGuardReason, message: string) {
    super(message)
    this.name = 'ClockUnsafeError'
    this.reason = reason
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

export class ClockGuard {
  readonly #port: ClockStorePort
  readonly #wall: () => number
  readonly #monoNs: () => bigint
  readonly #thresholdMs: number
  readonly #releaseWindowMs: number
  readonly #toleranceMs: number
  readonly #sampleIntervalMs: number
  readonly #refusalAuditIntervalMs: number

  #instanceId: string
  /** Wall/monotonic pair of the timeline we trust. */
  #anchorWallMs: number
  #anchorMonoNs: bigint
  #securityMs: number
  #watermarkMs: number
  #rawWallMs: number
  #deviationMs = 0
  #paused = false
  #reason: ClockGuardReason | undefined
  #pausedAt: string | undefined
  /** In-flight authorization window; persisted with every commit while open. */
  #fenceAt: string | undefined
  #fenceCtx: string | undefined
  /** Persisted state could not be read; every authorization is refused. */
  #loadFailed = false
  /** Persisted state could not be written; every authorization is refused. */
  #writeFailed = false
  /** No durable observation yet (first deployment). */
  #observing = true
  #pendingDetection = false
  #pendingClear = false
  #independentCommitScheduled = false
  #releaseCandidateMonoNs: bigint | undefined
  #rejections = 0
  #lastRefusalAuditMonoNs: bigint | undefined
  #timer: ReturnType<typeof setInterval> | undefined

  constructor(options: ClockGuardOptions) {
    this.#port = options.port
    this.#instanceId = options.instanceId ?? 'control'
    this.#wall = options.wall ?? Date.now
    this.#monoNs = options.monotonicNs ?? (() => process.hrtime.bigint())
    this.#thresholdMs = options.rollbackThresholdMs ?? DEFAULT_ROLLBACK_THRESHOLD_MS
    this.#releaseWindowMs = options.releaseWindowMs ?? DEFAULT_RELEASE_WINDOW_MS
    this.#toleranceMs = options.releaseToleranceMs ?? DEFAULT_RELEASE_TOLERANCE_MS
    this.#sampleIntervalMs = options.sampleIntervalMs ?? DEFAULT_SAMPLE_INTERVAL_MS
    this.#refusalAuditIntervalMs =
      options.refusalAuditIntervalMs ?? DEFAULT_REFUSAL_AUDIT_INTERVAL_MS
    this.#anchorWallMs = this.#wall()
    this.#anchorMonoNs = this.#monoNs()
    this.#securityMs = this.#anchorWallMs
    this.#watermarkMs = this.#anchorWallMs
    this.#rawWallMs = this.#anchorWallMs
    this.#load()
  }

  /** Diagnostic label used by audit rows (set by the transport plugin). */
  setInstanceId(instanceId: string): void {
    if (instanceId.length > 0) this.#instanceId = instanceId
  }

  /** Start idle watermark sampling (<= 30 s). Safe to call more than once. */
  startSampling(intervalMs = this.#sampleIntervalMs): void {
    if (this.#timer !== undefined || intervalMs <= 0) return
    this.#timer = setInterval(() => this.#idleSample(), intervalMs)
    this.#timer.unref?.()
  }

  stopSampling(): void {
    if (this.#timer === undefined) return
    clearInterval(this.#timer)
    this.#timer = undefined
  }

  close(): void {
    this.stopSampling()
  }

  /**
   * Persist the high-water mark, open the in-flight fence and allow one
   * authorization.
   *
   * Must be called outside a business transaction: the state (including the
   * fence) commits in its own transaction, so a business rollback cannot erase
   * it. The caller must call {@link settle} once its transaction has settled.
   */
  assertSafe(context: string): number {
    this.#ensureLoaded()
    this.#sample()
    if (this.#paused || this.#writeFailed) {
      if (!this.#tryCommit()) {
        this.#refuse(context)
        throw new ClockUnsafeError(
          'STATE_WRITE_FAILED',
          'control clock state could not be persisted; new authorization is refused',
        )
      }
      if (this.#paused) {
        this.#refuse(context)
        throw this.#unsafeError(context)
      }
    }
    // Pre-write the fence in the same independent commit as the watermark: a
    // kill after the business rollback but before the detection microtask can
    // then never look like a clean shutdown.
    this.#fenceAt = iso(this.#securityMs)
    this.#fenceCtx = context
    if (!this.#tryCommit()) {
      this.#fenceAt = undefined
      this.#fenceCtx = undefined
      this.#refuse(context)
      throw new ClockUnsafeError(
        'STATE_WRITE_FAILED',
        'control clock state could not be persisted; new authorization is refused',
      )
    }
    return this.#securityMs
  }

  /**
   * Re-check immediately before a business commit.
   *
   * This runs inside the caller's `withTx()`, so it must not write through the
   * same connection (that write would join — and roll back with — the business
   * transaction). A newly detected unsafe state is therefore rejected at once
   * and its pause marker + watermark are committed independently on the next
   * microtask, after the synchronous transaction has unwound. If that commit
   * fails, the write-failure state keeps every later authorization refused.
   */
  assertStillSafe(context: string): number {
    this.#ensureLoaded()
    this.#sample()
    if (this.#paused || this.#writeFailed || this.#loadFailed) {
      if (this.#pendingDetection) this.#scheduleIndependentCommit()
      throw this.#unsafeError(context)
    }
    return this.#securityMs
  }

  /**
   * Close the authorization window opened by {@link assertSafe}.
   *
   * Called synchronously after the business transaction settled (success or
   * rollback). Commits pending pause/clear state plus the watermark in its own
   * transaction and clears the fence, so a crash right after a rollback no
   * longer depends on the microtask. A failed write sets the write-failure
   * state, which refuses every later authorization. Never throws.
   */
  settle(context?: string): void {
    // Without a readable state we cannot know whether a fence exists; writing
    // now could erase one we never observed. Stay fail-closed instead.
    if (this.#loadFailed) return
    if (
      this.#fenceAt === undefined &&
      !this.#pendingDetection &&
      !this.#pendingClear
    ) {
      return
    }
    this.#sample()
    const audit = this.#pendingAudit(context)
    this.#fenceAt = undefined
    this.#fenceCtx = undefined
    this.#tryCommit(audit)
  }

  /** Security time for comparing persisted UTC deadlines. */
  now(): number {
    this.#sample()
    return this.#securityMs
  }

  /** Monotonic elapsed milliseconds since guard construction. */
  monotonicMs(): number {
    return Math.max(0, Number(this.#monoNs() - this.#anchorMonoNs) / 1_000_000)
  }

  status(): ClockGuardStatus {
    this.#sample()
    return {
      paused: this.#paused || this.#writeFailed || this.#loadFailed,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      observing: this.#observing,
      securityTimeMs: this.#securityMs,
      rawWallMs: this.#rawWallMs,
      deviationMs: this.#deviationMs,
      watermarkMs: this.#watermarkMs,
    }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #load(): void {
    let state: ClockGuardState | undefined
    try {
      state = this.#port.load()
    } catch {
      this.#loadFailed = true
      this.#paused = true
      this.#reason = 'STATE_UNREADABLE'
      return
    }
    this.#loadFailed = false
    this.#paused = false
    this.#reason = undefined
    this.#pausedAt = undefined
    this.#fenceAt = undefined
    this.#fenceCtx = undefined
    if (state === undefined) {
      // First deployment: observe from the current wall value only.
      this.#observing = true
      return
    }
    this.#observing = false
    this.#fenceAt = state.fenceAt
    this.#fenceCtx = state.fenceCtx
    this.#watermarkMs = Math.max(this.#watermarkMs, state.watermarkMs)
    this.#securityMs = Math.max(this.#securityMs, state.watermarkMs)
    if (state.paused) {
      // Already durable: do not audit the same episode a second time.
      this.#paused = true
      this.#reason = state.reason ?? 'CLOCK_ROLLBACK'
      this.#pausedAt = state.pausedAt ?? iso(this.#anchorWallMs)
    } else if (state.fenceAt !== undefined) {
      // An authorization window never reached settle(): the process died
      // between a business rollback and the independent detection commit. Do
      // not trust the store's clock until the normal observation window held.
      this.#paused = true
      this.#reason = 'FENCE_UNCLEARED'
      this.#pausedAt = state.fenceAt
      this.#pendingDetection = true
    } else if (state.watermarkMs > this.#anchorWallMs + this.#thresholdMs) {
      this.#paused = true
      this.#reason = 'FUTURE_WATERMARK'
      this.#pausedAt = state.pausedAt ?? iso(this.#anchorWallMs)
      // The start-up read is itself a detection; audit it on first commit.
      this.#pendingDetection = true
    }
  }

  /** Retry a failed startup read before refusing; a recovered read re-adopts. */
  #ensureLoaded(): void {
    if (!this.#loadFailed) return
    this.#load()
    if (this.#loadFailed) {
      throw new ClockUnsafeError(
        'STATE_UNREADABLE',
        'control clock state could not be read; new authorization is refused',
      )
    }
  }

  #sample(): void {
    const monoNs = this.#monoNs()
    const elapsedMs = Math.max(0, Number(monoNs - this.#anchorMonoNs) / 1_000_000)
    const rawWall = this.#wall()
    let reference = Math.max(
      this.#watermarkMs,
      this.#anchorWallMs + elapsedMs,
      this.#securityMs,
    )
    if (rawWall > reference) {
      // A forward step is accepted: re-anchor to the wall timeline.
      reference = rawWall
      this.#anchorWallMs = rawWall
      this.#anchorMonoNs = monoNs
    }
    this.#securityMs = reference
    if (reference > this.#watermarkMs) this.#watermarkMs = reference
    this.#rawWallMs = rawWall
    this.#deviationMs = reference - rawWall

    if (this.#paused) {
      if (this.#loadFailed) return
      if (this.#deviationMs <= this.#toleranceMs) {
        if (this.#releaseCandidateMonoNs === undefined) {
          this.#releaseCandidateMonoNs = monoNs
        } else if (
          Number(monoNs - this.#releaseCandidateMonoNs) / 1_000_000 >=
            this.#releaseWindowMs &&
          this.#fenceAgeOk()
        ) {
          this.#paused = false
          this.#reason = undefined
          this.#pausedAt = undefined
          this.#fenceAt = undefined
          this.#fenceCtx = undefined
          this.#releaseCandidateMonoNs = undefined
          this.#pendingClear = true
        }
      } else {
        this.#releaseCandidateMonoNs = undefined
      }
      return
    }

    this.#releaseCandidateMonoNs = undefined
    if (this.#deviationMs > this.#thresholdMs) {
      this.#paused = true
      this.#reason = 'CLOCK_ROLLBACK'
      this.#pendingDetection = true
      this.#pausedAt = iso(this.#securityMs)
    }
  }

  /**
   * A fence may only clear after the observation window, not merely once the
   * wall caught up: the window is what re-establishes trust in a store whose
   * last authorization never settled.
   */
  #fenceAgeOk(): boolean {
    if (this.#reason !== 'FENCE_UNCLEARED' || this.#fenceAt === undefined) return true
    const fenceAt = Date.parse(this.#fenceAt)
    return (
      Number.isFinite(fenceAt) &&
      this.#securityMs - fenceAt >= this.#releaseWindowMs
    )
  }

  #pendingAudit(context?: string): ClockGuardAudit | undefined {
    if (this.#pendingDetection) {
      return {
        action: 'clock.unsafe.detected',
        detail: this.#auditDetail(context),
      }
    }
    if (this.#pendingClear) {
      return {
        action: 'clock.unsafe.cleared',
        detail: this.#auditDetail(context),
      }
    }
    return undefined
  }

  #auditDetail(context?: string): ClockAuditDetail {
    return {
      instanceId: this.#instanceId,
      rawWallMs: this.#rawWallMs,
      referenceMs: this.#securityMs,
      deviationMs: this.#deviationMs,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      ...(context === undefined ? {} : { context }),
    }
  }

  #state(): ClockGuardState {
    return {
      watermarkMs: Math.round(this.#watermarkMs),
      paused: this.#paused,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      ...(this.#pausedAt === undefined ? {} : { pausedAt: this.#pausedAt }),
      ...(this.#fenceAt === undefined ? {} : { fenceAt: this.#fenceAt }),
      ...(this.#fenceCtx === undefined ? {} : { fenceCtx: this.#fenceCtx }),
      updatedAt: iso(this.#securityMs),
    }
  }

  /**
   * Queue the independent pause-marker commit used by {@link assertStillSafe}.
   *
   * The caller is inside a synchronous `withTx()`, which unwinds (rolls back)
   * before microtasks run — so `port.commit` starts its own transaction at the
   * earliest point at which that is legal. Coalesced so one detection cannot
   * queue duplicate writes.
   */
  #scheduleIndependentCommit(): void {
    if (this.#loadFailed || this.#independentCommitScheduled) return
    this.#independentCommitScheduled = true
    queueMicrotask(() => {
      this.#independentCommitScheduled = false
      // A failed write sets #writeFailed, which fails every later authorization
      // closed until the port recovers.
      this.#tryCommit()
    })
  }

  #tryCommit(audit: ClockGuardAudit | undefined = this.#pendingAudit()): boolean {
    try {
      this.#port.commit(this.#state(), audit)
      if (audit?.action === 'clock.unsafe.detected') this.#pendingDetection = false
      if (audit?.action === 'clock.unsafe.cleared') this.#pendingClear = false
      this.#writeFailed = false
      this.#observing = false
      return true
    } catch {
      this.#writeFailed = true
      return false
    }
  }

  #refuse(context: string): void {
    if (!this.#tryCommit()) return
    this.#rejections += 1
    const monoNs = this.#monoNs()
    if (this.#lastRefusalAuditMonoNs !== undefined) {
      const sinceMs = Number(monoNs - this.#lastRefusalAuditMonoNs) / 1_000_000
      if (sinceMs < this.#refusalAuditIntervalMs) return
    }
    const rejections = this.#rejections
    try {
      this.#port.commit(this.#state(), {
        action: 'clock.unsafe.rejected',
        detail: { ...this.#auditDetail(context), rejections },
      })
      this.#rejections = 0
      this.#lastRefusalAuditMonoNs = monoNs
    } catch {
      // A rejection audit must never mask the refusal itself.
    }
  }

  #unsafeError(context: string): ClockUnsafeError {
    const reason = this.#loadFailed
      ? 'STATE_UNREADABLE'
      : this.#writeFailed
        ? 'STATE_WRITE_FAILED'
        : (this.#reason ?? 'CLOCK_ROLLBACK')
    return new ClockUnsafeError(
      reason,
      reason === 'STATE_UNREADABLE'
        ? 'control clock state could not be read; new authorization is refused'
        : reason === 'STATE_WRITE_FAILED'
          ? 'control clock state could not be persisted; new authorization is refused'
          : `control clock is unsafe (${reason}); new authorization is refused`,
    )
  }

  #idleSample(): void {
    try {
      if (this.#loadFailed) this.#ensureLoaded()
      this.#sample()
      this.#tryCommit()
    } catch {
      // Idle sampling is best-effort; authorization paths still fail closed.
    }
  }
}
