import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { BrokerEvtBody, UpdateRecord } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { UpdateInProgressError, type Updater } from '../updater.js'
import type { BrokerDirectReleaseService } from './directReleaseService.js'
import { isNewerVersion } from './githubApi.js'

const AUTO_UPDATE_STATE_FILE = 'auto-update-state.json'
const DEFAULT_INITIAL_DELAY_MS = 30_000
const DEFAULT_MIN_POLL_INTERVAL_MS = 60_000
const MAX_SKIPPED_VERSIONS = 32

interface PersistedAutoUpdateState {
  lastAttempt?: {
    version: string
    at: string
  }
  skippedVersions: string[]
}

export interface ZeroHubAutoUpdaterOptions {
  root: string
  deviceId: string
  os: string
  arch: string
  currentVersion: string
  directReleases: BrokerDirectReleaseService
  updater: Pick<Updater, 'startDirect' | 'isUpdating'> | null
  /** 是否开启定期同步（即使本机未开自动更新，如开启了本地 Web 也希望更新角标保持新鲜）。 */
  shouldPollWithoutSelfAutoUpdate?: () => boolean
  onUpdateStatus?: (record: UpdateRecord) => void
  onReleasesSynced?: () => void
  initialDelayMs?: number
  minPollIntervalMs?: number
  now?: () => Date
  logger?: Logger
}

/**
 * Zero-Hub 节点级 GitHub Release 定时轮询与单设备自动更新调度器：
 * - 按 `release.source.pollIntervalMs` 定期调用 `BrokerDirectReleaseService.sync()` 拉取最新签名制品；
 * - 当 `release.source.enabled` 与本机 `release.auto_update.devices[deviceId]` 均为开启时，
 *   自动探测更高 SemVer 版本并触发本机 `updater.startDirect()` 验签热更新；
 * - 防失败/回滚循环：若某版本在热切换后重启回滚，或收到 `update.failed` / 启动异常，
 *   将该版本持久化记入 `skippedVersions`，直到出现更新版本或人工手动更新；
 * - 响应 NS2 策略/发布源变更与手动同步，立即重算调度与自更新。
 */
export class ZeroHubAutoUpdater {
  private readonly statePath: string
  private readonly options: ZeroHubAutoUpdaterOptions
  private readonly logger: Logger
  private readonly now: () => Date
  private readonly initialDelayMs: number
  private readonly minPollIntervalMs: number

  private state: PersistedAutoUpdateState
  private timer: NodeJS.Timeout | null = null
  private started = false
  private stopped = false
  private running = false
  private rerunRequested = false
  private activeUpdateId: string | null = null
  private activeTargetVersion: string | null = null

