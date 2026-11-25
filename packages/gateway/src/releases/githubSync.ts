import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { atomicWriteFile, stateDir } from '@starhive/launcher/txn'
import {
  ANY_PLATFORM,
  DEFAULT_GITHUB_API_BASE_URL,
  DEFAULT_GITHUB_RELEASE_REPO,
  DEFAULT_RELEASE_POLL_INTERVAL_MS,
  MAX_RELEASE_POLL_INTERVAL_MS,
  MIN_RELEASE_POLL_INTERVAL_MS,
  normalizePlatform,
  type ArtifactKind,
  type AutoUpdatePolicyState,
  type GitHubReleaseAssetSummary,
  type GitHubReleaseItem,
  type GitHubReleasesResponse,
  type GitHubSyncResponse,
  type ReleaseSourceConfig,
  type ReleaseSourceUpdateRequest,
} from '@starhive/protocol'

import type { Store } from '../store.js'
import { nowIso, type Clock, type Logger } from '../types.js'
import { fetchReleaseHttp, type ReleaseHttpFetcher } from './httpClient.js'
import { hostArtifactPlatform, type HubArtifactKind, type StoredArtifact } from './paths.js'

const SOURCE_FILE = 'release-source.json'
const CACHE_FILE = 'github-releases.json'
const DEFAULT_INITIAL_DELAY_MS = 5_000
const RELEASE_LIST_LIMIT = 15
const MAX_JSON_BYTES = 4 * 1024 * 1024
const MAX_ARTIFACT_DOWNLOAD_BYTES = 128 * 1024 * 1024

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
  kind: HubArtifactKind
  platform: string
  version: string
  sizeBytes: number
  tgzUrl: string
  tgzApiUrl: string
  manifestUrl: string
  manifestApiUrl: string
  sigUrl: string
  sigApiUrl: string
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

