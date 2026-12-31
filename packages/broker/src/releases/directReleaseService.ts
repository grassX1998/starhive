import { join } from 'node:path'

import {
  isStrictlyNewerSemver,
  normalizePlatform,
  type AutoUpdatePolicyState,
  type BrokerDirectUpdateBody,
  type BrokerEvtBody,
  type GitHubReleaseAssetSummary,
  type GitHubReleaseItem,
  type GitHubReleasesResponse,
  type GitHubSyncRequest,
  type GitHubSyncResponse,
  type ReleaseSourceConfig,
  type ReleaseSourceUpdateRequest,
  type UpdateAvailable,
  type UpdateRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import { getBrokerVersion } from '../version.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  AutoUpdateGuardStore,
  type RetryableAutoUpdateEntry,
  type SwitchGuardCheckResult,
  type SwitchHistoryEntry,
} from './autoUpdateState.js'
import {
  diagnoseReleaseSyncHttpFailure,
  formatReleaseSyncError,
} from './errorDiagnosis.js'
import { resolveReleaseAuth, type ResolvedReleaseAuth } from './scmTokenFallback.js'
import {
  DEFAULT_GITHUB_RELEASES_TIMEOUT_MS,
  collectReleaseAssetKeys,
  fetchGitHubReleasesRaw,
  findBrokerDirectUpdateAsset,
  findLatestBrokerUpdate,
  hasIncompleteAssetApiUrls,
  loadCachedReleasesFile,
  loadStoredReleaseSource,
  parseGitHubReleasesList,
  sourceCacheFingerprint,
  type CachedReleasesFile,
  type StoredReleaseSource,
} from './githubApi.js'
import {
  WORKSPACE_AUTO_UPDATE_KEY,
  WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET,
  WORKSPACE_RELEASE_PROXY_SECRET,
  WORKSPACE_RELEASE_SOURCE_KEY,
  WORKSPACE_RELEASE_TOKEN_SECRET,
  applyReleaseSourcePatch,
  persistReleaseSourceToWorkspace,
  resolveEffectiveReleaseSource,
  toPublicReleaseSource,
} from './releaseSourceStore.js'
import { DirectUpdateTracker } from './updateTracker.js'

export {
  WORKSPACE_AUTO_UPDATE_KEY,
  WORKSPACE_RELEASE_FALLBACK_PROXIES_SECRET,
  WORKSPACE_RELEASE_PROXY_SECRET,
  WORKSPACE_RELEASE_SOURCE_KEY,
  WORKSPACE_RELEASE_TOKEN_SECRET,
}

const SOURCE_FILE = 'release-source.json'
const CACHE_FILE = 'github-releases.json'
const DEFAULT_INITIAL_DELAY_MS = 5_000

export interface BrokerDirectReleaseServiceOptions {
  root: string
  workspace?: WorkspaceRuntime | null
  fetchImpl?: typeof fetch
  logger?: Logger
  now?: () => Date
  /** 后台首次定时检查延迟（毫秒，默认 5000；测试可注入短值）。 */
  initialDelayMs?: number
  /** 是否在构造时自动启动定时轮询（默认 false，由 BrokerClient 按需调用 `start()`）。 */
  autoStart?: boolean
  /** 可选：本机运行版本号（默认读取 getBrokerVersion()），用于判断本地发布缓存是否滞后于本机版本。 */
  selfVersion?: string | (() => string)
  /** 可选：本机平台 os / arch（默认 process.platform / process.arch）。 */
  selfOs?: string
  selfArch?: string
}

/**
 * Zero-Hub 节点直连 GitHub Releases 检查与自更新协调服务：
 * - 发布源配置优先读写 Workspace NS2 `release.source`（Token 走 NS2 加密 `secret:release.github_token`）；
 * - 支持后台按 `pollIntervalMs` 定时自动检查（带 ETag 节流、并发去重、配置热重载）；
 * - 持久化防失败循环记录并向自动更新编排器与本地 Web 广播同步/策略变更事件；
 * - 只有 `root` / `trusted` 管理角色允许修改发布源配置或向工作区节点下发直连热更新。
 */
