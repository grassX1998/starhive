/**
 * Control-side in-memory metrics projection (oracle-plan §2.6, docs/21 §4.9).
 *
 * Metrics are volatile: they never enter SQLite. One registry keeps a 120-point
 * ring per device plus the latest sample; a global compact-history budget trims
 * the oldest points first while always keeping every device's latest value.
 *
 * Freshness uses the **control receive clock**, never the device's `sampledAt`:
 * `<= 15 s` fresh, later stale, a down connection offline, and no sample at all
 * missing. A connection transition never rewrites a value to 0.
 *
 * @module @starhive/control/devices/metrics
 */
import type {
  DeviceMetricsState,
  DeviceMetricsView,
  MetricsPayload,
} from '@starhive/contracts'

/** Ring size per device (oracle-plan §2.6). */
export const METRICS_RING_CAPACITY = 120
/** Freshness window measured on the control receive clock. */
export const METRICS_FRESH_MS = 15_000
/** Global compact-history budget across every device. */
export const METRICS_HISTORY_BUDGET_BYTES = 128 * 1024 * 1024
/** Per-sample accounting overhead beside the serialized payload. */
const METRICS_SAMPLE_OVERHEAD_BYTES = 64

/** One sample exposed to the API/DTO projection. */
export interface MetricsSampleView {
  readonly value: MetricsPayload
  readonly receivedAt: string
  readonly ageMs: number
}

export interface MetricsRegistryOptions {
  /** Milliseconds clock; injectable for deterministic freshness tests. */
  readonly now?: () => number
  readonly capacity?: number
  readonly freshMs?: number
  readonly historyBudgetBytes?: number
}

/** Registry counters for diagnostics and the bounded-load assertion. */
export interface MetricsRegistryStats {
  readonly devices: number
  readonly samples: number
  readonly bytes: number
  readonly historyTruncated: boolean
}

interface StoredMetricsSample {
  readonly value: MetricsPayload
  readonly receivedAtMs: number
  readonly bytes: number
}

interface DeviceMetricsEntry {
  readonly samples: StoredMetricsSample[]
  bootId?: string
  lastSeq: number
}

function positiveInteger(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isInteger(resolved) || resolved <= 0) {
    throw new Error(`metrics registry: ${field} must be a positive integer`)
  }
  return resolved
}

function nonNegativeInteger(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isInteger(resolved) || resolved < 0) {
    throw new Error(`metrics registry: ${field} must be a non-negative integer`)
  }
  return resolved
}

function estimateBytes(payload: MetricsPayload): number {
  return Buffer.byteLength(JSON.stringify(payload), 'utf8') + METRICS_SAMPLE_OVERHEAD_BYTES
}

export class MetricsRegistry {
  readonly capacity: number
  readonly freshMs: number
  readonly historyBudgetBytes: number

  readonly #now: () => number
  readonly #entries = new Map<string, DeviceMetricsEntry>()
  #bytes = 0
  #historyTruncated = false

  constructor(options: MetricsRegistryOptions = {}) {
    this.capacity = positiveInteger(options.capacity, METRICS_RING_CAPACITY, 'capacity')
    this.freshMs = nonNegativeInteger(options.freshMs, METRICS_FRESH_MS, 'freshMs')
    this.historyBudgetBytes = nonNegativeInteger(
      options.historyBudgetBytes,
      METRICS_HISTORY_BUDGET_BYTES,
      'historyBudgetBytes',
    )
    this.#now = options.now ?? Date.now
  }

  get historyTruncated(): boolean {
    return this.#historyTruncated
  }

