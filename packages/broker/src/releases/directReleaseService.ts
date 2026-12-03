import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  AutoUpdatePolicyState,
  BrokerDirectUpdateBody,
  BrokerEvtBody,
  GitHubReleaseAssetSummary,
  GitHubReleaseItem,
  GitHubReleasesResponse,
  GitHubSyncRequest,
  GitHubSyncResponse,
  ReleaseSourceConfig,
  ReleaseSourceUpdateRequest,
  UpdateAvailable,
  UpdatePhase,
  UpdateRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  defaultReleaseSource,
  fetchGitHubReleasesRaw,
  findBrokerDirectUpdateAsset,
  findLatestBrokerUpdate,
  hasIncompleteAssetApiUrls,
  parseGitHubReleasesList,
  type CachedReleasesFile,
  type StoredReleaseSource,
} from './githubApi.js'
import { redactProxyPassword, redactSecretText } from './httpClient.js'

export const WORKSPACE_RELEASE_SOURCE_KEY = 'release.source'
export const WORKSPACE_RELEASE_TOKEN_SECRET = 'release.github_token'
export const WORKSPACE_AUTO_UPDATE_KEY = 'release.auto_update'

const SOURCE_FILE = 'release-source.json'
const CACHE_FILE = 'github-releases.json'

export interface BrokerDirectReleaseServiceOptions {
  root: string
  workspace?: WorkspaceRuntime | null
  fetchImpl?: typeof fetch
  logger?: Logger
  now?: () => Date
}

/**
 * Zero-Hub 节点直连 GitHub Releases 检查与自更新协调服务：
 * - 发布源配置优先读写 Workspace NS2 `release.source`（Token 走 NS2 加密 `secret:release.github_token`）；
 * - 任意节点均可直连 GitHub Releases API 拉取版本清单与 Changelog；
 * - 只有 `root` / `trusted` 管理角色允许修改发布源配置或向工作区节点下发直连热更新。
 */
export class BrokerDirectReleaseService {
  private readonly sourcePath: string
  private readonly cachePath: string
  private readonly workspace: WorkspaceRuntime | null
  private readonly fetchImpl?: typeof fetch
  private readonly logger: Logger
  private readonly now: () => Date
  private localSource: StoredReleaseSource
  private cache: CachedReleasesFile
  private readonly updates = new Map<string, UpdateRecord>()
  private readonly updateMeta = new Map<string, { phase: UpdatePhase; updatedAtMs: number }>()
  private syncing = false
  private mutationListener: ((kind: 'source' | 'autoUpdate' | 'sync') => void) | null = null

  /** 注册内部状态变化监听（供 ZeroHubAutoUpdater 联动重算调度与自更新）。 */
  setMutationListener(listener: ((kind: 'source' | 'autoUpdate' | 'sync') => void) | null): void {
    this.mutationListener = listener
  }

  constructor(options: BrokerDirectReleaseServiceOptions) {
    this.sourcePath = join(options.root, 'state', SOURCE_FILE)
    this.cachePath = join(options.root, 'state', CACHE_FILE)
    this.workspace = options.workspace ?? null
    if (options.fetchImpl !== undefined) {
      this.fetchImpl = options.fetchImpl
    }
    this.logger = options.logger ?? silentLogger
    this.now = options.now ?? (() => new Date())
    this.localSource = this.loadLocalSource()
    this.cache = this.loadCache()
  }

  /** 返回当前节点生效的 GitHub 访问令牌（供本机直连下载私有仓库 Release 资产使用）。 */
  getDirectToken(): string | undefined {
    const token = this.getEffectiveSource().token?.trim()
    return token !== undefined && token !== '' ? token : undefined
  }

  private loadLocalSource(): StoredReleaseSource {
    if (!existsSync(this.sourcePath)) return defaultReleaseSource()
    try {
      const parsed = JSON.parse(readFileSync(this.sourcePath, 'utf8')) as Partial<StoredReleaseSource>
      return { ...defaultReleaseSource(), ...parsed }
    } catch {
      return defaultReleaseSource()
    }
  }

