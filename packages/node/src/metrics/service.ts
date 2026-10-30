/**
 * `node-metrics` service (oracle-plan §2.6 / WP06).
 *
 * The service owns the 5000 ms cadence, the boot-scoped `seq`, and the volatile
 * send. It samples only on an `active` admission: a quarantined/ready broker may
 * already know the device's identity, but metrics are business traffic.
 *
 * Backpressure has one policy: keep only the newest unsent sample. `seq` is
 * consumed when the sample is produced, so a dropped sample becomes a gap that
 * control's bootId+seq dedupe tolerates, never a queue that replays history.
 *
 * @module @starhive/node/metrics/service
 */
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import {
  deviceIdSchema,
  envelopeV2Schema,
  metricsPayloadSchema,
  newCorrelationId,
  newMessageId,
  type EnvelopeV2,
  type MetricsPayload,
} from '@starhive/contracts'
import type { NodeCoreLogger } from '../core/config.js'
import {
  MetricsSampler,
  type MetricsSamplerOptions,
  type MetricsSnapshot,
} from './sampler.js'

export const DEFAULT_METRICS_INTERVAL_MS = 5_000

/** Minimal timer handle so tests can drive the cadence with fake time. */
export interface MetricsTimerHandle {
  unref?(): void
}
export type MetricsSetTimer = (callback: () => void, delayMs: number) => MetricsTimerHandle
export type MetricsClearTimer = (handle: MetricsTimerHandle) => void

/**
 * The volatile surface of the owning secure client (NodeSecureClient today):
 * `isActive` gates sampling, `approvalRevision` rides the envelope, and
 * `bootId` scopes the sample sequence.
 */
export interface MetricsTransport {
  readonly isActive: boolean
  readonly approvalRevision: number | undefined
  readonly bootId?: string
  sendVolatile(envelope: EnvelopeV2): boolean
}

export interface NodeMetricsServiceOptions extends MetricsSamplerOptions {
  readonly deviceId: string
  readonly bootId?: string
  readonly transport?: MetricsTransport
  readonly intervalMs?: number
  readonly random?: () => number
  readonly setTimer?: MetricsSetTimer
  readonly clearTimer?: MetricsClearTimer
  readonly logger?: NodeCoreLogger
}

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

const defaultSetTimer: MetricsSetTimer = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs)
  timer.unref?.()
  return timer
}

const defaultClearTimer: MetricsClearTimer = (handle) => {
  clearTimeout(handle as ReturnType<typeof setTimeout>)
}

function positiveInterval(value: number | undefined): number {
  const interval = value ?? DEFAULT_METRICS_INTERVAL_MS
  if (!Number.isFinite(interval) || interval <= 0) {
    throw new Error('node-metrics: intervalMs must be a positive finite number')
  }
  return Math.trunc(interval)
}

export class NodeMetricsService {
  readonly deviceId: MetricsPayload['deviceId']
  readonly intervalMs: number

  readonly #sampler: MetricsSampler
  readonly #now: () => number
  readonly #random: () => number
  readonly #setTimer: MetricsSetTimer
  readonly #clearTimer: MetricsClearTimer
  readonly #logger: NodeCoreLogger
  readonly #optionsBootId: string | undefined
  readonly #fallbackBootId = randomUUID()

  #transport: MetricsTransport | undefined
  #timer: MetricsTimerHandle | undefined
  #started = false
  #sampling = false
  #seq = 0
  #pending: EnvelopeV2 | undefined