export class BrokerDirectReleaseService {
  private readonly root: string
  private readonly sourcePath: string
  private readonly cachePath: string
  private readonly workspace: WorkspaceRuntime | null
  private readonly fetchImpl?: typeof fetch
  private readonly logger: Logger
  private readonly now: () => Date
  private readonly initialDelayMs: number
  private readonly selfVersionProvider?: string | (() => string)
  private readonly selfOs: string
  private readonly selfArch: string
  private readonly guard: AutoUpdateGuardStore
  private readonly tracker: DirectUpdateTracker
  private localSource: StoredReleaseSource
  private localAutoUpdate: AutoUpdatePolicyState = { gateway: false, devices: {} }
  private cache: CachedReleasesFile
  private lastSourceFingerprint: string
  private lastEnabled: boolean
  private lastPollIntervalMs: number
  private readonly syncListeners = new Set<(res: GitHubSyncResponse) => void>()
  private readonly autoUpdateListeners = new Set<(policy: AutoUpdatePolicyState) => void>()
  private syncing = false
  private inflight: Promise<GitHubSyncResponse> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private started = false
  private closing = false

  constructor(options: BrokerDirectReleaseServiceOptions) {
    this.root = options.root
    this.sourcePath = join(options.root, 'state', SOURCE_FILE)
    this.cachePath = join(options.root, 'state', CACHE_FILE)
    this.workspace = options.workspace ?? null
    if (options.fetchImpl !== undefined) {
      this.fetchImpl = options.fetchImpl
    }
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
    this.initialDelayMs = Math.max(0, options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS)
    if (options.selfVersion !== undefined) this.selfVersionProvider = options.selfVersion
    this.selfOs = options.selfOs ?? process.platform
    this.selfArch = options.selfArch ?? process.arch
    this.guard = new AutoUpdateGuardStore({ root: options.root, now: this.now })
    this.tracker = new DirectUpdateTracker({ guard: this.guard, now: this.now })
    this.localSource = loadStoredReleaseSource(this.sourcePath)
    this.cache = loadCachedReleasesFile(this.cachePath)
    const initialSource = this.getEffectiveSource()
    this.lastSourceFingerprint = sourceCacheFingerprint(initialSource)
    this.lastEnabled = initialSource.enabled
    this.lastPollIntervalMs = initialSource.pollIntervalMs
    if (options.autoStart === true) {
      this.start()
    }
  }

  /** 启动后台定时自动检查（幂等；定时器 unref 避免阻断进程退出）。 */
  start(): void {
    if (this.started) return
    this.closing = false
    this.started = true
    this.scheduleNext(true)
  }

  /** 停止后台定时自动检查。 */
  stop(): void {
    this.closing = true
    this.started = false
    this.clearPollTimer()
  }

  addSyncListener(listener: (res: GitHubSyncResponse) => void): () => void {
    this.syncListeners.add(listener)
    return () => {
      this.syncListeners.delete(listener)
    }
  }

  addAutoUpdateListener(listener: (policy: AutoUpdatePolicyState) => void): () => void {
    this.autoUpdateListeners.add(listener)
    return () => {
      this.autoUpdateListeners.delete(listener)
    }
  }

  /** 当 Workspace NS2 同步到新的 `release.source` 或 GitHub Token 时刷新缓存 ETag 并重调度定时器。 */
  handleWorkspaceSourceChanged(): void {
    const next = this.getEffectiveSource()
    const nextFingerprint = sourceCacheFingerprint(next)
    const cacheInvalidated = nextFingerprint !== this.lastSourceFingerprint
    const enabledTurnedOn = !this.lastEnabled && next.enabled
    const scheduleChanged =
      next.enabled !== this.lastEnabled || next.pollIntervalMs !== this.lastPollIntervalMs
    this.lastSourceFingerprint = nextFingerprint
    this.lastEnabled = next.enabled
    this.lastPollIntervalMs = next.pollIntervalMs

    if (cacheInvalidated && this.cache.etag !== undefined) {
      delete this.cache.etag
      atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
    }
    if (this.started && !this.closing) {
      if (!next.enabled) {
        this.clearPollTimer()
      } else if (cacheInvalidated || enabledTurnedOn) {
        this.scheduleWithDelay(this.initialDelayMs)
      } else if (scheduleChanged) {
        this.scheduleNext(true)
      }
    }
  }

  /** 当 Workspace NS2 同步到新的 `release.auto_update` 策略时通知自动更新编排器。 */
  handleWorkspaceAutoUpdateChanged(): void {
    this.emitAutoUpdateChanged(this.getAutoUpdateState())
  }

