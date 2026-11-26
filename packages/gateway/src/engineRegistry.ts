import {
  ENGINE_LOCK,
  MANAGED_AGENT_PLUGINS,
  engineLockEntrySchema,
  getManagedAgentPlugin,
  type EngineLockEntry,
  type EnginePlatform,
  type EngineVersionCheckItem,
  type EngineVersionsCheckResponse,
  type EngineVersionTarget,
  type EngineVersionTargetMap,
  type ManagedEngine,
} from '@starhive/protocol'

const ENGINE_PLATFORMS: readonly EnginePlatform[] = ['linux-x64', 'darwin-arm64', 'darwin-x64']

const DEFAULT_REGISTRY_BASE = 'https://registry.npmjs.org'
const DEFAULT_FETCH_TIMEOUT_MS = 15_000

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

export interface EngineRegistryOptions {
  fetchImpl?: typeof fetch
  registryBaseUrl?: string
  timeoutMs?: number
  clock?: () => number
}

export interface EngineRegistryService {
  checkLatestVersions(currentTargets?: EngineVersionTargetMap): Promise<EngineVersionsCheckResponse>
  resolveEngineVersionTarget(engine: ManagedEngine, version: string): Promise<EngineVersionTarget>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function createEngineRegistry(options: EngineRegistryOptions = {}): EngineRegistryService {
  const fetchFn = options.fetchImpl ?? fetch
  const baseUrl = (options.registryBaseUrl ?? DEFAULT_REGISTRY_BASE).replace(/\/+$/, '')
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
  const clock = options.clock ?? Date.now

  async function fetchRegistryDoc(encodedPkg: string): Promise<NpmRegistryDoc> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchFn(`${baseUrl}/${encodedPkg}`, {
        headers: { accept: 'application/json' },
        signal: controller.signal,
      })
      if (!response.ok) {
        throw new Error(`npm registry HTTP ${response.status}`)
      }
      const parsed: unknown = await response.json()
      if (!isRecord(parsed)) {
        throw new Error('npm registry returned invalid JSON object')
      }
      return parsed as NpmRegistryDoc
    } finally {
      clearTimeout(timer)
    }
  }

  async function checkLatestVersions(
    currentTargets?: EngineVersionTargetMap,
  ): Promise<EngineVersionsCheckResponse> {
    const engines: EngineVersionCheckItem[] = await Promise.all(
      MANAGED_AGENT_PLUGINS.map(async plugin => {
        const engine = plugin.id
        const lockedVersion = ENGINE_LOCK[engine]['linux-x64'].version
        const configuredVersion = currentTargets?.[engine]?.version ?? lockedVersion
        try {
          const pkg = plugin.lifecycle.npmPackages?.['linux-x64']?.pkg
          if (pkg === undefined) {
            return {
              engine,
              lockedVersion,
              configuredVersion,
              error: 'engine does not use npm package registry',
            }
          }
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
            latestVersion: latest.trim(),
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

  async function resolveEngineVersionTarget(
    engine: ManagedEngine,
    version: string,
  ): Promise<EngineVersionTarget> {
    const trimmed = version.trim()
    const entries = {} as Record<EnginePlatform, EngineLockEntry>
    const docCache = new Map<string, NpmRegistryDoc>()
    const npmPackages = getManagedAgentPlugin(engine).lifecycle.npmPackages
    if (npmPackages === undefined) {
      throw new Error(`${engine} does not use npm package registry`)
    }

    for (const platform of ENGINE_PLATFORMS) {
      const spec = npmPackages[platform]
      let doc = docCache.get(spec.pkg)
      if (doc === undefined) {
        doc = await fetchRegistryDoc(spec.pkg)
        docCache.set(spec.pkg, doc)
      }
      const versionKey = `${trimmed}${spec.versionSuffix}`
      const versionMeta = doc.versions?.[versionKey]
      const dist = versionMeta?.dist
      if (dist === undefined) {
        throw new Error(`${engine} ${trimmed} is missing npm dist for ${platform} (${versionKey})`)
      }
      const candidate = {
        version: trimmed,
        tarballUrl: dist.tarball,
        integrity: dist.integrity,
        bin: spec.bin,
        unpackedSize: dist.unpackedSize,
      }
      const parsed = engineLockEntrySchema.safeParse(candidate)
      if (!parsed.success) {
        throw new Error(
          `invalid npm lock metadata for ${engine} ${trimmed} (${platform}): ${parsed.error.message}`,
        )
      }
      entries[platform] = parsed.data
    }

    return {
      version: trimmed,
      entries,
    }
  }

  return {
    checkLatestVersions,
    resolveEngineVersionTarget,
  }
}