export interface GitHubReleaseArtifactsClient {
  getArtifact(
    kind: HubArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact | undefined
  latestArtifact(kind: HubArtifactKind, platform: string | undefined): StoredArtifact | undefined
  uploadArtifact(input: {
    tgz: Uint8Array
    manifestBytes: Uint8Array
    signature: string
  }): Promise<StoredArtifact>
}

export interface GitHubReleaseSyncDeps {
  root: string
  store: Store
  releases: GitHubReleaseArtifactsClient
  clock: Clock
  logger: Logger
  getAutoUpdateState: () => AutoUpdatePolicyState
  onArtifactsImported?: () => void
  fetcher?: ReleaseHttpFetcher
  /** 是否在构造/启动时自动开启定时轮询（生产 true，单测默认 false）。 */
  autoStart?: boolean
  initialDelayMs?: number
  requestTimeoutMs?: number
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

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

function normalizeTagVersion(tag: string): string {
  return tag.trim().replace(/^v/i, '')
}

function redactSecretText(message: string, secrets: readonly (string | undefined)[]): string {
  let out = message
  for (const secret of secrets) {
    if (secret !== undefined && secret.length > 0) {
      out = out.split(secret).join('***')
    }
  }
  return out
}

function redactProxyPassword(proxyUrl: string | undefined): string | undefined {
  if (proxyUrl === undefined) return undefined
  try {
    const parsed = new URL(proxyUrl)
    return parsed.password !== '' ? parsed.password : undefined
  } catch {
    return undefined
  }
}

/** 将 GitHub Release 的原始资产数组按三件套配对。 */
export function parseReleaseAssets(rawAssets: unknown): CachedAssetTriplet[] {
  if (!Array.isArray(rawAssets)) return []
  interface PartialTriplet {
    kind: HubArtifactKind
    platform: string
    version: string
    sizeBytes?: number
    tgzUrl?: string
    tgzApiUrl?: string
    manifestUrl?: string
    manifestApiUrl?: string
    sigUrl?: string
    sigApiUrl?: string
  }
  const map = new Map<string, PartialTriplet>()
  for (const item of rawAssets) {
    if (typeof item !== 'object' || item === null) continue
    const asset = item as RawGitHubAsset
    const name = typeof asset.name === 'string' ? asset.name.trim() : ''
    const browserUrl =
      typeof asset.browser_download_url === 'string' ? asset.browser_download_url.trim() : ''
    const apiUrl = typeof asset.url === 'string' && asset.url.trim() !== '' ? asset.url.trim() : browserUrl
    if (name === '' || (browserUrl === '' && apiUrl === '')) continue
    const match = ASSET_PATTERN.exec(name)
    if (match === null) continue
    const kind = match[1] as HubArtifactKind
    const version = match[2] as string
    const platform = match[3] as string
    const part = match[4] as 'tgz' | 'manifest.json' | 'manifest.sig'
    const key = `${kind}\0${version}\0${platform}`
    const entry = map.get(key) ?? { kind, platform, version }
    const effectiveDownloadUrl = browserUrl !== '' ? browserUrl : apiUrl
    if (part === 'tgz') {
      entry.tgzUrl = effectiveDownloadUrl
      entry.tgzApiUrl = apiUrl
      entry.sizeBytes = typeof asset.size === 'number' && Number.isFinite(asset.size) ? Math.max(0, Math.round(asset.size)) : 0
    } else if (part === 'manifest.json') {
      entry.manifestUrl = effectiveDownloadUrl
      entry.manifestApiUrl = apiUrl
    } else {
      entry.sigUrl = effectiveDownloadUrl
      entry.sigApiUrl = apiUrl
    }
    map.set(key, entry)
  }

  const triplets: CachedAssetTriplet[] = []
  for (const entry of map.values()) {
    if (
      entry.tgzUrl === undefined ||
      entry.tgzApiUrl === undefined ||
      entry.manifestUrl === undefined ||
      entry.manifestApiUrl === undefined ||
      entry.sigUrl === undefined ||
      entry.sigApiUrl === undefined
    ) {
      continue
    }
    triplets.push({
      kind: entry.kind,
      platform: entry.platform,
      version: entry.version,
      sizeBytes: entry.sizeBytes ?? 0,
      tgzUrl: entry.tgzUrl,
      tgzApiUrl: entry.tgzApiUrl,
      manifestUrl: entry.manifestUrl,
      manifestApiUrl: entry.manifestApiUrl,
      sigUrl: entry.sigUrl,
      sigApiUrl: entry.sigApiUrl,
    })
  }
  return triplets.sort((a, b) => `${a.kind}:${a.platform}`.localeCompare(`${b.kind}:${b.platform}`))
}

function parseRawReleases(raw: unknown, includePrerelease: boolean): CachedGitHubRelease[] {
  if (!Array.isArray(raw)) return []
  const items: CachedGitHubRelease[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const rel = entry as RawGitHubRelease
    if (rel.draft === true) continue
    const prerelease = rel.prerelease === true
    if (prerelease && !includePrerelease) continue
    const tagName = typeof rel.tag_name === 'string' ? rel.tag_name.trim() : ''
    const htmlUrl = typeof rel.html_url === 'string' ? rel.html_url.trim() : ''
    if (tagName === '' || htmlUrl === '') continue
    const publishedAt =
      typeof rel.published_at === 'string' && rel.published_at !== ''
        ? rel.published_at
        : typeof rel.created_at === 'string' && rel.created_at !== ''
          ? rel.created_at
          : new Date().toISOString()
    const name =
      typeof rel.name === 'string' && rel.name.trim() !== '' ? rel.name.trim() : tagName
    const body = typeof rel.body === 'string' ? rel.body : ''
    items.push({
      tagName,
      version: normalizeTagVersion(tagName),
      name,
      body,
      htmlUrl,
      publishedAt,
      prerelease,
      assets: parseReleaseAssets(rel.assets),
    })
  }
  return items
}

/**
 * Hub 侧 GitHub Releases 同步服务：
 * - 持久化发布源配置（`state/release-source.json`，0600，token 不回显）与 Release/Changelog 缓存；
 * - 定期或手动拉取 GitHub Releases（支持 ETag、HTTP 代理、可选私有仓库 Token）；
 * - 自动下载所需平台制品三件套并经 `ReleasesHub.uploadArtifact` 验签入库。
 */
export class GitHubReleaseSyncService {
  private readonly deps: GitHubReleaseSyncDeps
  private readonly fetcher: ReleaseHttpFetcher
  private readonly autoStart: boolean
  private readonly initialDelayMs: number
  private readonly requestTimeoutMs: number
  private source: StoredReleaseSource
  private cache: CachedReleasesFile
  private syncing = false
  private inflight: Promise<GitHubSyncResponse> | undefined
  private pollTimer: NodeJS.Timeout | undefined
  private initialTimer: NodeJS.Timeout | undefined
  private closing = false

