/**
 * Gateway release packing, validation and local publication (§4, §9.1).
 *
 * WP07's packer produces a `ToolchainManifest` (item trees) for the device
 * broker while the release catalog/device consume a flat file-list
 * `ReleaseManifest`. A gateway release is a third shape: a self-contained
 * Node+relay tree published through WP03's install-layout primitives. This
 * module is the explicit, verified conversion/publish step:
 *
 *   pack (local artifacts only) → validate every file (sha/size/mode, no
 *   symlinks, no extras) → tree digest → manifest.releaseDigest → immutable
 *   `releases/<digest>` → `current`/`previous` symlinks.
 *
 * `manifest.json` itself is excluded from the tree digest (it cannot contain
 * its own hash); every other file is covered.
 *
 * @module @starhive/control/gateways/release-installer
 */
import { createHash } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { canonicalJson, gatewayConfigSchema, type GatewayConfig } from '@starhive/contracts'
import {
  activateGatewayRelease,
  ensureInstallLayout,
  installLayout,
  publishGatewayRelease,
  readReleaseLink,
  rollbackGatewayRelease,
  verifyGatewayRelease,
  writeGatewayConfigAtomic,
  writeGatewayIdentity,
  type InstallLayout,
} from '@starhive/gateway'
import { z } from 'zod'

/** Where the release is published on the target HOME. */
export function gatewayInstallLayout(home: string): InstallLayout {
  return installLayout({ home })
}

const RELATIVE_FILE_PATH = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*\\)[A-Za-z0-9._@+/-]+$/
const DIGEST = /^[a-f0-9]{64}$/
const MODE = /^[0-7]{3}$/

export const gatewayReleaseFileSchema = z
  .object({
    path: z.string().min(1).max(512).regex(RELATIVE_FILE_PATH, 'unsafe release file path'),
    sha256: z.string().regex(DIGEST),
    size: z.number().int().min(0),
    mode: z.string().regex(MODE),
  })
  .strict()

export const gatewayReleaseManifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.string().min(1).max(128),
    target: z
      .object({
        os: z.literal('linux'),
        arch: z.enum(['x64', 'arm64']),
        libc: z.literal('glibc'),
        minimumGlibc: z.string().regex(/^\d+\.\d+$/),
      })
      .strict(),
    entry: z
      .object({
        node: z.literal('runtime/node/bin/node'),
        gateway: z.literal('app/gateway.mjs'),
        unit: z.literal('assets/starhive-gateway.service'),
      })
      .strict(),
    treeDigest: z.string().regex(DIGEST),
    files: z.array(gatewayReleaseFileSchema).min(1),
    /** Previous gateway release digests this release may roll back to. */
    compatibleUpTo: z.array(z.string().regex(DIGEST)),
    releaseDigest: z.string().regex(DIGEST),
  })
  .strict()
export type GatewayReleaseManifest = z.infer<typeof gatewayReleaseManifestSchema>

export class GatewayReleaseError extends Error {
  readonly code:
    | 'RELEASE_MISSING'
    | 'RELEASE_INVALID'
    | 'RELEASE_DIGEST_MISMATCH'
    | 'RELEASE_SYMLINK'
    | 'RELEASE_FILE_MISMATCH'
    | 'ROLLBACK_INCOMPATIBLE'

  constructor(code: GatewayReleaseError['code'], message: string) {
    super(message)
    this.name = 'GatewayReleaseError'
    this.code = code
  }
}

