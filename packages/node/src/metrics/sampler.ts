/**
 * node-metrics sampling (oracle-plan §2.6 / docs/21 §4.9).
 *
 * One sample is three independent metrics, never one all-or-nothing verdict:
 *
 *   - CPU is a delta of cumulative per-logical-CPU times. The first sample and
 *     any CPU topology change are `warming` with `usedPercent = null`; a missing
 *     or non-positive delta is never reported as 0%.
 *   - Memory is `totalmem - freemem` and says so (`total-minus-free-including-cache`);
 *     it is not Linux `MemAvailable`.
 *   - Disk uses BigInt `statfs` for the remote home filesystem and encodes byte
 *     counts as non-negative decimal strings. A failure only makes disk
 *     `unavailable`; it never invalidates CPU/memory.
 *
 * Sources, clock and paths are injectable so the assertion script can pin every
 * branch without depending on the host's current load.
 *
 * @module @starhive/node/metrics/sampler
 */
import { statfs } from 'node:fs/promises'
import { cpus, freemem, totalmem } from 'node:os'
import type { MetricsCpu, MetricsDisk, MetricsMemory } from '@starhive/contracts'

/** Cumulative times for one logical CPU (milliseconds, like `os.cpus()`). */
export interface CpuTimeSnapshot {
  readonly idle: number
  readonly total: number
  /** Model string is used to detect a topology change, not displayed. */
  readonly model?: string
}

/** Raw memory counters in bytes (numbers are exact below 2^53). */
export interface MemorySnapshot {
  readonly totalBytes: number
  readonly freeBytes: number
}

/** `fs.statfs(..., {bigint: true})` and the fields this sampler uses. */
export interface StatfsSnapshot {
  readonly blocks: bigint
  readonly bsize: bigint
  readonly bfree: bigint
  readonly bavail: bigint
}

/** Injectable sampling sources; partial overrides fall back to the host. */
export interface MetricsSources {
  cpu(): readonly CpuTimeSnapshot[]
  memory(): MemorySnapshot
  statfs(path: string): Promise<StatfsSnapshot>
}

/** One sampled snapshot before identity/sequence are attached. */
export interface MetricsSnapshot {
  readonly sampledAt: string
  readonly cpu: MetricsCpu
  readonly memory: MetricsMemory
  readonly disk: MetricsDisk
}

export interface MetricsSamplerOptions {
  /** Filesystem path whose mount is reported as the device disk. */
  readonly home: string
  readonly sources?: Partial<MetricsSources>
  readonly now?: () => number
}

function defaultCpu(): readonly CpuTimeSnapshot[] {
  return cpus().map((cpu) => {
    const { user, nice, sys, idle, irq } = cpu.times
    return { idle, total: user + nice + sys + idle + irq, model: cpu.model }
  })
}

function defaultMemory(): MemorySnapshot {
  return { totalBytes: totalmem(), freeBytes: freemem() }
}

async function defaultStatfs(path: string): Promise<StatfsSnapshot> {
  return statfs(path, { bigint: true })
}

/** Percent with two decimals, clamped to 0..100; `null` when the total is 0. */
function percentOf(used: bigint, total: bigint): number | null {
  if (total <= 0n) return null
  const scaled = Number((used * 10_000n) / total) / 100
  if (!Number.isFinite(scaled)) return null
  return Math.min(100, Math.max(0, scaled))
}

function bytesOf(value: number): bigint {
  if (!Number.isFinite(value) || value < 0) return 0n
  return BigInt(Math.trunc(value))
}

function diskReason(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined
  return `statfs:${typeof code === 'string' && code.length > 0 ? code : 'error'}`.slice(0, 128)
}

export class MetricsSampler {
  readonly #home: string
  readonly #cpu: MetricsSources['cpu']
  readonly #memory: MetricsSources['memory']
  readonly #statfs: MetricsSources['statfs']
  readonly #now: () => number
  #cpuBaseline: readonly CpuTimeSnapshot[] | undefined

