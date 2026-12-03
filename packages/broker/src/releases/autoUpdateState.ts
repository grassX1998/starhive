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

interface PersistedSelfAttempt {
  deviceId: string
  version: string
  at: string
}

interface PersistedAutoUpdateState {
  lastSelfAttempt?: PersistedSelfAttempt
  skipped: Record<string, SkippedAutoUpdateEntry>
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
      return {
        ...(lastSelfAttempt !== undefined ? { lastSelfAttempt } : {}),
        skipped,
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
    this.persist()
  }

  /** 手动触发更新或人工重试时清除该目标的跳过记录。 */
  clearSkippedVersion(target: string, version?: string): void {
    const entry = this.state.skipped[target]
    if (entry === undefined) return
    if (version !== undefined && entry.version !== version) return
    delete this.state.skipped[target]
    this.persist()
  }

  /** 若设备当前版本已达到或超过曾失败的版本，自动清理过期跳过记录。 */
  clearIfReached(target: string, currentVersion: string): void {
    const entry = this.state.skipped[target]
    if (entry === undefined) return
    if (currentVersion === entry.version || isNewerVersion(currentVersion, entry.version)) {
      delete this.state.skipped[target]
      this.persist()
    }
  }
}
