import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { readLastResult } from '@starhive/launcher/txn'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { isNewerVersion } from './githubApi.js'

const AUTO_UPDATE_STATE_FILE = 'auto-update-state.json'

export interface SkippedAutoUpdateEntry {
  version: string
  reason: string
  updatedAt: string
}

export interface RetryableAutoUpdateEntry {
  version: string
  reason: string
  attempts: number
  nextRetryAt: string
  updatedAt: string
}

/** 瞬态失败（如下载超时/代理抖动）的指数退避序列：2m → 10m → 30m → 2h。 */
export const TRANSIENT_RETRY_BACKOFF_MS: readonly number[] = [
  2 * 60_000,
  10 * 60_000,
  30 * 60_000,
  2 * 60 * 60_000,
]

/** 超过退避序列次数后进入 6h 冷却窗口，之后自动允许再次探测，绝不写入永久 skipped。 */
export const TRANSIENT_RETRY_COOLDOWN_MS = 6 * 60 * 60_000

interface PersistedSelfAttempt {
  deviceId: string
  version: string
  at: string
}

interface PersistedAutoUpdateState {
  lastSelfAttempt?: PersistedSelfAttempt
  skipped: Record<string, SkippedAutoUpdateEntry>
  retries?: Record<string, RetryableAutoUpdateEntry>
}

function extractVersionFromRef(ref: string | null): string | undefined {
  if (ref === null) return undefined
  const match = /(?:^|\/)releases\/([^/]+)$/.exec(ref.trim())
  return match?.[1]
}

/**
 * 持久化自动更新防失败循环状态（`<root>/state/auto-update-state.json`，0600）：
 * - 当某目标节点在某个候选版本发生 `failed` / `rolled_back` / `halted` 时持久化记录；
 * - 进程重启或 launcher 回滚后仍能记住失败版本，杜绝「自动升级 → 崩溃回滚 → 再次自动升级」死循环；
 * - 出现更高版本、设备已升级到 >= 该版本、或管理员手动重试时自动解除跳过。
 */
export class AutoUpdateGuardStore {
  private readonly root: string
  private readonly filePath: string
  private readonly now: () => Date
  private state: PersistedAutoUpdateState

  constructor(options: { root: string; now?: () => Date }) {
    this.root = options.root
    this.filePath = join(options.root, 'state', AUTO_UPDATE_STATE_FILE)
    this.now = options.now ?? (() => new Date())
    this.state = this.load()
  }

