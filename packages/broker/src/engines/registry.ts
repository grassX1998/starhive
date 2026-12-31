import {
  AGENT_PLUGINS,
  ENGINE_LOCK,
  ENGINE_PLATFORMS,
  engineLockEntrySchema,
  getAgentPlugin,
  isAllowedEngineTarballUrl,
  type EngineLockEntry,
  type EngineName,
  type EngineNpmDistTag,
  type EnginePlatform,
  type EngineVersionCheckItem,
  type EngineVersionsCheckResponse,
  type EngineVersionTarget,
  type EngineVersionTargetMap,
} from '@starhive/protocol'

import { fetchBrokerReleaseHttp } from '../releases/httpClient.js'
import { compareEngineVersions } from './autoUpdater.js'

const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org'
const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
const DEFAULT_GITHUB_WEB_BASE = 'https://github.com'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const SHA512_HEX_RE = /^[0-9a-f]{128}$/i
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i

interface NpmRegistryDoc {
  'dist-tags'?: Record<string, string>
  versions?: Record<
    string,
    {
      dist?: {
        tarball?: string
        integrity?: string
        unpackedSize?: number
      }
    }
  >
}

interface OfficialManifestDoc {
  version?: string
  url?: string
  sha512?: string
}

interface GithubLatestReleaseDoc {
  tag_name?: string
}

export interface EngineRegistryOptions {
  fetchImpl?: typeof fetch
  registryBaseUrl?: string
  githubApiBaseUrl?: string
  githubWebBaseUrl?: string
  timeoutMs?: number
  clock?: () => number
  /** 可选出口代理读取器（默认复用 Release 发布源配置的 proxyUrl，否则回退进程/系统代理）。 */
  getProxyUrl?: () => string | undefined
}

export interface EngineRegistryService {
  checkLatestVersions(
    currentTargets?: EngineVersionTargetMap,
    distTags?: Partial<Record<EngineName, EngineNpmDistTag>>,
  ): Promise<EngineVersionsCheckResponse>
  resolveEngineVersionTarget(engine: EngineName, version: string): Promise<EngineVersionTarget>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeVersionString(raw: string): string {
  return raw.trim().replace(/^v(?=\d)/i, '')
}

/** 将 128 位十六进制 sha512 摘要转换为标准 SRI `sha512-<base64>`。 */
export function hexSha512ToSri(hex: string): string {
  const trimmed = hex.trim()
  if (!SHA512_HEX_RE.test(trimmed)) {
    throw new Error('manifest sha512 must be a 128-char hex digest')
  }
  return `sha512-${Buffer.from(trimmed, 'hex').toString('base64')}`
}

/** 将 64 位十六进制 sha256 摘要转换为标准 SRI `sha256-<base64>`。 */
export function hexSha256ToSri(hex: string): string {
  const trimmed = hex.trim()
  if (!SHA256_HEX_RE.test(trimmed)) {
    throw new Error('checksum sha256 must be a 64-char hex digest')
  }
  return `sha256-${Buffer.from(trimmed, 'hex').toString('base64')}`
}

/** 解析标准 `SHA256SUMS` 文本（`<hex>  <filename>` / `<hex> *./<filename>`）为 `assetName -> sha256-<base64>` 映射。 */
export function parseSha256Sums(content: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '' || line.startsWith('#')) continue
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line)
    if (match === null) continue
    const hex = match[1]!
    const rawName = match[2]!.trim().replace(/^\.\//, '')
    if (rawName === '') continue
    map.set(rawName, hexSha256ToSri(hex))
  }
  return map
}

function pickNewestVersion(versions: readonly string[]): string | undefined {
  let best: string | undefined
  for (const ver of versions) {
    if (best === undefined) {
      best = ver
      continue
    }
    const cmp = compareEngineVersions(ver, best)
    if (cmp !== null && cmp > 0) best = ver
  }
  return best
}

function builtinFallbackEntries(
  engine: EngineName,
  trimmed: string,
): EngineVersionTarget | undefined {
  const builtinTable: Partial<Record<EnginePlatform, EngineLockEntry>> | undefined =
    ENGINE_LOCK[engine]
  if (builtinTable === undefined || trimmed !== builtinTable['linux-x64']?.version) {
    return undefined
  }
  const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
  for (const platform of ENGINE_PLATFORMS) {
    const entry = builtinTable[platform]
    if (entry !== undefined) entries[platform] = entry
  }
  return { version: trimmed, entries }
}

