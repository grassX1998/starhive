/**
 * Locked broker toolchain manifest and release packer (oracle-plan §2.4/§8,
 * WP05).
 *
 * A deployment release is assembled **before** any SSH traffic: the control
 * host copies the verified portable Node runtime, the DSH host plus the five
 * node plugins, the launcher and (when present) the locked Claude/Codex CLIs
 * into one directory, then records every file's SHA-256 and mode in a manifest.
 * `releaseDigest` is the SHA-256 of that canonical manifest, so the remote
 * `verifying` phase can reject a truncated or altered upload without executing
 * anything.
 *
 * tmux uses the **system-first** strategy authorized for this work package:
 * the target's own tmux is probed and must be >= 3.2; the isolated tmux 3.4
 * build remains a P1 item. A missing or older tmux fails the deployment with
 * `TOOLCHAIN_UNAVAILABLE`; no `latest` is ever installed.
 *
 * Artifact provenance is local-first. When a locked local artifact is missing
 * the packer fails closed (`TOOLCHAIN_UNAVAILABLE`); it never substitutes a
 * different version. Download descriptors may be recorded for WP11, but the
 * packer only fetches when explicitly given `downloads` and always checks the
 * pinned SHA-256 before use.
 *
 * @module @starhive/control/transport/toolchain
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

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

/** A locked version line printed by a CLI (`v22.22.0`, `tmux 3.4`). */
function firstVersion(value: string): string | undefined {
  return /(\d+\.\d+\.\d+)/.exec(value)?.[1]
}

