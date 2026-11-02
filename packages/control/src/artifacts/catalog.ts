/**
 * Release transport catalog and blob builder (oracle-plan §7.2, WP07).
 *
 * A release already has a canonical device manifest (`releaseDigest`). The
 * transport catalog adds **only** content-addressed transport metadata:
 * `releaseDigest → components[{name, blobSha256, size, chunkSize}]`. It never
 * changes the existing digest, so previously published releases stay valid.
 *
 * Component blobs are deterministic uncompressed ustar archives. Grouping is
 * derived from manifest paths on both control and device, so the catalog does
 * not need a second per-file index:
 *
 *   runtime/node/**        → node
 *   runtime/broker/**      → dsh-host (including the broker app payload)
 *   runtime/claude|codex/** → cli
 *   node_modules/**        → plugins
 *   runtime/launcher/**    → launcher
 *   runtime/supervisor/**  → supervisor
 *
 * Identical component bytes share one blob digest; no binary diff is attempted.
 *
 * @module @starhive/control/artifacts/catalog
 */
import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { join } from 'node:path'
import {
  RELEASE_CHUNK_MAX_BYTES,
  RELEASE_COMPONENT_NAMES,
  canonicalJson,
  isReleaseManifestSizeAllowed,
  releaseTransportCatalogSchema,
  type ReleaseComponentName,
  type ReleaseTransportCatalog,
} from '@starhive/contracts'
import type {
  Migration,
  RepositoryHandle,
  StoreService,
} from '../core/store/index.js'

export const ARTIFACTS_REPOSITORY = 'artifacts'
export const ARTIFACT_RELEASES_TABLE = 'artifact_releases'
export const DEFAULT_CHUNK_SIZE = RELEASE_CHUNK_MAX_BYTES

/** One file record as written by the device release manifest (read-only here). */
export interface ReleaseFileRecord {
  readonly path: string
  readonly sha256: string
  readonly size: number
  readonly mode: string
}

/** Device release manifest (`@starhive/node/bootstrap/manifest`, schema v1). */
export interface ReleaseManifest {
  readonly schemaVersion: 1
  readonly releaseDigest: string
  readonly target: {
    readonly os: 'linux'
    readonly arch: 'x64' | 'arm64'
    readonly libc: 'glibc'
    readonly minimumGlibc: string
  }
  readonly entry: { readonly node: string; readonly supervisor: string }
  /**
   * Previous release digests this release may roll back to. Optional: an old
   * manifest without the field declares no compatibility (same as `[]`).
   */
  readonly compatibleUpTo?: readonly string[]
  readonly files: readonly ReleaseFileRecord[]
}

/** A published release: canonical manifest plus its transport catalog. */
export interface PublishedRelease {
  readonly releaseDigest: string
  readonly manifest: ReleaseManifest
  readonly catalog: ReleaseTransportCatalog
  readonly components: readonly ReleaseComponentName[]
}

const SHA256_PATTERN = /^[0-9a-f]{64}$/
/**
 * Device release manifests are flat file lists; a real DSH release has ~72k
 * files. The historical 4096 cap rejected production releases, so the bound
 * is raised to the shared 131072 while staying a hard parse limit on an
 * authenticated channel. Large components can later move to tree digests.
 */
export const MAX_RELEASE_FILES = 131_072
// `@` is required for npm scoped package directories (node_modules/@starhive).
const COMPONENT_PATTERN = /^[A-Za-z0-9@._-]+$/
const MODE_PATTERN = /^0[0-7]{3}$/
const GLIBC_PATTERN = /^\d+\.\d+$/
/** Bounded rollback matrix; a real release declares at most a few predecessors. */
const MAX_COMPATIBLE_RELEASES = 1024