  constructor(options: MetricsSamplerOptions) {
    this.#home = options.home
    this.#cpu = options.sources?.cpu ?? defaultCpu
    this.#memory = options.sources?.memory ?? defaultMemory
    this.#statfs = options.sources?.statfs ?? defaultStatfs
    this.#now = options.now ?? Date.now
  }

  /** Sample CPU, memory and disk. Disk failure is isolated to the disk field. */
  async sample(): Promise<MetricsSnapshot> {
    const cpu = this.#sampleCpu()
    const memory = this.#sampleMemory()
    const disk = await this.#sampleDisk()
    return {
      sampledAt: new Date(this.#now()).toISOString(),
      cpu,
      memory,
      disk,
    }
  }

  #sampleCpu(): MetricsCpu {
    let current: readonly CpuTimeSnapshot[]
    try {
      current = this.#cpu()
    } catch {
      return { status: 'unavailable', logicalCpus: 0, usedPercent: null }
    }

    const logicalCpus = current.length
    const baseline = this.#cpuBaseline
    this.#cpuBaseline = current

    if (baseline === undefined || baseline.length !== logicalCpus) {
      return { status: 'warming', logicalCpus, usedPercent: null }
    }

    let totalDelta = 0
    let idleDelta = 0
    for (let index = 0; index < current.length; index += 1) {
      const before = baseline[index]
      const after = current[index]
      if (before === undefined || after === undefined) {
        return { status: 'warming', logicalCpus, usedPercent: null }
      }
      if (before.model !== undefined && after.model !== undefined && before.model !== after.model) {
        return { status: 'warming', logicalCpus, usedPercent: null }
      }
      totalDelta += after.total - before.total
      idleDelta += after.idle - before.idle
    }

    if (!Number.isFinite(totalDelta) || totalDelta <= 0) {
      return { status: 'warming', logicalCpus, usedPercent: null }
    }
    const used = 100 * (1 - idleDelta / totalDelta)
    return {
      status: 'ok',
      logicalCpus,
      usedPercent: Math.min(100, Math.max(0, used)),
    }
  }

  #sampleMemory(): MetricsMemory {
    let raw: MemorySnapshot
    try {
      raw = this.#memory()
    } catch {
      return {
        status: 'unavailable',
        totalBytes: null,
        usedBytes: null,
        usedPercent: null,
        semantics: 'total-minus-free-including-cache',
      }
    }

    const total = bytesOf(raw.totalBytes)
    const free = bytesOf(raw.freeBytes)
    const used = total > free ? total - free : 0n
    const usedPercent = percentOf(used, total)
    if (usedPercent === null) {
      return {
        status: 'unavailable',
        totalBytes: null,
        usedBytes: null,
        usedPercent: null,
        semantics: 'total-minus-free-including-cache',
      }
    }
    return {
      status: 'ok',
      totalBytes: total.toString(),
      usedBytes: used.toString(),
      usedPercent,
      semantics: 'total-minus-free-including-cache',
    }
  }

  async #sampleDisk(): Promise<MetricsDisk> {
    const path = this.#home
    let stats: StatfsSnapshot
    try {
      stats = await this.#statfs(path)
    } catch (error) {
      return {
        status: 'unavailable',
        path,
        totalBytes: null,
        usedBytes: null,
        availableBytes: null,
        usedPercent: null,
        reasonCode: diskReason(error),
      }
    }

    const total = stats.blocks * stats.bsize
    const used = (stats.blocks - stats.bfree) * stats.bsize
    const available = stats.bavail * stats.bsize
    const usedPercent = percentOf(used, total)
    if (usedPercent === null || total < 0n || used < 0n || available < 0n) {
      return {
        status: 'unavailable',
        path,
        totalBytes: null,
        usedBytes: null,
        availableBytes: null,
        usedPercent: null,
        reasonCode: 'statfs:invalid_size',
      }
    }

    return {
      status: 'ok',
      path,
      totalBytes: total.toString(),
      usedBytes: used.toString(),
      availableBytes: available.toString(),
      usedPercent,
    }
  }
}
