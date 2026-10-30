/**
 * Node-side durable inbox loop (oracle-plan §5.2).
 *
 * Same policy as control (shared in `@starhive/contracts/durable`) but with the
 * node store's direct SQLite handle. It must not run before admission reaches
 * `active`: the owning plugin calls {@link DurableNodeInbox.markReady} only on
 * the active admission, so a broker restart can never replay disk state past the
 * approval handshake.
 *
 * @module @starhive/node/core/durable
 */
import {
  durableRetryDelayMs,
  durableSerialKeys,
} from '@starhive/contracts'
import type { NodeCoreLogger } from './config.js'
import type { DurableInboxRow, NodeStore } from './store.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Authorization/schema failure: do not retry. */
export class DurableRejectedError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRejectedError'
    this.code = code
  }
}

/** Explicit temporary failure (no side effect started / idempotent). */
export class DurableRetryableError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRetryableError'
    this.code = code
  }
}

/** External state cannot be proven: surface `uncertain`, never replay blindly. */
export class DurableRecoveryRequiredError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'DurableRecoveryRequiredError'
    this.code = code
  }
}

export interface DurableNodeContext {
  readonly row: DurableInboxRow
  markProcessed(at?: string): void
  markRejected(code: string, at?: string): void
  scheduleRetry(code: string, at?: string): void
  markRecoveryRequired(code: string): void
}

export type DurableNodeConsumer = (
  context: DurableNodeContext,
) => void | Promise<void>

export interface DurableNodeDrainResult {
  readonly scanned: number
  readonly processed: number
  readonly rejected: number
  readonly retried: number
  readonly recovery: number
  readonly blocked: number
}

export interface DurableNodeInboxOptions {
  readonly store: NodeStore
  readonly bootId: string
  readonly batchSize?: number
  readonly now?: () => number
  readonly logger?: NodeCoreLogger
}

const EMPTY_RESULT: DurableNodeDrainResult = {
  scanned: 0,
  processed: 0,
  rejected: 0,
  retried: 0,
  recovery: 0,
  blocked: 0,
}

export class DurableNodeInbox {
  readonly #store: NodeStore
  readonly #bootId: string
  readonly #batchSize: number
  readonly #now: () => number
  readonly #logger: NodeCoreLogger
  readonly #consumers = new Map<string, DurableNodeConsumer>()
  readonly #serialInFlight = new Set<string>()

  #ready = false
  #stopped = false
  #draining = false
  #scheduled = false

  constructor(options: DurableNodeInboxOptions) {
    this.#store = options.store
    this.#bootId = options.bootId
    this.#batchSize = options.batchSize ?? 100
    this.#now = options.now ?? Date.now
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  get isReady(): boolean {
    return this.#ready
  }

  register(type: string, consumer: DurableNodeConsumer): void {
    if (this.#consumers.has(type)) {
      throw new Error(`durable consumer for "${type}" is already registered`)
    }
    this.#consumers.set(type, consumer)
  }

  hasConsumer(type: string): boolean {
    return this.#consumers.has(type)
  }

  /** Only call after the `active` admission (never on disk approval alone). */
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

  wake(): void {
    if (!this.#ready || this.#stopped || this.#scheduled || this.#draining) return
    this.#scheduled = true
    setImmediate(() => {
      this.#scheduled = false
      void this.drain()
    })
  }

  async drain(): Promise<DurableNodeDrainResult> {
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
      const rows = this.#store.listDueDurableInbox(
        this.#bootId,
        this.#isoAt(),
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
          this.#store.markDurableInboxRecoveryRequired(row.id, 'no_handler')
          result.blocked += 1
          continue
        }

        if (!this.#store.claimDurableInbox(row.id, row.type, this.#bootId)) continue
        for (const key of keys) this.#serialInFlight.add(key)
        try {
          await consumer(this.#context(row))
          const current = this.#store.getDurableInboxById(row.id)
          if (current?.status === 'processing') {
            this.#store.markDurableInboxProcessed(row.id, this.#isoAt())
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

  #context(row: DurableInboxRow): DurableNodeContext {
    return {
      row,
      markProcessed: (at) => this.#store.markDurableInboxProcessed(row.id, at ?? this.#isoAt()),
      markRejected: (code, at) =>
        this.#store.markDurableInboxRejected(row.id, code, at ?? this.#isoAt()),
      scheduleRetry: (code, at) => this.#scheduleRetry(row, code, at),
      markRecoveryRequired: (code) =>
        this.#store.markDurableInboxRecoveryRequired(row.id, code),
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
      this.#store.markDurableInboxRejected(row.id, error.code, this.#isoAt())
      result.rejected += 1
      return
    }
    if (error instanceof DurableRecoveryRequiredError) {
      this.#store.markDurableInboxRecoveryRequired(row.id, error.code)
      result.recovery += 1
      return
    }
    const code = error instanceof DurableRetryableError ? error.code : 'handler_error'
    if (this.#scheduleRetry(row, code)) {
      result.retried += 1
    } else {
      this.#store.markDurableInboxRecoveryRequired(row.id, 'retry_exhausted')
      result.recovery += 1
    }
    if (!(error instanceof DurableRetryableError)) {
      this.#logger.error('[starhive-node-core] durable handler failed', {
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
    this.#store.scheduleDurableInboxRetry(row.id, code, at ?? next)
    return true
  }

  #isoAt(): string {
    return new Date(this.#now()).toISOString()
  }
}
