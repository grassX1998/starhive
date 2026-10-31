/**
 * `local-managed` install layout (gateway-plan §4).
 *
 * Pure filesystem primitives shared by the local deployment path and, later,
 * WP11's SSH adapter (the adapter moves bytes; this module owns the target
 * layout rules). No SSH, no process management, no network here.
 *
 * ```text
 * $HOME/.local/share/starhive-gateway/   0700
 *   releases/<digest>/                    immutable verified release
 *   current -> releases/<digest>          relative atomic symlink
 *   previous -> releases/<digest>         relative atomic symlink
 *   config.json                          0600
 *   identity                             0600 gatewayId/deployment owner
 *   state/operations.db                  0600
 *   logs/                                0700 metadata only
 *   tmp/<operationId>/                   private staging
 * ```
 *
 * Activation is a symlink swap (`symlink` + `rename` on the same directory),
 * never an in-place copy: readers see the old or the new release. A release is
 * staged in `tmp/`, tree-digest verified, then renamed into `releases/`.
 *
 * @module @starhive/gateway/install-layout
 */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, cp, lstat, mkdir, open, readFile, readdir, readlink, rename, rm, stat, symlink, unlink } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import {
  GATEWAY_DEPLOYMENT_MODES,
  controlInstanceIdSchema,
  gatewayIdSchema,
  type ControlInstanceId,
  type GatewayDeploymentMode,
  type GatewayId,
} from '@starhive/contracts'
import { InstallLayoutError } from './errors.js'

export const GATEWAY_HOME_RELATIVE = join('.local', 'share', 'starhive-gateway')
export const GATEWAY_IDENTITY_SCHEMA_VERSION = 1
const RELEASE_DIGEST_PATTERN = /^[a-f0-9]{16,64}$/
const RELEASE_LINK_PATTERN = /^releases\/[a-f0-9]{16,64}$/

export interface InstallLayoutOptions {
  home?: string
  /** Test/alternate-root hook; defaults to `.local/share/starhive-gateway`. */
  relativeRoot?: string
}

export interface InstallLayout {
  home: string
  root: string
  releasesDir: string
  currentLink: string
  previousLink: string
  configPath: string
  identityPath: string
  stateDir: string
  operationsDbPath: string
  logsDir: string
  tmpDir: string
}

export interface GatewayIdentityRecord {
  schemaVersion: number
  gatewayId: GatewayId
  deploymentMode: GatewayDeploymentMode
  ownerControlInstanceId?: ControlInstanceId
  createdAt: string
}

export interface LayoutCheck {
  name: string
  ok: boolean
  detail: string
}

export interface LayoutInspection {
  ok: boolean
  root: string
  checks: LayoutCheck[]
}

export interface PublishReleaseOptions {
  digest: string
  sourceDir: string
  /** When set, the source tree must hash to this value before staging. */
  expectedTreeDigest?: string
}

export interface PublishedRelease {
  digest: string
  path: string
  treeDigest: string
  created: boolean
}

export interface VerifiedRelease {
  digest: string
  path: string
  treeDigest: string
  manifest: Record<string, unknown> | null
}

export interface ActivatedRelease {
  digest: string
  current: string
  previous: string | null
}

export interface ActivateReleaseOptions {
  /** Recompute the full tree digest before switching (expensive but strict). */
  verifyTree?: boolean
}

/** Resolve the standard layout (HOME may be injected in tests). */
export function installLayout(options: InstallLayoutOptions = {}): InstallLayout {
  const home = options.home ?? process.env.HOME
  if (!home) {
    throw new InstallLayoutError('HOME_UNAVAILABLE', 'cannot resolve gateway install layout: HOME is not set')
  }
  const root = join(home, options.relativeRoot ?? GATEWAY_HOME_RELATIVE)
  return {
    home,
    root,
    releasesDir: join(root, 'releases'),
    currentLink: join(root, 'current'),
    previousLink: join(root, 'previous'),
    configPath: join(root, 'config.json'),
    identityPath: join(root, 'identity'),
    stateDir: join(root, 'state'),
    operationsDbPath: join(root, 'state', 'operations.db'),
    logsDir: join(root, 'logs'),
    tmpDir: join(root, 'tmp'),
  }
}