function probeVersion(binary: string, args: readonly string[]): string | undefined {
  try {
    const output = execFileSync(binary, [...args], {
      encoding: 'utf8',
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return firstVersion(output)
  } catch {
    return undefined
  }
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function requireLocked(
  actual: string | undefined,
  locked: string,
  label: string,
  source: string,
): void {
  if (actual === undefined) {
    throw new ToolchainError(
      'TOOLCHAIN_UNAVAILABLE',
      `${label} is not available locally (${source}); refusing to install an unpinned build`,
    )
  }
  if (actual !== locked) {
    throw new ToolchainError(
      'TOOLCHAIN_VERSION_MISMATCH',
      `${label} is ${actual}, the release locks ${locked}`,
    )
  }
}

/** Resolve the installed package directory behind a `require` specifier. */
function resolvePackageDir(fromJson: string, specifier: string): string | undefined {
  try {
    return dirname(createRequire(fromJson).resolve(`${specifier}/package.json`))
  } catch {
    return undefined
  }
}

/**
 * Resolve the locked local artifacts into a pack plan. Missing or mismatched
 * artifacts raise `ToolchainError`; nothing is downloaded implicitly.
 */
export function resolveToolchainPlan(options: ResolveToolchainOptions): ToolchainPlan {
  const repoRoot = resolve(options.repoRoot)
  const nodePath = options.nodePath ?? process.execPath
  const nodeVersion = firstVersion(probeVersion(nodePath, ['--version']) ?? '')
  requireLocked(nodeVersion, LOCKED_TOOLCHAIN.node, 'portable Node', nodePath)

  const claudePath =
    options.claudePath ??
    join(
      process.env.HOME ?? '',
      '.local',
      'share',
      'claude',
      'versions',
      LOCKED_TOOLCHAIN.claude,
    )
  if (!existsSync(claudePath)) {
    throw new ToolchainError(
      'TOOLCHAIN_UNAVAILABLE',
      `Claude Code ${LOCKED_TOOLCHAIN.claude} is not present at the locked local path`,
    )
  }
  requireLocked(
    options.claudeVersion ?? firstVersion(probeVersion(claudePath, ['--version']) ?? ''),
    LOCKED_TOOLCHAIN.claude,
    'Claude Code',
    claudePath,
  )

  const codexDir =
    options.codexDir ??
    join(process.env.HOME ?? '', '.local', 'lib', 'node_modules', '@openai', 'codex')
  if (!existsSync(join(codexDir, 'package.json'))) {
    throw new ToolchainError(
      'TOOLCHAIN_UNAVAILABLE',
      'Codex CLI package is not present at the locked local path',
    )
  }
  const codexManifest = readJson(join(codexDir, 'package.json'))
  requireLocked(
    options.codexVersion ??
      (typeof codexManifest.version === 'string'
        ? firstVersion(codexManifest.version)
        : undefined),
    LOCKED_TOOLCHAIN.codex,
    'Codex CLI',
    codexDir,
  )

  const dshDir = resolve(options.dshDir)
  if (!existsSync(join(dshDir, 'package.json'))) {
    throw new ToolchainError('TOOLCHAIN_UNAVAILABLE', 'DSH host install is not available')
  }
  const dshVersion =
    firstVersion(String(readJson(join(dshDir, 'package.json')).version ?? '')) ?? 'unknown'

  const contractsDir = join(repoRoot, 'packages', 'contracts')
  if (!existsSync(join(contractsDir, 'lib', 'index.js'))) {
    throw new ToolchainError(
      'TOOLCHAIN_SOURCE_MISSING',
      'packages/contracts/lib is missing; run the build before packing',
    )
  }
  const nodePackageDir = join(repoRoot, 'packages', 'node')
  for (const entry of ['core', 'exec', 'agentd', 'tty', 'metrics']) {
    if (!existsSync(join(nodePackageDir, 'lib', entry, 'index.js'))) {
      throw new ToolchainError(
        'TOOLCHAIN_SOURCE_MISSING',
        `packages/node/lib/${entry} is missing; run the build before packing`,
      )
    }
  }

  // Runtime dependencies of the broker packages. `ws` is bundled by tsup;
  // contracts needs zod and the plugin entries import schemastery.
  const contractsJson = join(contractsDir, 'package.json')
  const zodDir = resolvePackageDir(contractsJson, 'zod')
  const schemasteryDir = resolvePackageDir(join(nodePackageDir, 'package.json'), '@deepseek-ai/schemastery')
  if (zodDir === undefined || schemasteryDir === undefined) {
    throw new ToolchainError(
      'TOOLCHAIN_SOURCE_MISSING',
      'broker runtime dependencies (zod/schemastery) are not installed',
    )
  }
  // schemastery imports cosmokit at runtime; a release without it cannot boot.
  const cosmokitDir = resolvePackageDir(join(schemasteryDir, 'package.json'), '@deepseek-ai/cosmokit')
  if (cosmokitDir === undefined) {
    throw new ToolchainError(
      'TOOLCHAIN_SOURCE_MISSING',
      'broker runtime dependency @deepseek-ai/cosmokit is not installed',
    )
  }

  const items: ToolchainPlanItem[] = [
    {
      id: 'node',
      kind: 'runtime',
      version: LOCKED_TOOLCHAIN.node,
      source: options.nodeSource ?? 'local portable node binary',
      required: true,
      installPath: 'runtime/node',
      copy: { from: resolve(nodePath), kind: 'file', to: 'runtime/node/node', executable: true },
    },
    {
      id: 'tmux',
      kind: 'system',
      version: `>=${LOCKED_TOOLCHAIN.tmuxMin}`,
      source: 'target system tmux (system-first strategy; isolated 3.4 build is P1)',
      required: true,
      systemCommand: 'tmux',
    },
    {
      id: 'claude',
      kind: 'cli',
      version: LOCKED_TOOLCHAIN.claude,
      source: 'local Claude Code binary',
      required: true,
      installPath: 'runtime/claude',
      copy: {
        from: resolve(claudePath),
        kind: 'file',
        to: 'runtime/claude/claude',
        executable: true,
      },
    },
    {
      id: 'codex',
      kind: 'cli',
      version: LOCKED_TOOLCHAIN.codex,
      source: 'local Codex CLI npm package',
      required: true,
      installPath: 'runtime/codex',
      copy: { from: resolve(codexDir), kind: 'dir', to: 'runtime/codex' },
    },
    {
      id: 'broker-host',
      kind: 'broker',
      version: dshVersion,
      source: 'local DSH host install',
      required: true,
      installPath: 'runtime/broker/host',
      copy: { from: dshDir, kind: 'dir', to: 'runtime/broker/host' },
    },
    {
      id: 'broker-plugins',
      kind: 'broker',
      version: '0.0.0',
      source: 'repository build output (contracts + node five-plugin lib)',
      required: true,
      installPath: 'node_modules',
    },
  ]

  const plan: ToolchainPlan = {
    id: `starhive-toolchain-${LOCKED_TOOLCHAIN.node}-${LOCKED_TOOLCHAIN.claude}-${LOCKED_TOOLCHAIN.codex}`,
    target: {
      os: 'linux',
      arch: process.arch === 'x64' ? 'x64' : process.arch,
      libc: 'glibc',
      tmuxMinVersion: LOCKED_TOOLCHAIN.tmuxMin,
    },
    items,
    compatibleUpTo: [...(options.compatibleUpTo ?? [])],
  }

  // Stash the plugin source directories on the item metadata for the packer.
  plugged.set(plan, {
    contractsDir,
    nodePackageDir,
    zodDir,
    schemasteryDir,
    cosmokitDir,
  })
  return plan
}

interface PluginSources {
  readonly contractsDir: string
  readonly nodePackageDir: string
  readonly zodDir: string
  readonly schemasteryDir: string
  readonly cosmokitDir: string
}

/** Packer-only side table; kept out of the serializable plan. */
const plugged = new WeakMap<ToolchainPlan, PluginSources>()

/**
 * Copy a directory tree as regular files/links, dereferencing every symlink.
 *
 * A release must be self-contained and verifiable; `fs.cpSync({dereference})`
 * can leave absolute `.bin` links behind (npm/pnpm layouts), and the staging
 * verifier rejects any symlink. Walking explicitly resolves each link to its
 * target content and skips broken/cyclic links.
 */
function copyTree(from: string, to: string): void {
  const seen = new Set<string>()
  const walk = (source: string, destination: string): void => {
    let stats
    try {
      stats = statSync(source)
    } catch {
      return
    }
    if (stats.isDirectory()) {
      const real = realpathSync(source)
      if (seen.has(real)) return
      seen.add(real)
      mkdirSync(destination, { recursive: true, mode: 0o700 })
      for (const entry of readdirSync(source, { withFileTypes: true })) {
        walk(join(source, entry.name), join(destination, entry.name))
      }
      chmodSync(destination, stats.mode & 0o777)
      return
    }
    if (!stats.isFile()) return
    let real: string
    try {
      real = realpathSync(source)
    } catch {
      return
    }
    cpSync(real, destination, { force: true })
    chmodSync(destination, stats.mode & 0o777)
  }
  walk(from, to)
}

function copyFileExecutable(from: string, to: string): void {
  cpSync(from, to, { force: true })
  chmodSync(to, 0o755)
}

function writePrivate(path: string, value: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, value, { mode })
  chmodSync(path, mode)
}

/**
 * Materialize a release directory and write its manifest.
 *
 * The manifest digest covers every packed file and its mode. The caller passes
 * this directory to the SSH adapter, which uploads it unchanged; the remote
 * verifier recomputes the same tree digest before installing.
 */
export function packToolchainRelease(options: PackToolchainOptions): ToolchainManifest {
  const plan = options.plan
  const directory = resolve(options.directory)
  const omit = new Set(options.omit ?? [])
  const planItems = [...plan.items]
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  chmodSync(directory, 0o700)

  for (const item of planItems) {
    if (omit.has(item.id) || item.copy === undefined) continue
    const destination = join(directory, item.copy.to)
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
    if (item.copy.kind === 'dir') {
      copyTree(item.copy.from, destination)
    } else if (item.copy.executable === true) {
      copyFileExecutable(item.copy.from, destination)
    } else {
      cpSync(item.copy.from, destination, { force: true })
    }
  }

  // Broker packages: bare imports from the launcher resolve here.
  const sources = plugged.get(plan)
  const needsPlugins =
    planItems.some((item) => item.id === 'broker-plugins') && !omit.has('broker-plugins')
  if (needsPlugins) {
    if (sources === undefined) {
      throw new ToolchainError(
        'TOOLCHAIN_SOURCE_MISSING',
        'the plan has no plugin sources; build it with resolveToolchainPlan',
      )
    }
    const modules = join(directory, 'node_modules')
    mkdirSync(join(modules, '@starhive'), { recursive: true, mode: 0o700 })
    copyTree(join(sources.contractsDir, 'lib'), join(modules, '@starhive', 'contracts', 'lib'))
    cpSync(join(sources.contractsDir, 'package.json'), join(modules, '@starhive', 'contracts', 'package.json'))
    const nodeLibDir = join(sources.nodePackageDir, 'lib')
    for (const entry of ['core', 'exec', 'agentd', 'tty', 'metrics']) {
      copyTree(
        join(nodeLibDir, entry),
        join(modules, '@starhive', 'node', 'lib', entry),
      )
    }
    // tsup emits shared chunks at the lib root; plugin entries import them as
    // `../chunk-*.js`, so a release that copies only the entry directories
    // cannot boot (observed as ERR_MODULE_NOT_FOUND in the broker journal).
    for (const entry of readdirSync(nodeLibDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      cpSync(join(nodeLibDir, entry.name), join(modules, '@starhive', 'node', 'lib', entry.name), {
        force: true,
      })
    }
    cpSync(join(sources.nodePackageDir, 'package.json'), join(modules, '@starhive', 'node', 'package.json'))
    copyTree(sources.zodDir, join(modules, 'zod'))
    copyTree(sources.schemasteryDir, join(modules, '@deepseek-ai', 'schemastery'))
    copyTree(sources.cosmokitDir, join(modules, '@deepseek-ai', 'cosmokit'))
  }

  // Launcher templates (sources are repository files, never user data).
  const launcherDir = join(directory, 'runtime', 'launcher')
  mkdirSync(launcherDir, { recursive: true, mode: 0o700 })
  if (options.launch.fixture !== true) {
    cpSync(options.launch.launcherSource, join(launcherDir, 'launcher.mjs'))
  }
  copyFileExecutable(options.launch.runScript, join(launcherDir, 'run.sh'))
  if (options.launch.serviceUnit !== undefined) {
    cpSync(options.launch.serviceUnit, join(launcherDir, 'starhive-broker.service'))
  }
  copyTree(options.launch.profileDir, join(launcherDir, 'profile'))

  if (omit.has('launcher') === false) {
    planItems.push({
      id: 'launcher',
      kind: 'launcher',
      version: '1',
      source: 'repository launcher templates',
      required: true,
      installPath: 'runtime/launcher',
    })
  }

  const items: ToolchainItemRecord[] = []
  for (const item of planItems) {
    if (omit.has(item.id)) continue
    if (item.kind === 'system') {
      items.push({
        id: item.id,
        kind: item.kind,
        version: item.version,
        source: item.source,
        required: item.required,
      })
      continue
    }
    if (item.installPath === undefined) continue
    const packed = join(directory, item.installPath)
    const tree = hashTree(packed)
    items.push({
      id: item.id,
      kind: item.kind,
      version: item.version,
      source: item.source,
      installPath: item.installPath,
      sha256: tree.sha256,
      fileCount: tree.fileCount,
      size: tree.size,
      // File lists stay out of the manifest body (the tree digest already
      // covers them) so a DSH host with thousands of files stays bounded.
      required: item.required,
    })
  }

  const body = {
    schemaVersion: TOOLCHAIN_MANIFEST_SCHEMA_VERSION,
    id: plan.id,
    target: plan.target,
    items,
    compatibleUpTo: plan.compatibleUpTo,
  }
  const manifest: ToolchainManifest = {
    ...body,
    releaseDigest: manifestDigest(body),
    createdAt: new Date(options.now?.() ?? Date.now()).toISOString(),
  }
  writePrivate(join(directory, 'manifest.json'), JSON.stringify(manifest, null, 2))
  return manifest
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

/** Where the registry gets manifests: one release directory or explicit rows. */
export interface ToolchainRegistryOptions {
  /** Packed release directory containing `manifest.json` (WP05 output). */
  readonly directory?: string
  /** Explicitly registered manifests (tests / multi-release control hosts). */
  readonly manifests?: readonly ToolchainManifest[]
}

/**
 * Read-only inventory of packed releases.
 *
 * `devices/manifests` and enrollment defaults read this registry instead of
 * reaching for a filesystem path directly. A single control host normally has
 * one release directory; additional manifests can be registered explicitly.
 */
export class ToolchainRegistry {
  readonly #manifests = new Map<string, ToolchainManifest>()

  constructor(options: ToolchainRegistryOptions = {}) {
    for (const manifest of options.manifests ?? []) this.register(manifest)
    if (options.directory !== undefined) this.register(readToolchainManifest(options.directory))
  }

  register(manifest: ToolchainManifest): void {
    this.#manifests.set(manifest.id, manifest)
  }

  list(): ToolchainManifest[] {
    return [...this.#manifests.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  }

  get(id: string): ToolchainManifest | undefined {
    return this.#manifests.get(id)
  }

  /** First registered manifest; callers fall back to the synthetic default. */
  defaultManifest(): ToolchainManifest | undefined {
    return this.list()[0]
  }

  defaultId(): string | undefined {
    return this.defaultManifest()?.id
  }
}

/** Recompute every packed item; returns the mismatching item ids. */
export function verifyReleaseDirectory(
  directory: string,
  manifest: ToolchainManifest,
): string[] {
  const mismatched: string[] = []
  for (const item of manifest.items) {
    if (item.kind === 'system' || item.installPath === undefined) continue
    try {
      const tree = hashTree(join(directory, item.installPath))
      if (tree.sha256 !== item.sha256) mismatched.push(item.id)
    } catch {
      mismatched.push(item.id)
    }
  }
  return mismatched
}

/** Item lookup helper for the adapter. */
export function toolchainItem(
  manifest: ToolchainManifest,
  id: ToolchainItemId,
): ToolchainItemRecord | undefined {
  return manifest.items.find((item) => item.id === id)
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}
