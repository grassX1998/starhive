/**
 * Reconnect backoff shared by the business broker client and the maintenance
 * supervisor (gateway-plan §7.1, WP06).
 *
 * Capped exponential delay with full jitter:
 *
 *   upper(attempt) = min(maxDelayMs, baseDelayMs * 2^attempt)
 *   delay          = baseDelayMs + random() * (upper - baseDelayMs)
 *
 * The first attempt therefore never waits less than the base (1 s by default)
 * and no attempt exceeds the cap (30 s by default). `reset()` is called once a
 * connection is established, so a later disconnect starts from the floor again.
 *
 * @module @starhive/node/core/backoff
 */

/** Pacing for one reconnect loop. */
export interface ReconnectBackoffOptions {
  /** First-attempt floor; also the deterministic delay when jitter is off. */
  readonly baseDelayMs?: number
  /** Hard ceiling; never exceeded even after many attempts. */
  readonly maxDelayMs?: number
  /** `false` disables jitter (tests); defaults to `true`. */
  readonly fullJitter?: boolean
  /** Injectable randomness in `[0, 1)` for deterministic tests. */
  readonly random?: () => number
}

export const DEFAULT_BACKOFF_BASE_DELAY_MS = 1_000
export const DEFAULT_BACKOFF_MAX_DELAY_MS = 30_000

function nonNegativeFinite(value: number, field: string): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${field} must be a non-negative finite number`)
  }
  return value
}

/** Stateful capped-exponential/full-jitter delay generator. */
export class ReconnectBackoff {
  readonly #baseDelayMs: number
  readonly #maxDelayMs: number
  readonly #fullJitter: boolean
  readonly #random: () => number

  #attempt = 0

  constructor(options: ReconnectBackoffOptions = {}) {
    this.#baseDelayMs = nonNegativeFinite(
      options.baseDelayMs ?? DEFAULT_BACKOFF_BASE_DELAY_MS,
      'baseDelayMs',
    )
    this.#maxDelayMs = Math.max(
      this.#baseDelayMs,
      nonNegativeFinite(options.maxDelayMs ?? DEFAULT_BACKOFF_MAX_DELAY_MS, 'maxDelayMs'),
    )
    this.#fullJitter = options.fullJitter ?? true
    this.#random = options.random ?? Math.random
  }

  get attempt(): number {
    return this.#attempt
  }

  get baseDelayMs(): number {
    return this.#baseDelayMs
  }

  get maxDelayMs(): number {
    return this.#maxDelayMs
  }

  /** Upper bound for the current attempt, before jitter. */
  upperDelayMs(): number {
    // 2 ** 30 already dwarfs any practical cap; clamp the exponent to avoid
    // Infinity while keeping the ceiling honest.
    const factor = 2 ** Math.min(this.#attempt, 30)
    return Math.min(this.#maxDelayMs, this.#baseDelayMs * factor)
  }

  /** Next delay and advance the attempt counter. */
  nextDelayMs(): number {
    const upper = this.upperDelayMs()
    const delay = this.#fullJitter
      ? this.#baseDelayMs + Math.floor(this.#random() * Math.max(0, upper - this.#baseDelayMs))
      : upper
    if (this.#attempt < 30) this.#attempt += 1
    return Math.round(delay)
  }

  /** A stable connection was established: return to the first-attempt floor. */
  reset(): void {
    this.#attempt = 0
  }
}