  constructor(deps: GitHubReleaseSyncDeps) {
    this.deps = deps
    this.fetcher = deps.fetcher ?? fetchReleaseHttp
    this.autoStart = deps.autoStart ?? false
    this.initialDelayMs = deps.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
    this.requestTimeoutMs = deps.requestTimeoutMs ?? 30_000
    this.source = this.loadSource()
    this.cache = this.loadCache()
    if (this.autoStart && this.source.enabled) {
      this.startScheduler(true)
    }
  }

  private sourceFilePath(): string {
    return join(stateDir(this.deps.root), SOURCE_FILE)
  }

  private cacheFilePath(): string {
    return join(stateDir(this.deps.root), CACHE_FILE)
  }

  private loadSource(): StoredReleaseSource {
    const defaults = defaultSource()
    let raw: string
    try {
      raw = readFileSync(this.sourceFilePath(), 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults
      this.deps.logger.warn(`failed to read release source config: ${String(error)}`)
      return defaults
    }
    try {
      const parsed = JSON.parse(raw) as Partial<StoredReleaseSource>
      const poll =
        typeof parsed.pollIntervalMs === 'number' &&
        Number.isInteger(parsed.pollIntervalMs) &&
        parsed.pollIntervalMs >= MIN_RELEASE_POLL_INTERVAL_MS &&
        parsed.pollIntervalMs <= MAX_RELEASE_POLL_INTERVAL_MS
          ? parsed.pollIntervalMs
          : defaults.pollIntervalMs
      return {
        enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : defaults.enabled,
        repo:
          typeof parsed.repo === 'string' && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(parsed.repo)
            ? parsed.repo
            : defaults.repo,
        apiBaseUrl:
          typeof parsed.apiBaseUrl === 'string' && parsed.apiBaseUrl.trim() !== ''
            ? normalizeBaseUrl(parsed.apiBaseUrl)
            : defaults.apiBaseUrl,
        pollIntervalMs: poll,
        includePrerelease:
          typeof parsed.includePrerelease === 'boolean'
            ? parsed.includePrerelease
            : defaults.includePrerelease,
        ...(typeof parsed.proxyUrl === 'string' && parsed.proxyUrl.trim() !== ''
          ? { proxyUrl: parsed.proxyUrl.trim() }
          : {}),
        ...(typeof parsed.token === 'string' && parsed.token.trim() !== ''
          ? { token: parsed.token.trim() }
          : {}),
      }
    } catch (error) {
      this.deps.logger.warn(`invalid release source config, using defaults: ${String(error)}`)
      return defaults
    }
  }

  private saveSource(): void {
    mkdirSync(stateDir(this.deps.root), { recursive: true, mode: 0o700 })
    atomicWriteFile(this.sourceFilePath(), `${JSON.stringify(this.source, null, 2)}\n`, {
      mode: 0o600,
    })
  }

  private loadCache(): CachedReleasesFile {
    let raw: string
    try {
      raw = readFileSync(this.cacheFilePath(), 'utf8')
    } catch {
      return { releases: [] }
    }
    try {
      const parsed = JSON.parse(raw) as Partial<CachedReleasesFile>
      return {
        ...(typeof parsed.etag === 'string' && parsed.etag !== '' ? { etag: parsed.etag } : {}),
        ...(typeof parsed.lastSyncedAt === 'string' ? { lastSyncedAt: parsed.lastSyncedAt } : {}),
        ...(typeof parsed.lastError === 'string' ? { lastError: parsed.lastError } : {}),
        releases: Array.isArray(parsed.releases) ? parsed.releases : [],
      }
    } catch {
      return { releases: [] }
    }
  }

  private saveCache(): void {
    mkdirSync(stateDir(this.deps.root), { recursive: true, mode: 0o700 })
    atomicWriteFile(this.cacheFilePath(), `${JSON.stringify(this.cache, null, 2)}\n`, {
      mode: 0o600,
    })
  }

  getSourceConfig(): ReleaseSourceConfig {
    return {
      enabled: this.source.enabled,
      repo: this.source.repo,
      apiBaseUrl: this.source.apiBaseUrl,
      pollIntervalMs: this.source.pollIntervalMs,
      includePrerelease: this.source.includePrerelease,
      ...(this.source.proxyUrl !== undefined ? { proxyUrl: this.source.proxyUrl } : {}),
      hasToken: this.source.token !== undefined && this.source.token !== '',
    }
  }

  updateSource(patch: ReleaseSourceUpdateRequest): ReleaseSourceConfig {
    let invalidateEtag = false
    const next: StoredReleaseSource = { ...this.source }
    if (patch.enabled !== undefined) next.enabled = patch.enabled
    if (patch.repo !== undefined && patch.repo !== next.repo) {
      next.repo = patch.repo
      invalidateEtag = true
    }
    if (patch.apiBaseUrl !== undefined) {
      const normalized = normalizeBaseUrl(patch.apiBaseUrl)
      if (normalized !== next.apiBaseUrl) {
        next.apiBaseUrl = normalized
        invalidateEtag = true
      }
    }
    if (patch.pollIntervalMs !== undefined) next.pollIntervalMs = patch.pollIntervalMs
    if (patch.includePrerelease !== undefined && patch.includePrerelease !== next.includePrerelease) {
      next.includePrerelease = patch.includePrerelease
      invalidateEtag = true
    }
    if (patch.proxyUrl !== undefined) {
      if (patch.proxyUrl === '') delete next.proxyUrl
      else next.proxyUrl = patch.proxyUrl.trim()
    }
    if (patch.token !== undefined) {
      const trimmed = patch.token.trim()
      if (trimmed === '') delete next.token
      else next.token = trimmed
      invalidateEtag = true
    }
    this.source = next
    this.saveSource()
    if (invalidateEtag) {
      delete this.cache.etag
      this.saveCache()
    }
    this.stopScheduler()
    if (this.autoStart && this.source.enabled && !this.closing) {
      this.startScheduler(false)
    }
    return this.getSourceConfig()
  }

  getState(): GitHubReleasesResponse {
    const releases: GitHubReleaseItem[] = this.cache.releases.map(rel => {
      const assets: GitHubReleaseAssetSummary[] = rel.assets.map(asset => {
        const downloaded =
          this.deps.releases.getArtifact(asset.kind, asset.version, asset.platform) !== undefined
        return {
          kind: asset.kind as ArtifactKind,
          platform: asset.platform,
          version: asset.version,
          sizeBytes: asset.sizeBytes,
          downloaded,
        }
      })
      return {
        tagName: rel.tagName,
        version: rel.version,
        name: rel.name,
        body: rel.body,
        htmlUrl: rel.htmlUrl,
        publishedAt: rel.publishedAt,
        prerelease: rel.prerelease,
        assets,
      }
    })
    return {
      source: this.getSourceConfig(),
      syncing: this.syncing,
      ...(this.cache.lastSyncedAt !== undefined ? { lastSyncedAt: this.cache.lastSyncedAt } : {}),
      ...(this.cache.lastError !== undefined ? { lastError: this.cache.lastError } : {}),
      releases,
      autoUpdate: this.deps.getAutoUpdateState(),
    }
  }

  sync(options: { force?: boolean; version?: string } = {}): Promise<GitHubSyncResponse> {
    if (this.inflight !== undefined) {
      if (options.version === undefined && options.force !== true) return this.inflight
      return this.inflight.finally(() => undefined).then(() => this.runSync(options))
    }
    const promise = this.runSync(options).finally(() => {
      if (this.inflight === promise) this.inflight = undefined
    })
    this.inflight = promise
    return promise
  }

  private async runSync(options: { force?: boolean; version?: string }): Promise<GitHubSyncResponse> {
    this.syncing = true
    const secrets = [this.source.token, redactProxyPassword(this.source.proxyUrl)]
    let importedCount = 0
    let notModified = false
    const assetErrors: string[] = []

    try {
      const url = `${this.source.apiBaseUrl}/repos/${this.source.repo}/releases?per_page=${RELEASE_LIST_LIMIT}`
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'starhive-hub',
        'X-GitHub-Api-Version': '2022-11-28',
      }
      if (this.source.token !== undefined && this.source.token !== '') {
        headers.Authorization = `Bearer ${this.source.token}`
      }
      const useEtag =
        options.force !== true &&
        options.version === undefined &&
        this.cache.etag !== undefined &&
        this.cache.lastError === undefined
      if (useEtag && this.cache.etag !== undefined) {
        headers['If-None-Match'] = this.cache.etag
      }

      const response = await this.fetcher({
        url,
        headers,
        timeoutMs: this.requestTimeoutMs,
        maxBytes: MAX_JSON_BYTES,
        ...(this.source.proxyUrl !== undefined ? { proxyUrl: this.source.proxyUrl } : {}),
      })

      if (response.status === 304) {
        notModified = true
      } else if (response.status >= 200 && response.status < 300) {
        let parsed: unknown
        try {
          parsed = JSON.parse(response.body.toString('utf8')) as unknown
        } catch (error) {
          throw new Error(`GitHub Releases 响应 JSON 解析失败: ${String(error)}`)
        }
        this.cache.releases = parseRawReleases(parsed, this.source.includePrerelease)
        if (response.headers.etag !== undefined && response.headers.etag !== '') {
          this.cache.etag = response.headers.etag
        }
      } else {
        const snippet = response.body.toString('utf8').trim().slice(0, 200)
        throw new Error(`GitHub Releases 请求失败 (HTTP ${response.status})${snippet ? `: ${snippet}` : ''}`)
      }

      const targetRelease = this.selectReleaseToImport(options.version)
      if (targetRelease !== undefined) {
        const result = await this.importReleaseArtifacts(targetRelease, options.version !== undefined)
        importedCount = result.importedCount
        assetErrors.push(...result.errors)
      }

      this.cache.lastSyncedAt = nowIso(this.deps.clock)
      if (assetErrors.length > 0) {
        this.cache.lastError = redactSecretText(assetErrors.join('；'), secrets)
      } else {
        delete this.cache.lastError
      }
      this.saveCache()
    } catch (error) {
      const msg = redactSecretText(
        error instanceof Error ? error.message : String(error),
        secrets,
      )
      this.cache.lastError = msg
      this.saveCache()
      this.deps.logger.warn(`GitHub release sync failed: ${msg}`)
    } finally {
      this.syncing = false
    }

    if (importedCount > 0) {
      this.deps.onArtifactsImported?.()
    }
    return {
      importedCount,
      notModified,
      state: this.getState(),
    }
  }

