/**
 * Durable inbox consumer loop (oracle-plan §5.2).
 *
 * Exactly one drain runs per process. Before consumers are registered and marked
 * ready, nothing is claimed: the listener may persist inbound work, but it is
 * not executed until the owning domain is ready (and, for node, until admission
 * reaches `active`).
 *
 * Ordering rules:
 *   - rows are read in receive order, at most 100 per pass;
 *   - work sharing a task/attempt/operation/stream key is serialised, while
 *     unrelated work may progress;
 *   - a poison row never blocks unrelated keys.
 *
 * State transitions belong to the store; this module only decides when to call
 * them and how failures map to retry/recovery.
 *
 * @module @starhive/control/transport/drain
 */
import {
  durableRetryDelayMs,
  durableSerialKeys,
  type DurableInboxStatus,
} from '@starhive/contracts'
import type { DurableInboxRow, TransportInbox } from './inbox.js'
import { contextForRow } from './control/dispatch.js'
import type { AuthenticatedMessageContext } from './control/types.js'

/** Minimal logger surface so tests can stay silent and the plugin bridges Cordis. */
export interface DurableDrainLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

const NOOP_LOGGER: DurableDrainLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Authorization/schema failure: do not retry, mark rejected. */
export class DurableRejectedError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRejectedError'
    this.code = code
  }
}

/** Explicit temporary failure (side effect provably not started / idempotent). */
export class DurableRetryableError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRetryableError'
    this.code = code
  }
}

/** Side effect state cannot be proven: stop and surface `uncertain`. */
export class DurableRecoveryRequiredError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRecoveryRequiredError'
    this.code = code
  }
}

/** State handed to one consumer invocation. */
export interface DurableConsumerContext {
  readonly row: DurableInboxRow
  /** Authenticated origin persisted at receive time; never payload-derived. */
  readonly peer: AuthenticatedMessageContext
  /**
   * Complete the row inside the caller's `withTx()` so business dedupe,
   * projection updates and `processed` commit atomically.
   */
  markProcessed(at?: string): void
  markRejected(code: string, at?: string): void
  scheduleRetry(code: string, at?: string): void
  markRecoveryRequired(code: string): void
}

export type DurableConsumer = (
  context: DurableConsumerContext,
) => void | Promise<void>

export interface DurableDrainResult {
  readonly scanned: number
  readonly processed: number
  readonly rejected: number
  readonly retried: number
  readonly recovery: number
  readonly blocked: number
}

export interface DurableDrainerOptions {
  readonly inbox: TransportInbox
  /** Identity of this process; `processing` rows from other boots are reclaimed. */
  readonly bootId: string
  readonly batchSize?: number
  /** Milliseconds clock, injectable for deterministic retry tests. */
  readonly now?: () => number
  readonly logger?: DurableDrainLogger
}

const EMPTY_RESULT: DurableDrainResult = {
  scanned: 0,
  processed: 0,
  rejected: 0,
  retried: 0,
  recovery: 0,
  blocked: 0,
}

export class DurableInboxDrainer {
  readonly #inbox: TransportInbox
  readonly #bootId: string
  readonly #batchSize: number
  readonly #now: () => number
  readonly #logger: DurableDrainLogger
  readonly #consumers = new Map<string, DurableConsumer>()
  readonly #serialInFlight = new Set<string>()

  #ready = false
  #stopped = false
  #draining = false
  #scheduled = false

