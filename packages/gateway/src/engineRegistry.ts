import {
  ENGINE_LOCK,
  engineLockEntrySchema,
  MANAGED_ENGINES,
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

const PLATFORM_TARBALL_BIN: Record<
  ManagedEngine,
  Record<EnginePlatform, { pkg: string; versionSuffix: string; bin: string }>
> = {
  claude: {
    'linux-x64': {
      pkg: '@anthropic-ai%2Fclaude-code-linux-x64',
      versionSuffix: '',
      bin: 'package/claude',
    },
    'darwin-arm64': {
      pkg: '@anthropic-ai%2Fclaude-code-darwin-arm64',
      versionSuffix: '',
      bin: 'package/claude',
    },
    'darwin-x64': {
      pkg: '@anthropic-ai%2Fclaude-code-darwin-x64',
      versionSuffix: '',
      bin: 'package/claude',
    },
  },
  opencode: {
    'linux-x64': {
      pkg: '@opencode%2Fcli-linux-x64',
      versionSuffix: '',
      bin: 'package/bin/opencode',
    },
    'darwin-arm64': {
      pkg: '@opencode%2Fcli-darwin-arm64',
      versionSuffix: '',
      bin: 'package/bin/opencode',
    },
    'darwin-x64': {
      pkg: '@opencode%2Fcli-darwin-x64',
      versionSuffix: '',
      bin: 'package/bin/opencode',
    },
  },
  codex: {
    'linux-x64': {
      pkg: '@openai%2Fcodex',
      versionSuffix: '-linux-x64',
      bin: 'package/vendor/x86_64-unknown-linux-musl/bin/codex',
    },
    'darwin-arm64': {
      pkg: '@openai%2Fcodex',
      versionSuffix: '-darwin-arm64',
      bin: 'package/vendor/aarch64-apple-darwin/bin/codex',
    },
    'darwin-x64': {
      pkg: '@openai%2Fcodex',
      versionSuffix: '-darwin-x64',
      bin: 'package/vendor/x86_64-apple-darwin/bin/codex',
    },
  },
}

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
      MANAGED_ENGINES.map(async engine => {
        const lockedVersion = ENGINE_LOCK[engine]['linux-x64'].version
        const configuredVersion = currentTargets?.[engine]?.version ?? lockedVersion
        try {
          const pkg = PLATFORM_TARBALL_BIN[engine]['linux-x64'].pkg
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

    for (const platform of ENGINE_PLATFORMS) {
      const spec = PLATFORM_TARBALL_BIN[engine][platform]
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