  private loadCache(): CachedReleasesFile {
    if (!existsSync(this.cachePath)) return { releases: [] }
    try {
      const parsed = JSON.parse(readFileSync(this.cachePath, 'utf8')) as Partial<CachedReleasesFile>
      return {
        ...(parsed.etag !== undefined ? { etag: parsed.etag } : {}),
        ...(parsed.lastSyncedAt !== undefined ? { lastSyncedAt: parsed.lastSyncedAt } : {}),
        ...(parsed.lastError !== undefined ? { lastError: parsed.lastError } : {}),
        releases: Array.isArray(parsed.releases) ? parsed.releases : [],
      }
    } catch {
      return { releases: [] }
    }
  }

  private getEffectiveSource(): StoredReleaseSource {
    const fromNs2 = this.workspace?.getConfig<Partial<StoredReleaseSource>>(
      WORKSPACE_RELEASE_SOURCE_KEY,
    )
    const tokenFromNs2 = this.workspace?.store.readSecret(WORKSPACE_RELEASE_TOKEN_SECRET)
    // 当工作区 NS2 已存在权威配置时，严格以 NS2 为准，不再从本地缓存回填已被清空的 proxyUrl / token。
    if (fromNs2 !== undefined) {
      const merged: StoredReleaseSource = {
        ...defaultReleaseSource(),
        ...fromNs2,
      }
      if (tokenFromNs2 !== undefined && tokenFromNs2 !== '') {
        merged.token = tokenFromNs2
      } else {
        delete merged.token
      }
      return merged
    }
    const merged: StoredReleaseSource = {
      ...defaultReleaseSource(),
      ...this.localSource,
    }
    if (tokenFromNs2 !== undefined && tokenFromNs2 !== '') {
      merged.token = tokenFromNs2
    }
    return merged
  }

  private toPublicSource(src: StoredReleaseSource): ReleaseSourceConfig {
    return {
      enabled: src.enabled,
      repo: src.repo,
      apiBaseUrl: src.apiBaseUrl,
      pollIntervalMs: src.pollIntervalMs,
      includePrerelease: src.includePrerelease,
      ...(src.proxyUrl !== undefined && src.proxyUrl !== '' ? { proxyUrl: src.proxyUrl } : {}),
      hasToken: src.token !== undefined && src.token.trim() !== '',
    }
  }

  private assertCanWrite(): void {
    if (this.workspace !== null && !this.workspace.isTrusted) {
      throw new BrokerRequestError(
        'UNAUTHORIZED',
        '当前节点非管理角色（untrusted），仅 Root / Trusted 管理节点有权限修改发布源或触发更新',
      )
    }
  }