  private selectReleaseToImport(requestedVersion: string | undefined): CachedGitHubRelease | undefined {
    if (requestedVersion !== undefined) {
      const normalized = normalizeTagVersion(requestedVersion)
      return this.cache.releases.find(
        rel => rel.version === normalized || rel.tagName === requestedVersion,
      )
    }
    return this.cache.releases[0]
  }

  private requiredPlatforms(): { host: string; brokerPlatforms: Set<string> } {
    const host = hostArtifactPlatform()
    const brokerPlatforms = new Set<string>([host])
    for (const device of this.deps.store.listDevices()) {
      const platform = normalizePlatform(device.os, device.arch)
      if (platform !== undefined) brokerPlatforms.add(platform)
    }
    return { host, brokerPlatforms }
  }

  private async importReleaseArtifacts(
    release: CachedGitHubRelease,
    includeAllPlatforms: boolean,
  ): Promise<{ importedCount: number; errors: string[] }> {
    const { host, brokerPlatforms } = this.requiredPlatforms()
    const toDownload = release.assets.filter(asset => {
      // 已入库则跳过
      if (this.deps.releases.getArtifact(asset.kind, asset.version, asset.platform) !== undefined) {
        return false
      }
      if (includeAllPlatforms) {
        return asset.kind === 'gateway'
          ? asset.platform === host
          : asset.kind === 'broker'
            ? brokerPlatforms.has(asset.platform)
            : asset.kind === 'launcher'
              ? asset.platform === ANY_PLATFORM
              : brokerPlatforms.has(asset.platform)
      }
      if (asset.kind === 'gateway') return asset.platform === host
      if (asset.kind === 'broker') return brokerPlatforms.has(asset.platform)
      if (asset.kind === 'launcher') return asset.platform === ANY_PLATFORM
      if (asset.kind === 'runtime') {
        // runtime 较大且不随 broker 热更新：只在尚未有任何该平台 runtime 制品时补齐。
        return (
          brokerPlatforms.has(asset.platform) &&
          this.deps.releases.latestArtifact('runtime', asset.platform) === undefined
        )
      }
      return false
    })

    let importedCount = 0
    const errors: string[] = []
    for (const asset of toDownload) {
      try {
        const [manifestBytes, sigBytes, tgzBytes] = await Promise.all([
          this.downloadAsset(asset.manifestUrl, asset.manifestApiUrl, MAX_JSON_BYTES),
          this.downloadAsset(asset.sigUrl, asset.sigApiUrl, 64 * 1024),
          this.downloadAsset(asset.tgzUrl, asset.tgzApiUrl, MAX_ARTIFACT_DOWNLOAD_BYTES),
        ])
        await this.deps.releases.uploadArtifact({
          tgz: tgzBytes,
          manifestBytes,
          signature: sigBytes.toString('utf8').trim(),
        })
        importedCount += 1
        this.deps.logger.info(
          `imported GitHub release artifact ${asset.kind}@${asset.version} (${asset.platform})`,
        )
      } catch (error) {
        const detail = `${asset.kind}@${asset.version}(${asset.platform}): ${
          error instanceof Error ? error.message : String(error)
        }`
        errors.push(detail)
        this.deps.logger.warn(`failed to import GitHub release artifact ${detail}`)
      }
    }
    return { importedCount, errors }
  }

