/**
 * Broker 脱敏诊断环形缓冲区（0 原文、0 主机名、0 IP、0 路径）。
 *
 * 仅记录受控错误分类枚举与白名单校验后的静态错误码，
 * 供 SessionReviewer collector 按水位线增量采集错误风暴与阻塞信号。
 */

export const BROKER_DIAG_CATEGORIES = [
  'engine_spawn_failed',
  'engine_crash',
  'ipc_timeout',
  'cron_approval_blocked',
  'cron_timeout',
  'dcp_summary_failed',
  'zero_cache_alert',
  'mesh_error',
  'storage_error',
  'other',
] as const

export type BrokerDiagCategory = (typeof BROKER_DIAG_CATEGORIES)[number]

export interface BrokerDiagEvent {
  seq: number
  at: string
  category: BrokerDiagCategory
  code: string
}

export interface BrokerDiagDrainResult {
  maxSeq: number
  total: number
  counts: Partial<Record<BrokerDiagCategory, number>>
  byCode: Record<string, number>
  maxCodeCount: number
  latestAt: string
}

const SAFE_DIAG_CODE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,47}$/
const IPV4_LIKE_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/

/** 清洗错误码：仅放行简短静态标识符，拦截任何疑似 IP、路径或自由文本。 */
export function sanitizeDiagCode(raw: string | undefined): string {
  if (raw === undefined) return 'unknown'
  const trimmed = raw.trim()
  if (trimmed.length === 0 || IPV4_LIKE_RE.test(trimmed) || !SAFE_DIAG_CODE_RE.test(trimmed)) {
    return 'unknown'
  }
  return trimmed
}

export class BrokerDiagRingBuffer {
  private readonly capacity: number
  private readonly ring: BrokerDiagEvent[] = []
  private seq = 0

  constructor(capacity = 256) {
    this.capacity = Math.max(16, Math.min(capacity, 4096))
  }

  record(category: BrokerDiagCategory, code?: string, nowMs = Date.now()): BrokerDiagEvent {
    this.seq += 1
    const ev: BrokerDiagEvent = {
      seq: this.seq,
      at: new Date(nowMs).toISOString(),
      category,
      code: sanitizeDiagCode(code),
    }
    if (this.ring.length >= this.capacity) {
      this.ring.shift()
    }
    this.ring.push(ev)
    return ev
  }

  drainSince(afterSeq: number): BrokerDiagDrainResult {
    const counts: Partial<Record<BrokerDiagCategory, number>> = {}
    const byCode: Record<string, number> = {}
    let total = 0
    let maxSeq = afterSeq
    let maxCodeCount = 0
    let latestAt = ''

    for (const ev of this.ring) {
      if (ev.seq <= afterSeq) continue
      total += 1
      if (ev.seq > maxSeq) maxSeq = ev.seq
      if (ev.at > latestAt) latestAt = ev.at
      counts[ev.category] = (counts[ev.category] ?? 0) + 1
      const key = `${ev.category}:${ev.code}`
      const next = (byCode[key] ?? 0) + 1
      byCode[key] = next
      if (next > maxCodeCount) maxCodeCount = next
    }

    return { maxSeq, total, counts, byCode, maxCodeCount, latestAt }
  }

  snapshot(): { maxSeq: number; size: number; counts: Partial<Record<BrokerDiagCategory, number>> } {
    const counts: Partial<Record<BrokerDiagCategory, number>> = {}
    for (const ev of this.ring) {
      counts[ev.category] = (counts[ev.category] ?? 0) + 1
    }
    return { maxSeq: this.seq, size: this.ring.length, counts }
  }

  reset(): void {
    this.ring.length = 0
    this.seq = 0
  }
}

export const brokerDiagBuffer = new BrokerDiagRingBuffer()