  private getAutoUpdateState(): AutoUpdatePolicyState {
    const fromNs2 = this.workspace?.getConfig<Partial<AutoUpdatePolicyState>>(
      WORKSPACE_AUTO_UPDATE_KEY,
    )
    return {
      gateway: false,
      devices: fromNs2?.devices !== undefined ? { ...fromNs2.devices } : {},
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
    if (this.workspace !== null && this.workspace.isTrusted) {
      await this.workspace.putConfig(WORKSPACE_AUTO_UPDATE_KEY, next)
    }
    this.mutationListener?.('autoUpdate')
    return next
  }

  async updateSource(patch: ReleaseSourceUpdateRequest): Promise<ReleaseSourceConfig> {
    this.assertCanWrite()
    const cur = this.getEffectiveSource()
    const next: StoredReleaseSource = {
      enabled: patch.enabled ?? cur.enabled,
      repo: patch.repo ?? cur.repo,
      apiBaseUrl: patch.apiBaseUrl ?? cur.apiBaseUrl,
      pollIntervalMs: patch.pollIntervalMs ?? cur.pollIntervalMs,
      includePrerelease: patch.includePrerelease ?? cur.includePrerelease,
      ...(patch.proxyUrl === ''
        ? {}
        : patch.proxyUrl !== undefined
          ? { proxyUrl: patch.proxyUrl }
          : cur.proxyUrl !== undefined
            ? { proxyUrl: cur.proxyUrl }
            : {}),
      ...(patch.token === ''
        ? {}
        : patch.token !== undefined
          ? { token: patch.token }
          : cur.token !== undefined
            ? { token: cur.token }
            : {}),
    }
    this.localSource = next
    atomicWriteJsonSync(this.sourcePath, next, 0o600)

    if (this.workspace !== null && this.workspace.isTrusted) {
      const { token: _secret, ...publicFields } = next
      await this.workspace.putConfig(WORKSPACE_RELEASE_SOURCE_KEY, publicFields)
      if (patch.token !== undefined) {
        if (patch.token === '') {
          const { delta } = this.workspace.store.deleteConfig(
            `secret:${WORKSPACE_RELEASE_TOKEN_SECRET}`,
          )
          await this.workspace.syncEngine.broadcastLocalDelta(delta)
        } else {
          const { delta } = this.workspace.store.putSecret(
            WORKSPACE_RELEASE_TOKEN_SECRET,
            patch.token,
          )
          await this.workspace.syncEngine.broadcastLocalDelta(delta)
        }
      }
    }
    this.mutationListener?.('source')
    return this.toPublicSource(next)
  }

  async sync(_req?: GitHubSyncRequest): Promise<GitHubSyncResponse> {
    const src = this.getEffectiveSource()
    this.syncing = true
    try {
      // 若旧缓存缺少 GitHub Asset API URL，则跳过 If-None-Match 强制刷新一次补齐。
      const ifNoneMatch =
        this.cache.etag !== undefined && !hasIncompleteAssetApiUrls(this.cache.releases)
          ? this.cache.etag
          : undefined
      const { status, etag, rawList } = await fetchGitHubReleasesRaw({
        source: src,
        ...(ifNoneMatch !== undefined ? { etag: ifNoneMatch } : {}),
        ...(this.fetchImpl !== undefined ? { fetchImpl: this.fetchImpl } : {}),
      })
      const syncedAt = this.now().toISOString()

      if (status === 304) {
        this.cache.lastSyncedAt = syncedAt
        delete this.cache.lastError
        atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
        this.mutationListener?.('sync')
        return { importedCount: 0, notModified: true, state: this.getState() }
      }
      if (status < 200 || status >= 300) {
        const msg = `GitHub Releases API returned HTTP ${status}`
        this.cache.lastSyncedAt = syncedAt
        this.cache.lastError = msg
        atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
        return { importedCount: 0, notModified: false, state: this.getState() }
      }

      const parsed = parseGitHubReleasesList(rawList, src.includePrerelease, syncedAt)
      this.cache = {
        ...(etag !== undefined ? { etag } : {}),
        lastSyncedAt: syncedAt,
        releases: parsed,
      }
      atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
      this.mutationListener?.('sync')
      return {
        importedCount: parsed.reduce((sum, r) => sum + r.assets.length, 0),
        notModified: false,
        state: this.getState(),
      }
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error)
      const msg = redactSecretText(rawMsg, [src.token, redactProxyPassword(src.proxyUrl)])
      this.logger.warn(`direct github release sync failed: ${msg}`)
      this.cache.lastSyncedAt = this.now().toISOString()
      this.cache.lastError = msg
      atomicWriteJsonSync(this.cachePath, this.cache, 0o600)
      return { importedCount: 0, notModified: false, state: this.getState() }
    } finally {
      this.syncing = false
    }
  }

  /** 按设备 os/arch 与当前版本判定是否存在可直连更新的更高版本。 */
  getUpdateAvailable(os: string, arch: string, currentVersion: string): UpdateAvailable | undefined {
    return findLatestBrokerUpdate(this.cache.releases, os, arch, currentVersion)
  }

  /** 解析指定目标版本与平台的签名三件套直连 URL（私有仓库配置 Token 时优先使用 GitHub Asset API URL）。 */
  resolveBrokerDirectUpdate(
    version: string,
    os: string,
    arch: string,
  ): Omit<BrokerDirectUpdateBody, 'updateId'> | undefined {
    return findBrokerDirectUpdateAsset(
      this.cache.releases,
      this.getEffectiveSource(),
      version,
      os,
      arch,
    )
  }

  recordUpdate(input: {
    target: string
    from: string
    to: string
    status?: UpdateRecord['status']
    detail?: string
  }): UpdateRecord {
    const nowDate = this.now()
    const status = input.status ?? 'running'
    const record: UpdateRecord = {
      updateId: randomUUID(),
      target: input.target,
      from: input.from,
      to: input.to,
      status,
      createdAt: nowDate.toISOString(),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    }
    this.updates.set(record.updateId, record)
    if (status === 'running') {
      this.updateMeta.set(record.updateId, { phase: 'prepared', updatedAtMs: nowDate.getTime() })
    }
    return record
  }

