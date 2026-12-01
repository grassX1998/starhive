import { randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_GITHUB_API_BASE_URL,
  DEFAULT_GITHUB_RELEASE_REPO,
  DEFAULT_RELEASE_POLL_INTERVAL_MS,
  normalizePlatform,
  type ArtifactKind,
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
  type UpdatePhase,
  type UpdateRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../rpc/router.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import {
  fetchBrokerReleaseHttp,
  redactProxyPassword,
  redactSecretText,
} from './httpClient.js'

export const WORKSPACE_RELEASE_SOURCE_KEY = 'release.source'
export const WORKSPACE_RELEASE_TOKEN_SECRET = 'release.github_token'
export const WORKSPACE_AUTO_UPDATE_KEY = 'release.auto_update'

const SOURCE_FILE = 'release-source.json'
const CACHE_FILE = 'github-releases.json'
const ASSET_PATTERN =
  /^starhive-(gateway|broker|runtime|launcher)-(.+)-(linux-x64|darwin-arm64|darwin-x64|any)\.(tgz|manifest\.json|manifest\.sig)$/

interface StoredReleaseSource {
  enabled: boolean
  repo: string
  apiBaseUrl: string
  pollIntervalMs: number
  includePrerelease: boolean
  proxyUrl?: string
  token?: string
}

interface CachedAssetTriplet {
  kind: ArtifactKind
  platform: string
  version: string
  sizeBytes: number
  tgzUrl: string
  tgzApiUrl?: string
  manifestUrl: string
  manifestApiUrl?: string
  sigUrl: string
  sigApiUrl?: string
}

interface CachedGitHubRelease {
  tagName: string
  version: string
  name: string
  body: string
  htmlUrl: string
  publishedAt: string
  prerelease: boolean
  assets: CachedAssetTriplet[]
}

interface CachedReleasesFile {
  etag?: string
  lastSyncedAt?: string
  lastError?: string
  releases: CachedGitHubRelease[]
}

interface RawGitHubAsset {
  name?: unknown
  size?: unknown
  url?: unknown
  browser_download_url?: unknown
}

interface RawGitHubRelease {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  created_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

function atomicWriteJson(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  const tmp = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, filePath)
}

function defaultSource(): StoredReleaseSource {
  return {
    enabled: true,
    repo: DEFAULT_GITHUB_RELEASE_REPO,
    apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
    pollIntervalMs: DEFAULT_RELEASE_POLL_INTERVAL_MS,
    includePrerelease: false,
  }
}

function parseSemverCore(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver.trim())
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function isNewerVersion(candidate: string, current: string): boolean {
  if (candidate === current) return false
  const a = parseSemverCore(candidate)
  const b = parseSemverCore(current)
  if (a === null || b === null) return candidate > current
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!
  }
  return false
}