  /** 返回当前节点生效的 GitHub 访问令牌与 API 基址（含同源 SCM GitHub Token 自动回退）。 */
  getDirectToken(): string | undefined {
    return this.resolveAuth(this.getEffectiveSource()).token
  }

  private resolveAuth(src: StoredReleaseSource): ResolvedReleaseAuth {
    return resolveReleaseAuth(this.root, src)
  }

  getDirectApiBaseUrl(): string | undefined {
    const apiBaseUrl = this.getEffectiveSource().apiBaseUrl.trim()
    return apiBaseUrl !== '' ? apiBaseUrl : undefined
  }

  getDirectFallbackProxyUrls(): readonly string[] | undefined {
    const urls = this.getEffectiveSource().fallbackProxyUrls
    return urls !== undefined && urls.length > 0 ? [...urls] : undefined
  }

  private clearPollTimer(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer)
      this.pollTimer = null
    }
  }

  private getSelfVersion(): string {
    if (typeof this.selfVersionProvider === 'function') return this.selfVersionProvider()
    if (this.selfVersionProvider !== undefined) return this.selfVersionProvider
    return getBrokerVersion()
  }

  /** 返回当前缓存中指定平台（默认本机）的最高 broker 制品版本号；无平台资产时回退所有发布最高版本。 */
  getHighestCachedBrokerVersion(os?: string, arch?: string): string | undefined {
    const platform = normalizePlatform(os ?? this.selfOs, arch ?? this.selfArch)
    let bestPlatform: string | undefined
    let bestAny: string | undefined
    for (const rel of this.cache.releases) {
      if (bestAny === undefined || isStrictlyNewerSemver(rel.version, bestAny)) {
        bestAny = rel.version
      }
      if (platform === undefined) continue
      for (const asset of rel.assets) {
        if (asset.kind !== 'broker' || asset.platform !== platform) continue
        if (bestPlatform === undefined || isStrictlyNewerSemver(asset.version, bestPlatform)) {
          bestPlatform = asset.version
        }
      }
    }
    return bestPlatform ?? bestAny
  }

  /** 判断本地缓存最高版本是否严格落后于给定版本（用于打破 15m 缓存延迟并阻止旧缓存反推）。 */
  isCacheBehindVersion(version: string, os?: string, arch?: string): boolean {
    const highest = this.getHighestCachedBrokerVersion(os, arch)
    return highest !== undefined && isStrictlyNewerSemver(version, highest)
  }

  private computeNextDelayMs(src: StoredReleaseSource, respectFreshCache: boolean): number {
    if (!respectFreshCache) return src.pollIntervalMs
    if (
      this.cache.lastSyncedAt !== undefined &&
      this.cache.lastError === undefined &&
      this.cache.releases.length > 0 &&
      !hasIncompleteAssetApiUrls(this.cache.releases) &&
      !this.isCacheBehindVersion(this.getSelfVersion())
    ) {
      const lastMs = Date.parse(this.cache.lastSyncedAt)
      if (Number.isFinite(lastMs)) {
        const elapsed = this.now().getTime() - lastMs
        if (elapsed >= 0 && elapsed < src.pollIntervalMs) {
          return Math.max(this.initialDelayMs, src.pollIntervalMs - elapsed)
        }
      }
    }
    return this.initialDelayMs
  }

  private scheduleNext(respectFreshCache: boolean): void {
    this.clearPollTimer()
    if (this.closing || !this.started) return
    const src = this.getEffectiveSource()
    if (!src.enabled) return
    this.scheduleWithDelay(this.computeNextDelayMs(src, respectFreshCache))
  }

  private scheduleWithDelay(delayMs: number): void {
    this.clearPollTimer()
    if (this.closing || !this.started) return
    const src = this.getEffectiveSource()
    if (!src.enabled) return
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null
      if (this.closing || !this.started) return
      const latestSrc = this.getEffectiveSource()
      if (!latestSrc.enabled) return
      void this.sync().catch(error => {
        this.logger.warn(`scheduled direct github release sync failed: ${String(error)}`)
      })
    }, Math.max(0, delayMs))
    this.pollTimer.unref()
  }

  private emitSyncCompleted(res: GitHubSyncResponse): void {
    for (const listener of this.syncListeners) {
      try {
        listener(res)
      } catch (error) {
        this.logger.warn(`release sync listener failed: ${String(error)}`)
      }
    }
  }

  private emitAutoUpdateChanged(policy: AutoUpdatePolicyState): void {
    for (const listener of this.autoUpdateListeners) {
      try {
        listener(policy)
      } catch (error) {
        this.logger.warn(`auto-update policy listener failed: ${String(error)}`)
      }
    }
  }

  private getEffectiveSource(): StoredReleaseSource {
    return resolveEffectiveReleaseSource(this.workspace, this.localSource)
  }

  private toPublicSource(src: StoredReleaseSource): ReleaseSourceConfig {
    return toPublicReleaseSource(src)
  }

  private assertCanWrite(): void {
    if (this.workspace !== null && !this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点有权限修改发布源或触发更新',
      )
    }
  }

  getAutoUpdateState(): AutoUpdatePolicyState {
    const fromNs2 = this.workspace?.getConfig<Partial<AutoUpdatePolicyState>>(
      WORKSPACE_AUTO_UPDATE_KEY,
    )
    if (fromNs2 !== undefined) {
      return {
        gateway: false,
        devices: fromNs2.devices !== undefined ? { ...fromNs2.devices } : {},
      }
    }
    return {
      gateway: this.localAutoUpdate.gateway,
      devices: { ...this.localAutoUpdate.devices },
    }
  }

  getState(): GitHubReleasesResponse {
    const src = this.getEffectiveSource()
    const releases: GitHubReleaseItem[] = this.cache.releases.map(rel => ({
      tagName: rel.tagName,
      version: rel.version,
      name: rel.name,
      body: rel.body,
      htmlUrl: rel.htmlUrl,
      publishedAt: rel.publishedAt,
      prerelease: rel.prerelease,
      assets: rel.assets.map(
        (asset): GitHubReleaseAssetSummary => ({
          kind: asset.kind,
          platform: asset.platform,
          version: asset.version,
          sizeBytes: asset.sizeBytes,
          downloaded: true,
        }),
      ),
    }))
    return {
      source: this.toPublicSource(src),
      syncing: this.syncing,
      ...(this.cache.lastSyncedAt !== undefined ? { lastSyncedAt: this.cache.lastSyncedAt } : {}),
      ...(this.cache.lastError !== undefined ? { lastError: this.cache.lastError } : {}),
      releases,
      autoUpdate: this.getAutoUpdateState(),
    }
  }

  async setAutoUpdate(target: string, enabled: boolean): Promise<AutoUpdatePolicyState> {
    this.assertCanWrite()
    const current = this.getAutoUpdateState()
    const next: AutoUpdatePolicyState = {
      gateway: target === 'gateway' ? enabled : current.gateway,
      devices:
        target === 'gateway'
          ? { ...current.devices }
          : { ...current.devices, [target]: enabled },
    }
    this.localAutoUpdate = next
    if (this.workspace !== null && this.workspace.isTrusted) {
      await this.workspace.putConfig(WORKSPACE_AUTO_UPDATE_KEY, next)
    }
    this.emitAutoUpdateChanged(next)
    return next
  }

  async updateSource(patch: ReleaseSourceUpdateRequest): Promise<ReleaseSourceConfig> {
    this.assertCanWrite()
    const cur = this.getEffectiveSource()
    const { next, proxyChanged, fallbackProxiesChanged } = applyReleaseSourcePatch(cur, patch)
    const invalidateEtag = sourceCacheFingerprint(next) !== sourceCacheFingerprint(cur)
    const enabledTurnedOn = !cur.enabled && next.enabled
    this.localSource = next
    atomicWriteJsonSync(this.sourcePath, next, 0o600)

    if (invalidateEtag && this.cache.etag !== undefined) {
      delete this.cache.etag
      atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
    }

    if (this.workspace !== null && this.workspace.isTrusted) {
      await persistReleaseSourceToWorkspace(this.workspace, next, patch, {
        proxyChanged,
        fallbackProxiesChanged,
      })
    }

    this.lastSourceFingerprint = sourceCacheFingerprint(next)
    this.lastEnabled = next.enabled
    this.lastPollIntervalMs = next.pollIntervalMs
    if (this.started && !this.closing) {
      if (!next.enabled) {
        this.clearPollTimer()
      } else if (invalidateEtag || enabledTurnedOn) {
        this.scheduleWithDelay(this.initialDelayMs)
      } else {
        this.scheduleNext(false)
      }
    }
    return this.toPublicSource(next)
  }

  sync(req?: GitHubSyncRequest): Promise<GitHubSyncResponse> {
    if (this.inflight !== null) {
      if (req?.force !== true && req?.version === undefined) return this.inflight
      return this.inflight.finally(() => undefined).then(() => this.sync(req))
    }
    const task = this.runSync(req).finally(() => {
      if (this.inflight === task) this.inflight = null
    })
    this.inflight = task
    return task
  }

  private async runSync(req?: GitHubSyncRequest): Promise<GitHubSyncResponse> {
    const src = this.getEffectiveSource()
    const auth = this.resolveAuth(src)
    const requestSource: StoredReleaseSource =
      auth.token !== undefined ? { ...src, token: auth.token } : src
    this.syncing = true
    let response: GitHubSyncResponse
    try {
      // 强制检查、上次失败、本机版本领先缓存或旧缓存缺少 Asset API URL 时跳过 If-None-Match 刷新全量列表。
      const useEtag =
        req?.force !== true &&
        req?.version === undefined &&
        this.cache.etag !== undefined &&
        this.cache.lastError === undefined &&
        !hasIncompleteAssetApiUrls(this.cache.releases) &&
        !this.isCacheBehindVersion(this.getSelfVersion())
      const ifNoneMatch = useEtag ? this.cache.etag : undefined
      const { status, etag, rawList, route, errorDetail } = await fetchGitHubReleasesRaw({
        source: requestSource,
        ...(ifNoneMatch !== undefined ? { etag: ifNoneMatch } : {}),
        ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
      })
      const nowDate = this.now()
      const syncedAt = nowDate.toISOString()

      if (status === 304) {
        this.cache.lastSyncedAt = syncedAt
        delete this.cache.lastError
        atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
        response = { importedCount: 0, notModified: true, state: this.getState() }
      } else if (status < 200 || status >= 300) {
        const { message: msg, warnContext } = diagnoseReleaseSyncHttpFailure({
          status,
          repo: src.repo,
          apiBaseUrl: src.apiBaseUrl,
          authSource: auth.tokenSource,
          now: nowDate,
          ...(route !== undefined ? { route } : {}),
          ...(errorDetail?.rateLimit !== undefined ? { rateLimit: errorDetail.rateLimit } : {}),
          ...(errorDetail?.apiMessage !== undefined ? { apiMessage: errorDetail.apiMessage } : {}),
          ...(auth.token !== undefined ? { token: auth.token } : {}),
        })
        this.logger.warn(`direct github release sync returned HTTP ${String(status)}`, warnContext)
        this.cache.lastSyncedAt = syncedAt
        this.cache.lastError = msg
        atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
        response = { importedCount: 0, notModified: false, state: this.getState() }
      } else {
        const prevAssetKeys = collectReleaseAssetKeys(this.cache.releases)
        const parsed = parseGitHubReleasesList(rawList, src.includePrerelease, syncedAt)
        const nextAssetKeys = collectReleaseAssetKeys(parsed)
        let importedCount = 0
        for (const key of nextAssetKeys) {
          if (!prevAssetKeys.has(key)) importedCount += 1
        }
        this.cache = {
          ...(etag !== undefined ? { etag } : {}),
          lastSyncedAt: syncedAt,
          releases: parsed,
        }
        atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
        response = {
          importedCount,
          notModified: false,
          state: this.getState(),
        }
      }
    } catch (error) {
      const msg = formatReleaseSyncError(error, {
        ...(auth.token !== undefined ? { token: auth.token } : {}),
        ...(src.proxyUrl !== undefined ? { configuredProxyUrl: src.proxyUrl } : {}),
        timeoutMs: DEFAULT_GITHUB_RELEASES_TIMEOUT_MS,
      })
      this.logger.warn(`direct github release sync failed: ${msg}`)
      this.cache.lastSyncedAt = this.now().toISOString()
      this.cache.lastError = msg
      atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
      response = { importedCount: 0, notModified: false, state: this.getState() }
    } finally {
      this.syncing = false
      if (this.started && !this.closing) {
        this.scheduleNext(false)
      }
    }
    const finalResponse: GitHubSyncResponse = { ...response, state: this.getState() }
    this.emitSyncCompleted(finalResponse)
    return finalResponse
  }

  /** 按设备 os/arch 与当前版本判定是否存在可直连更新的更高版本。 */
  getUpdateAvailable(os: string, arch: string, currentVersion: string): UpdateAvailable | undefined {
    return findLatestBrokerUpdate(this.cache.releases, os, arch, currentVersion)
  }

  /** 解析指定目标版本与平台的签名三件套直连 URL（私有仓库配置或回退 SCM Token 时优先使用 GitHub Asset API URL）。 */
  resolveBrokerDirectUpdate(
    version: string,
    os: string,
    arch: string,
  ): Omit<BrokerDirectUpdateBody, 'updateId'> | undefined {
    const src = this.getEffectiveSource()
    const auth = this.resolveAuth(src)
    const effective = auth.token !== undefined ? { ...src, token: auth.token } : src
    return findBrokerDirectUpdateAsset(this.cache.releases, effective, version, os, arch)
  }

  reconcileStartupGuard(selfDeviceId: string, currentVersion: string): void { this.guard.reconcileStartupLauncherResult(selfDeviceId, currentVersion) }
  recordSelfAttempt(deviceId: string, version: string): void { this.guard.recordSelfAttempt(deviceId, version) }
  clearSelfAttempt(deviceId?: string): void { this.guard.clearSelfAttempt(deviceId) }
  isVersionSkipped(target: string, candidateVersion: string): boolean { return this.guard.isVersionSkipped(target, candidateVersion) }
  isRetryCoolingDown(target: string, candidateVersion: string): boolean { return this.guard.isRetryCoolingDown(target, candidateVersion) }
  getNextRetryAtMs(target?: string): number | undefined { return this.guard.getNextRetryAtMs(target) }
  recordTransientFailure(target: string, version: string, reason: string): RetryableAutoUpdateEntry | undefined { return this.guard.recordTransientFailure(target, version, reason) }
  markVersionSkipped(target: string, version: string, reason: string): void { this.guard.markVersionSkipped(target, version, reason) }
  clearSkippedVersion(target: string, version?: string): void { this.guard.clearSkippedVersion(target, version) }
  clearSkippedIfReached(target: string, currentVersion: string): void { this.guard.clearIfReached(target, currentVersion) }
  checkSwitchGuard(fromVersion: string, targetVersion: string, options?: { cooldownMs?: number; nowMs?: number }): SwitchGuardCheckResult { return this.guard.checkSwitchGuard(fromVersion, targetVersion, options) }
  recordSwitch(fromVersion: string, targetVersion: string, nowMs?: number): { circuitOpened: boolean; circuitOpenUntil?: string } { return this.guard.recordSwitch(fromVersion, targetVersion, nowMs) }
  resetSwitchCircuit(): void { this.guard.resetSwitchCircuit() }
  getSwitchHistory(): SwitchHistoryEntry[] { return this.guard.getSwitchHistory() }
  getCircuitOpenUntil(): string | undefined { return this.guard.getCircuitOpenUntil() }
  hasActiveUpdate(target: string): boolean { return this.tracker.hasActiveUpdate(target) }
  discardUpdate(updateId: string): void { this.tracker.discardUpdate(updateId) }
  recordUpdate(input: { target: string; from: string; to: string; status?: UpdateRecord['status']; detail?: string }): UpdateRecord { return this.tracker.recordUpdate(input) }
  updateRecordStatus(updateId: string, status: UpdateRecord['status'], detail?: string): UpdateRecord | undefined { return this.tracker.updateRecordStatus(updateId, status, detail) }
  handleUpdateProgress(deviceId: string, body: BrokerEvtBody<'update.progress'>, adopt?: { from: string; to: string }): UpdateRecord | undefined { return this.tracker.handleUpdateProgress(deviceId, body, adopt) }
  handleUpdateFailed(deviceId: string, body: BrokerEvtBody<'update.failed'>): UpdateRecord | undefined { return this.tracker.handleUpdateFailed(deviceId, body) }
  reconcileDeviceVersion(deviceId: string, reportedVersion: string): UpdateRecord[] { return this.tracker.reconcileDeviceVersion(deviceId, reportedVersion) }
  reapStaleUpdates(maxAgeMs = 10 * 60_000): UpdateRecord[] { return this.tracker.reapStaleUpdates(maxAgeMs) }
  listUpdates(query?: { target?: string; status?: string; limit?: number }): UpdateRecord[] { return this.tracker.listUpdates(query) }
}