interface FileRecord {
  path: string
  sha256: string
  size: number
  mode: string
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function modeOf(path: string): string {
  return (statSync(path).mode & 0o777).toString(8).padStart(3, '0')
}

function walkFiles(root: string, prefix = ''): FileRecord[] {
  const directory = prefix === '' ? root : join(root, prefix)
  const entries: FileRecord[] = []
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const relativePath = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const absolute = join(root, relativePath.split('/').join(sep))
    if (entry.isSymbolicLink()) {
      throw new GatewayReleaseError(
        'RELEASE_SYMLINK',
        `the gateway release contains a symlink: ${relativePath}`,
      )
    }
    if (entry.isDirectory()) {
      entries.push(...walkFiles(root, relativePath))
      continue
    }
    if (!entry.isFile()) {
      throw new GatewayReleaseError(
        'RELEASE_INVALID',
        `the gateway release contains a non-regular file: ${relativePath}`,
      )
    }
    entries.push({
      path: relativePath,
      sha256: sha256File(absolute),
      size: statSync(absolute).size,
      mode: modeOf(absolute),
    })
  }
  return entries
}

function sorted(files: readonly FileRecord[]): FileRecord[] {
  return [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}

/** Tree digest over every release file except `manifest.json`. */
export function gatewayTreeDigest(files: readonly FileRecord[]): string {
  const digest = createHash('sha256')
  for (const file of sorted(files)) {
    digest.update(`${file.path}\0${file.sha256}\0${file.mode}\n`)
  }
  return digest.digest('hex')
}

/** Manifest digest = SHA-256 of the canonical body without `releaseDigest`. */
export function gatewayManifestDigest(
  body: Omit<GatewayReleaseManifest, 'releaseDigest'>,
): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex')
}

function assertSafePath(path: string): void {
  if (!RELATIVE_FILE_PATH.test(path) || path.split('/').includes('..')) {
    throw new GatewayReleaseError('RELEASE_INVALID', `unsafe release file path: ${path}`)
  }
}

/**
 * Read and fully verify a packed release directory. This is the conversion
 * gate used by both local and SSH publishing: nothing reaches
 * `releases/<digest>` or a remote host before this succeeds.
 */
export function readGatewayReleaseManifest(directory: string): GatewayReleaseManifest {
  const root = resolve(directory)
  let info
  try {
    info = lstatSync(root)
  } catch {
    throw new GatewayReleaseError('RELEASE_MISSING', `gateway release directory is missing: ${root}`)
  }
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new GatewayReleaseError('RELEASE_INVALID', `gateway release is not a directory: ${root}`)
  }
  let raw: string
  try {
    raw = readFileSync(join(root, 'manifest.json'), 'utf8')
  } catch {
    throw new GatewayReleaseError('RELEASE_MISSING', `gateway release has no manifest.json: ${root}`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new GatewayReleaseError('RELEASE_INVALID', 'gateway manifest.json is not valid JSON')
  }
  const result = gatewayReleaseManifestSchema.safeParse(parsed)
  if (!result.success) {
    throw new GatewayReleaseError(
      'RELEASE_INVALID',
      `gateway release manifest is invalid: ${result.error.issues
        .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
        .join('; ')}`,
    )
  }
  const manifest = result.data
  const seen = new Set<string>()
  for (const file of manifest.files) {
    assertSafePath(file.path)
    if (file.path === 'manifest.json') {
      throw new GatewayReleaseError('RELEASE_INVALID', 'manifest.json must not be listed')
    }
    if (seen.has(file.path)) {
      throw new GatewayReleaseError('RELEASE_INVALID', `duplicate release file: ${file.path}`)
    }
    seen.add(file.path)
    const absolute = join(root, file.path.split('/').join(sep))
    let stat
    try {
      stat = lstatSync(absolute)
    } catch {
      throw new GatewayReleaseError('RELEASE_FILE_MISMATCH', `release file is missing: ${file.path}`)
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new GatewayReleaseError(
        'RELEASE_SYMLINK',
        `release file is not a regular file: ${file.path}`,
      )
    }
    if (stat.size !== file.size || sha256File(absolute) !== file.sha256 || modeOf(absolute) !== file.mode) {
      throw new GatewayReleaseError(
        'RELEASE_FILE_MISMATCH',
        `release file does not match the manifest: ${file.path}`,
      )
    }
  }
  const actual = sorted(walkFiles(root).filter((file) => file.path !== 'manifest.json'))
  const declaredFiles = sorted(manifest.files)
  if (actual.length !== declaredFiles.length) {
    throw new GatewayReleaseError(
      'RELEASE_FILE_MISMATCH',
      `release contains ${actual.length} files, the manifest lists ${manifest.files.length}`,
    )
  }
  for (const [index, file] of actual.entries()) {
    const declared = declaredFiles[index]
    if (declared === undefined || declared.path !== file.path) {
      throw new GatewayReleaseError(
        'RELEASE_FILE_MISMATCH',
        `release file set does not match the manifest at ${file.path}`,
      )
    }
  }
  for (const entry of [manifest.entry.node, manifest.entry.gateway, manifest.entry.unit]) {
    if (!seen.has(entry)) {
      throw new GatewayReleaseError('RELEASE_INVALID', `release entry is missing: ${entry}`)
    }
  }
  if (gatewayTreeDigest(actual) !== manifest.treeDigest) {
    throw new GatewayReleaseError(
      'RELEASE_DIGEST_MISMATCH',
      'gateway release tree digest does not match the manifest',
    )
  }
  const { releaseDigest, ...body } = manifest
  if (gatewayManifestDigest(body) !== releaseDigest) {
    throw new GatewayReleaseError(
      'RELEASE_DIGEST_MISMATCH',
      'gateway manifest releaseDigest does not match its canonical body',
    )
  }
  return manifest
}

