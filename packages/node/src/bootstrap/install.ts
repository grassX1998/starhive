/**
 * Atomic device-side installation (gateway-plan §2.2 steps 9-10, §5).
 *
 * Order: verify the release manifest/tree, stage and atomically publish the
 * immutable release, install the PKI generation and `pki/current`, write
 * config/identity, install the stable `supervisor/boot.sh` + launch-state and
 * the user unit, and only then start services. Nothing from the release tree is
 * executed during verification.
 *
 * @module @starhive/node/bootstrap/install
 */
import { createHash, randomBytes } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import type { BootstrapClaimResult, BootstrapPublicDescriptor } from '@starhive/contracts'
import { BootstrapClientError } from './errors.js'
import {
  computeReleaseDigest,
  isManifestSizeAllowed,
  parseReleaseManifest,
  serializeReleaseManifest,
  type FileRecord,
  type ReleaseManifest,
} from './manifest.js'
import type { BootstrapIdentity, BootstrapLogger } from './state.js'
import {
  atomicSymlink,
  atomicWriteFile,
  atomicWriteJson,
  ensurePrivateDir,
  fsyncDirectory,
} from './state.js'

const RELEASES_DIR = 'releases'
const SUPERVISOR_DIR = 'supervisor'
const SUPERVISOR_RELEASES_DIR = join(SUPERVISOR_DIR, 'releases')
const IMMUTABLE_SNAPSHOTS_DIR = join(SUPERVISOR_DIR, 'immutable-snapshots')
const IMMUTABLE_SNAPSHOT_RECORD = 'snapshot.json'
const PKI_DIR = 'pki'
const GENERATIONS_DIR = join(PKI_DIR, 'generations')
const ZERO_DIGEST = '0'.repeat(64)
const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_ASSET_BYTES = 1024 * 1024

/**
 * Release files the running broker legitimately rewrites in place. The profile
 * loader regenerates `cordis.yml` inside the release tree at startup, so a
 * byte-exact rollback verification would otherwise reject a release that has
 * already run. Install snapshots these files before the first spawn and
 * rollback restores them to the manifest bytes.
 */
export const RUNTIME_MUTABLE_RELEASE_FILES: readonly string[] = [
  'runtime/launcher/profile/cordis.yml',
]

/** One runtime-mutated file restored to its manifest bytes before rollback. */
export interface MutableFileRestore {
  readonly path: string
  /** `null` when the file was missing from the installed tree. */
  readonly beforeSha256: string | null
  readonly afterSha256: string
}

interface ImmutableSnapshotRecord {
  readonly schemaVersion: 1
  readonly releaseDigest: string
  readonly manifestDigest: string
  readonly files: readonly { readonly path: string; readonly sha256: string; readonly size: number }[]
}

/** `dataDir/supervisor/immutable-snapshots/<digest>` (private, 0700). */
export function releaseImmutableSnapshotDir(dataDir: string, digest: string): string {
  return join(dataDir, IMMUTABLE_SNAPSHOTS_DIR, digest)
}


function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function listTree(root: string, prefix = '', out: string[] = []): string[] {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    const full = join(root, relative)
    const stat = lstatSync(full)
    if (stat.isSymbolicLink()) {
      throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release tree contains a symlink')
    }
    if (stat.isDirectory()) {
      listTree(root, relative, out)
    } else if (stat.isFile()) {
      out.push(relative)
    } else {
      throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release tree contains a special file')
    }
  }
  return out
}

function verifyFileRecord(root: string, record: FileRecord): void {
  const full = join(root, record.path)
  const stat = lstatSync(full)
  if (!stat.isFile()) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release entry is not a regular file')
  }
  if (stat.size !== record.size) {
    throw new BootstrapClientError('ARTIFACT_DIGEST_MISMATCH', 'release file size does not match')
  }
  if ((stat.mode & 0o777) !== Number.parseInt(record.mode, 8)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release file mode does not match')
  }
  if (sha256File(full) !== record.sha256) {
    throw new BootstrapClientError('ARTIFACT_DIGEST_MISMATCH', 'release file digest does not match')
  }
}

