/**
 * Bootstrap artifact and initial-release manifests (WP05).
 *
 * Both manifests are canonical JSON: object keys are sorted, file records use
 * the fixed key order `mode,path,sha256,size`, and paths are restricted to a
 * portable `[A-Za-z0-9._-]` component set. The packer writes the same shape the
 * Bash installer parses with regular expressions, so no jq/sed is needed on a
 * device.
 *
 * `releaseDigest` is the SHA-256 of the canonical manifest **without** the
 * `releaseDigest` field itself; the control grant binds that value.
 *
 * @module @starhive/node/bootstrap/manifest
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'

export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 1
export const RELEASE_MANIFEST_SCHEMA_VERSION = 1
// Single source: `@starhive/contracts` (1 GiB, user ruling 2026-11-02).
// The parsed shape stays bounded by MAX_RELEASE_FILES below.
export {
  MAX_RELEASE_MANIFEST_BYTES as MAX_MANIFEST_BYTES,
  isReleaseManifestSizeAllowed as isManifestSizeAllowed,
} from '@starhive/contracts'
export const MAX_RELEASE_FILES = 131_072
export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024

export type BootstrapArch = 'x64' | 'arm64'

export interface FileRecord {
  readonly path: string
  readonly sha256: string
  readonly size: number
  readonly mode: string
}

export interface ArtifactManifest {
  readonly schemaVersion: 1
  readonly arch: BootstrapArch
  readonly minimumGlibc: string
  /** Release-relative path of the portable Node binary. */
  readonly node: string
  /** Release-relative path of the bootstrap client entry. */
  readonly entry: string
  readonly files: readonly FileRecord[]
}

export interface ReleaseManifest {
  readonly schemaVersion: 1
  readonly releaseDigest: string
  readonly target: {
    readonly os: 'linux'
    readonly arch: BootstrapArch
    readonly libc: 'glibc'
    readonly minimumGlibc: string
  }
  readonly entry: {
    readonly node: string
    readonly supervisor: string
  }
  /**
   * Previous release digests this release may roll back to. Optional: a
   * manifest without the field means "no compatibility declared", which the
   * rollback gate treats exactly like an empty list.
   */
  readonly compatibleUpTo?: readonly string[]
  readonly files: readonly FileRecord[]
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/
/** Bounded rollback matrix; a real release declares at most a few predecessors. */
const MAX_COMPATIBLE_RELEASES = 1024
// `@` is required for npm scoped package directories (node_modules/@starhive).
const COMPONENT_PATTERN = /^[A-Za-z0-9@._-]+$/
const MODE_PATTERN = /^0[0-7]{3}$/
const GLIBC_PATTERN = /^\d+\.\d+$/

/** Portable relative path; no absolute, empty, `.`/`..` or backslash parts. */
export function isSafeRelativePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false
  const parts = value.split('/')
  if (parts.length > 16) return false
  return parts.every((part) => COMPONENT_PATTERN.test(part) && part !== '.' && part !== '..')
}