function fail(message: string): never {
  throw new Error(`artifact release manifest: ${message}`)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(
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
function compatibleUpToList(value: unknown): string[] {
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

/** Same portable-path rule as the device manifest parser. */
export function isSafeReleasePath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 512) return false
  if (value.startsWith('/') || value.includes('\\') || value.includes('\0')) return false
  const parts = value.split('/')
  if (parts.length > 16) return false
  return parts.every((part) => COMPONENT_PATTERN.test(part) && part !== '.' && part !== '..')
}

/** Digest over the canonical device manifest body (without `releaseDigest`). */
export function releaseManifestDigest(
  manifest: Omit<ReleaseManifest, 'releaseDigest'> | ReleaseManifest,
): string {
  const body = {
    schemaVersion: manifest.schemaVersion,
    target: manifest.target,
    entry: manifest.entry,
    // Only an explicitly declared matrix is covered, so manifests written
    // before this field existed keep their historical digest.
    ...(manifest.compatibleUpTo === undefined
      ? {}
      : { compatibleUpTo: [...manifest.compatibleUpTo] }),
    files: manifest.files.map((file) => ({
      mode: file.mode,
      path: file.path,
      sha256: file.sha256,
      size: file.size,
    })),
  }
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

/** Parse and digest-check the device release manifest from disk. */
export function parseReleaseManifest(value: unknown): ReleaseManifest {
  if (!isRecord(value)) fail('manifest must be an object')
  exactKeys(
    value,
    ['compatibleUpTo', 'entry', 'files', 'releaseDigest', 'schemaVersion', 'target'],
    'manifest',
    ['compatibleUpTo'],
  )
  if (value.schemaVersion !== 1) fail('unsupported schemaVersion')
  const target = value.target
  if (!isRecord(target)) fail('target must be an object')
  exactKeys(target, ['arch', 'libc', 'minimumGlibc', 'os'], 'target')
  if (target.os !== 'linux' || target.libc !== 'glibc') fail('target must be Linux/glibc')
  if (target.arch !== 'x64' && target.arch !== 'arm64') fail('target arch is invalid')
  if (typeof target.minimumGlibc !== 'string' || !GLIBC_PATTERN.test(target.minimumGlibc)) {
    fail('target minimumGlibc is invalid')
  }
  const entry = value.entry
  if (!isRecord(entry)) fail('entry must be an object')
  exactKeys(entry, ['node', 'supervisor'], 'entry')
  if (!isSafeReleasePath(entry.node) || !isSafeReleasePath(entry.supervisor)) {
    fail('entry path is unsafe')
  }
  if (!Array.isArray(value.files) || value.files.length === 0 || value.files.length > MAX_RELEASE_FILES) {
    fail('files must be a non-empty bounded array')
  }
  const files: ReleaseFileRecord[] = []
  const seen = new Set<string>()
  for (const raw of value.files) {
    if (!isRecord(raw)) fail('file record must be an object')
    exactKeys(raw, ['mode', 'path', 'sha256', 'size'], 'file record')
    if (!isSafeReleasePath(raw.path)) fail('file path is unsafe')
    if (seen.has(raw.path)) fail('duplicate file path')
    seen.add(raw.path)
    if (typeof raw.sha256 !== 'string' || !SHA256_PATTERN.test(raw.sha256)) {
      fail('file sha256 is invalid')
    }
    if (
      typeof raw.size !== 'number' ||
      !Number.isSafeInteger(raw.size) ||
      raw.size < 0 ||
      raw.size > 2 * 1024 * 1024 * 1024
    ) {
      fail('file size is invalid')
    }
    if (typeof raw.mode !== 'string' || !MODE_PATTERN.test(raw.mode)) fail('file mode is invalid')
    files.push({ path: raw.path, sha256: raw.sha256, size: raw.size, mode: raw.mode })
  }
  if (!files.some((file) => file.path === entry.node)) fail('manifest does not list node')
  if (!files.some((file) => file.path === entry.supervisor)) fail('manifest does not list supervisor')
  if (typeof value.releaseDigest !== 'string' || !SHA256_PATTERN.test(value.releaseDigest)) {
    fail('releaseDigest is invalid')
  }
  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    releaseDigest: value.releaseDigest,
    target: {
      os: 'linux',
      arch: target.arch,
      libc: 'glibc',
      minimumGlibc: target.minimumGlibc,
    },
    entry: { node: entry.node, supervisor: entry.supervisor },
    ...(value.compatibleUpTo === undefined
      ? {}
      : { compatibleUpTo: compatibleUpToList(value.compatibleUpTo) }),
    files,
  }
  if (releaseManifestDigest(manifest) !== manifest.releaseDigest) {
    fail('releaseDigest does not match the manifest contents')
  }
  return manifest
}

/** Read `manifest.json` from a release directory. */
export function readReleaseManifest(directory: string): ReleaseManifest {
  const path = join(directory, 'manifest.json')
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) fail('manifest.json must be a regular file')
  // Shared bound: 1 GiB (user ruling 2026-11-02); mTLS + digest/Content-Length
  // bound the actual transport bytes, the 131072-file bound bounds the shape.
  if (!isReleaseManifestSizeAllowed(stat.size)) {
    fail('manifest.json exceeds the shared byte bound')
  }
  return parseReleaseManifest(JSON.parse(readFileSync(path, 'utf8')))
}

/** Deterministic component grouping for one release-relative path. */
export function componentForPath(path: string): ReleaseComponentName {
  if (path.startsWith('runtime/node/')) return 'node'
  if (path.startsWith('runtime/claude/') || path.startsWith('runtime/codex/')) return 'cli'
  if (path.startsWith('node_modules/')) return 'plugins'
  if (path.startsWith('runtime/launcher/')) return 'launcher'
  if (path.startsWith('runtime/supervisor/')) return 'supervisor'
  return 'dsh-host'
}