/** Verify a complete on-disk tree against the manifest (no extras allowed). */
export function verifyReleaseTree(root: string, manifest: ReleaseManifest): void {
  const found = new Set(listTree(root))
  found.delete('manifest.json')
  for (const record of manifest.files) {
    if (!found.has(record.path)) {
      throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release is missing a manifest file')
    }
    verifyFileRecord(root, record)
    found.delete(record.path)
  }
  if (found.size > 0) {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release contains files not in the manifest')
  }
}

function matchesFileRecord(root: string, record: FileRecord): boolean {
  const full = join(root, record.path)
  try {
    const stat = lstatSync(full)
    return (
      stat.isFile() &&
      stat.size === record.size &&
      (stat.mode & 0o777) === Number.parseInt(record.mode, 8) &&
      sha256File(full) === record.sha256
    )
  } catch {
    return false
  }
}

function mutableRecords(manifest: ReleaseManifest): readonly FileRecord[] {
  return manifest.files.filter((file) => RUNTIME_MUTABLE_RELEASE_FILES.includes(file.path))
}

/**
 * Copy the runtime-mutable allowlist out of a just-verified release tree.
 * Called by `installRelease` after the published tree passes verification and
 * before any process spawns from it. Files are private (0600) and bound to the
 * source manifest digest; rewriting an existing snapshot is safe because the
 * source tree is verified first.
 */
export function snapshotRuntimeMutableFiles(
  dataDir: string,
  releaseRoot: string,
  manifest: ReleaseManifest,
): void {
  const records = mutableRecords(manifest)
  if (records.length === 0) return
  const directory = releaseImmutableSnapshotDir(dataDir, manifest.releaseDigest)
  ensurePrivateDir(directory)
  const files = records.map((record) => {
    verifyFileRecord(releaseRoot, record)
    atomicWriteFile(
      join(directory, record.path),
      readFileSync(join(releaseRoot, record.path)),
      0o600,
    )
    return { path: record.path, sha256: record.sha256, size: record.size }
  })
  const snapshot: ImmutableSnapshotRecord = {
    schemaVersion: 1,
    releaseDigest: manifest.releaseDigest,
    manifestDigest: computeReleaseDigest(manifest),
    files,
  }
  atomicWriteJson(join(directory, IMMUTABLE_SNAPSHOT_RECORD), snapshot)
}

/**
 * The release root must be a real directory directly inside a real `releases`
 * directory: neither `<dataRoot>/releases` nor the digest child may be a
 * symlink, and the root's realpath must equal the anchored path. This closes
 * the root boundary of the restore path guard — realpath() alone would accept
 * a digest directory swapped to a link pointing outside the tree.
 */
function assertReleaseRootAnchored(releaseRoot: string): void {
  const releasesDir = dirname(releaseRoot)
  const digestSegment = basename(releaseRoot)
  if (!/^[a-f0-9]{64}$/.test(digestSegment)) {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release root is not a digest directory')
  }
  let releasesStat
  try {
    releasesStat = lstatSync(releasesDir)
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'releases directory is missing')
  }
  if (releasesStat.isSymbolicLink() || !releasesStat.isDirectory()) {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'releases directory is not a real directory')
  }
  const anchoredReleases = realpathSync(releasesDir)
  let rootStat
  try {
    rootStat = lstatSync(releaseRoot)
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release root is missing')
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release root is not a real directory')
  }
  if (realpathSync(releaseRoot) !== join(anchoredReleases, digestSegment)) {
    throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'release root resolves outside the releases directory')
  }
}

/**
 * Restore runtime-mutated allowlist files to their manifest bytes before a
 * rollback verifies the tree. A missing or corrupt snapshot is a hard failure
 * (never skipped); untouched files are not rewritten.
 */