  constructor(options: DurableDrainerOptions) {
    this.#inbox = options.inbox
    this.#bootId = options.bootId
    this.#batchSize = options.batchSize ?? 100
    this.#now = options.now ?? Date.now
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  get isReady(): boolean {
    return this.#ready
  }

  /** Register the single authoritative consumer for one durable type. */
  register(type: string, consumer: DurableConsumer): void {
    if (this.#consumers.has(type)) {
      throw new Error(`durable consumer for "${type}" is already registered`)
    }
    this.#consumers.set(type, consumer)
  }

  hasConsumer(type: string): boolean {
    return this.#consumers.has(type)
  }

  /** Consumers are registered: start scanning pending/retry/previous-boot rows. */
  markReady(): void {
    if (this.#ready && !this.#stopped) return
    this.#stopped = false
    this.#ready = true
    this.wake()
  }

  stop(): void {
    this.#stopped = true
    this.#ready = false
  }

  /** Coalesced wake-up; a duplicate inbound packet must not be ignored. */
  wake(): void {
    if (!this.#ready || this.#stopped || this.#scheduled || this.#draining) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      void this.drain()
    })
  }

  /** One bounded pass. Concurrent calls are coalesced. */
  async drain(): Promise<DurableDrainResult> {
    if (!this.#ready || this.#stopped) return EMPTY_RESULT
    if (this.#draining) return EMPTY_RESULT
    this.#draining = true

    const result = { ...EMPTY_RESULT } as {
      scanned: number
      processed: number
      rejected: number
      retried: number
      recovery: number
      blocked: number
    }

    let skipped = 0

    try {
      const rows = this.#inbox.listDueDurable(
        this.#bootId,
        new Date(this.#now()).toISOString(),
        this.#batchSize,
      )
      result.scanned = rows.length

      for (const row of rows) {
        if (this.#stopped) break
        const keys = durableSerialKeys(row.type, row.envelope.payload, row.messageId)
        if (keys.some((key) => this.#serialInFlight.has(key))) {
          skipped += 1
          continue
        }

        const consumer = this.#consumers.get(row.type)
        if (consumer === undefined) {
          // No consumer means the type was never accepted as new work; historical
          // rows are surfaced as blocked instead of pretending they were done.
          this.#inbox.markDurableRecoveryRequired(row.id, 'no_handler')
          result.blocked += 1
          continue
        }

        if (!this.#inbox.claimDurable(row.id, row.type, this.#bootId)) continue
        for (const key of keys) this.#serialInFlight.add(key)
        try {
          await consumer(this.#context(row))
          const current = this.#inbox.getDurableById(row.id)
          if (current?.status === 'processing') {
            this.#inbox.markDurableProcessed(row.id, this.#isoAt())
            result.processed += 1
          } else if (current?.status === 'processed') {
            result.processed += 1
          } else if (current?.status === 'rejected') {
            result.rejected += 1
          } else if (current?.status === 'recovery_required') {
            result.recovery += 1
          }
        } catch (error) {
          this.#handleFailure(row, error, result)
        } finally {
          for (const key of keys) this.#serialInFlight.delete(key)
        }
      }
    } finally {
      this.#draining = false
    }

    if (result.scanned >= this.#batchSize || skipped > 0) this.wake()
    return result
  }

  #context(row: DurableInboxRow): DurableConsumerContext {
    return {
      row,
      peer: contextForRow(row),
      markProcessed: (at) => this.#inbox.markDurableProcessed(row.id, at ?? this.#isoAt()),
      markRejected: (code, at) =>
        this.#inbox.markDurableRejected(row.id, code, at ?? this.#isoAt()),
      scheduleRetry: (code, at) => this.#scheduleRetry(row, code, at),
      markRecoveryRequired: (code) =>
        this.#inbox.markDurableRecoveryRequired(row.id, code),
    }
  }

  #handleFailure(
    row: DurableInboxRow,
    error: unknown,
    result: {
      processed: number
      rejected: number
      retried: number
      recovery: number
      blocked: number
    },
  ): void {
    if (error instanceof DurableRejectedError) {
      this.#inbox.markDurableRejected(row.id, error.code, this.#isoAt())
      result.rejected += 1
      return
    }
    if (error instanceof DurableRecoveryRequiredError) {
      this.#inbox.markDurableRecoveryRequired(row.id, error.code)
      result.recovery += 1
      return
    }
    const code = error instanceof DurableRetryableError ? error.code : 'handler_error'
    const scheduled = this.#scheduleRetry(row, code)
    if (scheduled) {
      result.retried += 1
    } else {
      this.#inbox.markDurableRecoveryRequired(row.id, 'retry_exhausted')
      result.recovery += 1
    }
    if (!(error instanceof DurableRetryableError)) {
      this.#logger.error('[starhive-transport] durable handler failed', {
        messageId: row.messageId,
        type: row.type,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  #scheduleRetry(row: DurableInboxRow, code: string, at?: string): boolean {
    const delay = durableRetryDelayMs(row.retryCount + 1)
    if (delay === undefined) return false
    const next = new Date(this.#now() + delay).toISOString()
    this.#inbox.scheduleDurableRetry(row.id, code, at ?? next)
    return true
  }

  #isoAt(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Statuses that require operator attention rather than automatic replay. */
export const DURABLE_BLOCKED_STATUSES: readonly DurableInboxStatus[] = [
  'recovery_required',
  'legacy_unverified',
]