  private async downloadAsset(
    browserUrl: string,
    apiUrl: string,
    maxBytes: number,
  ): Promise<Buffer> {
    const hasToken = this.source.token !== undefined && this.source.token !== ''
    const url = hasToken ? apiUrl : browserUrl
    const headers: Record<string, string> = {
      'User-Agent': 'starhive-hub',
      Accept: 'application/octet-stream',
    }
    if (hasToken && this.source.token !== undefined) {
      headers.Authorization = `Bearer ${this.source.token}`
    }
    const response = await this.fetcher({
      url,
      headers,
      timeoutMs: Math.max(this.requestTimeoutMs, 60_000),
      maxBytes,
      ...(this.source.proxyUrl !== undefined ? { proxyUrl: this.source.proxyUrl } : {}),
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`HTTP ${response.status} downloading ${url}`)
    }
    return response.body
  }

  private startScheduler(withInitialRun: boolean): void {
    this.stopScheduler()
    if (this.closing || !this.source.enabled) return
    if (withInitialRun) {
      this.initialTimer = setTimeout(() => {
        this.initialTimer = undefined
        if (!this.closing && this.source.enabled) {
          void this.sync().catch(error => {
            this.deps.logger.warn(`scheduled GitHub release sync failed: ${String(error)}`)
          })
        }
      }, Math.max(0, this.initialDelayMs))
      this.initialTimer.unref()
    }
    this.pollTimer = setInterval(() => {
      if (!this.closing && this.source.enabled) {
        void this.sync().catch(error => {
          this.deps.logger.warn(`scheduled GitHub release sync failed: ${String(error)}`)
        })
      }
    }, this.source.pollIntervalMs)
    this.pollTimer.unref()
  }

  private stopScheduler(): void {
    if (this.initialTimer !== undefined) {
      clearTimeout(this.initialTimer)
      this.initialTimer = undefined
    }
    if (this.pollTimer !== undefined) {
      clearInterval(this.pollTimer)
      this.pollTimer = undefined
    }
  }

  close(): void {
    this.closing = true
    this.stopScheduler()
  }
}