export function restoreRuntimeMutableFiles(
  dataDir: string,
  releaseRoot: string,
  manifest: ReleaseManifest,
): readonly MutableFileRestore[] {
  const drifted = mutableRecords(manifest).filter(
    (record) => !matchesFileRecord(releaseRoot, record),
  )
  if (drifted.length === 0) return []
  // A restore writes into the release tree, so reject a symlinked target or
  // parent before any byte is touched: otherwise the write would follow the
  // link outside the release and only the tree verification would fail after.
  // The trust anchor is the releases directory derived from the data root —
  // never the persisted digest path itself: a symlinked `<digest>` directory
  // must be refused, since realpath() alone would bless whatever it points to.
  assertReleaseRootAnchored(releaseRoot)
  for (const record of drifted) assertRepairPathSafe(releaseRoot, record.path)
  const directory = releaseImmutableSnapshotDir(dataDir, manifest.releaseDigest)
  let snapshot: ImmutableSnapshotRecord
  try {
    snapshot = JSON.parse(
      readFileSync(join(directory, IMMUTABLE_SNAPSHOT_RECORD), 'utf8'),
    ) as ImmutableSnapshotRecord
  } catch {
    throw new BootstrapClientError(
      'BOOTSTRAP_MANIFEST_INVALID',
      'immutable release snapshot is missing',
    )
  }
  if (
    snapshot.schemaVersion !== 1 ||
    snapshot.releaseDigest !== manifest.releaseDigest ||
    snapshot.manifestDigest !== computeReleaseDigest(manifest)
  ) {
    throw new BootstrapClientError(
      'BOOTSTRAP_MANIFEST_INVALID',
      'immutable release snapshot does not match the release manifest',
    )
  }
  // Validate every snapshot byte before the first write, so a corrupt entry
  // cannot leave a partially repaired tree.
  const plan: { record: FileRecord; bytes: Buffer; before: string | null }[] = []
  for (const record of drifted) {
    const entry = snapshot.files.find((file) => file.path === record.path)
    if (entry === undefined || entry.sha256 !== record.sha256 || entry.size !== record.size) {
      throw new BootstrapClientError(
        'BOOTSTRAP_MANIFEST_INVALID',
        'immutable release snapshot lacks a verified file',
      )
    }
    let bytes: Buffer
    try {
      bytes = readFileSync(join(directory, record.path))
    } catch {
      throw new BootstrapClientError(
        'ARTIFACT_DIGEST_MISMATCH',
        'immutable release snapshot file is missing',
      )
    }
    if (
      bytes.length !== record.size ||
      createHash('sha256').update(bytes).digest('hex') !== record.sha256
    ) {
      throw new BootstrapClientError(
        'ARTIFACT_DIGEST_MISMATCH',
        'immutable release snapshot file is corrupt',
      )
    }
    const installed = join(releaseRoot, record.path)
    let before: string | null
    try {
      before = sha256File(installed)
    } catch {
      before = null
    }
    plan.push({ record, bytes, before })
  }
  const restored: MutableFileRestore[] = []
  for (const { record, bytes, before } of plan) {
    const installed = join(releaseRoot, record.path)
    atomicWriteFile(installed, bytes, Number.parseInt(record.mode, 8))
    // atomicWriteFile honors umask (the broker launcher sets 0077); restore the
    // manifest mode explicitly, exactly like copyFiles does at install time.
    chmodSync(installed, Number.parseInt(record.mode, 8))
    verifyFileRecord(releaseRoot, record)
    restored.push({ path: record.path, beforeSha256: before, afterSha256: record.sha256 })
  }
  return restored
}

/**
 * The target and every existing parent must be real entries that resolve
 * inside the release root. A symlink anywhere in the chain is refused before
 * the restore writes; the caller maps this to `recovery_required`.
 */
