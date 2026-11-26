import { MAX_CLOCK_DRIFT_MS, compareHlc, type Hlc } from '@starhive/protocol'

export interface HlcClockOptions {
  nodeId: string
  initial?: Hlc
  now?: () => number
  maxDriftMs?: number
}

export type ObserveHlcResult =
  | { ok: true; hlc: Hlc }
  | { ok: false; reason: 'CLOCK_DRIFT_EXCEEDED'; driftMs: number }

const MAX_LC = 65_535

/**
 * 带物理时钟漂移熔断的 Hybrid Logical Clock（HLC）：
 * - 本地写入保证严格单调递增且反映自然时间；
 * - 远端事件超出 `now + maxDriftMs`（默认 60s）时熔断拒收，防止坏时钟设备毒害全网 LWW。
 */
export class HlcClock {
  readonly nodeId: string
  private readonly now: () => number
  private readonly maxDriftMs: number
  private pt: number
  private lc: number

  constructor(options: HlcClockOptions) {
    this.nodeId = options.nodeId
    this.now = options.now ?? (() => Date.now())
    this.maxDriftMs = options.maxDriftMs ?? MAX_CLOCK_DRIFT_MS
    this.pt = options.initial?.pt ?? 0
    this.lc = options.initial?.lc ?? 0
  }

  current(): Hlc {
    return { pt: this.pt, lc: this.lc, nodeId: this.nodeId }
  }

  /** 生成一个严格大于当前时钟的新本地 HLC。 */
  tick(): Hlc {
    const physical = Math.floor(this.now())
    if (physical > this.pt) {
      this.pt = physical
      this.lc = 0
    } else if (this.lc < MAX_LC) {
      this.lc += 1
    } else {
      this.pt += 1
      this.lc = 0
    }
    return this.current()
  }

  /**
   * 观察远端 HLC 并推进本地时钟；
   * 若远端物理时间超前本地时钟超过 `maxDriftMs`，触发熔断并返回错误。
   */
  observe(remote: Hlc): ObserveHlcResult {
    const physical = Math.floor(this.now())
    const driftMs = remote.pt - physical
    if (driftMs > this.maxDriftMs) {
      return { ok: false, reason: 'CLOCK_DRIFT_EXCEEDED', driftMs }
    }

    const maxPt = Math.max(physical, this.pt, remote.pt)
    if (maxPt === this.pt && maxPt === remote.pt) {
      this.lc = Math.min(MAX_LC, Math.max(this.lc, remote.lc) + 1)
    } else if (maxPt === this.pt) {
      this.lc = Math.min(MAX_LC, this.lc + 1)
    } else if (maxPt === remote.pt) {
      this.pt = maxPt
      this.lc = Math.min(MAX_LC, remote.lc + 1)
    } else {
      this.pt = maxPt
      this.lc = 0
    }
    if (this.lc >= MAX_LC) {
      this.pt += 1
      this.lc = 0
    }
    return { ok: true, hlc: this.current() }
  }

  /** 用于快照重置时将本地时钟追齐至已知更大 HLC（仍受物理时间防毒化检查保护）。 */
  fastForward(target: Hlc): boolean {
    if (compareHlc(target, this.current()) <= 0) return true
    const res = this.observe(target)
    return res.ok
  }
}
