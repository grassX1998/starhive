import {
  AGENT_PLUGINS,
  ENGINE_LOCK,
  ENGINE_PLATFORMS,
  engineLockEntrySchema,
  getAgentPlugin,
  isAllowedEngineTarballUrl,
  type EngineLockEntry,
  type EngineName,
  type EnginePlatform,
  type EngineVersionCheckItem,
  type EngineVersionsCheckResponse,
  type EngineVersionTarget,
  type EngineVersionTargetMap,
} from '@starhive/protocol'

import { fetchBrokerReleaseHttp } from '../releases/httpClient.js'

const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000
const SHA512_HEX_RE = /^[0-9a-f]{128}$/i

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

export interface EngineRegistryOptions {
  fetchImpl?: typeof fetch
  registryBaseUrl?: string
  timeoutMs?: number
  clock?: () => number
  /** 可选出口代理读取器（默认复用 Release 发布源配置的 proxyUrl，否则回退进程/系统代理）。 */
  getProxyUrl?: () => string | undefined
}

export interface EngineRegistryService {
  checkLatestVersions(currentTargets?: EngineVersionTargetMap): Promise<EngineVersionsCheckResponse>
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

/**
 * 统一四引擎官方上游版本源客户端（npm registry + Antigravity manifest）：
 * - 查询最新稳定版本号；
 * - 解析指定版本在全平台（linux-x64 / darwin-arm64 / darwin-x64）的 tarball URL 与 sha512 SRI 锁表。
 */
export function createEngineRegistry(options: EngineRegistryOptions = {}): EngineRegistryService {
  const baseUrl = (options.registryBaseUrl ?? DEFAULT_REGISTRY_BASE).replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const clock = options.clock ?? Date.now

  async function fetchJsonDoc(url: string, sourceName: string): Promise<Record<string, unknown>> {
    if (options.fetchImpl !== undefined) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      try {
        const response = await options.fetchImpl(url, {
          headers: { accept: 'application/json' },
          signal: controller.signal,
        })
        if (!response.ok) {
          throw new Error(`${sourceName} HTTP ${response.status}`)
        }
        const parsed: unknown = await response.json()
        if (!isRecord(parsed)) {
          throw new Error(`${sourceName} returned invalid JSON object`)
        }
        return parsed
      } finally {
        clearTimeout(timer)
      }
    }

    const proxyUrl = options.getProxyUrl?.()
    const response = await fetchBrokerReleaseHttp({
      url,
      headers: { accept: 'application/json' },
      timeoutMs,
      maxBytes: 32 * 1024 * 1024,
      ...(proxyUrl !== undefined && proxyUrl.trim() !== '' ? { proxyUrl: proxyUrl.trim() } : {}),
    })
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`${sourceName} HTTP ${response.status}`)
    }
    const parsed: unknown = JSON.parse(response.body.toString('utf8'))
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

          if (plugin.lifecycle.manifest !== undefined) {
            const manifestBase = plugin.lifecycle.manifest.baseUrl.replace(/\/+$/, '')
            const linuxPath = plugin.lifecycle.manifest.platforms['linux-x64'].path
            const doc = await fetchManifestDoc(`${manifestBase}${linuxPath}`)
            if (typeof doc.version !== 'string' || doc.version.trim().length === 0) {
              return {
                engine,
                lockedVersion,
                configuredVersion,
                error: 'official manifest version missing',
              }
            }
            return {
              engine,
              lockedVersion,
              configuredVersion,
              latestVersion: normalizeVersionString(doc.version),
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
    const docs = await Promise.all(
      manifestPlatforms.map(async ({ platform, spec }) => {
        const doc = await fetchManifestDoc(`${manifestBase}${spec.path}`)
        return { platform, spec, doc }
      }),
    )

    const resolvedVersions = docs
      .map(item =>
        typeof item.doc.version === 'string' ? normalizeVersionString(item.doc.version) : '',
      )
      .filter(v => v.length > 0)
    const latestManifestVersion = resolvedVersions[0]
    if (latestManifestVersion === undefined) {
      throw new Error(`${plugin.label} official manifest did not return a valid version`)
    }

    if (trimmed !== latestManifestVersion) {
      const builtinTable: Partial<Record<EnginePlatform, EngineLockEntry>> | undefined =
        ENGINE_LOCK[engine]
      if (builtinTable !== undefined && trimmed === builtinTable['linux-x64']?.version) {
        const builtinEntries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
        for (const platform of ENGINE_PLATFORMS) {
          const entry = builtinTable[platform]
          if (entry !== undefined) builtinEntries[platform] = entry
        }
        return {
          version: trimmed,
          entries: builtinEntries,
        }
      }
      throw new Error(
        `${plugin.label} 官方源仅提供当前最新稳定版 ${latestManifestVersion}，无法解析指定版本 ${trimmed}`,
      )
    }

    const entries: Partial<Record<EnginePlatform, EngineLockEntry>> = {}
    for (const { platform, spec, doc } of docs) {
      const docVersion =
        typeof doc.version === 'string' ? normalizeVersionString(doc.version) : ''
      if (docVersion !== trimmed) {
        throw new Error(
          `${plugin.label} manifest version mismatch for ${platform}: expected ${trimmed}, got ${docVersion || 'empty'}`,
        )
      }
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