function assertRepairPathSafe(releaseRoot: string, relative: string): void {
  const segments = relative.split('/')
  let current = releaseRoot
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]
    if (segment === undefined || segment.length === 0) {
      throw new BootstrapClientError('BOOTSTRAP_ARTIFACT_UNSAFE', 'repair path is invalid')
    }
    current = join(current, segment)
    let stat
    try {
      stat = lstatSync(current)
    } catch {
      // A missing leaf is allowed (the restore recreates it); a missing
      // parent cannot be proven safe and is rejected by the realpath check.
      break
    }
    if (stat.isSymbolicLink()) {
      throw new BootstrapClientError(
        'BOOTSTRAP_ARTIFACT_UNSAFE',
        'repair path contains a symlink',
      )
    }
    if (index === segments.length - 1) {
      if (!stat.isFile()) {
        throw new BootstrapClientError(
          'BOOTSTRAP_ARTIFACT_UNSAFE',
          'repair target is not a regular file',
        )
      }
    } else if (!stat.isDirectory()) {
      throw new BootstrapClientError(
        'BOOTSTRAP_ARTIFACT_UNSAFE',
        'repair path parent is not a directory',
      )
    }
  }
  const resolvedRoot = realpathSync(releaseRoot)
  let resolvedParent: string
  try {
    resolvedParent = realpathSync(dirname(join(releaseRoot, relative)))
  } catch {
    throw new BootstrapClientError(
      'BOOTSTRAP_ARTIFACT_UNSAFE',
      'repair path parent cannot be resolved',
    )
  }
  if (resolvedParent !== resolvedRoot && !resolvedParent.startsWith(resolvedRoot + sep)) {
    throw new BootstrapClientError(
      'BOOTSTRAP_ARTIFACT_UNSAFE',
      'repair path resolves outside the release tree',
    )
  }
}

function copyFiles(root: string, destination: string, files: readonly FileRecord[]): void {
  for (const record of files) {
    const target = join(destination, record.path)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    copyFileSync(join(root, record.path), target)
    chmodSync(target, Number.parseInt(record.mode, 8))
    const fd = openSync(target, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  }
  const directories = new Set<string>()
  for (const record of files) {
    let current = dirname(join(destination, record.path))
    while (current !== destination && current.startsWith(destination)) {
      directories.add(current)
      current = dirname(current)
    }
  }
  directories.add(destination)
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    fsyncDirectory(directory)
  }
}

function publishDirectory(stage: string, final: string): void {
  fsyncDirectory(dirname(stage))
  renameSync(stage, final)
  fsyncDirectory(dirname(final))
}

function stageDirectory(parent: string, digest: string): string {
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  const stage = join(parent, `.staging-${digest.slice(0, 12)}-${randomBytes(6).toString('hex')}`)
  mkdirSync(stage, { mode: 0o700 })
  return stage
}

/** The trusted manifest must hash to the digest that names its directory. */
function requireValidManifest(manifest: ReleaseManifest): void {
  if (!/^[0-9a-f]{64}$/.test(manifest.releaseDigest)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release digest is invalid')
  }
  if (computeReleaseDigest(manifest) !== manifest.releaseDigest) {
    throw new BootstrapClientError(
      'ARTIFACT_DIGEST_MISMATCH',
      'release manifest digest does not match its contents',
    )
  }
}

/** Write the canonical manifest into an already verified release directory. */
function writeReleaseManifest(directory: string, manifest: ReleaseManifest): void {
  const path = join(directory, 'manifest.json')
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    writeSync(fd, serializeReleaseManifest(manifest))
    fsyncSync(fd)
  } catch (error) {
    closeSync(fd)
    rmSync(temporary, { force: true })
    throw error
  }
  closeSync(fd)
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  fsyncDirectory(directory)
}

/**
 * A published release may predate the persisted manifest (older OTA/bootstrap
 * wrote it after the tree, or not at all). Only a *missing* file is backfilled:
 * a corrupt or different manifest is reported, never silently replaced.
 */
function verifyOrBackfillManifest(directory: string, manifest: ReleaseManifest): void {
  const path = join(directory, 'manifest.json')
  if (!existsSync(path)) {
    writeReleaseManifest(directory, manifest)
    return
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || !isManifestSizeAllowed(stat.size)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'stored release manifest is invalid')
  }
  let stored: ReleaseManifest
  try {
    stored = parseReleaseManifest(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'stored release manifest is invalid')
  }
  if (
    stored.releaseDigest !== manifest.releaseDigest ||
    serializeReleaseManifest(stored) !== serializeReleaseManifest(manifest)
  ) {
    throw new BootstrapClientError(
      'BOOTSTRAP_MANIFEST_INVALID',
      'stored release manifest does not match the verified manifest',
    )
  }
  if ((stat.mode & 0o777) !== 0o600) chmodSync(path, 0o600)
}

