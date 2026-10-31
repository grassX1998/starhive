/**
 * Locked broker toolchain manifest and tree digests (oracle-plan §2.4/§9.1).
 *
 * Moved verbatim from `transport/toolchain.ts` in WP07: transport no longer
 * owns artifact packing. The release identity is the SHA-256 of the canonical
 * manifest body, so existing release digests are unchanged.
 *
 * @module @starhive/control/artifacts/manifest
 */
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { basename, join, relative } from 'node:path'

/** Versions this work package locks (oracle-plan §2.4). */
export const LOCKED_TOOLCHAIN = {
  node: '22.22.0',
  tmuxMin: '3.2',
  claude: '2.1.308',
  codex: '0.162.1',
} as const

export const TOOLCHAIN_MANIFEST_SCHEMA_VERSION = 1

export type ToolchainItemId =
  | 'node'
  | 'tmux'
  | 'claude'
  | 'codex'
  | 'broker-host'
  | 'broker-plugins'
  | 'supervisor'
  | 'launcher'

export type ToolchainItemKind = 'runtime' | 'cli' | 'broker' | 'launcher' | 'system'

export type ToolchainErrorCode =
  | 'TOOLCHAIN_UNAVAILABLE'
  | 'TOOLCHAIN_VERSION_MISMATCH'
  | 'TOOLCHAIN_SOURCE_MISSING'
  | 'TOOLCHAIN_DIGEST_MISMATCH'

export class ToolchainError extends Error {
  readonly code: ToolchainErrorCode

  constructor(code: ToolchainErrorCode, message: string) {
    super(message)
    this.name = 'ToolchainError'
    this.code = code
  }
}

/** One packed file record; modes are part of the digest. */
export interface ToolchainFileRecord {
  readonly path: string
  readonly sha256: string
  readonly size: number
  readonly mode: string
}

/** One manifest item. `system` items have no files and are probed remotely. */
export interface ToolchainItemRecord {
  readonly id: ToolchainItemId
  readonly kind: ToolchainItemKind
  readonly version: string
  /** Human-readable provenance; never a credential or full environment. */
  readonly source: string
  /** Release-relative directory (or file stem directory) covered by the digest. */
  readonly installPath?: string
  readonly sha256?: string
  readonly fileCount?: number
  readonly size?: number
  readonly files?: readonly ToolchainFileRecord[]
  readonly required: boolean
}

/** Locked release manifest; the digest is the release identity. */
export interface ToolchainManifest {
  readonly schemaVersion: number
  readonly id: string
  readonly target: {
    readonly os: 'linux'
    readonly arch: string
    readonly libc: 'glibc' | 'musl'
    readonly tmuxMinVersion: string
  }
  readonly items: readonly ToolchainItemRecord[]
  /** Previous release digests the storage schema may roll back across. */
  readonly compatibleUpTo: readonly string[]
  readonly releaseDigest: string
  readonly createdAt?: string
}

/** Copy descriptor for one planned item. */
export interface ToolchainCopySpec {
  readonly from: string
  readonly kind: 'file' | 'dir'
  /** Destination inside the release (relative). */
  readonly to: string
  /** Executable bit for copied files/wrappers. */
  readonly executable?: boolean
}

/** A resolved artifact that is ready to pack. */
export interface ToolchainPlanItem {
  readonly id: ToolchainItemId
  readonly kind: ToolchainItemKind
  readonly version: string
  readonly source: string
  readonly required: boolean
  readonly copy?: ToolchainCopySpec
  /** Packed directory covered by the item digest. */
  readonly installPath?: string
  /** System command that must be probed remotely (tmux). */
  readonly systemCommand?: string
}

export interface ToolchainPlan {
  readonly id: string
  readonly target: {
    readonly os: 'linux'
    readonly arch: string
    readonly libc: 'glibc' | 'musl'
    readonly tmuxMinVersion: string
  }
  readonly items: ToolchainPlanItem[]
  readonly compatibleUpTo: readonly string[]
}

export interface ResolveToolchainOptions {
  readonly repoRoot: string
  /** Portable Node binary; defaults to the running `process.execPath`. */
  readonly nodePath?: string
  /** Locked Claude Code binary; defaults to `~/.local/share/claude/versions/<lock>`. */
  readonly claudePath?: string
  /** Codex package root; defaults to the npm prefix behind `~/.local/bin/codex`. */
  readonly codexDir?: string
  /** DSH install directory (contains `package.json`, `lib/`, `node_modules/`). */
  readonly dshDir: string
  readonly claudeVersion?: string
  readonly codexVersion?: string
  readonly compatibleUpTo?: readonly string[]
  /** Extra provenance for an artifact that could not be derived from the repo. */
  readonly nodeSource?: string
}