  constructor(options: ZeroHubAutoUpdaterOptions) {
    this.options = options
    this.statePath = join(options.root, 'state', AUTO_UPDATE_STATE_FILE)
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS)
    this.minPollIntervalMs = Math.max(50, options.minPollIntervalMs ?? DEFAULT_MIN_POLL_INTERVAL_MS)
    this.state = this.loadState()
    this.reconcilePreviousAttempt()
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    this.scheduleNext(this.initialDelayMs)
  }

  stop(): void {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }

  /** 当发布源或自动更新策略变化时调用：重算轮询周期并按需立即同步/评估。 */
  onPolicyOrSourceChanged(reason: string): void {
    if (this.stopped) return
    if (this.started) {
      this.scheduleNext(this.nextPollIntervalMs())
    }
    if (!this.isSelfAutoUpdateEnabled()) return
    const relState = this.options.directReleases.getState()
    if (!relState.source.enabled) return
    const cacheStale = this.isCacheStale(relState.lastSyncedAt, relState.source.pollIntervalMs)
    if (cacheStale || relState.releases.length === 0) {
      void this.syncAndEvaluate(reason)
    } else {
      void this.evaluateSelf(reason)
    }
  }

  /** 当外部触发同步完成时调用：直接用最新缓存评估本机自动更新。 */
  onSynced(reason = 'sync'): void {
    if (this.stopped) return
    void this.evaluateSelf(reason)
  }

  /** 收到本机 `update.failed` 时标记当前自动更新目标版本跳过，防止失败死循环。 */
  onUpdateFailed(body: BrokerEvtBody<'update.failed'>): void {
    if (this.activeUpdateId === null || body.updateId !== this.activeUpdateId) return
    const failedVersion = this.activeTargetVersion
    this.activeUpdateId = null
    this.activeTargetVersion = null
    if (failedVersion !== null) {
      this.markVersionSkipped(failedVersion)
      this.logger.warn(
        `zero-hub auto-update to ${failedVersion} failed (${body.detail}); skipping until newer release`,
      )
    }
  }

  /** 执行一次「同步 Releases → 评估本机自动更新」（带防重入合并）。 */
  async syncAndEvaluate(reason: string): Promise<void> {
    if (this.stopped) return
    if (this.running) {
      this.rerunRequested = true
      return
    }
    this.running = true
    try {
      do {
        this.rerunRequested = false
        await this.syncAndEvaluateOnce(reason)
      } while (this.rerunRequested && !this.stopped)
    } finally {
      this.running = false
    }
  }

  /** 仅用当前缓存评估并按需触发本机直连验签自更新。 */
  async evaluateSelf(reason: string): Promise<boolean> {
    if (this.stopped) return false
    const updater = this.options.updater
    if (updater === null) return false
    if (this.activeUpdateId !== null || updater.isUpdating()) return false

    const relState = this.options.directReleases.getState()
    if (!relState.source.enabled) return false
    if (relState.autoUpdate.devices[this.options.deviceId] !== true) return false

    const available = this.options.directReleases.getUpdateAvailable(
      this.options.os,
      this.options.arch,
      this.options.currentVersion,
    )
    if (available === undefined) return false
    if (!isNewerVersion(available.version, this.options.currentVersion)) return false
    if (this.state.skippedVersions.includes(available.version)) return false

    const resolved = this.options.directReleases.resolveBrokerDirectUpdate(
      available.version,
      this.options.os,
      this.options.arch,
    )
    if (resolved === undefined) return false

    const record = this.options.directReleases.recordUpdate({
      target: this.options.deviceId,
      from: this.options.currentVersion,
      to: resolved.version,
    })
    this.activeUpdateId = record.updateId
    this.activeTargetVersion = resolved.version
    this.state = {
      ...this.state,
      lastAttempt: {
        version: resolved.version,
        at: this.now().toISOString(),
      },
    }
    this.saveState()
    this.options.onUpdateStatus?.(record)

    this.logger.info(
      `zero-hub auto-update (${reason}): starting self-update ${this.options.currentVersion} -> ${resolved.version}`,
    )

    try {
      updater.startDirect({
        updateId: record.updateId,
        ...resolved,
      })
      return true
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      this.activeUpdateId = null
      this.activeTargetVersion = null
      const failed = this.options.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
      if (failed !== undefined) this.options.onUpdateStatus?.(failed)
      if (!(error instanceof UpdateInProgressError)) {
        this.markVersionSkipped(resolved.version)
      } else {
        delete this.state.lastAttempt
        this.saveState()
      }
      this.logger.warn(`zero-hub auto-update (${reason}) failed to start: ${msg}`)
      return false
    }
  }

  private async syncAndEvaluateOnce(reason: string): Promise<void> {
    if (this.stopped) return
    const relState = this.options.directReleases.getState()
    if (!relState.source.enabled) return
    const shouldPoll =
      relState.autoUpdate.devices[this.options.deviceId] === true ||
      this.options.shouldPollWithoutSelfAutoUpdate?.() === true
    if (!shouldPoll) return

    await this.options.directReleases.sync()
    if (this.stopped) return
    this.options.onReleasesSynced?.()
    await this.evaluateSelf(reason)
  }

  private isSelfAutoUpdateEnabled(): boolean {
    return this.options.directReleases.getState().autoUpdate.devices[this.options.deviceId] === true
  }

  private isCacheStale(lastSyncedAt: string | undefined, pollIntervalMs: number): boolean {
    if (lastSyncedAt === undefined) return true
    const parsed = Date.parse(lastSyncedAt)
    if (!Number.isFinite(parsed)) return true
    return this.now().getTime() - parsed >= Math.max(this.minPollIntervalMs, pollIntervalMs)
  }

  private nextPollIntervalMs(): number {
    const raw = this.options.directReleases.getState().source.pollIntervalMs
    return Math.max(this.minPollIntervalMs, Number.isFinite(raw) ? raw : DEFAULT_MIN_POLL_INTERVAL_MS)
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    this.timer = setTimeout(() => {
      this.timer = null
      void this.syncAndEvaluate('timer').finally(() => {
        if (!this.stopped) {
          this.scheduleNext(this.nextPollIntervalMs())
        }
      })
    }, delayMs)
    this.timer.unref?.()
  }

  private loadState(): PersistedAutoUpdateState {
    if (!existsSync(this.statePath)) return { skippedVersions: [] }
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<PersistedAutoUpdateState>
      const skippedVersions = Array.isArray(parsed.skippedVersions)
        ? parsed.skippedVersions.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : []
      const lastAttempt =
        parsed.lastAttempt !== undefined &&
        typeof parsed.lastAttempt.version === 'string' &&
        typeof parsed.lastAttempt.at === 'string'
          ? { version: parsed.lastAttempt.version, at: parsed.lastAttempt.at }
          : undefined
      return {
        ...(lastAttempt !== undefined ? { lastAttempt } : {}),
        skippedVersions: skippedVersions.slice(-MAX_SKIPPED_VERSIONS),
      }
    } catch {
      return { skippedVersions: [] }
    }
  }

  private saveState(): void {
    try {
      atomicWriteJsonSync(this.statePath, this.state, 0o600)
    } catch (error) {
      this.logger.warn(`failed to persist auto-update state: ${String(error)}`)
    }
  }

  /** 启动时对账上一次自动更新尝试：若已升至目标版本则清零，若回滚仍为旧版则跳过该版本避免重启死循环。 */
  private reconcilePreviousAttempt(): void {
    const attempt = this.state.lastAttempt
    if (attempt === undefined) return
    if (attempt.version === this.options.currentVersion) {
      this.state = {
        skippedVersions: this.state.skippedVersions.filter(v => v !== attempt.version),
      }
      this.saveState()
      return
    }
    if (isNewerVersion(attempt.version, this.options.currentVersion)) {
      this.markVersionSkipped(attempt.version)
      this.logger.warn(
        `previous zero-hub auto-update attempt to ${attempt.version} did not stick (running ${this.options.currentVersion}); skipping until newer release`,
      )
      return
    }
    delete this.state.lastAttempt
    this.saveState()
  }

  private markVersionSkipped(version: string): void {
    const nextSkipped = this.state.skippedVersions.includes(version)
      ? this.state.skippedVersions
      : [...this.state.skippedVersions, version].slice(-MAX_SKIPPED_VERSIONS)
    this.state = { skippedVersions: nextSkipped }
    this.saveState()
  }
}
