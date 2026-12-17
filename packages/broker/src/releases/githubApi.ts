import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'

import {
  DEFAULT_GITHUB_API_BASE_URL,
  DEFAULT_GITHUB_RELEASE_REPO,
  DEFAULT_RELEASE_POLL_INTERVAL_MS,
  normalizePlatform,
  type ArtifactKind,
  type BrokerDirectUpdateBody,
  type UpdateAvailable,
} from '@starhive/protocol'

import { fetchBrokerReleaseHttp, type ResolvedProxyRoute } from './httpClient.js'

export const DEFAULT_GITHUB_RELEASES_TIMEOUT_MS = 25_000
export const DEFAULT_GITHUB_RELEASES_MAX_RETRIES = 2

const ASSET_PATTERN =
  /^starhive-(gateway|broker|runtime|launcher)-(.+)-(linux-x64|darwin-arm64|darwin-x64|win32-x64|any)\.(tgz|manifest\.json|manifest\.sig)$/

export interface StoredReleaseSource {
  enabled: boolean
  repo: string
  apiBaseUrl: string
  pollIntervalMs: number
  includePrerelease: boolean
  proxyUrl?: string
  fallbackProxyUrls?: string[]
  token?: string
}

export interface CachedAssetTriplet {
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

export interface CachedGitHubRelease {
  tagName: string
  version: string
  name: string
  body: string
  htmlUrl: string
  publishedAt: string
  prerelease: boolean
  assets: CachedAssetTriplet[]
}

export interface CachedReleasesFile {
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

export function defaultReleaseSource(): StoredReleaseSource {
  return {
    enabled: true,
    repo: DEFAULT_GITHUB_RELEASE_REPO,
    apiBaseUrl: DEFAULT_GITHUB_API_BASE_URL,
    pollIntervalMs: DEFAULT_RELEASE_POLL_INTERVAL_MS,
    includePrerelease: false,
  }
}

export function loadStoredReleaseSource(sourcePath: string): StoredReleaseSource {
  if (!existsSync(sourcePath)) return defaultReleaseSource()
  try {
    const parsed = JSON.parse(readFileSync(sourcePath, 'utf8')) as Partial<StoredReleaseSource>
    return { ...defaultReleaseSource(), ...parsed }
  } catch {
    return defaultReleaseSource()
  }
}

export function loadCachedReleasesFile(cachePath: string): CachedReleasesFile {
  if (!existsSync(cachePath)) return { releases: [] }
  try {
    const parsed = JSON.parse(readFileSync(cachePath, 'utf8')) as Partial<CachedReleasesFile>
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

function parseSemverCore(ver: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(ver.trim())
  if (m === null) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

export function isNewerVersion(candidate: string, current: string): boolean {
  if (candidate === current) return false
  const a = parseSemverCore(candidate)
  const b = parseSemverCore(current)
  if (a === null || b === null) return candidate > current
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! !== b[i]!) return a[i]! > b[i]!
  }
  return false
}

export function parseReleaseAssets(rawAssets: unknown): CachedAssetTriplet[] {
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
    const apiUrl =
      typeof item.url === 'string' && item.url.trim() !== '' ? item.url.trim() : browserUrl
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
      slot.sizeBytes =
        typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0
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

export function parseGitHubReleasesList(
  rawList: unknown,
  includePrerelease: boolean,
  syncedAt: string,
): CachedGitHubRelease[] {
  const items = Array.isArray(rawList) ? rawList : []
  const parsed: CachedGitHubRelease[] = []
  for (const raw of items) {
    const item = raw as RawGitHubRelease
    if (item?.draft === true) continue
    if (item?.prerelease === true && !includePrerelease) continue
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
  return parsed
}

export function sourceCacheFingerprint(src: StoredReleaseSource): string {
  const tokenDigest =
    src.token !== undefined && src.token.trim() !== ''
      ? createHash('sha256').update(src.token.trim()).digest('hex')
      : ''
  return JSON.stringify([src.repo, src.apiBaseUrl, src.includePrerelease, tokenDigest])
}

export function collectReleaseAssetKeys(releases: readonly CachedGitHubRelease[]): Set<string> {
  const keys = new Set<string>()
  for (const rel of releases) {
    for (const asset of rel.assets) {
      keys.add(`${asset.kind}:${asset.platform}:${asset.version}`)
    }
  }
  return keys
}

export function hasIncompleteAssetApiUrls(releases: readonly CachedGitHubRelease[]): boolean {
  return releases.some(rel =>
    rel.assets.some(
      asset =>
        asset.tgzApiUrl === undefined ||
        asset.manifestApiUrl === undefined ||
        asset.sigApiUrl === undefined,
    ),
  )
}

export interface GitHubRateLimitInfo {
  limit?: number
  remaining?: number
  /** Unix epoch 秒数（来自 X-RateLimit-Reset） */
  resetEpochSec?: number
}

export interface GitHubHttpErrorDetail {
  rateLimit?: GitHubRateLimitInfo
  apiMessage?: string
}

function parseNonNegInt(raw: string | null | undefined): number | undefined {
  if (raw === undefined || raw === null) return undefined
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const n = Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined
}

function extractRateLimitFromLookup(
  getHeader: (name: string) => string | null | undefined,
): GitHubRateLimitInfo | undefined {
  const limit = parseNonNegInt(getHeader('x-ratelimit-limit'))
  const remaining = parseNonNegInt(getHeader('x-ratelimit-remaining'))
  const resetEpochSec = parseNonNegInt(getHeader('x-ratelimit-reset'))
  if (limit === undefined && remaining === undefined && resetEpochSec === undefined) {
    return undefined
  }
  return {
    ...(limit !== undefined ? { limit } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetEpochSec !== undefined ? { resetEpochSec } : {}),
  }
}

function extractGitHubApiMessage(rawText: string): string | undefined {
  const trimmed = rawText.trim()
  if (trimmed === '') return undefined
  try {
    const parsed = JSON.parse(trimmed) as { message?: unknown }
    if (typeof parsed?.message === 'string') {
      const msg = parsed.message.trim()
      if (msg !== '') return msg.length > 200 ? `${msg.slice(0, 200)}…` : msg
    }
  } catch {
    // 非 JSON 响应体忽略
  }
  return undefined
}

export async function fetchGitHubReleasesRaw(input: {
  source: StoredReleaseSource
  etag?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
  maxRetries?: number
}): Promise<{
  status: number
  etag?: string
  rawList?: unknown
  route?: ResolvedProxyRoute
  errorDetail?: GitHubHttpErrorDetail
}> {
  const { source, etag: ifNoneMatch, fetchImpl } = input
  const timeoutMs = input.timeoutMs ?? DEFAULT_GITHUB_RELEASES_TIMEOUT_MS
  const maxRetries = input.maxRetries ?? DEFAULT_GITHUB_RELEASES_MAX_RETRIES
  const base = source.apiBaseUrl.replace(/\/+$/, '')
  const url = `${base}/repos/${source.repo}/releases?per_page=15`
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'user-agent': 'starhive-broker-direct',
  }
  if (source.token !== undefined && source.token.trim() !== '') {
    headers.authorization = `Bearer ${source.token.trim()}`
  }
  if (ifNoneMatch !== undefined) {
    headers['if-none-match'] = ifNoneMatch
  }
  if (fetchImpl !== undefined) {
    const res = await fetchImpl(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
    const nextEtag = res.headers.get('etag') ?? undefined
    const isOk = res.status >= 200 && res.status < 300
    const rawList = isOk ? ((await res.json()) as unknown) : undefined
    let errorDetail: GitHubHttpErrorDetail | undefined
    if (!isOk && res.status !== 304) {
      const rateLimit = extractRateLimitFromLookup(name => res.headers.get(name))
      const rawBody = await res.text().catch(() => '')
      const apiMessage = extractGitHubApiMessage(rawBody)
      if (rateLimit !== undefined || apiMessage !== undefined) {
        errorDetail = {
          ...(rateLimit !== undefined ? { rateLimit } : {}),
          ...(apiMessage !== undefined ? { apiMessage } : {}),
        }
      }
    }
    return {
      status: res.status,
      ...(nextEtag !== undefined ? { etag: nextEtag } : {}),
      ...(rawList !== undefined ? { rawList } : {}),
      ...(errorDetail !== undefined ? { errorDetail } : {}),
    }
  }
  const res = await fetchBrokerReleaseHttp({
    url,
    headers,
    timeoutMs,
    maxBytes: 16 * 1024 * 1024,
    maxRetries,
    ...(source.proxyUrl !== undefined && source.proxyUrl !== '' ? { proxyUrl: source.proxyUrl } : {}),
    ...(source.fallbackProxyUrls !== undefined && source.fallbackProxyUrls.length > 0
      ? { fallbackProxyUrls: source.fallbackProxyUrls }
      : {}),
  })
  const isOk = res.status >= 200 && res.status < 300
  const rawList = isOk ? (JSON.parse(res.body.toString('utf8')) as unknown) : undefined
  let errorDetail: GitHubHttpErrorDetail | undefined
  if (!isOk && res.status !== 304) {
    const rateLimit = extractRateLimitFromLookup(name => res.headers[name])
    const apiMessage = extractGitHubApiMessage(res.body.toString('utf8'))
    if (rateLimit !== undefined || apiMessage !== undefined) {
      errorDetail = {
        ...(rateLimit !== undefined ? { rateLimit } : {}),
        ...(apiMessage !== undefined ? { apiMessage } : {}),
      }
    }
  }
  return {
    status: res.status,
    ...(res.headers.etag !== undefined ? { etag: res.headers.etag } : {}),
    ...(rawList !== undefined ? { rawList } : {}),
    ...(errorDetail !== undefined ? { errorDetail } : {}),
    route: res.route,
  }
}

export function findLatestBrokerUpdate(
  releases: readonly CachedGitHubRelease[],
  os: string,
  arch: string,
  currentVersion: string,
): UpdateAvailable | undefined {
  const platform = normalizePlatform(os, arch)
  if (platform === undefined) return undefined
  let best: string | undefined
  for (const rel of releases) {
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

export function findBrokerDirectUpdateAsset(
  releases: readonly CachedGitHubRelease[],
  source: StoredReleaseSource,
  version: string,
  os: string,
  arch: string,
): Omit<BrokerDirectUpdateBody, 'updateId'> | undefined {
  const platform = normalizePlatform(os, arch)
  if (platform === undefined) return undefined
  const useApiUrl = source.token !== undefined && source.token.trim() !== ''
  for (const rel of releases) {
    const asset = rel.assets.find(
      a =>
        a.kind === 'broker' &&
        a.platform === platform &&
        (a.version === version || rel.version === version),
    )
    if (asset !== undefined) {
      return {
        version: asset.version,
        tgzUrl: useApiUrl ? (asset.tgzApiUrl ?? asset.tgzUrl) : asset.tgzUrl,
        manifestUrl: useApiUrl ? (asset.manifestApiUrl ?? asset.manifestUrl) : asset.manifestUrl,
        sigUrl: useApiUrl ? (asset.sigApiUrl ?? asset.sigUrl) : asset.sigUrl,
        ...(source.proxyUrl !== undefined && source.proxyUrl !== ''
          ? { proxyUrl: source.proxyUrl }
          : {}),
      }
    }
  }
  return undefined
}