/** Launch templates packed into `/runtime/launcher`. */
export interface LauncherTemplates {
  readonly launcherSource: string
  readonly runScript: string
  readonly serviceUnit?: string
  readonly profileDir: string
  /** Test/fixture override: do not copy the real launcher, only `runScript`. */
  readonly fixture?: boolean
}

export interface PackToolchainOptions {
  readonly plan: ToolchainPlan
  readonly directory: string
  readonly launch: LauncherTemplates
  readonly now?: () => number
  /** Items to omit (tests pack a minimal release). */
  readonly omit?: readonly ToolchainItemId[]
}

/** Deterministic JSON: object keys sorted, no undefined values. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(',')}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/** Release identity: canonical manifest without its own digest/timestamp. */
export function manifestDigest(
  manifest: Omit<ToolchainManifest, 'releaseDigest' | 'createdAt'> & {
    readonly releaseDigest?: string
    readonly createdAt?: string
  },
): string {
  const { releaseDigest: _digest, createdAt: _created, ...rest } = manifest
  return sha256(stableJson(rest))
}

/** SHA-256 of one file. */
export function hashFile(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * Digest of a packed tree. Mirrors the fixed remote `sh` verifier exactly:
 * each file contributes `./<relative>\0<sha256>\0<octal-mode>\n`, sorted by
 * relative path. Symlinks are rejected (the packer dereferences them).
 */
export function hashTree(root: string): {
  sha256: string
  fileCount: number
  size: number
  files: ToolchainFileRecord[]
} {
  const files: ToolchainFileRecord[] = []
  let total = 0
  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      const path = join(dir, entry.name)
      const stats = lstatSync(path)
      if (stats.isSymbolicLink()) {
        throw new ToolchainError(
          'TOOLCHAIN_SOURCE_MISSING',
          `release staging contains a symlink: ${relative(root, path)}`,
        )
      }
      if (stats.isDirectory()) {
        walk(path)
      } else if (stats.isFile()) {
        const rel = relative(root, path).split('\\').join('/')
        const digest = hashFile(path)
        files.push({
          path: `./${rel}`,
          sha256: digest,
          size: stats.size,
          mode: (stats.mode & 0o777).toString(8).padStart(3, '0'),
        })
        total += stats.size
      }
    }
  }
  if (!existsSync(root)) {
    throw new ToolchainError('TOOLCHAIN_SOURCE_MISSING', `packed item is missing: ${root}`)
  }
  if (statSync(root).isFile()) {
    const stats = statSync(root)
    const digest = hashFile(root)
    files.push({
      path: `./${basename(root)}`,
      sha256: digest,
      size: stats.size,
      mode: (stats.mode & 0o777).toString(8).padStart(3, '0'),
    })
    total = stats.size
  } else {
    walk(root)
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const canonical = files
    .map((file) => `${file.path}\u0000${file.sha256}\u0000${file.mode}\n`)
    .join('')
  return {
    sha256: sha256(canonical),
    fileCount: files.length,
    size: total,
    files,
  }
}

/** Read and minimally validate a packed release manifest. */
export function readToolchainManifest(directory: string): ToolchainManifest {
  const path = join(directory, 'manifest.json')
  if (!existsSync(path)) {
    throw new ToolchainError('TOOLCHAIN_SOURCE_MISSING', 'release manifest.json is missing')
  }
  const value = JSON.parse(readFileSync(path, 'utf8')) as ToolchainManifest
  if (value.schemaVersion !== TOOLCHAIN_MANIFEST_SCHEMA_VERSION) {
    throw new ToolchainError(
      'TOOLCHAIN_VERSION_MISMATCH',
      `unsupported toolchain manifest schema ${String(value.schemaVersion)}`,
    )
  }
  const { releaseDigest: _digest, createdAt: _created, ...body } = value
  const expected = manifestDigest(body)
  if (expected !== value.releaseDigest) {
    throw new ToolchainError(
      'TOOLCHAIN_DIGEST_MISMATCH',
      'release manifest digest does not match its contents',
    )
  }
  return value
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