/** Read and parse the manifest persisted beside an installed release. */
export function readInstalledReleaseManifest(dataDir: string, digest: string): ReleaseManifest {
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'installed release digest is invalid')
  }
  const path = join(dataDir, RELEASES_DIR, digest, 'manifest.json')
  if (!existsSync(path)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_MISSING', 'installed release manifest is missing')
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || !isManifestSizeAllowed(stat.size)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'installed release manifest is invalid')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'installed release manifest is not JSON')
  }
  const manifest = parseReleaseManifest(parsed)
  if (manifest.releaseDigest !== digest) {
    throw new BootstrapClientError(
      'ARTIFACT_DIGEST_MISMATCH',
      'installed release manifest does not match its directory',
    )
  }
  return manifest
}

/** Publish `releases/<digest>` and the independent small supervisor release. */
export function installRelease(
  dataDir: string,
  fetchedRoot: string,
  manifest: ReleaseManifest,
): void {
  requireValidManifest(manifest)
  verifyReleaseTree(fetchedRoot, manifest)
  const releases = join(dataDir, RELEASES_DIR)
  ensurePrivateDir(releases)
  const final = join(releases, manifest.releaseDigest)
  if (existsSync(final)) {
    verifyReleaseTree(final, manifest)
    verifyOrBackfillManifest(final, manifest)
  } else {
    const stage = stageDirectory(releases, manifest.releaseDigest)
    try {
      copyFiles(fetchedRoot, stage, manifest.files)
      // The manifest is part of the released directory and is durable before
      // the atomic rename, so a crash can never publish a tree without it.
      writeReleaseManifest(stage, manifest)
      verifyReleaseTree(stage, manifest)
      publishDirectory(stage, final)
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }

  const supervisorReleases = join(dataDir, SUPERVISOR_RELEASES_DIR)
  ensurePrivateDir(join(dataDir, SUPERVISOR_DIR))
  ensurePrivateDir(supervisorReleases)
  const supervisorFinal = join(supervisorReleases, manifest.releaseDigest)
  const runtimeFiles = manifest.files.filter(
    (file) =>
      file.path === manifest.entry.node ||
      file.path === manifest.entry.supervisor ||
      file.path.startsWith('runtime/node/') ||
      file.path.startsWith('runtime/supervisor/'),
  )
  if (
    !runtimeFiles.some((file) => file.path === manifest.entry.node) ||
    !runtimeFiles.some((file) => file.path === manifest.entry.supervisor)
  ) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release lacks the supervisor runtime')
  }
  if (existsSync(supervisorFinal)) {
    for (const record of runtimeFiles) {
      const full = join(supervisorFinal, record.path)
      if (!existsSync(full)) {
        throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'supervisor release is incomplete')
      }
      verifyFileRecord(supervisorFinal, record)
    }
  } else {
    const stage = stageDirectory(supervisorReleases, manifest.releaseDigest)
    try {
      copyFiles(fetchedRoot, stage, runtimeFiles)
      publishDirectory(stage, supervisorFinal)
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }

  // The published tree is verified and no process has spawned from it yet:
  // capture the runtime-mutable allowlist before the broker can rewrite it.
  snapshotRuntimeMutableFiles(dataDir, final, manifest)
}

/**
 * Publish only the supervisor runtime of a verified release under
 * `supervisor/releases/<digest>` for an independent supervisor upgrade
 * (§7.4/§13). Business releases stay untouched.
 */
export function installSupervisorRelease(
  supervisorRoot: string,
  fetchedRoot: string,
  manifest: ReleaseManifest,
): string {
  verifyReleaseTree(fetchedRoot, manifest)
  const releases = join(supervisorRoot, 'releases')
  ensurePrivateDir(supervisorRoot)
  ensurePrivateDir(releases)
  const final = join(releases, manifest.releaseDigest)
  const runtimeFiles = manifest.files.filter(
    (file) =>
      file.path === manifest.entry.node ||
      file.path === manifest.entry.supervisor ||
      file.path.startsWith('runtime/node/') ||
      file.path.startsWith('runtime/supervisor/'),
  )
  if (
    !runtimeFiles.some((file) => file.path === manifest.entry.node) ||
    !runtimeFiles.some((file) => file.path === manifest.entry.supervisor)
  ) {
    throw new BootstrapClientError(
      'BOOTSTRAP_MANIFEST_INVALID',
      'release lacks the supervisor runtime',
    )
  }
  if (existsSync(final)) {
    for (const record of runtimeFiles) {
      const full = join(final, record.path)
      if (!existsSync(full)) {
        throw new BootstrapClientError(
          'BOOTSTRAP_MANIFEST_INVALID',
          'supervisor release is incomplete',
        )
      }
      verifyFileRecord(final, record)
    }
    return final
  }
  const stage = stageDirectory(releases, manifest.releaseDigest)
  try {
    copyFiles(fetchedRoot, stage, runtimeFiles)
    publishDirectory(stage, final)
  } catch (error) {
    rmSync(stage, { recursive: true, force: true })
    throw error
  }
  return final
}