/**
 * 统一多引擎官方上游版本源客户端：
 * - `npmPackages`：分平台原生二进制 npm tarball + sha512 SRI；
 * - `manifest`：官方多平台 JSON manifest + sha512 SRI（容忍单平台短暂延迟，仅对匹配平台生成条目）；
 * - `githubBinaryRelease`：channelUrl 优先 + GitHub Releases API 降级 + `SHA256SUMS`（`omo`）；
 * - `npmPackage`：隔离前缀 npm 包 + 可选 `distTag`（`dsh`）。
 */
export function createEngineRegistry(options: EngineRegistryOptions = {}): EngineRegistryService {
  const baseUrl = (options.registryBaseUrl ?? DEFAULT_REGISTRY_BASE).replace(/\/+$/, '')
  const githubApiBase = (options.githubApiBaseUrl ?? DEFAULT_GITHUB_API_BASE).replace(/\/+$/, '')
  const githubWebBase = (options.githubWebBaseUrl ?? DEFAULT_GITHUB_WEB_BASE).replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const clock = options.clock ?? Date.now

  async function fetchTextDoc(
    url: string,
    sourceName: string,
    accept = 'text/plain, */*',
  ): Promise<string> {
    if (options.fetchImpl !== undefined) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await options.fetchImpl(url, {
          headers: { accept },
          signal: controller.signal,
        })
        if (!response.ok) {
          throw new Error(`${sourceName} HTTP ${response.status}`)
        }
        return await response.text()
      } finally {
        clearTimeout(timer)
      }
    }

    const proxyUrl = options.getProxyUrl?.()
    const response = await fetchBrokerReleaseHttp({
      url,
      headers: { accept },
      timeoutMs,
      maxBytes: 32 * 1024 * 1024,
      ...(proxyUrl !== undefined && proxyUrl.trim() !== '' ? { proxyUrl: proxyUrl.trim() } : {}),
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${sourceName} HTTP ${response.status}`)
    }
    return response.body.toString('utf8')
  }

  async function fetchJsonDoc(url: string, sourceName: string): Promise<Record<string, unknown>> {
    const raw = await fetchTextDoc(url, sourceName, 'application/json')
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) {
      throw new Error(`${sourceName} returned invalid JSON object`)
    }
    return parsed
  }

  async function fetchRegistryDoc(encodedPkg: string): Promise<NpmRegistryDoc> {
    return (await fetchJsonDoc(`${baseUrl}/${encodedPkg}`, 'npm registry')) as NpmRegistryDoc
  }

  async function fetchManifestDoc(manifestUrl: string): Promise<OfficialManifestDoc> {
    return (await fetchJsonDoc(manifestUrl, 'official manifest')) as OfficialManifestDoc
  }

  async function checkLatestVersions(
    currentTargets?: EngineVersionTargetMap,
    distTags?: Partial<Record<EngineName, EngineNpmDistTag>>,
  ): Promise<EngineVersionsCheckResponse> {
    const engines: EngineVersionCheckItem[] = await Promise.all(
      AGENT_PLUGINS.map(async plugin => {
        const engine = plugin.id
        const lockedVersion = ENGINE_LOCK[engine]?.['linux-x64'].version ?? 'system'
        const configuredVersion = currentTargets?.[engine]?.version ?? lockedVersion
        try {
          if (plugin.lifecycle.npmPackages !== undefined) {
            const pkg = plugin.lifecycle.npmPackages['linux-x64'].pkg
            const doc = await fetchRegistryDoc(pkg)
            const latest = doc['dist-tags']?.latest
            if (typeof latest !== 'string' || latest.trim().length === 0) {
              return {
                engine,
                lockedVersion,
                configuredVersion,
                error: 'npm registry dist-tags.latest missing',
              }
            }
            return {
              engine,
              lockedVersion,
              configuredVersion,
              latestVersion: normalizeVersionString(latest),
            }
          }

          if (plugin.lifecycle.npmPackage !== undefined) {
            const spec = plugin.lifecycle.npmPackage
            const tag = distTags?.[engine] ?? spec.defaultDistTag
            const doc = await fetchRegistryDoc(spec.encodedPackageName)
            const latest = doc['dist-tags']?.[tag]
            if (typeof latest !== 'string' || latest.trim().length === 0) {
              return {
                engine,
                lockedVersion,
                configuredVersion,
                error: `npm registry dist-tags.${tag} missing`,
              }
            }
            return {
              engine,
              lockedVersion,
              configuredVersion,
              latestVersion: normalizeVersionString(latest),
            }
          }

          if (plugin.lifecycle.githubBinaryRelease !== undefined) {
            const spec = plugin.lifecycle.githubBinaryRelease
            if (spec.channelUrl !== undefined) {
              try {
                const raw = await fetchTextDoc(spec.channelUrl, 'release channel')
                const firstLine = raw.split(/\r?\n/).find(line => line.trim() !== '')
                if (firstLine !== undefined) {
                  const normalized = normalizeVersionString(firstLine)
                  if (/^\d/.test(normalized)) {
                    return {
                      engine,
                      lockedVersion,
                      configuredVersion,
                      latestVersion: normalized,
                    }
                  }
                }
              } catch {
                // 轻量版本通道不可用时自动降级到 GitHub Releases API
              }
            }
            const doc = (await fetchJsonDoc(
              `${githubApiBase}/repos/${spec.repo}/releases/latest`,
              'github releases',
            )) as GithubLatestReleaseDoc
            if (typeof doc.tag_name !== 'string' || doc.tag_name.trim().length === 0) {
              return {
                engine,
                lockedVersion,
                configuredVersion,
                error: 'github releases tag_name missing',
              }
            }
            return {
              engine,
              lockedVersion,
              configuredVersion,
              latestVersion: normalizeVersionString(doc.tag_name),
            }
          }

          if (plugin.lifecycle.manifest !== undefined) {
            const manifestBase = plugin.lifecycle.manifest.baseUrl.replace(/\/+$/, '')
            const candidatePlatforms = ENGINE_PLATFORMS.flatMap(platform => {
              const spec = plugin.lifecycle.manifest?.platforms[platform]
              return spec !== undefined ? [{ platform, spec }] : []
            })
            let lastError: string | undefined
            for (const { spec } of candidatePlatforms) {
              try {
                const doc = await fetchManifestDoc(`${manifestBase}${spec.path}`)
                if (typeof doc.version === 'string' && doc.version.trim().length > 0) {
                  return {
                    engine,
                    lockedVersion,
                    configuredVersion,
                    latestVersion: normalizeVersionString(doc.version),
                  }
                }
                lastError = 'official manifest version missing'
              } catch (error) {
                lastError = error instanceof Error ? error.message : String(error)
              }
            }
            return {
              engine,
              lockedVersion,
              configuredVersion,
              error: lastError ?? 'official manifest version missing',
            }
          }

          return {
            engine,
            lockedVersion,
            configuredVersion,
            error: `engine ${engine} has no configured release source`,
          }
        } catch (error) {
          return {
            engine,
            lockedVersion,
            configuredVersion,
            error: error instanceof Error ? error.message : String(error),
          }
        }
      }),
    )

    return {
      checkedAt: new Date(clock()).toISOString(),
      engines,
    }
  }

  async function resolveNpmEngineVersionTarget(
    engine: EngineName,
    trimmed: string,
  ): Promise<EngineVersionTarget> {
    const plugin = getAgentPlugin(engine)
    const npmPackages = plugin.lifecycle.npmPackages
    if (npmPackages === undefined) {
      throw new Error(`${engine} does not have npm package configuration`)
    }
    const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
    const docCache = new Map<string, NpmRegistryDoc>()

    for (const platform of ENGINE_PLATFORMS) {
      const spec = npmPackages[platform]
      if (spec === undefined) continue
      let doc = docCache.get(spec.pkg)
      if (doc === undefined) {
        doc = await fetchRegistryDoc(spec.pkg)
        docCache.set(spec.pkg, doc)
      }
      const versionKey = `${trimmed}${spec.versionSuffix}`
      const versionMeta = doc.versions?.[versionKey]
      const dist = versionMeta?.dist
      if (dist === undefined) {
        throw new Error(`${engine} version ${trimmed} not found for ${platform}`)
      }
      const candidate: EngineLockEntry = {
        version: trimmed,
        tarballUrl: dist.tarball ?? '',
        integrity: dist.integrity ?? '',
        bin: spec.bin,
        unpackedSize:
          typeof dist.unpackedSize === 'number' && dist.unpackedSize > 0
            ? Math.round(dist.unpackedSize)
            : 100 * 1024 * 1024,
      }
      const parsed = engineLockEntrySchema.safeParse(candidate)
      if (!parsed.success || !isAllowedEngineTarballUrl(engine, parsed.data.tarballUrl)) {
        throw new Error(
          `${engine} version ${trimmed} has invalid npm dist metadata for ${platform}`,
        )
      }
      entries[platform] = parsed.data
    }

    return { version: trimmed, entries }
  }

  async function resolveNpmPackageInstallTarget(
    engine: EngineName,
    trimmed: string,
  ): Promise<EngineVersionTarget> {
    const plugin = getAgentPlugin(engine)
    const spec = plugin.lifecycle.npmPackage
    if (spec === undefined) {
      throw new Error(`${engine} does not have an npmPackage install source`)
    }
    const doc = await fetchRegistryDoc(spec.encodedPackageName)
    const dist = doc.versions?.[trimmed]?.dist
    if (dist === undefined) {
      throw new Error(`${plugin.label} version ${trimmed} not found in npm registry`)
    }
    const unpackedSize =
      typeof dist.unpackedSize === 'number' && dist.unpackedSize > 0
        ? Math.round(dist.unpackedSize)
        : spec.estimatedUnpackedSize
    const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
    for (const platform of ENGINE_PLATFORMS) {
      const bin =
        platform === 'win32-x64'
          ? `node_modules/.bin/${spec.bin}.cmd`
          : `node_modules/.bin/${spec.bin}`
      const candidate: EngineLockEntry = {
        version: trimmed,
        tarballUrl: dist.tarball ?? '',
        integrity: dist.integrity ?? '',
        bin,
        unpackedSize,
        installKind: 'npm-package',
        npmPackage: spec.packageName,
      }
      const parsed = engineLockEntrySchema.safeParse(candidate)
      if (!parsed.success || !isAllowedEngineTarballUrl(engine, parsed.data.tarballUrl)) {
        throw new Error(
          `${plugin.label} version ${trimmed} has invalid npm dist metadata for ${platform}`,
        )
      }
      entries[platform] = parsed.data
    }
    return { version: trimmed, entries }
  }

  async function resolveGithubBinaryReleaseTarget(
    engine: EngineName,
    trimmed: string,
  ): Promise<EngineVersionTarget> {
    const plugin = getAgentPlugin(engine)
    const spec = plugin.lifecycle.githubBinaryRelease
    if (spec === undefined) {
      throw new Error(`${engine} does not have a GitHub binary release source`)
    }
    const tag = `${spec.tagPrefix ?? 'v'}${trimmed}`
    const checksumAsset = spec.checksumAsset ?? 'SHA256SUMS'
    const checksumUrl = `${githubWebBase}/${spec.repo}/releases/download/${tag}/${checksumAsset}`
    let checksums: Map<string, string>
    try {
      const text = await fetchTextDoc(checksumUrl, `${plugin.label} ${checksumAsset}`)
      checksums = parseSha256Sums(text)
    } catch (error) {
      const fallback = builtinFallbackEntries(engine, trimmed)
      if (fallback !== undefined) return fallback
      throw error
    }

    const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
    for (const platform of ENGINE_PLATFORMS) {
      const platformSpec = spec.platforms[platform]
      if (platformSpec === undefined) continue
      const integrity = checksums.get(platformSpec.assetName)
      if (integrity === undefined) continue
      const candidate: EngineLockEntry = {
        version: trimmed,
        tarballUrl: `${githubWebBase}/${spec.repo}/releases/download/${tag}/${platformSpec.assetName}`,
        integrity,
        bin: platformSpec.bin,
        unpackedSize: platformSpec.estimatedUnpackedSize,
      }
      const parsed = engineLockEntrySchema.safeParse(candidate)
      if (!parsed.success || !isAllowedEngineTarballUrl(engine, parsed.data.tarballUrl)) {
        throw new Error(
          `${plugin.label} version ${trimmed} has invalid GitHub release metadata for ${platform}`,
        )
      }
      entries[platform] = parsed.data
    }

    if (Object.keys(entries).length === 0) {
      const fallback = builtinFallbackEntries(engine, trimmed)
      if (fallback !== undefined) return fallback
      throw new Error(
        `${plugin.label} version ${trimmed} has no matching platform assets in ${checksumAsset}`,
      )
    }
    return { version: trimmed, entries }
  }

  async function resolveManifestEngineVersionTarget(
    engine: EngineName,
    trimmed: string,
  ): Promise<EngineVersionTarget> {
    const plugin = getAgentPlugin(engine)
    const manifest = plugin.lifecycle.manifest
    if (manifest === undefined) {
      throw new Error(`${engine} does not have an official manifest source`)
    }
    const manifestBase = manifest.baseUrl.replace(/\/+$/, '')
    const manifestPlatforms = ENGINE_PLATFORMS.flatMap(platform => {
      const spec = manifest.platforms[platform]
      return spec !== undefined ? [{ platform, spec }] : []
    })
    const settled = await Promise.allSettled(
      manifestPlatforms.map(async ({ platform, spec }) => {
        const doc = await fetchManifestDoc(`${manifestBase}${spec.path}`)
        return { platform, spec, doc }
      }),
    )

    const fetched = settled.flatMap(result =>
      result.status === 'fulfilled' ? [result.value] : [],
    )
    const resolvedVersions = fetched
      .map(item =>
        typeof item.doc.version === 'string' ? normalizeVersionString(item.doc.version) : '',
      )
      .filter(v => v.length > 0)
    const latestManifestVersion = pickNewestVersion(resolvedVersions)
    if (latestManifestVersion === undefined) {
      const fallback = builtinFallbackEntries(engine, trimmed)
      if (fallback !== undefined) return fallback
      throw new Error(`${plugin.label} official manifest did not return a valid version`)
    }

    const matchingDocs = fetched.filter(
      item =>
        typeof item.doc.version === 'string' && normalizeVersionString(item.doc.version) === trimmed,
    )
    if (matchingDocs.length === 0) {
      const fallback = builtinFallbackEntries(engine, trimmed)
      if (fallback !== undefined) return fallback
      throw new Error(
        `${plugin.label} 官方源仅提供当前最新稳定版 ${latestManifestVersion}，无法解析指定版本 ${trimmed}`,
      )
    }

    const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
    for (const { platform, spec, doc } of matchingDocs) {
      const integrity =
        typeof doc.sha512 === 'string'
          ? doc.sha512.startsWith('sha512-')
            ? doc.sha512
            : hexSha512ToSri(doc.sha512)
          : ''
      const candidate: EngineLockEntry = {
        version: trimmed,
        tarballUrl: typeof doc.url === 'string' ? doc.url.trim() : '',
        integrity,
        bin: spec.bin,
        unpackedSize: spec.estimatedUnpackedSize,
      }
      const parsed = engineLockEntrySchema.safeParse(candidate)
      if (!parsed.success || !isAllowedEngineTarballUrl(engine, parsed.data.tarballUrl)) {
        throw new Error(
          `${plugin.label} version ${trimmed} has invalid manifest metadata for ${platform}`,
        )
      }
      entries[platform] = parsed.data
    }

    return { version: trimmed, entries }
  }

  async function resolveEngineVersionTarget(
    engine: EngineName,
    version: string,
  ): Promise<EngineVersionTarget> {
    const trimmed = normalizeVersionString(version)
    const plugin = getAgentPlugin(engine)
    if (plugin.lifecycle.npmPackages !== undefined) {
      return resolveNpmEngineVersionTarget(engine, trimmed)
    }
    if (plugin.lifecycle.npmPackage !== undefined) {
      return resolveNpmPackageInstallTarget(engine, trimmed)
    }
    if (plugin.lifecycle.githubBinaryRelease !== undefined) {
      return resolveGithubBinaryReleaseTarget(engine, trimmed)
    }
    if (plugin.lifecycle.manifest !== undefined) {
      return resolveManifestEngineVersionTarget(engine, trimmed)
    }
    throw new Error(`${engine} has no configured release source`)
  }

  return {
    checkLatestVersions,
    resolveEngineVersionTarget,
  }
}