/** Create the standard directories with private modes (idempotent). */
export async function ensureInstallLayout(layout: InstallLayout): Promise<void> {
  await mkdir(layout.root, { recursive: true, mode: 0o700 })
  for (const dir of [layout.releasesDir, layout.stateDir, layout.logsDir, layout.tmpDir]) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
  }
  for (const dir of [layout.root, layout.releasesDir, layout.stateDir, layout.logsDir, layout.tmpDir]) {
    await chmod(dir, 0o700)
  }
}

/** Atomic 0600 write used for `identity` and other small control files. */
export async function atomicWritePrivateFile(path: string, body: string): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(path)}.tmp.${randomUUID()}`)
  const handle = await open(tmp, 'wx', 0o600)
  try {
    await handle.writeFile(body, 'utf8')
    await handle.sync()
  } finally {
    await handle.close()
  }
  await chmod(tmp, 0o600)
  await rename(tmp, path)
}

/** Write the gateway identity record 0600 (gatewayId + deployment owner). */
export async function writeGatewayIdentity(
  layout: InstallLayout,
  identity: Omit<GatewayIdentityRecord, 'schemaVersion' | 'createdAt'> & {
    schemaVersion?: number
    createdAt?: string
  },
): Promise<GatewayIdentityRecord> {
  const gatewayId = gatewayIdSchema.safeParse(identity.gatewayId)
  if (!gatewayId.success) {
    throw new InstallLayoutError('IDENTITY_INVALID', `invalid gatewayId: ${gatewayId.error.issues[0]?.message ?? 'unknown'}`)
  }
  if (!GATEWAY_DEPLOYMENT_MODES.includes(identity.deploymentMode)) {
    throw new InstallLayoutError('IDENTITY_INVALID', `invalid deploymentMode: ${identity.deploymentMode}`)
  }
  let owner: ControlInstanceId | undefined
  if (identity.ownerControlInstanceId !== undefined) {
    const parsed = controlInstanceIdSchema.safeParse(identity.ownerControlInstanceId)
    if (!parsed.success) {
      throw new InstallLayoutError(
        'IDENTITY_INVALID',
        `invalid ownerControlInstanceId: ${parsed.error.issues[0]?.message ?? 'unknown'}`,
      )
    }
    owner = parsed.data
  }
  const record: GatewayIdentityRecord = {
    schemaVersion: GATEWAY_IDENTITY_SCHEMA_VERSION,
    gatewayId: gatewayId.data,
    deploymentMode: identity.deploymentMode,
    ...(owner === undefined ? {} : { ownerControlInstanceId: owner }),
    createdAt: identity.createdAt ?? new Date().toISOString(),
  }
  await ensureInstallLayout(layout)
  await atomicWritePrivateFile(layout.identityPath, `${JSON.stringify(record, null, 2)}\n`)
  return record
}

/** Read and validate the identity record; `null` when not deployed yet. */
export async function readGatewayIdentity(layout: InstallLayout): Promise<GatewayIdentityRecord | null> {
  let raw: string
  try {
    raw = await readFile(layout.identityPath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  let parsed: GatewayIdentityRecord
  try {
    parsed = JSON.parse(raw) as GatewayIdentityRecord
  } catch {
    throw new InstallLayoutError('IDENTITY_INVALID', `identity is not valid JSON: ${layout.identityPath}`)
  }
  if (
    parsed.schemaVersion !== GATEWAY_IDENTITY_SCHEMA_VERSION ||
    !gatewayIdSchema.safeParse(parsed.gatewayId).success ||
    !GATEWAY_DEPLOYMENT_MODES.includes(parsed.deploymentMode) ||
    typeof parsed.createdAt !== 'string'
  ) {
    throw new InstallLayoutError('IDENTITY_INVALID', `identity record is invalid: ${layout.identityPath}`)
  }
  return parsed
}

/**
 * Deterministic tree digest: sorted relative POSIX paths, per-file SHA-256 and
 * permission bits. Symlinks and special files are rejected — releases must be
 * self-contained, immutable trees (no links escaping the release root).
 */
export async function computeTreeDigest(root: string): Promise<string> {
  const info = await lstat(root)
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new InstallLayoutError('RELEASE_CONFLICT', `release source is not a plain directory: ${root}`)
  }
  const entries = await collectTree(root, '')
  entries.sort((left, right) => (left.relative < right.relative ? -1 : left.relative > right.relative ? 1 : 0))
  const digest = createHash('sha256')
  for (const entry of entries) {
    digest.update(`${entry.relative}\0${entry.fileDigest}\0${entry.mode}\n`)
  }
  return digest.digest('hex')
}

interface TreeEntry {
  relative: string
  fileDigest: string
  mode: string
}

async function collectTree(root: string, prefix: string): Promise<TreeEntry[]> {
  const dir = prefix === '' ? root : join(root, prefix)
  const children = await readdir(dir, { withFileTypes: true })
  const result: TreeEntry[] = []
  for (const child of children) {
    const relativeNative = prefix === '' ? child.name : join(prefix, child.name)
    const relative = relativeNative.split('\\').join('/')
    const absolute = join(root, relativeNative)
    if (child.isSymbolicLink()) {
      throw new InstallLayoutError('RELEASE_SYMLINK', `release contains a symlink: ${relative}`)
    }
    if (child.isDirectory()) {
      result.push(...(await collectTree(root, relativeNative)))
      continue
    }
    if (!child.isFile()) {
      throw new InstallLayoutError('RELEASE_CONFLICT', `release contains a non-regular file: ${relative}`)
    }
    const info = await stat(absolute)
    const hash = createHash('sha256')
    await pipeline(createReadStream(absolute), hash)
    result.push({
      relative,
      fileDigest: hash.digest('hex'),
      mode: (info.mode & 0o777).toString(8).padStart(3, '0'),
    })
  }
  return result
}

function assertDigest(digest: string): void {
  if (!RELEASE_DIGEST_PATTERN.test(digest)) {
    throw new InstallLayoutError(
      'INVALID_DIGEST',
      `release digest must be 16-64 lowercase hex characters, got: ${digest}`,
    )
  }
}

/**
 * Stage `sourceDir` under `tmp/`, verify its tree digest, then atomically move
 * it to `releases/<digest>`. Idempotent when the target tree already matches.
 */
export async function publishGatewayRelease(
  layout: InstallLayout,
  options: PublishReleaseOptions,
): Promise<PublishedRelease> {
  assertDigest(options.digest)
  await ensureInstallLayout(layout)
  const source = await lstat(options.sourceDir)
  if (!source.isDirectory() || source.isSymbolicLink()) {
    throw new InstallLayoutError(
      'RELEASE_CONFLICT',
      `release source is not a plain directory: ${options.sourceDir}`,
    )
  }
  const treeDigest = await computeTreeDigest(options.sourceDir)
  if (options.expectedTreeDigest !== undefined && options.expectedTreeDigest !== treeDigest) {
    throw new InstallLayoutError(
      'RELEASE_DIGEST_MISMATCH',
      `release tree digest mismatch: expected ${options.expectedTreeDigest}, got ${treeDigest}`,
    )
  }

  const target = join(layout.releasesDir, options.digest)
  try {
    const existing = await lstat(target)
    if (!existing.isDirectory() || existing.isSymbolicLink()) {
      throw new InstallLayoutError('RELEASE_CONFLICT', `release target is not a directory: ${target}`)
    }
    const existingDigest = await computeTreeDigest(target)
    if (existingDigest !== treeDigest) {
      throw new InstallLayoutError(
        'RELEASE_CONFLICT',
        `release ${options.digest} already exists with a different tree digest`,
      )
    }
    return { digest: options.digest, path: target, treeDigest, created: false }
  } catch (error) {
    if (error instanceof InstallLayoutError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const staging = join(layout.tmpDir, `release-${options.digest}-${randomUUID()}`)
  try {
    await cp(options.sourceDir, staging, { recursive: true, force: false, errorOnExist: true, dereference: false })
    const stagedDigest = await computeTreeDigest(staging)
    if (stagedDigest !== treeDigest) {
      throw new InstallLayoutError('RELEASE_CHANGED', 'release source changed while it was staged')
    }
    try {
      await rename(staging, target)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST' || code === 'ENOTEMPTY') {
        await rm(staging, { recursive: true, force: true })
        const existingDigest = await computeTreeDigest(target)
        if (existingDigest !== treeDigest) {
          throw new InstallLayoutError('RELEASE_CONFLICT', `release ${options.digest} was published concurrently`)
        }
        return { digest: options.digest, path: target, treeDigest, created: false }
      }
      throw error
    }
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  return { digest: options.digest, path: target, treeDigest, created: true }
}

/** Verify a published release; manifest `releaseDigest` must match when present. */
export async function verifyGatewayRelease(
  layout: InstallLayout,
  digest: string,
  expectedTreeDigest?: string,
): Promise<VerifiedRelease> {
  assertDigest(digest)
  const releasePath = join(layout.releasesDir, digest)
  let info
  try {
    info = await lstat(releasePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new InstallLayoutError('RELEASE_MISSING', `release not found: ${releasePath}`)
    }
    throw error
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new InstallLayoutError('RELEASE_CONFLICT', `release is not a directory: ${releasePath}`)
  }
  const treeDigest = await computeTreeDigest(releasePath)
  if (expectedTreeDigest !== undefined && expectedTreeDigest !== treeDigest) {
    throw new InstallLayoutError(
      'RELEASE_DIGEST_MISMATCH',
      `release tree digest mismatch: expected ${expectedTreeDigest}, got ${treeDigest}`,
    )
  }
  let manifest: Record<string, unknown> | null = null
  try {
    const raw = await readFile(join(releasePath, 'manifest.json'), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      manifest = parsed as Record<string, unknown>
      const declared = manifest.releaseDigest
      if (typeof declared === 'string' && declared !== digest) {
        throw new InstallLayoutError(
          'RELEASE_DIGEST_MISMATCH',
          `manifest releaseDigest ${declared} does not match ${digest}`,
        )
      }
    }
  } catch (error) {
    if (error instanceof InstallLayoutError) throw error
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  return { digest, path: releasePath, treeDigest, manifest }
}

/**
 * Atomically switch `current` to a verified release. The old target becomes
 * `previous` so `rollbackGatewayRelease` can restore it. If activation fails,
 * `current` is untouched.
 */
export async function activateGatewayRelease(
  layout: InstallLayout,
  digest: string,
  options: ActivateReleaseOptions = {},
): Promise<ActivatedRelease> {
  assertDigest(digest)
  await ensureInstallLayout(layout)
  if (options.verifyTree) {
    await verifyGatewayRelease(layout, digest)
  } else {
    const info = await lstat(join(layout.releasesDir, digest)).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        throw new InstallLayoutError('RELEASE_MISSING', `release not found: releases/${digest}`)
      }
      throw error
    })
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new InstallLayoutError('RELEASE_CONFLICT', `release is not a directory: releases/${digest}`)
    }
    const manifestDigest = await readManifestDigest(join(layout.releasesDir, digest))
    if (manifestDigest !== null && manifestDigest !== digest) {
      throw new InstallLayoutError(
        'RELEASE_DIGEST_MISMATCH',
        `manifest releaseDigest ${manifestDigest} does not match ${digest}`,
      )
    }
  }

  const currentTarget = await readReleaseLink(layout.currentLink)
  const nextTarget = `releases/${digest}`
  if (currentTarget !== null && currentTarget !== nextTarget && RELEASE_LINK_PATTERN.test(currentTarget)) {
    await atomicSymlink(layout.previousLink, currentTarget)
  }
  await atomicSymlink(layout.currentLink, nextTarget)
  return {
    digest,
    current: nextTarget,
    previous: currentTarget !== null && RELEASE_LINK_PATTERN.test(currentTarget) ? currentTarget : null,
  }
}

/** Switch `current` back to `previous`; the displaced release becomes previous. */
export async function rollbackGatewayRelease(layout: InstallLayout): Promise<ActivatedRelease> {
  const previous = await readReleaseLink(layout.previousLink)
  if (previous === null) {
    throw new InstallLayoutError('NO_PREVIOUS_RELEASE', 'no previous release is recorded')
  }
  if (!RELEASE_LINK_PATTERN.test(previous)) {
    throw new InstallLayoutError('RELEASE_CONFLICT', `previous link is not a release link: ${previous}`)
  }
  const digest = previous.slice('releases/'.length)
  await verifyGatewayRelease(layout, digest)
  return activateGatewayRelease(layout, digest)
}

/** Read a relative release symlink; `null` when the link does not exist. */
export async function readReleaseLink(linkPath: string): Promise<string | null> {
  try {
    return await readlink(linkPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function atomicSymlink(linkPath: string, target: string): Promise<void> {
  const tmp = join(dirname(linkPath), `.${basename(linkPath)}.next.${randomUUID()}`)
  await symlink(target, tmp)
  try {
    await rename(tmp, linkPath)
  } catch (error) {
    await unlink(tmp).catch(() => undefined)
    throw error
  }
}

async function readManifestDigest(releasePath: string): Promise<string | null> {
  try {
    const raw = await readFile(join(releasePath, 'manifest.json'), 'utf8')
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>).releaseDigest
      return typeof value === 'string' ? value : null
    }
    return null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Check modes/paths required by §4 without changing anything. */
export async function inspectInstallLayout(layout: InstallLayout): Promise<LayoutInspection> {
  const checks: LayoutCheck[] = []
  const requirePrivateDir = async (name: string, path: string): Promise<void> => {
    try {
      const info = await stat(path)
      const privateMode = (info.mode & 0o077) === 0 && info.isDirectory()
      checks.push({
        name,
        ok: privateMode,
        detail: `${path} mode=${(info.mode & 0o777).toString(8)}`,
      })
    } catch (error) {
      checks.push({
        name,
        ok: false,
        detail: `${path} missing (${(error as NodeJS.ErrnoException).code ?? 'error'})`,
      })
    }
  }
  const optionalPrivateFile = async (name: string, path: string): Promise<void> => {
    try {
      const info = await stat(path)
      checks.push({
        name,
        ok: info.isFile() && (info.mode & 0o077) === 0,
        detail: `${path} mode=${(info.mode & 0o777).toString(8)}`,
      })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        checks.push({ name, ok: true, detail: `${path} absent (allowed before first deploy)` })
        return
      }
      checks.push({ name, ok: false, detail: `${path} unreadable` })
    }
  }

  await requirePrivateDir('root', layout.root)
  for (const [name, dir] of [
    ['releases', layout.releasesDir],
    ['state', layout.stateDir],
    ['logs', layout.logsDir],
    ['tmp', layout.tmpDir],
  ] as const) {
    await requirePrivateDir(name, dir)
  }
  await optionalPrivateFile('config', layout.configPath)
  await optionalPrivateFile('identity', layout.identityPath)
  await optionalPrivateFile('operations.db', layout.operationsDbPath)

  const current = await readReleaseLink(layout.currentLink)
  if (current === null) {
    checks.push({ name: 'current', ok: true, detail: 'absent (no active release)' })
  } else if (!RELEASE_LINK_PATTERN.test(current)) {
    checks.push({ name: 'current', ok: false, detail: `not a relative release link: ${current}` })
  } else {
    const releasePath = join(layout.releasesDir, current.slice('releases/'.length))
    const exists = await lstat(releasePath)
      .then((info) => info.isDirectory())
      .catch(() => false)
    checks.push({ name: 'current', ok: exists, detail: `${layout.currentLink} -> ${current}` })
  }

  return { ok: checks.every((check) => check.ok), root: layout.root, checks }
}