/** Read and verify the release manifest produced by the fetcher. */
export function loadReleaseManifest(
  fetchedRoot: string,
  claim: BootstrapClaimResult,
  descriptor: BootstrapPublicDescriptor,
): ReleaseManifest {
  const grant = claim.initialReleaseGrant
  if (grant.releaseDigest === null) {
    throw new BootstrapClientError('RELEASE_MISSING', 'initial grant has no release digest')
  }
  const path = join(fetchedRoot, 'manifest.json')
  if (!existsSync(path)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_MISSING', 'release manifest is missing')
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || !isManifestSizeAllowed(stat.size)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release manifest is invalid')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'release manifest is not JSON')
  }
  const manifest = parseReleaseManifest(parsed)
  if (manifest.releaseDigest !== grant.releaseDigest) {
    throw new BootstrapClientError('ARTIFACT_DIGEST_MISMATCH', 'release digest does not match the grant')
  }
  if (manifest.target.arch !== descriptor.platform.arch) {
    throw new BootstrapClientError('UNSUPPORTED_PLATFORM', 'release architecture does not match')
  }
  if (manifest.target.minimumGlibc !== descriptor.platform.minimumGlibc) {
    throw new BootstrapClientError('BOOTSTRAP_TRUST_MISMATCH', 'release libc bound does not match')
  }
  verifyReleaseTree(fetchedRoot, manifest)
  return manifest
}

function sameContent(path: string, data: Buffer): boolean {
  return existsSync(path) && readFileSync(path).equals(data)
}

/** Install one PKI generation and repoint `pki/current` + compatibility links. */
export function installPkiGeneration(
  dataDir: string,
  generation: number,
  claim: BootstrapClaimResult,
  identity: BootstrapIdentity,
): void {
  const generations = join(dataDir, GENERATIONS_DIR)
  ensurePrivateDir(join(dataDir, PKI_DIR))
  ensurePrivateDir(generations)
  const final = join(generations, String(generation))
  const files: Array<[string, Buffer]> = [
    ['ca.crt', Buffer.from(claim.caBundle, 'utf8')],
    ['device.crt', Buffer.from(claim.certificate, 'utf8')],
    ['device.key', Buffer.from(identity.privateKeyPem, 'utf8')],
  ]
  if (existsSync(final)) {
    for (const [name, data] of files) {
      const path = join(final, name)
      if (!sameContent(path, data)) {
        throw new BootstrapClientError('IDENTITY_CONFLICT', 'existing PKI generation does not match')
      }
      chmodSync(path, 0o600)
    }
  } else {
    const stage = join(generations, `.staging-${generation}-${randomBytes(6).toString('hex')}`)
    mkdirSync(stage, { mode: 0o700 })
    try {
      for (const [name, data] of files) {
        atomicWriteFileIn(stage, name, data, 0o600)
      }
      fsyncDirectory(stage)
      renameSync(stage, final)
      fsyncDirectory(generations)
    } catch (error) {
      rmSync(stage, { recursive: true, force: true })
      throw error
    }
  }
  const relative = `generations/${generation}`
  atomicSymlink(relative, join(dataDir, PKI_DIR, 'current'))
  for (const name of ['ca.crt', 'device.crt', 'device.key']) {
    atomicSymlink(join('current', name), join(dataDir, PKI_DIR, name))
  }
}