/** Files belonging to a component, in manifest (sorted) order. */
export function componentFiles(
  manifest: ReleaseManifest,
  name: ReleaseComponentName,
): ReleaseFileRecord[] {
  return manifest.files.filter((file) => componentForPath(file.path) === name)
}

const BLOCK = 512

function octal(value: number, length: number): Buffer {
  return Buffer.from(`${value.toString(8).padStart(length - 1, '0')}\0`, 'ascii')
}

function tarHeader(record: ReleaseFileRecord): Buffer {
  const mode = Number.parseInt(record.mode, 8)
  if (!Number.isInteger(mode) || mode < 0 || mode > 0o777) fail('file mode is unsafe')
  const bytes = Buffer.from(record.path, 'utf8')
  let name = record.path
  let prefix = ''
  if (bytes.length > 100) {
    const candidates = record.path.split('/')
    for (let at = candidates.length - 1; at > 0; at -= 1) {
      const candidatePrefix = candidates.slice(0, at).join('/')
      const candidateName = candidates.slice(at).join('/')
      if (Buffer.byteLength(candidatePrefix) <= 155 && Buffer.byteLength(candidateName) <= 100) {
        prefix = candidatePrefix
        name = candidateName
        break
      }
    }
    if (prefix === '' || Buffer.byteLength(name) > 100) fail('tar path is too long')
  }
  const header = Buffer.alloc(BLOCK)
  header.write(name, 0, 100, 'utf8')
  octal(mode, 8).copy(header, 100)
  octal(0, 8).copy(header, 108) // uid
  octal(0, 8).copy(header, 116) // gid
  octal(record.size, 12).copy(header, 124)
  octal(0, 12).copy(header, 136) // mtime: deterministic
  header.fill(0x20, 148, 156) // checksum field while summing
  header.write('0', 156, 1, 'ascii')
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  header.write(prefix, 345, 155, 'utf8')
  let sum = 0
  for (const byte of header) sum += byte
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

/**
 * Build one deterministic component blob (ustar) from release files.
 * The source tree is read synchronously while each file digest is re-checked;
 * the result is written to `destination` atomically by the caller.
 */
export function writeComponentBlob(
  root: string,
  files: readonly ReleaseFileRecord[],
  destination: string,
): { readonly sha256: string; readonly size: number } {
  const hash = createHash('sha256')
  const out = openSync(destination, 'wx', 0o600)
  let size = 0
  const write = (buffer: Buffer): void => {
    writeSync(out, buffer)
    hash.update(buffer)
    size += buffer.length
  }
  try {
    for (const record of files) {
      const source = join(root, record.path)
      const stat = lstatSync(source)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== record.size) {
        fail(`release file is not the expected regular file: ${record.path}`)
      }
      write(tarHeader(record))
      const fd = openSync(source, 'r')
      try {
        const buffer = Buffer.alloc(1024 * 1024)
        let total = 0
        const fileHash = createHash('sha256')
        for (;;) {
          const read = readSync(fd, buffer, 0, buffer.length, null)
          if (read === 0) break
          const slice = buffer.subarray(0, read)
          fileHash.update(slice)
          write(slice)
          total += read
        }
        if (total !== record.size || fileHash.digest('hex') !== record.sha256) {
          fail(`release file digest changed: ${record.path}`)
        }
      } finally {
        closeSync(fd)
      }
      const padding = (BLOCK - (record.size % BLOCK)) % BLOCK
      if (padding > 0) write(Buffer.alloc(padding))
    }
    write(Buffer.alloc(BLOCK * 2))
    fsyncSync(out)
  } finally {
    closeSync(out)
  }
  return { sha256: hash.digest('hex'), size }
}

/** Build the catalog for one manifest; blobs are written by {@link publishRelease}. */
export function buildReleaseCatalog(
  manifest: ReleaseManifest,
  blobSize: (name: ReleaseComponentName) => number,
  blobDigest: (name: ReleaseComponentName) => string,
  chunkSize = DEFAULT_CHUNK_SIZE,
): ReleaseTransportCatalog {
  const components = RELEASE_COMPONENT_NAMES.flatMap((name) => {
    const files = componentFiles(manifest, name)
    if (files.length === 0) return []
    return [
      {
        name,
        blobSha256: blobDigest(name),
        size: String(blobSize(name)),
        chunkSize,
      },
    ]
  })
  return releaseTransportCatalogSchema.parse({
    schemaVersion: 1,
    releases: { [manifest.releaseDigest]: components },
  })
}

// ---------------------------------------------------------------------------
// Persistence
// ---------------------------------------------------------------------------