  updateRecordStatus(
    updateId: string,
    status: UpdateRecord['status'],
    detail?: string,
  ): UpdateRecord | undefined {
    const existing = this.updates.get(updateId)
    if (existing === undefined) return undefined
    const nowDate = this.now()
    const terminal = status === 'succeeded' || status === 'failed' || status === 'rolled_back'
    const next: UpdateRecord = {
      ...existing,
      status,
      ...(detail !== undefined ? { detail } : {}),
      ...(terminal ? { finishedAt: nowDate.toISOString() } : {}),
    }
    this.updates.set(updateId, next)
    if (terminal) {
      this.updateMeta.delete(updateId)
    } else {
      const prev = this.updateMeta.get(updateId)
      this.updateMeta.set(updateId, {
        phase: prev?.phase ?? 'prepared',
        updatedAtMs: nowDate.getTime(),
      })
    }
    return next
  }

  /** 处理目标节点回传的 `update.progress` 事件。 */
  handleUpdateProgress(
    deviceId: string,
    body: BrokerEvtBody<'update.progress'>,
  ): UpdateRecord | undefined {
    const existing = this.updates.get(body.updateId)
    if (existing === undefined || existing.target !== deviceId || existing.status !== 'running') {
      return undefined
    }
    const nowDate = this.now()
    this.updateMeta.set(body.updateId, { phase: body.phase, updatedAtMs: nowDate.getTime() })
    const detail = body.detail !== undefined && body.detail !== '' ? body.detail : body.phase
    const next: UpdateRecord = { ...existing, detail }
    this.updates.set(body.updateId, next)
    return next
  }

  /** 处理目标节点回传的 `update.failed` 事件，立即结束 `running` 状态防止前端卡死。 */
  handleUpdateFailed(
    deviceId: string,
    body: BrokerEvtBody<'update.failed'>,
  ): UpdateRecord | undefined {
    const existing = this.updates.get(body.updateId)
    if (existing === undefined || existing.target !== deviceId || existing.status !== 'running') {
      return undefined
    }
    return this.updateRecordStatus(body.updateId, 'failed', body.detail)
  }

  /**
   * 当设备重连或刷新 `/peer/info` 上报当前版本时，自动结算进行中的更新记录：
   * - 上报版本等于目标版本 → `succeeded`；
   * - 已进入 `switching` 阶段但重启后仍为旧版本 → `rolled_back`。
   */
  reconcileDeviceVersion(deviceId: string, reportedVersion: string): UpdateRecord[] {
    const settled: UpdateRecord[] = []
    for (const [updateId, record] of this.updates) {
      if (record.target !== deviceId || record.status !== 'running') continue
      if (reportedVersion === record.to) {
        const done = this.updateRecordStatus(updateId, 'succeeded')
        if (done !== undefined) settled.push(done)
        continue
      }
      const meta = this.updateMeta.get(updateId)
      if (
        meta?.phase === 'switching' &&
        reportedVersion === record.from &&
        record.from !== record.to
      ) {
        const rolled = this.updateRecordStatus(
          updateId,
          'rolled_back',
          `节点重启后仍运行 ${reportedVersion}，已自动回滚`,
        )
        if (rolled !== undefined) settled.push(rolled)
      }
    }
    return settled
  }

  /** 回收超过阈值且无任何进展回传的僵尸 `running` 记录，避免前端永久卡在「正在更新...」。 */
  reapStaleUpdates(maxAgeMs = 10 * 60_000): UpdateRecord[] {
    const nowMs = this.now().getTime()
    const expired: UpdateRecord[] = []
    for (const [updateId, record] of this.updates) {
      if (record.status !== 'running') continue
      const meta = this.updateMeta.get(updateId)
      const lastActivityMs = meta?.updatedAtMs ?? Date.parse(record.createdAt)
      if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > maxAgeMs) {
        const failed = this.updateRecordStatus(
          updateId,
          'failed',
          '更新超时：未收到目标节点完成或失败回传，请检查节点状态后重试',
        )
        if (failed !== undefined) expired.push(failed)
      }
    }
    return expired
  }

  listUpdates(query?: { target?: string; status?: string; limit?: number }): UpdateRecord[] {
    this.reapStaleUpdates()
    let all = [...this.updates.values()].reverse()
    if (query?.target !== undefined) all = all.filter(u => u.target === query.target)
    if (query?.status !== undefined) all = all.filter(u => u.status === query.status)
    if (query?.limit !== undefined && query.limit > 0) all = all.slice(0, query.limit)
    return all
  }
}