/**
 * One compatibility decision shared by explicit rollback, the SSH/managed
 * evidence path and upgrade auto-recovery: the release being left must declare
 * the digest being switched to. An empty or absent list never exempts; the
 * manifest is never rewritten in place (repack with `--compatible` instead).
 */
export function assertGatewayCompatibleEdge(input: {
  readonly fromManifest:
    | { readonly releaseDigest: string; readonly compatibleUpTo: readonly string[] }
    | undefined
  readonly toDigest: string | undefined
}): string {
  if (input.fromManifest === undefined) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      'the current release manifest is missing; the target digest cannot be proven compatible',
    )
  }
  if (input.toDigest === undefined || !DIGEST.test(input.toDigest)) {
    throw new GatewayReleaseError('ROLLBACK_INCOMPATIBLE', 'the target release digest is missing')
  }
  if (!input.fromManifest.compatibleUpTo.includes(input.toDigest)) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      `release ${input.fromManifest.releaseDigest} does not declare ${input.toDigest} as compatible`,
    )
  }
  return input.toDigest
}

/** Extract the digest from a `releases/<digest>` symlink target. */
export function digestFromReleaseLink(link: string | null): string | undefined {
  if (link === null) return undefined
  return /^releases\/([a-f0-9]{64})$/.exec(link)?.[1]
}

/**
 * Read one installed `releases/<digest>` directory and fully verify its
 * manifest and tree. Any missing/corrupt/mismatched evidence fails as
 * `ROLLBACK_INCOMPATIBLE`; a partial release is never treated as compatible.
 */
