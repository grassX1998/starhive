/**
 * Locked broker toolchain release packer (oracle-plan §2.4/§9.1, WP07).
 *
 * Moved from `transport/toolchain.ts` with identical semantics: versions stay
 * pinned, missing artifacts fail closed, the tree digest covers every file and
 * mode, and `releaseDigest` remains the digest of the canonical manifest body
 * (old release identities are unchanged).
 *
 * @module @starhive/control/artifacts/packer
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { releaseManifestDigest, type ReleaseManifest } from './catalog.js'
import {
  LOCKED_TOOLCHAIN,
  TOOLCHAIN_MANIFEST_SCHEMA_VERSION,
  ToolchainError,
  hashTree,
  manifestDigest,
  type ToolchainFileRecord,
  type LauncherTemplates,
  type PackToolchainOptions,
  type ResolveToolchainOptions,
  type ToolchainItemId,
  type ToolchainItemRecord,
  type ToolchainManifest,
  type ToolchainPlan,
  type ToolchainPlanItem,
} from './manifest.js'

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
  // WP14c: the supervisor process entry boot.sh executes. Without it a release
  // installs but can never start (install.ts verifies entry.supervisor).
  if (!existsSync(join(nodePackageDir, 'lib', 'supervisor', 'supervisor.js'))) {
    throw new ToolchainError(
      'TOOLCHAIN_SOURCE_MISSING',
      'packages/node/lib/supervisor/supervisor.js is missing; run the build before packing',
    )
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
    {
      id: 'supervisor',
      kind: 'broker',
      version: '0.0.0',
      source: 'repository build output (supervisor bundle + contracts runtime)',
      required: true,
      installPath: 'runtime/supervisor',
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

  // Supervisor process entry: `boot.sh` runs exactly
  // `runtime/supervisor/supervisor.mjs`. Its bundle keeps contracts external,
  // so the contracts runtime (with zod/schemastery/cosmokit) ships next to it;
  // the bootstrap supervisor release copies only `runtime/supervisor/**`.
  // A plan that supplies its own copy spec (tests/fixtures) is packed by the
  // generic loop above and needs no repository sources.
  const supervisorPlan = planItems.find((item) => item.id === 'supervisor')
  const needsSupervisor =
    supervisorPlan !== undefined &&
    supervisorPlan.copy === undefined &&
    !omit.has('supervisor')
  if (needsSupervisor) {
    if (sources === undefined) {
      throw new ToolchainError(
        'TOOLCHAIN_SOURCE_MISSING',
        'the plan has no plugin sources; build it with resolveToolchainPlan',
      )
    }
    const supervisorDir = join(directory, 'runtime', 'supervisor')
    mkdirSync(supervisorDir, { recursive: true, mode: 0o700 })
    const bundle = join(sources.nodePackageDir, 'lib', 'supervisor', 'supervisor.js')
    if (!existsSync(bundle)) {
      throw new ToolchainError(
        'TOOLCHAIN_SOURCE_MISSING',
        'packages/node/lib/supervisor/supervisor.js is missing; run the build before packing',
      )
    }
    cpSync(bundle, join(supervisorDir, 'supervisor.mjs'), { force: true })
    chmodSync(join(supervisorDir, 'supervisor.mjs'), 0o644)
    const supervisorModules = join(supervisorDir, 'node_modules')
    mkdirSync(join(supervisorModules, '@starhive'), { recursive: true, mode: 0o700 })
    copyTree(
      join(sources.contractsDir, 'lib'),
      join(supervisorModules, '@starhive', 'contracts', 'lib'),
    )
    cpSync(
      join(sources.contractsDir, 'package.json'),
      join(supervisorModules, '@starhive', 'contracts', 'package.json'),
    )
    copyTree(sources.zodDir, join(supervisorModules, 'zod'))
    copyTree(sources.schemasteryDir, join(supervisorModules, '@deepseek-ai', 'schemastery'))
    copyTree(sources.cosmokitDir, join(supervisorModules, '@deepseek-ai', 'cosmokit'))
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

/** Options for the WP07 toolchain → device `ReleaseManifest` conversion. */
interface DeviceReleaseManifestOptions {
  readonly directory: string
  readonly manifest: ToolchainManifest
  /** Defaults to `runtime/node/node` and `runtime/supervisor/supervisor.mjs`. */
  readonly entry?: { readonly node: string; readonly supervisor: string }
  readonly minimumGlibc?: string
}

/**
 * Convert a packed toolchain tree into the flat device release manifest
 * (`@starhive/node/bootstrap/manifest` schema v1) that the artifacts catalog,
 * `publishRelease` and the device bootstrap consume.
 *
 * Item digests are re-verified while flattening, modes are normalised to the
 * four-digit shape (`0644`) and the resulting `manifest.json` replaces the
 * packer's toolchain manifest in the release directory, so the directory is
 * directly publishable/installable. `releaseDigest` is the device identity and
 * therefore differs from the toolchain manifest digest.
 */
export function releaseManifestFromToolchain(
  options: DeviceReleaseManifestOptions,
): ReleaseManifest {
  const directory = resolve(options.directory)
  const entry = options.entry ?? {
    node: 'runtime/node/node',
    supervisor: 'runtime/supervisor/supervisor.mjs',
  }
  const files: Array<{
    readonly path: string
    readonly sha256: string
    readonly size: number
    readonly mode: string
  }> = []
  const seen = new Set<string>()
  for (const item of options.manifest.items) {
    if (item.kind === 'system') continue
    if (item.installPath === undefined) continue
    const tree = hashTree(join(directory, item.installPath))
    if (item.sha256 !== undefined && tree.sha256 !== item.sha256) {
      throw new ToolchainError(
        'TOOLCHAIN_DIGEST_MISMATCH',
        `packed item ${item.id} does not match its manifest digest`,
      )
    }
    for (const file of tree.files) {
      const relative = file.path.startsWith('./') ? file.path.slice(2) : file.path
      const path = `${item.installPath}/${relative}`.replace(/\/+/g, '/')
      if (seen.has(path)) {
        throw new ToolchainError('TOOLCHAIN_SOURCE_MISSING', `duplicate release file: ${path}`)
      }
      seen.add(path)
      files.push({
        path,
        sha256: file.sha256,
        size: file.size,
        mode: `0${file.mode}`.slice(-4),
      })
    }
  }
  for (const required of [entry.node, entry.supervisor]) {
    if (!seen.has(required)) {
      throw new ToolchainError(
        'TOOLCHAIN_SOURCE_MISSING',
        `packed release is missing the runtime entry ${required}`,
      )
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  const body = {
    schemaVersion: 1 as const,
    target: {
      os: 'linux' as const,
      arch: (options.manifest.target.arch === 'arm64' ? 'arm64' : 'x64') as 'x64' | 'arm64',
      libc: 'glibc' as const,
      minimumGlibc: options.minimumGlibc ?? '2.28',
    },
    entry,
    // Carry the packer's `--compatible` decision into the device manifest so
    // control can gate rollbacks from what the device actually consumes. An
    // empty matrix is omitted to keep old release digests stable.
    ...(options.manifest.compatibleUpTo.length === 0
      ? {}
      : { compatibleUpTo: [...options.manifest.compatibleUpTo] }),
    files,
  }
  const manifest: ReleaseManifest = {
    ...body,
    releaseDigest: releaseManifestDigest(body),
  }
  writePrivate(join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