function parseReleaseAssets(rawAssets: unknown): CachedAssetTriplet[] {
  if (!Array.isArray(rawAssets)) return []
  const byKey = new Map<
    string,
    {
      kind: ArtifactKind
      platform: string
      version: string
      sizeBytes: number
      tgzUrl?: string
      tgzApiUrl?: string
      manifestUrl?: string
      manifestApiUrl?: string
      sigUrl?: string
      sigApiUrl?: string
    }
  >()
  for (const raw of rawAssets) {
    const item = raw as RawGitHubAsset
    if (typeof item?.name !== 'string') continue
    const browserUrl =
      typeof item.browser_download_url === 'string' ? item.browser_download_url.trim() : ''
    const apiUrl = typeof item.url === 'string' && item.url.trim() !== '' ? item.url.trim() : browserUrl
    if (browserUrl === '' && apiUrl === '') continue
    const effectiveDownloadUrl = browserUrl !== '' ? browserUrl : apiUrl
    const match = ASSET_PATTERN.exec(item.name)
    if (match === null) continue
    const kind = match[1] as ArtifactKind
    const version = match[2] as string
    const platform = match[3] as string
    const ext = match[4] as string
    const key = `${kind}:${platform}:${version}`
    const slot = byKey.get(key) ?? { kind, platform, version, sizeBytes: 0 }
    if (ext === 'tgz') {
      slot.tgzUrl = effectiveDownloadUrl
      slot.tgzApiUrl = apiUrl
      slot.sizeBytes = typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0
    } else if (ext === 'manifest.json') {
      slot.manifestUrl = effectiveDownloadUrl
      slot.manifestApiUrl = apiUrl
    } else if (ext === 'manifest.sig') {
      slot.sigUrl = effectiveDownloadUrl
      slot.sigApiUrl = apiUrl
    }
    byKey.set(key, slot)
  }
  const out: CachedAssetTriplet[] = []
  for (const slot of byKey.values()) {
    if (slot.tgzUrl !== undefined && slot.manifestUrl !== undefined && slot.sigUrl !== undefined) {
      out.push({
        kind: slot.kind,
        platform: slot.platform,
        version: slot.version,
        sizeBytes: slot.sizeBytes,
        tgzUrl: slot.tgzUrl,
        ...(slot.tgzApiUrl !== undefined ? { tgzApiUrl: slot.tgzApiUrl } : {}),
        manifestUrl: slot.manifestUrl,
        ...(slot.manifestApiUrl !== undefined ? { manifestApiUrl: slot.manifestApiUrl } : {}),
        sigUrl: slot.sigUrl,
        ...(slot.sigApiUrl !== undefined ? { sigApiUrl: slot.sigApiUrl } : {}),
      })
    }
  }
  return out
}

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
    if (!existsSync(this.sourcePath)) return defaultSource()
    try {
      const parsed = JSON.parse(readFileSync(this.sourcePath, 'utf8')) as Partial<StoredReleaseSource>
      return { ...defaultSource(), ...parsed }
    } catch {
      return defaultSource()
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
    const fromNs2 = this.workspace?.getConfig<Partial<StoredReleaseSource>>(WORKSPACE_RELEASE_SOURCE_KEY)
    const tokenFromNs2 = this.workspace?.store.readSecret(WORKSPACE_RELEASE_TOKEN_SECRET)
    const merged: StoredReleaseSource = {
      ...defaultSource(),
      ...this.localSource,
      ...(fromNs2 ?? {}),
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
    const fromNs2 = this.workspace?.getConfig<Partial<AutoUpdatePolicyState>>(WORKSPACE_AUTO_UPDATE_KEY)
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
    atomicWriteJson(this.sourcePath, next)

    if (this.workspace !== null && this.workspace.isTrusted) {
      const { token: _secret, ...publicFields } = next
      await this.workspace.putConfig(WORKSPACE_RELEASE_SOURCE_KEY, publicFields)
      if (patch.token !== undefined) {
        if (patch.token === '') {
          const { delta } = this.workspace.store.deleteConfig(`secret:${WORKSPACE_RELEASE_TOKEN_SECRET}`)
          await this.workspace.syncEngine.broadcastLocalDelta(delta)
        } else {
          const { delta } = this.workspace.store.putSecret(WORKSPACE_RELEASE_TOKEN_SECRET, patch.token)
          await this.workspace.syncEngine.broadcastLocalDelta(delta)
        }
      }
    }
    return this.toPublicSource(next)
  }

  private hasIncompleteApiUrls(): boolean {
    return this.cache.releases.some(rel =>
      rel.assets.some(
        asset =>
          asset.tgzApiUrl === undefined ||
          asset.manifestApiUrl === undefined ||
          asset.sigApiUrl === undefined,
      ),
    )
  }

  async sync(_req?: GitHubSyncRequest): Promise<GitHubSyncResponse> {
    const src = this.getEffectiveSource()
    this.syncing = true
    try {
      const base = src.apiBaseUrl.replace(/\/+$/, '')
      const url = `${base}/repos/${src.repo}/releases?per_page=15`
      const headers: Record<string, string> = {
        accept: 'application/vnd.github+json',
        'user-agent': 'starhive-broker-direct',
      }
      if (src.token !== undefined && src.token.trim() !== '') {
        headers.authorization = `Bearer ${src.token.trim()}`
      }
      // 若旧缓存缺少 GitHub Asset API URL，则跳过 If-None-Match 强制刷新一次补齐。
      if (this.cache.etag !== undefined && !this.hasIncompleteApiUrls()) {
        headers['if-none-match'] = this.cache.etag
      }
      let status: number
      let etag: string | undefined
      let rawList: unknown
      if (this.fetchImpl !== undefined) {
        const res = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
        status = res.status
        etag = res.headers.get('etag') ?? undefined
        if (status >= 200 && status < 300) {
          rawList = (await res.json()) as unknown
        }
      } else {
        const res = await fetchBrokerReleaseHttp({
          url,
          headers,
          timeoutMs: 15_000,
          maxBytes: 16 * 1024 * 1024,
          ...(src.proxyUrl !== undefined && src.proxyUrl !== '' ? { proxyUrl: src.proxyUrl } : {}),
        })
        status = res.status
        etag = res.headers.etag
        if (status >= 200 && status < 300) {
          rawList = JSON.parse(res.body.toString('utf8')) as unknown
        }
      }
      const syncedAt = this.now().toISOString()

      if (status === 304) {
        this.cache.lastSyncedAt = syncedAt
        delete this.cache.lastError
        atomicWriteJson(this.cachePath, this.cache)
        return {
          importedCount: 0,
          notModified: true,
          state: this.getState(),
        }
      }
      if (status < 200 || status >= 300) {
        const msg = `GitHub Releases API returned HTTP ${status}`
        this.cache.lastSyncedAt = syncedAt
        this.cache.lastError = msg
        atomicWriteJson(this.cachePath, this.cache)
        return { importedCount: 0, notModified: false, state: this.getState() }
      }

      const items = Array.isArray(rawList) ? rawList : []
      const parsed: CachedGitHubRelease[] = []
      for (const raw of items) {
        const item = raw as RawGitHubRelease
        if (item?.draft === true) continue
        if (item?.prerelease === true && !src.includePrerelease) continue
        if (typeof item?.tag_name !== 'string' || typeof item.html_url !== 'string') continue
        const version = item.tag_name.trim().replace(/^v/i, '')
        const publishedAt =
          typeof item.published_at === 'string'
            ? item.published_at
            : typeof item.created_at === 'string'
              ? item.created_at
              : syncedAt
        parsed.push({
          tagName: item.tag_name,
          version,
          name: typeof item.name === 'string' && item.name.trim() !== '' ? item.name : item.tag_name,
          body: typeof item.body === 'string' ? item.body : '',
          htmlUrl: item.html_url,
          publishedAt,
          prerelease: item.prerelease === true,
          assets: parseReleaseAssets(item.assets),
        })
      }

      this.cache = {
        ...(etag !== undefined ? { etag } : {}),
        lastSyncedAt: syncedAt,
        releases: parsed,
      }
      atomicWriteJson(this.cachePath, this.cache)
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
      atomicWriteJson(this.cachePath, this.cache)
      return { importedCount: 0, notModified: false, state: this.getState() }
    } finally {
      this.syncing = false
    }
  }

  /** 按设备 os/arch 与当前版本判定是否存在可直连更新的更高版本。 */
  getUpdateAvailable(os: string, arch: string, currentVersion: string): UpdateAvailable | undefined {
    const platform = normalizePlatform(os, arch)
    if (platform === undefined) return undefined
    let best: string | undefined
    for (const rel of this.cache.releases) {
      const asset = rel.assets.find(a => a.kind === 'broker' && a.platform === platform)
      if (asset === undefined) continue
      if (isNewerVersion(asset.version, currentVersion)) {
        if (best === undefined || isNewerVersion(asset.version, best)) {
          best = asset.version
        }
      }
    }
    return best !== undefined ? { version: best } : undefined
  }

  /** 解析指定目标版本与平台的签名三件套直连 URL（私有仓库配置 Token 时优先使用 GitHub Asset API URL）。 */
  resolveBrokerDirectUpdate(
    version: string,
    os: string,
    arch: string,
  ): Omit<BrokerDirectUpdateBody, 'updateId'> | undefined {
    const platform = normalizePlatform(os, arch)
    if (platform === undefined) return undefined
    const src = this.getEffectiveSource()
    const useApiUrl = src.token !== undefined && src.token.trim() !== ''
    for (const rel of this.cache.releases) {
      const asset = rel.assets.find(
        a => a.kind === 'broker' && a.platform === platform && (a.version === version || rel.version === version),
      )
      if (asset !== undefined) {
        return {
          version: asset.version,
          tgzUrl: useApiUrl ? (asset.tgzApiUrl ?? asset.tgzUrl) : asset.tgzUrl,
          manifestUrl: useApiUrl ? (asset.manifestApiUrl ?? asset.manifestUrl) : asset.manifestUrl,
          sigUrl: useApiUrl ? (asset.sigApiUrl ?? asset.sigUrl) : asset.sigUrl,
          ...(src.proxyUrl !== undefined && src.proxyUrl !== '' ? { proxyUrl: src.proxyUrl } : {}),
        }
      }
    }
    return undefined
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
    const next: UpdateRecord = {
      ...existing,
      detail,
    }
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