export function readVerifiedGatewayRelease(
  layout: InstallLayout,
  digest: string,
): GatewayReleaseManifest {
  if (!DIGEST.test(digest)) {
    throw new GatewayReleaseError('ROLLBACK_INCOMPATIBLE', 'the release digest is malformed')
  }
  let manifest: GatewayReleaseManifest
  try {
    manifest = readGatewayReleaseManifest(join(layout.releasesDir, digest))
  } catch (error) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      `release ${digest} is missing or corrupt: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
  if (manifest.releaseDigest !== digest) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      `release directory ${digest} contains manifest ${manifest.releaseDigest}`,
    )
  }
  return manifest
}

/**
 * Read and verify the actually deployed `current`/`previous` releases in a
 * local-managed HOME. Both links must still match the frozen digests recorded
 * on the gateway row, and the current manifest must declare the previous
 * digest compatible before any pointer is moved.
 */
export async function readHomeRollbackEvidence(input: {
  readonly home: string
  readonly expectedCurrentDigest: string | undefined
  readonly expectedTargetDigest: string | undefined
}): Promise<{ readonly current: GatewayReleaseManifest; readonly target: GatewayReleaseManifest }> {
  const layout = gatewayInstallLayout(input.home)
  const actualCurrent = digestFromReleaseLink(await readReleaseLink(layout.currentLink))
  const actualPrevious = digestFromReleaseLink(await readReleaseLink(layout.previousLink))
  if (
    input.expectedCurrentDigest === undefined ||
    actualCurrent !== input.expectedCurrentDigest
  ) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      `the deployed current release (${actualCurrent ?? 'none'}) does not match the recorded ${input.expectedCurrentDigest ?? 'none'}`,
    )
  }
  if (
    input.expectedTargetDigest === undefined ||
    actualPrevious !== input.expectedTargetDigest
  ) {
    throw new GatewayReleaseError(
      'ROLLBACK_INCOMPATIBLE',
      `the deployed previous release (${actualPrevious ?? 'none'}) does not match the recorded ${input.expectedTargetDigest ?? 'none'}`,
    )
  }
  const current = readVerifiedGatewayRelease(layout, actualCurrent)
  const target = readVerifiedGatewayRelease(layout, actualPrevious)
  assertGatewayCompatibleEdge({ fromManifest: current, toDigest: target.releaseDigest })
  return { current, target }
}

export interface PackGatewayReleaseOptions {
  readonly directory: string
  /** Portable Node binary (defaults to the current executable). */
  readonly nodePath?: string
  /** Built `packages/gateway` directory (`lib/`, `app/`, `assets/`). */
  readonly gatewayDir: string
  readonly id?: string
  readonly compatibleUpTo?: readonly string[]
  readonly minimumGlibc?: string
}

function copyTree(from: string, to: string): void {
  const seen = new Set<string>()
  const walk = (source: string, destination: string): void => {
    const info = statSync(source)
    if (info.isDirectory()) {
      const key = resolve(source)
      if (seen.has(key)) return
      seen.add(key)
      mkdirSync(destination, { recursive: true, mode: 0o700 })
      for (const entry of readdirSync(source)) walk(join(source, entry), join(destination, entry))
      chmodSync(destination, info.mode & 0o777)
      return
    }
    if (!info.isFile()) {
      throw new GatewayReleaseError('RELEASE_INVALID', `unsupported source file: ${source}`)
    }
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    cpSync(source, destination, { force: true })
    chmodSync(destination, info.mode & 0o777)
  }
  walk(from, to)
}

/**
 * Pack a gateway release from local artifacts only. Nothing is downloaded;
 * missing build output or an unpinned Node fails closed.
 */
export function packGatewayRelease(options: PackGatewayReleaseOptions): GatewayReleaseManifest {
  const root = resolve(options.directory)
  const gatewayDir = resolve(options.gatewayDir)
  const nodePath = resolve(options.nodePath ?? process.execPath)
  const libDir = join(gatewayDir, 'lib')
  const appPath = join(gatewayDir, 'app', 'gateway.mjs')
  const unitPath = join(gatewayDir, 'assets', 'starhive-gateway.service')
  for (const required of [nodePath, join(libDir, 'index.js'), appPath, unitPath]) {
    if (!existsSync(required)) {
      throw new GatewayReleaseError(
        'RELEASE_MISSING',
        `gateway pack input is missing: ${required} (build the gateway package first)`,
      )
    }
  }
  mkdirSync(root, { recursive: true, mode: 0o700 })
  chmodSync(root, 0o700)

  mkdirSync(join(root, 'runtime', 'node', 'bin'), { recursive: true, mode: 0o700 })
  cpSync(nodePath, join(root, 'runtime', 'node', 'bin', 'node'), { force: true })
  chmodSync(join(root, 'runtime', 'node', 'bin', 'node'), 0o755)

  copyTree(libDir, join(root, 'lib'))
  mkdirSync(join(root, 'app'), { recursive: true, mode: 0o700 })
  cpSync(appPath, join(root, 'app', 'gateway.mjs'), { force: true })
  chmodSync(join(root, 'app', 'gateway.mjs'), 0o755)
  mkdirSync(join(root, 'assets'), { recursive: true, mode: 0o700 })
  cpSync(unitPath, join(root, 'assets', 'starhive-gateway.service'), { force: true })
  chmodSync(join(root, 'assets', 'starhive-gateway.service'), 0o644)
  // The packer output is converted through the same verified item→release
  // path as WP07 toolchain manifests. The conversion adds the ESM marker
  // (`package.json`) to the verified tree.
  const packed = walkFiles(root).filter((file) => file.path !== 'manifest.json')
  const node = packed.find((file) => file.path === 'runtime/node/bin/node')
  if (node === undefined) {
    throw new GatewayReleaseError('RELEASE_INVALID', 'packed release has no runtime/node/bin/node')
  }
  const gatewayFiles = packed.filter(
    (file) =>
      file.path.startsWith('lib/') ||
      file.path.startsWith('app/') ||
      file.path.startsWith('assets/'),
  )
  return gatewayReleaseFromToolchainManifest({
    directory: root,
    manifest: {
      items: [
        { id: 'node', files: [node] },
        { id: 'gateway', files: gatewayFiles },
      ],
    },
    ...(options.id === undefined ? {} : { id: options.id }),
    ...(options.compatibleUpTo === undefined ? {} : { compatibleUpTo: options.compatibleUpTo }),
    ...(options.minimumGlibc === undefined ? {} : { minimumGlibc: options.minimumGlibc }),
  })
}

/**
 * Convert a WP07 `ToolchainManifest` item tree into the gateway release shape.
 *
 * The packer output is not trusted implicitly: every listed item file must be
 * present with the declared sha/size/mode and stay under an allowed gateway
 * root. Device-only items (tmux, Claude/Codex, broker host/plugins, launcher)
 * are rejected rather than silently shipped.
 */
export function gatewayReleaseFromToolchainManifest(input: {
  readonly directory: string
  readonly manifest: {
    readonly items: readonly {
      readonly id: string
      readonly files?: readonly {
        readonly path: string
        readonly sha256: string
        readonly size: number
        readonly mode: string
      }[]
    }[]
  }
  readonly id?: string
  readonly compatibleUpTo?: readonly string[]
  readonly minimumGlibc?: string
}): GatewayReleaseManifest {
  const root = resolve(input.directory)
  const allowedRoots = ['runtime/node/', 'app/', 'lib/', 'assets/']
  const files: FileRecord[] = []
  const seen = new Set<string>()
  for (const item of input.manifest.items) {
    if (item.files === undefined || item.files.length === 0) {
      throw new GatewayReleaseError(
        'RELEASE_INVALID',
        `toolchain item "${item.id}" has no file list; gateway releases accept file items only`,
      )
    }
    for (const file of item.files) {
      assertSafePath(file.path)
      if (!allowedRoots.some((prefix) => file.path.startsWith(prefix))) {
        throw new GatewayReleaseError(
          'RELEASE_INVALID',
          `toolchain file "${file.path}" is outside the gateway release layout`,
        )
      }
      if (seen.has(file.path)) {
        throw new GatewayReleaseError('RELEASE_INVALID', `duplicate release file: ${file.path}`)
      }
      seen.add(file.path)
      const absolute = join(root, file.path.split('/').join(sep))
      const info = lstatSync(absolute)
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new GatewayReleaseError('RELEASE_INVALID', `release file is not regular: ${file.path}`)
      }
      if (info.size !== file.size || sha256File(absolute) !== file.sha256 || modeOf(absolute) !== file.mode) {
        throw new GatewayReleaseError(
          'RELEASE_FILE_MISMATCH',
          `toolchain file does not match its record: ${file.path}`,
        )
      }
      files.push({ ...file })
    }
  }
  // ESM marker: the copied lib/*.js files stay ES modules when launched from
  // the release root. It is part of the verified tree, not an afterthought.
  if (!seen.has('package.json')) {
    const packagePath = join(root, 'package.json')
    writeFileSync(
      packagePath,
      `${JSON.stringify({ name: '@starhive/gateway', private: true, type: 'module' }, null, 2)}\n`,
      { mode: 0o600 },
    )
    chmodSync(packagePath, 0o600)
    files.push({
      path: 'package.json',
      sha256: sha256File(packagePath),
      size: statSync(packagePath).size,
      mode: modeOf(packagePath),
    })
    seen.add('package.json')
  }
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  const body: Omit<GatewayReleaseManifest, 'releaseDigest'> = {
    schemaVersion: 1,
    id: input.id ?? `starhive-gateway-${arch}`,
    target: {
      os: 'linux',
      arch,
      libc: 'glibc',
      minimumGlibc: input.minimumGlibc ?? '2.28',
    },
    entry: {
      node: 'runtime/node/bin/node',
      gateway: 'app/gateway.mjs',
      unit: 'assets/starhive-gateway.service',
    },
    treeDigest: gatewayTreeDigest(files),
    files: sorted(files),
    compatibleUpTo: [...(input.compatibleUpTo ?? [])],
  }
  const manifest: GatewayReleaseManifest = {
    ...body,
    releaseDigest: gatewayManifestDigest(body),
  }
  writeFileSync(join(root, 'manifest.json'), `${canonicalJson(manifest)}\n`, { mode: 0o600 })
  chmodSync(join(root, 'manifest.json'), 0o600)
  return readGatewayReleaseManifest(root)
}

export interface PublishedGatewayRelease {
  readonly layout: InstallLayout
  readonly manifest: GatewayReleaseManifest
  readonly directory: string
  readonly created: boolean
}

/**
 * Validate a packed directory and publish it immutably into the target HOME's
 * `releases/<digest>` (idempotent for identical trees).
 */
export async function publishReleaseToHome(input: {
  readonly home: string
  readonly releaseDirectory: string
}): Promise<PublishedGatewayRelease> {
  const manifest = readGatewayReleaseManifest(input.releaseDirectory)
  const layout = gatewayInstallLayout(input.home)
  await ensureInstallLayout(layout)
  const published = await publishGatewayRelease(layout, {
    digest: manifest.releaseDigest,
    sourceDir: resolve(input.releaseDirectory),
  })
  await verifyGatewayRelease(layout, manifest.releaseDigest)
  return {
    layout,
    manifest,
    directory: published.path,
    created: published.created,
  }
}

/** Write the validated gateway config atomically (0600) inside the layout. */
export async function writeDeploymentConfig(
  layout: InstallLayout,
  config: GatewayConfig,
): Promise<void> {
  const validated = gatewayConfigSchema.parse(config)
  await writeGatewayConfigAtomic(layout.configPath, validated)
}

/** Activate a verified release and return the previous digest. */
export async function activateRelease(
  layout: InstallLayout,
  digest: string,
): Promise<{ current: string; previous: string | null }> {
  await verifyGatewayRelease(layout, digest)
  const activated = await activateGatewayRelease(layout, digest, { verifyTree: true })
  return { current: activated.current, previous: activated.previous }
}

/** Roll `current` back to the verified `previous` release. */
export { writeGatewayIdentity }

export async function rollbackRelease(
  layout: InstallLayout,
): Promise<{ current: string; previous: string | null }> {
  const activated = await rollbackGatewayRelease(layout)
  return { current: activated.current, previous: activated.previous }
}