  constructor(options: NodeMetricsServiceOptions) {
    const parsed = deviceIdSchema.safeParse(options.deviceId)
    if (!parsed.success) {
      throw new Error(`node-metrics: deviceId must be a dev_* identifier: ${options.deviceId}`)
    }
    this.deviceId = parsed.data
    this.intervalMs = positiveInterval(options.intervalMs)
    this.#optionsBootId = options.bootId
    this.#transport = options.transport
    this.#now = options.now ?? Date.now
    this.#random = options.random ?? Math.random
    this.#setTimer = options.setTimer ?? defaultSetTimer
    this.#clearTimer = options.clearTimer ?? defaultClearTimer
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#sampler = new MetricsSampler({
      home: options.home ?? homedir(),
      ...(options.sources === undefined ? {} : { sources: options.sources }),
      now: this.#now,
    })
  }

  /** Stable per-boot identity; prefers the secure client's bootId once attached. */
  get bootId(): string {
    return this.#optionsBootId ?? this.#transport?.bootId ?? this.#fallbackBootId
  }

  get isStarted(): boolean {
    return this.#started
  }

  get seq(): number {
    return this.#seq
  }

  /** 0 or 1: backpressure never grows a queue. */
  get pendingSamples(): number {
    return this.#pending === undefined ? 0 : 1
  }

  get pendingEnvelope(): EnvelopeV2 | undefined {
    return this.#pending
  }

  /** Attach the secure client after construction (or replace it). */
  attach(transport: MetricsTransport | undefined): void {
    this.#transport = transport
  }

  /** Start the random-phase cadence; idempotent. */
  start(): void {
    if (this.#started) return
    this.#started = true
    const phase = Math.min(
      this.intervalMs - 1,
      Math.max(0, Math.floor(this.#random() * this.intervalMs)),
    )
    this.#schedule(phase)
  }

  stop(): void {
    this.#started = false
    if (this.#timer !== undefined) {
      this.#clearTimer(this.#timer)
      this.#timer = undefined
    }
    this.#pending = undefined
  }

  /**
   * Capture and attempt one send now. Used by the assertion script and
   * diagnostics; it bypasses the cadence but keeps seq/backpressure semantics.
   */
  async sampleOnce(): Promise<MetricsPayload> {
    const { payload, envelope } = await this.#capture()
    this.#deliver(envelope)
    return payload
  }

  #schedule(delayMs: number): void {
    if (!this.#started) return
    this.#timer = this.#setTimer(() => {
      this.#timer = undefined
      void this.#tick()
    }, delayMs)
  }

  async #tick(): Promise<void> {
    if (!this.#started) return
    if (this.#sampling) return
    const transport = this.#transport
    if (transport?.isActive === true) {
      this.#sampling = true
      try {
        const { envelope } = await this.#capture()
        this.#deliver(envelope)
      } catch (error) {
        this.#logger.warn('[starhive-node-metrics] sample failed', {
          error: error instanceof Error ? error.message : String(error),
        })
      } finally {
        this.#sampling = false
      }
    }
    if (this.#started) this.#schedule(this.intervalMs)
  }

  async #capture(): Promise<{ payload: MetricsPayload; envelope: EnvelopeV2 }> {
    const snapshot: MetricsSnapshot = await this.#sampler.sample()
    this.#seq += 1
    const payload = metricsPayloadSchema.parse({
      deviceId: this.deviceId,
      bootId: this.bootId,
      seq: this.#seq,
      sampledAt: snapshot.sampledAt,
      intervalMs: this.intervalMs,
      cpu: snapshot.cpu,
      memory: snapshot.memory,
      disk: snapshot.disk,
    })
    const revision = this.#transport?.approvalRevision
    const envelope = envelopeV2Schema.parse({
      v: 2,
      type: 'device.metrics',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: new Date(this.#now()).toISOString(),
      ...(revision === undefined ? {} : { admissionRevision: revision }),
      payload,
    })
    return { payload, envelope }
  }

  #deliver(envelope: EnvelopeV2): void {
    const transport = this.#transport
    if (transport === undefined) {
      // Keep only the newest sample; a later sample replaces this one.
      this.#pending = envelope
      return
    }
    try {
      if (transport.sendVolatile(envelope)) {
        // The new sample supersedes any older undelivered one.
        this.#pending = undefined
        return
      }
    } catch {
      // An admission race is a dropped sample, not a crash.
    }
    this.#pending = envelope
  }
}