  private load(): PersistedAutoUpdateState {
    if (!existsSync(this.filePath)) return { skipped: {} }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<PersistedAutoUpdateState>
      const skipped: Record<string, SkippedAutoUpdateEntry> = {}
      if (parsed.skipped !== undefined && typeof parsed.skipped === 'object' && parsed.skipped !== null) {
        for (const [target, entry] of Object.entries(parsed.skipped)) {
          if (
            typeof entry?.version === 'string' &&
            entry.version.trim() !== '' &&
            typeof entry.reason === 'string' &&
            typeof entry.updatedAt === 'string'
          ) {
            skipped[target] = {
              version: entry.version.trim(),
              reason: entry.reason,
              updatedAt: entry.updatedAt,
            }
          }
        }
      }
      const lastSelfAttempt =
        parsed.lastSelfAttempt !== undefined &&
        typeof parsed.lastSelfAttempt.deviceId === 'string' &&
        parsed.lastSelfAttempt.deviceId !== '' &&
        typeof parsed.lastSelfAttempt.version === 'string' &&
        parsed.lastSelfAttempt.version !== '' &&
        typeof parsed.lastSelfAttempt.at === 'string'
          ? {
              deviceId: parsed.lastSelfAttempt.deviceId,
              version: parsed.lastSelfAttempt.version,
              at: parsed.lastSelfAttempt.at,
            }
          : undefined
      const retries: Record<string, RetryableAutoUpdateEntry> = {}
      if (parsed.retries !== undefined && typeof parsed.retries === 'object' && parsed.retries !== null) {
        for (const [target, entry] of Object.entries(parsed.retries)) {
          if (
            typeof entry?.version === 'string' &&
            entry.version.trim() !== '' &&
            typeof entry.reason === 'string' &&
            typeof entry.attempts === 'number' &&
            Number.isInteger(entry.attempts) &&
            entry.attempts > 0 &&
            typeof entry.nextRetryAt === 'string' &&
            typeof entry.updatedAt === 'string'
          ) {
            retries[target] = {
              version: entry.version.trim(),
              reason: entry.reason,
              attempts: entry.attempts,
              nextRetryAt: entry.nextRetryAt,
              updatedAt: entry.updatedAt,
            }
          }
        }
      }
      return {
        ...(lastSelfAttempt !== undefined ? { lastSelfAttempt } : {}),
        skipped,
        ...(Object.keys(retries).length > 0 ? { retries } : {}),
      }
    } catch {
      return { skipped: {} }
    }
  }

  private persist(): void {
    atomicWriteJsonSync(this.filePath, this.state, 0o600)
  }

  /** 记录本机即将发起的自更新尝试（用于重启后即使无 launcher txn 也能识别静默回滚）。 */
  recordSelfAttempt(deviceId: string, version: string): void {
    const clean = version.trim()
    if (clean === '') return
    this.state.lastSelfAttempt = {
      deviceId,
      version: clean,
      at: this.now().toISOString(),
    }
    this.persist()
  }

  /** 清除本机未生效的自更新尝试记录（例如因 UpdateInProgressError 放弃启动时）。 */
  clearSelfAttempt(deviceId?: string): void {
    if (this.state.lastSelfAttempt === undefined) return
    if (deviceId !== undefined && this.state.lastSelfAttempt.deviceId !== deviceId) return
    delete this.state.lastSelfAttempt
    this.persist()
  }

  /** 启动时对账上一次自更新尝试与 launcher 最近一次事务结果，防止崩溃回滚死循环。 */
  reconcileStartupLauncherResult(selfDeviceId: string, currentVersion: string): void {
    this.clearIfReached(selfDeviceId, currentVersion)
    const attempt = this.state.lastSelfAttempt
    if (attempt !== undefined && attempt.deviceId === selfDeviceId) {
      delete this.state.lastSelfAttempt
      if (attempt.version === currentVersion) {
        this.clearSkippedVersion(selfDeviceId, attempt.version)
      } else if (isNewerVersion(attempt.version, currentVersion)) {
        const existing = this.state.skipped[selfDeviceId]
        if (
          existing === undefined ||
          (existing.version !== attempt.version && !isNewerVersion(existing.version, attempt.version))
        ) {
          this.state.skipped[selfDeviceId] = {
            version: attempt.version,
            reason: 'did_not_stick',
            updatedAt: this.now().toISOString(),
          }
        }
      }
      this.persist()
    }
    try {
      const txn = readLastResult(this.root)
      if (txn === null) return
      if (txn.phase !== 'rolled_back' && txn.phase !== 'halted') return
      const metaVersion = typeof txn.meta?.version === 'string' ? txn.meta.version.trim() : ''
      const targetVersion = metaVersion !== '' ? metaVersion : extractVersionFromRef(txn.to)
      if (targetVersion === undefined || targetVersion === '' || targetVersion === currentVersion) {
        return
      }
      const existing = this.state.skipped[selfDeviceId]
      // 不要用旧的 launcher 回滚记录覆盖已经记录的更高失败版本。
      if (
        existing !== undefined &&
        (existing.version === targetVersion || isNewerVersion(existing.version, targetVersion))
      ) {
        return
      }
      this.markVersionSkipped(selfDeviceId, targetVersion, txn.phase)
    } catch {
      // 忽略 launcher 事务文件异常，避免影响正常启动
    }
  }

  /** 判断候选版本是否应因历史失败/回滚而跳过（仅跳过 <= 已记录失败版本，更新版本自动放行）。 */
  isVersionSkipped(target: string, candidateVersion: string): boolean {
    const entry = this.state.skipped[target]
    if (entry === undefined) return false
    if (entry.version === candidateVersion) return true
    return !isNewerVersion(candidateVersion, entry.version)
  }

  getSkippedEntry(target: string): SkippedAutoUpdateEntry | undefined {
    return this.state.skipped[target]
  }

  markVersionSkipped(target: string, version: string, reason: string): void {
    const clean = version.trim()
    if (clean === '') return
    this.state.skipped[target] = {
      version: clean,
      reason,
      updatedAt: this.now().toISOString(),
    }
    if (this.state.retries?.[target] !== undefined) {
      delete this.state.retries[target]
      if (Object.keys(this.state.retries).length === 0) delete this.state.retries
    }
    this.persist()
  }

  /** 记录瞬态失败（如下载超时/代理抖动），按指数退避延后重试，绝不写入永久 skipped。 */
  recordTransientFailure(
    target: string,
    version: string,
    reason: string,
  ): RetryableAutoUpdateEntry | undefined {
    const clean = version.trim()
    if (clean === '') return undefined
    const retries = (this.state.retries ??= {})
    const prev = retries[target]
    const attempts = prev !== undefined && prev.version === clean ? prev.attempts + 1 : 1
    const delayMs =
      attempts <= TRANSIENT_RETRY_BACKOFF_MS.length
        ? TRANSIENT_RETRY_BACKOFF_MS[attempts - 1]!
        : TRANSIENT_RETRY_COOLDOWN_MS
    const nowMs = this.now().getTime()
    const entry: RetryableAutoUpdateEntry = {
      version: clean,
      reason,
      attempts,
      nextRetryAt: new Date(nowMs + delayMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    }
    retries[target] = entry
    this.persist()
    return entry
  }

  /** 判断目标版本当前是否处于瞬态失败退避冷却窗口内（发现更高版本立即放行）。 */
  isRetryCoolingDown(target: string, candidateVersion: string): boolean {
    const entry = this.state.retries?.[target]
    if (entry === undefined) return false
    if (isNewerVersion(candidateVersion, entry.version)) return false
    if (entry.version !== candidateVersion) return false
    const nextMs = Date.parse(entry.nextRetryAt)
    if (!Number.isFinite(nextMs)) return false
    return this.now().getTime() < nextMs
  }

  getRetryEntry(target: string): RetryableAutoUpdateEntry | undefined {
    return this.state.retries?.[target]
  }

  /** 返回所有待重试条目中最早的未来 `nextRetryAt` 时间戳（毫秒），用于精准调度下一次评估。 */
  getNextRetryAtMs(target?: string): number | undefined {
    const retries = this.state.retries
    if (retries === undefined) return undefined
    const nowMs = this.now().getTime()
    let earliest: number | undefined
    const entries = target !== undefined ? (retries[target] !== undefined ? [retries[target]] : []) : Object.values(retries)
    for (const entry of entries) {
      const nextMs = Date.parse(entry.nextRetryAt)
      if (!Number.isFinite(nextMs) || nextMs <= nowMs) continue
      if (earliest === undefined || nextMs < earliest) earliest = nextMs
    }
    return earliest
  }

  clearRetryEntry(target: string, version?: string): void {
    const entry = this.state.retries?.[target]
    if (entry === undefined) return
    if (version !== undefined && entry.version !== version) return
    delete this.state.retries![target]
    if (Object.keys(this.state.retries!).length === 0) delete this.state.retries
    this.persist()
  }

  /** 手动触发更新或人工重试时清除该目标的跳过与瞬态重试记录。 */
  clearSkippedVersion(target: string, version?: string): void {
    let changed = false
    const entry = this.state.skipped[target]
    if (entry !== undefined && (version === undefined || entry.version === version)) {
      delete this.state.skipped[target]
      changed = true
    }
    const retry = this.state.retries?.[target]
    if (retry !== undefined && (version === undefined || retry.version === version)) {
      delete this.state.retries![target]
      if (Object.keys(this.state.retries!).length === 0) delete this.state.retries
      changed = true
    }
    if (changed) this.persist()
  }

  /** 若设备当前版本已达到或超过曾失败的版本，自动清理过期跳过与瞬态重试记录。 */
  clearIfReached(target: string, currentVersion: string): void {
    let changed = false
    const entry = this.state.skipped[target]
    if (
      entry !== undefined &&
      (currentVersion === entry.version || isNewerVersion(currentVersion, entry.version))
    ) {
      delete this.state.skipped[target]
      changed = true
    }
    const retry = this.state.retries?.[target]
    if (
      retry !== undefined &&
      (currentVersion === retry.version || isNewerVersion(currentVersion, retry.version))
    ) {
      delete this.state.retries![target]
      if (Object.keys(this.state.retries!).length === 0) delete this.state.retries
      changed = true
    }
    if (changed) this.persist()
  }
}