function atomicWriteFileIn(directory: string, name: string, data: Buffer, mode: number): void {
  const path = join(directory, name)
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(temporary, 'wx', mode)
  try {
    writeSync(fd, data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  renameSync(temporary, path)
}

export interface BrokerConfigFile {
  readonly schemaVersion: 1
  readonly controlInstanceId: string
  readonly installId: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly identityGeneration: number
  readonly routeId: string
  readonly mtlsUrl: string
  /** Same URL, under the name the broker launcher and supervisor read. */
  readonly controlUrl: string
  readonly caPemSha256: string
  readonly bootstrapServerSpkiSha256: string
  /** Same pin, under the name the broker launcher and supervisor read. */
  readonly controlSpkiSha256: string
  /** Initial installed release; absent only for a local identity repair. */
  readonly releaseDigest?: string
  readonly stateHome: string
  readonly databasePath: string
  readonly tmuxSocket: string
  readonly pki: { readonly current: string }
  readonly supervisor: { readonly root: string }
}

export function writeBrokerConfig(
  dataDir: string,
  claim: BootstrapClaimResult,
  identity: BootstrapIdentity,
  releaseDigest?: string,
): BrokerConfigFile {
  const stateHome = join(dataDir, 'state')
  const config: BrokerConfigFile = {
    schemaVersion: 1,
    controlInstanceId: claim.config.controlInstanceId,
    installId: identity.installId,
    deviceId: claim.deviceId,
    enrollmentId: claim.enrollmentId,
    identityGeneration: claim.identityGeneration,
    routeId: claim.config.routeId,
    mtlsUrl: claim.config.mtlsUrl,
    controlUrl: claim.config.mtlsUrl,
    caPemSha256: claim.config.caPemSha256,
    bootstrapServerSpkiSha256: claim.config.bootstrapServerSpkiSha256,
    controlSpkiSha256: claim.config.bootstrapServerSpkiSha256,
    ...(releaseDigest === undefined ? {} : { releaseDigest }),
    stateHome,
    databasePath: join(stateHome, 'node.db'),
    tmuxSocket: 'starhive',
    pki: { current: 'pki/current' },
    supervisor: { root: 'supervisor' },
  }
  atomicWriteJson(join(dataDir, 'config.json'), config, 0o600)
  atomicWriteJson(
    join(dataDir, 'identity'),
    {
      schemaVersion: 1,
      controlInstanceId: claim.config.controlInstanceId,
      installId: identity.installId,
      deviceId: claim.deviceId,
      enrollmentId: claim.enrollmentId,
      identityGeneration: claim.identityGeneration,
    },
    0o600,
  )
  return config
}

/** Fixed four-line launch-state; `lastGood` is the zero sentinel (none yet). */
export function writeLaunchState(dataDir: string, digest: string, operationId: string): void {
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new BootstrapClientError('INTERNAL', 'invalid release digest for launch-state')
  }
  if (!OPERATION_ID_PATTERN.test(operationId)) {
    throw new BootstrapClientError('INTERNAL', 'invalid operation id for launch-state')
  }
  ensurePrivateDir(join(dataDir, SUPERVISOR_DIR))
  atomicWriteFile(
    join(dataDir, SUPERVISOR_DIR, 'launch-state'),
    `1\n${digest}\n${ZERO_DIGEST}\n${operationId}\n`,
    0o600,
  )
}

function readAsset(assetRoot: string, name: string): Buffer {
  const path = join(assetRoot, 'assets', name)
  if (!existsSync(path)) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_MISSING', `bootstrap asset is missing: ${name}`)
  }
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_ASSET_BYTES) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', `bootstrap asset is invalid: ${name}`)
  }
  return readFileSync(path)
}

function installAsset(path: string, data: Buffer, mode: number): void {
  if (existsSync(path)) {
    if (!sameContent(path, data)) {
      throw new BootstrapClientError(
        'BOOTSTRAP_ASSET_CONFLICT',
        'local boot entry differs from the trusted bootstrap; run local repair',
      )
    }
    chmodSync(path, mode)
    return
  }
  atomicWriteFile(path, data, mode)
}

/**
 * Install the stable boot entry once and the user units. A differing boot.sh is
 * never silently replaced: §13 reserves replacement for a verified local repair.
 */