function fail(message: string): never {
  throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', message)
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function assertKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
  optional: readonly string[] = [],
): void {
  const allowed = new Set(keys)
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${label} has unexpected or missing fields`)
  }
  for (const key of keys) {
    if (!optional.includes(key) && !(key in value)) {
      fail(`${label} has unexpected or missing fields`)
    }
  }
}

/** Optional rollback matrix: bounded, unique, lowercase SHA-256 digests. */
function parseCompatibleUpTo(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_COMPATIBLE_RELEASES) {
    fail('compatibleUpTo must be a bounded array')
  }
  const seen = new Set<string>()
  const digests: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !SHA256_PATTERN.test(entry)) {
      fail('compatibleUpTo digest is invalid')
    }
    if (seen.has(entry)) fail('duplicate compatibleUpTo digest')
    seen.add(entry)
    digests.push(entry)
  }
  return digests
}

function string(value: unknown, label: string, pattern?: RegExp, max = 512): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) fail(`${label} is invalid`)
  if (pattern !== undefined && !pattern.test(value)) fail(`${label} is invalid`)
  return value
}

function nonNegativeInteger(value: unknown, label: string, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > max) {
    fail(`${label} is invalid`)
  }
  return value
}

function parseFileRecords(value: unknown): FileRecord[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_RELEASE_FILES) {
    fail('files must be a non-empty array')
  }
  const seen = new Set<string>()
  const files: FileRecord[] = []
  for (const entry of value) {
    const item = record(entry, 'file record')
    assertKeys(item, ['mode', 'path', 'sha256', 'size'], 'file record')
    const path = string(item.path, 'file path')
    if (!isSafeRelativePath(path)) fail('file path is unsafe')
    if (seen.has(path)) fail('duplicate file path')
    seen.add(path)
    files.push({
      path,
      sha256: string(item.sha256, 'file sha256', SHA256_PATTERN, 64),
      size: nonNegativeInteger(item.size, 'file size', MAX_FILE_BYTES),
      mode: string(item.mode, 'file mode', MODE_PATTERN, 4),
    })
  }
  return files
}

/** Parse the manifest embedded in the bootstrap artifact. */
export function parseArtifactManifest(value: unknown): ArtifactManifest {
  const item = record(value, 'artifact manifest')
  assertKeys(item, ['arch', 'entry', 'files', 'minimumGlibc', 'node', 'schemaVersion'], 'artifact manifest')
  if (item.schemaVersion !== ARTIFACT_MANIFEST_SCHEMA_VERSION) fail('unsupported artifact schemaVersion')
  const arch = string(item.arch, 'arch', /^(x64|arm64)$/, 5) as BootstrapArch
  const minimumGlibc = string(item.minimumGlibc, 'minimumGlibc', GLIBC_PATTERN, 16)
  const node = string(item.node, 'node path')
  const entry = string(item.entry, 'entry path')
  if (!isSafeRelativePath(node) || !isSafeRelativePath(entry)) fail('manifest path is unsafe')
  const files = parseFileRecords(item.files)
  if (!files.some((file) => file.path === node)) fail('manifest does not list the node runtime')
  if (!files.some((file) => file.path === entry)) fail('manifest does not list the bootstrap entry')
  return { schemaVersion: 1, arch, minimumGlibc, node, entry, files }
}

/** Parse the initial-release manifest supplied by the (future WP07) fetcher. */
export function parseReleaseManifest(value: unknown): ReleaseManifest {
  const item = record(value, 'release manifest')
  assertKeys(
    item,
    ['compatibleUpTo', 'entry', 'files', 'releaseDigest', 'schemaVersion', 'target'],
    'release manifest',
    ['compatibleUpTo'],
  )
  if (item.schemaVersion !== RELEASE_MANIFEST_SCHEMA_VERSION) fail('unsupported release schemaVersion')
  const target = record(item.target, 'target')
  assertKeys(target, ['arch', 'libc', 'minimumGlibc', 'os'], 'target')
  if (target.os !== 'linux' || target.libc !== 'glibc') fail('release target is not Linux/glibc')
  const arch = string(target.arch, 'target arch', /^(x64|arm64)$/, 5) as BootstrapArch
  const minimumGlibc = string(target.minimumGlibc, 'minimumGlibc', GLIBC_PATTERN, 16)
  const entry = record(item.entry, 'entry')
  assertKeys(entry, ['node', 'supervisor'], 'entry')
  const node = string(entry.node, 'node path')
  const supervisor = string(entry.supervisor, 'supervisor path')
  if (!isSafeRelativePath(node) || !isSafeRelativePath(supervisor)) fail('manifest path is unsafe')
  const files = parseFileRecords(item.files)
  for (const required of [node, supervisor]) {
    if (!files.some((file) => file.path === required)) fail('manifest does not list a runtime entry')
  }
  const releaseDigest = string(item.releaseDigest, 'releaseDigest', SHA256_PATTERN, 64)
  const compatibleUpTo =
    item.compatibleUpTo === undefined ? undefined : parseCompatibleUpTo(item.compatibleUpTo)
  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    releaseDigest,
    target: { os: 'linux', arch, libc: 'glibc', minimumGlibc },
    entry: { node, supervisor },
    ...(compatibleUpTo === undefined ? {} : { compatibleUpTo }),
    files,
  }
  if (computeReleaseDigest(manifest) !== releaseDigest) {
    throw new BootstrapClientError(
      'ARTIFACT_DIGEST_MISMATCH',
      'release manifest digest does not match its contents',
    )
  }
  return manifest
}

/**
 * Canonical on-disk serialization of a verified release manifest.
 *
 * The published `releases/<digest>/manifest.json` must be byte-identical to
 * this form so a later verification (bootstrap rerun, OTA rollback) reads the
 * same canonical object the digest covers.
 */
export function serializeReleaseManifest(manifest: ReleaseManifest): string {
  return canonicalJson(manifest)
}

/** Digest over the canonical manifest without `releaseDigest`. */
export function computeReleaseDigest(manifest: Omit<ReleaseManifest, 'releaseDigest'> | ReleaseManifest): string {
  const body = {
    schemaVersion: manifest.schemaVersion,
    target: manifest.target,
    entry: manifest.entry,
    // Only an explicitly declared matrix is covered. Manifests written before
    // this field existed therefore keep their historical digest.
    ...(manifest.compatibleUpTo === undefined
      ? {}
      : { compatibleUpTo: [...manifest.compatibleUpTo] }),
    // File order is part of the canonical shape; the packer sorts by path.
    files: manifest.files.map((file) => ({
      mode: file.mode,
      path: file.path,
      sha256: file.sha256,
      size: file.size,
    })),
  }
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}