  /**
   * Accept one validated sample. Returns false for a duplicate/stale
   * `(bootId, seq)` pair, which is the only dedupe scope control trusts.
   */
  ingest(payload: MetricsPayload, receivedAtMs: number = this.#now()): boolean {
    let entry = this.#entries.get(payload.deviceId)
    if (entry === undefined) {
      entry = { samples: [], lastSeq: -1 }
      this.#entries.set(payload.deviceId, entry)
    }

    if (entry.bootId === payload.bootId && payload.seq <= entry.lastSeq) {
      return false
    }
    entry.bootId = payload.bootId
    entry.lastSeq = payload.seq

    const sample: StoredMetricsSample = {
      value: payload,
      receivedAtMs,
      bytes: estimateBytes(payload),
    }
    entry.samples.push(sample)
    this.#bytes += sample.bytes

    while (entry.samples.length > this.capacity) {
      const evicted = entry.samples.shift()
      if (evicted !== undefined) this.#bytes -= evicted.bytes
    }

    this.#enforceBudget()
    return true
  }

  /** Latest sample as the DTO/read-API shape, with a receive-clock age. */
  latest(deviceId: string): MetricsSampleView | null {
    return this.#toView(this.#entries.get(deviceId)?.samples.at(-1))
  }

  /**
   * State for one device. `online` comes from the devices domain's derived
   * connection liveness; metrics never decides it.
   */
  view(deviceId: string, options: { readonly online: boolean }): DeviceMetricsView {
    const sample = this.#entries.get(deviceId)?.samples.at(-1)
    if (sample === undefined) {
      return { state: options.online ? 'missing' : 'offline', latest: null }
    }
    const latest = this.#toView(sample)
    if (latest === null) return { state: 'missing', latest: null }
    if (!options.online) return { state: 'offline', latest }
    const state: DeviceMetricsState = latest.ageMs <= this.freshMs ? 'fresh' : 'stale'
    return { state, latest }
  }

  /** Newest-last window for charts; `limit` is clamped to 1..capacity. */
  history(deviceId: string, limit: number = this.capacity): MetricsSampleView[] {
    const entry = this.#entries.get(deviceId)
    if (entry === undefined) return []
    const clamped = Math.min(this.capacity, Math.max(1, Math.trunc(limit)))
    return entry.samples
      .slice(-clamped)
      .map((sample) => this.#toView(sample))
      .filter((sample): sample is MetricsSampleView => sample !== null)
  }

  /** Device revocation/removal clears its history immediately. */
  remove(deviceId: string): void {
    const entry = this.#entries.get(deviceId)
    if (entry === undefined) return
    for (const sample of entry.samples) this.#bytes -= sample.bytes
    this.#entries.delete(deviceId)
  }

  clear(): void {
    this.#entries.clear()
    this.#bytes = 0
    this.#historyTruncated = false
  }

  stats(): MetricsRegistryStats {
    let samples = 0
    for (const entry of this.#entries.values()) samples += entry.samples.length
    return {
      devices: this.#entries.size,
      samples,
      bytes: this.#bytes,
      historyTruncated: this.#historyTruncated,
    }
  }

  #toView(sample: StoredMetricsSample | undefined): MetricsSampleView | null {
    if (sample === undefined) return null
    return {
      value: sample.value,
      receivedAt: new Date(sample.receivedAtMs).toISOString(),
      ageMs: Math.max(0, Math.trunc(this.#now() - sample.receivedAtMs)),
    }
  }

  /**
   * Drop the oldest history point globally until the budget fits. The last
   * sample of a device is never dropped; when only latest values remain the
   * registry stays over budget and reports `historyTruncated`.
   */
  #enforceBudget(): void {
    while (this.#bytes > this.historyBudgetBytes) {
      let victim: DeviceMetricsEntry | undefined
      let victimOldest = Number.POSITIVE_INFINITY
      for (const entry of this.#entries.values()) {
        if (entry.samples.length <= 1) continue
        const oldest = entry.samples[0]
        if (oldest !== undefined && oldest.receivedAtMs < victimOldest) {
          victim = entry
          victimOldest = oldest.receivedAtMs
        }
      }
      if (victim === undefined) {
        this.#historyTruncated = true
        return
      }
      const evicted = victim.samples.shift()
      if (evicted !== undefined) this.#bytes -= evicted.bytes
      this.#historyTruncated = true
    }
  }
}