export function installBootAssets(dataDir: string, assetRoot: string): void {
  const boot = readAsset(assetRoot, 'boot.sh')
  if (!boot.toString('utf8').startsWith('#!/usr/bin/env bash')) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'boot.sh is not a Bash script')
  }
  const brokerUnit = readAsset(assetRoot, 'starhive-broker.service')
  const tmuxUnit = readAsset(assetRoot, 'starhive-broker-tmux.service')
  if (!brokerUnit.toString('utf8').includes('supervisor/boot.sh')) {
    throw new BootstrapClientError('BOOTSTRAP_MANIFEST_INVALID', 'broker unit does not use boot.sh')
  }
  ensurePrivateDir(join(dataDir, SUPERVISOR_DIR))
  installAsset(join(dataDir, SUPERVISOR_DIR, 'boot.sh'), boot, 0o700)
  const unitDir = join(homedir(), '.config', 'systemd', 'user')
  mkdirSync(unitDir, { recursive: true, mode: 0o700 })
  installAsset(join(unitDir, 'starhive-broker.service'), brokerUnit, 0o600)
  installAsset(join(unitDir, 'starhive-broker-tmux.service'), tmuxUnit, 0o600)
}

export interface StartResult {
  readonly mode: 'systemd' | 'nohup'
  readonly rebootPersistent: boolean
}

function runSystemctl(args: readonly string[]): void {
  const result = spawnSync('systemctl', ['--user', ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    env: process.env,
  })
  if (result.status !== 0) {
    throw new BootstrapClientError('SERVICE_START_FAILED', `systemctl --user ${args[0]} failed`)
  }
}

function lingerEnabled(): boolean {
  const user = process.env.USER ?? process.env.LOGNAME
  if (user === undefined || user.length === 0) return false
  const result = spawnSync('loginctl', ['show-user', user, '-p', 'Linger', '--value'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: process.env,
  })
  return result.status === 0 && result.stdout.trim() === 'yes'
}

/** Start supervisor + managed tmux, reporting persistence honestly. */
export function startServices(dataDir: string, logger: BootstrapLogger): StartResult {
  const probe = spawnSync('systemctl', ['--user', 'show-environment'], {
    encoding: 'utf8',
    timeout: 5_000,
    env: process.env,
  })
  if (probe.status === 0) {
    runSystemctl(['daemon-reload'])
    runSystemctl(['enable', '--now', 'starhive-broker-tmux.service'])
    runSystemctl(['enable', '--now', 'starhive-broker.service'])
    const persistent = lingerEnabled()
    if (!persistent) {
      logger.warn('user units enabled, but linger is off; reboot persistence is not guaranteed', {
        rebootPersistent: false,
      })
    } else {
      logger.info('services started with user systemd')
    }
    return { mode: 'systemd', rebootPersistent: persistent }
  }

  logger.warn('user systemd is unavailable; using controlled nohup', {
    rebootPersistent: false,
  })
  const tmux = spawnSync(
    'tmux',
    ['-f', '/dev/null', '-L', 'starhive', 'new-session', '-d', '-s', 'starhive-managed'],
    { encoding: 'utf8', timeout: 10_000, env: process.env },
  )
  if (tmux.status !== 0) {
    const has = spawnSync(
      'tmux',
      ['-L', 'starhive', 'has-session', '-t', 'starhive-managed'],
      { encoding: 'utf8', timeout: 10_000, env: process.env },
    )
    if (has.status !== 0) {
      throw new BootstrapClientError('SERVICE_START_FAILED', 'managed tmux server could not start')
    }
  }
  const bootPath = join(dataDir, SUPERVISOR_DIR, 'boot.sh')
  const child = spawn(bootPath, [], {
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      STARHIVE_SUPERVISOR_ROOT: join(dataDir, SUPERVISOR_DIR),
    },
  })
  child.unref()
  atomicWriteFile(join(dataDir, SUPERVISOR_DIR, 'run', 'nohup.pid'), `${child.pid ?? 0}\n`, 0o600)
  logger.info('supervisor started without systemd; rebootPersistent=false')
  return { mode: 'nohup', rebootPersistent: false }
}