/** Artifact catalog tables (applied through the single-writer store). */
export const ARTIFACTS_MIGRATIONS: readonly Migration[] = [
  {
    id: 'artifacts/0001-release-catalog',
    up({ exec }) {
      exec(`
        CREATE TABLE ${ARTIFACT_RELEASES_TABLE} (
          release_digest TEXT PRIMARY KEY,
          manifest_json TEXT NOT NULL,
          catalog_json TEXT NOT NULL,
          created_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
]

export const ARTIFACTS_STATEMENTS = {
  insert_release: `
    INSERT INTO ${ARTIFACT_RELEASES_TABLE}
      (release_digest, manifest_json, catalog_json, created_at)
    VALUES (?, ?, ?, ?)
  `,
  get_release: `
    SELECT * FROM ${ARTIFACT_RELEASES_TABLE} WHERE release_digest = ?
  `,
  list_releases: `
    SELECT * FROM ${ARTIFACT_RELEASES_TABLE} ORDER BY release_digest ASC
  `,
} as const

export interface ArtifactsRepository {
  readonly repo: RepositoryHandle<typeof ARTIFACTS_STATEMENTS>
}

/** Register the artifacts repository (idempotent per store process). */
export function openArtifactsRepository(store: StoreService): ArtifactsRepository {
  if (store.hasRepository(ARTIFACTS_REPOSITORY)) {
    return {
      repo: store.repo(ARTIFACTS_REPOSITORY) as RepositoryHandle<typeof ARTIFACTS_STATEMENTS>,
    }
  }
  return {
    repo: store.registerRepository(ARTIFACTS_REPOSITORY, {
      migrations: ARTIFACTS_MIGRATIONS,
      statements: ARTIFACTS_STATEMENTS,
    }),
  }
}

/** Blob directory: `<home>/artifacts/blobs/<sha256>`. */
export function defaultBlobRoot(home: string): string {
  return join(home, 'artifacts', 'blobs')
}

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
}

/**
 * Publish one release: build deterministic component blobs into the blob store
 * and persist `manifest_json` + `catalog_json` in one transaction.
 */
export async function publishRelease(options: {
  readonly store: StoreService
  readonly repo: ArtifactsRepository['repo']
  readonly directory: string
  readonly blobRoot: string
  readonly now?: () => number
  readonly chunkSize?: number
}): Promise<PublishedRelease> {
  const manifest = readReleaseManifest(options.directory)
  ensureDir(options.blobRoot)
  const built = new Map<
    ReleaseComponentName,
    { readonly sha256: string; readonly size: number }
  >()
  for (const name of RELEASE_COMPONENT_NAMES) {
    const files = componentFiles(manifest, name)
    if (files.length === 0) continue
    const temporary = join(
      options.blobRoot,
      `.tmp-${manifest.releaseDigest.slice(0, 12)}-${name}-${process.pid}`,
    )
    rmSync(temporary, { force: true })
    const result = writeComponentBlob(options.directory, files, temporary)
    const final = join(options.blobRoot, result.sha256)
    if (existsSync(final)) {
      const stat = lstatSync(final)
      if (!stat.isFile() || stat.size !== result.size) {
        rmSync(temporary, { force: true })
        throw new Error(`artifact blob ${result.sha256} has an unexpected size`)
      }
      rmSync(temporary, { force: true })
    } else {
      renameSync(temporary, final)
    }
    built.set(name, result)
  }
  const catalog = buildReleaseCatalog(
    manifest,
    (name) => built.get(name)?.size ?? 0,
    (name) => built.get(name)?.sha256 ?? '',
    options.chunkSize ?? DEFAULT_CHUNK_SIZE,
  )
  const components = RELEASE_COMPONENT_NAMES.filter((name) => built.has(name))
  const manifestJson = JSON.stringify(manifest)
  const catalogJson = JSON.stringify(catalog)
  options.store.withTx(() => {
    const existing = options.repo.get('get_release', manifest.releaseDigest)
    if (existing !== undefined) {
      if (
        String(existing.manifest_json) !== manifestJson ||
        String(existing.catalog_json) !== catalogJson
      ) {
        throw new Error('artifact release conflicts with the published bytes')
      }
      return
    }
    options.repo.run(
      'insert_release',
      manifest.releaseDigest,
      manifestJson,
      catalogJson,
      new Date(options.now?.() ?? Date.now()).toISOString(),
    )
  })
  return { releaseDigest: manifest.releaseDigest, manifest, catalog, components }
}

/** Load every published release (catalog is small; blobs stay on disk). */
export function loadPublishedReleases(repo: ArtifactsRepository['repo']): PublishedRelease[] {
  return repo.all('list_releases').map((row) => {
    const manifest = parseReleaseManifest(JSON.parse(String(row.manifest_json)))
    const catalog = releaseTransportCatalogSchema.parse(JSON.parse(String(row.catalog_json)))
    const components = catalog.releases[manifest.releaseDigest]?.map((component) => component.name) ?? []
    return { releaseDigest: manifest.releaseDigest, manifest, catalog, components }
  })
}
