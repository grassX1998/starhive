import { randomBytes } from 'node:crypto'
import { resolve } from 'node:path'

export type SpecLoopPhase = 'idle' | 'planning' | 'building' | 'consolidating'

export interface SpecLoopLockAcquireInput {
  projectPath: string
  specId: string
  runId: string
  ttlMs?: number
  phase?: SpecLoopPhase
  iteration?: number
}

export interface SpecLoopLockSnapshot {
  key: string
  projectPath: string
  specId: string
  runId: string
  phase: SpecLoopPhase
  iteration: number
  acquiredAt: string
  updatedAt: string
  expiresAt: string
  expired: boolean
  remainingMs: number
}

export type SpecLoopLockAcquireResult =
  | {
      acquired: true
      key: string
      token: string
      snapshot: SpecLoopLockSnapshot
      evictedExpiredHolder?: SpecLoopLockSnapshot
    }
  | {
      acquired: false
      key: string
      existing: SpecLoopLockSnapshot
    }

interface LockEntry {
  key: string
  projectPath: string
  specId: string
  runId: string
  token: string
  phase: SpecLoopPhase
  iteration: number
  acquiredAtMs: number
  updatedAtMs: number
  expiresAtMs: number
}

export const DEFAULT_SPEC_LOOP_LOCK_TTL_MS = 15 * 60 * 1_000
const MIN_LOCK_TTL_MS = 1_000

/**
 * 规范化项目路径与 Spec 标识，生成项目/Spec 级单飞锁键。
 */
export function buildSpecLoopLockKey(projectPath: string, specId: string): string {
  const normalizedProject = resolve(projectPath.trim() || '.').replace(/\\/g, '/')
  const normalizedSpec = specId.trim().toLowerCase() || 'default'
  return `${normalizedProject}::${normalizedSpec}`
}

function clampTtlMs(ttlMs?: number): number {
  if (typeof ttlMs !== 'number' || !Number.isFinite(ttlMs)) {
    return DEFAULT_SPEC_LOOP_LOCK_TTL_MS
  }
  return Math.max(MIN_LOCK_TTL_MS, Math.trunc(ttlMs))
}

/**
 * 项目/Spec 级单飞锁（Single-Flight Lock）。
 *
 * 与排队互斥锁不同，单飞锁在已有未过期持有者时直接拒绝并发重入；
 * 支持 TTL 自动过期回收、按 token 安全续租/释放，以及实时状态可观测。
 */
export class SpecLoopSingleFlightLock {
  private readonly entries = new Map<string, LockEntry>()
  private readonly now: () => number

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now())
  }

  private toSnapshot(entry: LockEntry, nowMs: number): SpecLoopLockSnapshot {
    const remainingMs = Math.max(0, entry.expiresAtMs - nowMs)
    return {
      key: entry.key,
      projectPath: entry.projectPath,
      specId: entry.specId,
      runId: entry.runId,
      phase: entry.phase,
      iteration: entry.iteration,
      acquiredAt: new Date(entry.acquiredAtMs).toISOString(),
      updatedAt: new Date(entry.updatedAtMs).toISOString(),
      expiresAt: new Date(entry.expiresAtMs).toISOString(),
      expired: nowMs >= entry.expiresAtMs,
      remainingMs,
    }
  }

  tryAcquire(input: SpecLoopLockAcquireInput): SpecLoopLockAcquireResult {
    const nowMs = this.now()
    const key = buildSpecLoopLockKey(input.projectPath, input.specId)
    const existing = this.entries.get(key)
    let evictedExpiredHolder: SpecLoopLockSnapshot | undefined

    if (existing !== undefined) {
      const existingSnap = this.toSnapshot(existing, nowMs)
      if (!existingSnap.expired) {
        return {
          acquired: false,
          key,
          existing: existingSnap,
        }
      }
      evictedExpiredHolder = existingSnap
      this.entries.delete(key)
    }

    const ttlMs = clampTtlMs(input.ttlMs)
    const token = `sfl_${randomBytes(8).toString('hex')}`
    const entry: LockEntry = {
      key,
      projectPath: input.projectPath,
      specId: input.specId,
      runId: input.runId,
      token,
      phase: input.phase ?? 'planning',
      iteration: input.iteration ?? 0,
      acquiredAtMs: nowMs,
      updatedAtMs: nowMs,
      expiresAtMs: nowMs + ttlMs,
    }
    this.entries.set(key, entry)
    return {
      acquired: true,
      key,
      token,
      snapshot: this.toSnapshot(entry, nowMs),
      ...(evictedExpiredHolder !== undefined ? { evictedExpiredHolder } : {}),
    }
  }

  renew(
    key: string,
    token: string,
    update?: { ttlMs?: number; phase?: SpecLoopPhase; iteration?: number },
  ): SpecLoopLockSnapshot | null {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.token !== token) return null
    const nowMs = this.now()
    if (nowMs >= entry.expiresAtMs) {
      this.entries.delete(key)
      return null
    }
    const ttlMs = clampTtlMs(update?.ttlMs ?? entry.expiresAtMs - entry.updatedAtMs)
    entry.updatedAtMs = nowMs
    entry.expiresAtMs = nowMs + ttlMs
    if (update?.phase !== undefined) entry.phase = update.phase
    if (update?.iteration !== undefined) entry.iteration = update.iteration
    return this.toSnapshot(entry, nowMs)
  }

  release(key: string, token: string): boolean {
    const entry = this.entries.get(key)
    if (entry === undefined || entry.token !== token) return false
    this.entries.delete(key)
    return true
  }

  forceRelease(key: string): boolean {
    return this.entries.delete(key)
  }

  inspect(projectPath: string, specId: string): SpecLoopLockSnapshot | null {
    const key = buildSpecLoopLockKey(projectPath, specId)
    const entry = this.entries.get(key)
    if (entry === undefined) return null
    const nowMs = this.now()
    const snap = this.toSnapshot(entry, nowMs)
    if (snap.expired) {
      this.entries.delete(key)
      return null
    }
    return snap
  }

  listActive(): SpecLoopLockSnapshot[] {
    const nowMs = this.now()
    const active: SpecLoopLockSnapshot[] = []
    for (const [key, entry] of this.entries.entries()) {
      const snap = this.toSnapshot(entry, nowMs)
      if (snap.expired) {
        this.entries.delete(key)
        continue
      }
      active.push(snap)
    }
    return active
  }

  /**
   * 清理所有已过期租约并返回被清理数量。
   */
  pruneExpired(): number {
    const nowMs = this.now()
    let pruned = 0
    for (const [key, entry] of this.entries.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.entries.delete(key)
        pruned += 1
      }
    }
    return pruned
  }
}
