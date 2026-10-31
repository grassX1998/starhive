#!/usr/bin/env node
/**
 * Pack a locked broker release (oracle-plan §2.4/§9.1, WP05/WP07).
 *
 * Stable entry: the implementation lives in `control/artifacts`; this script
 * keeps the version lock, tree digest and `compatibleUpTo` semantics.
 *
 * Local-first: portable Node, Claude Code, Codex and the DSH host are copied
 * from their verified local installs. A missing or version-mismatched artifact
 * fails closed; nothing is downloaded and no `latest` is installed.
 *
 * Usage:
 *   node scripts/toolchain-pack.mjs --out .tmp/release-broker \
 *     [--compatible <previous-release-digest>] [--dsh <dir>] [--node <bin>]
 *
 * The printed `releaseDigest` is what a deployment operation records; pass the
 * previous digest as `--compatible` when the storage schema allows rollback.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

function arg(name, fallback) {
  const at = process.argv.indexOf(name)
  return at === -1 ? fallback : process.argv[at + 1]
}

const out = arg('--out')
if (out === undefined) {
  console.error('usage: node scripts/toolchain-pack.mjs --out <directory> [--device-manifest]')
  process.exit(2)
}
// WP14c: replace the toolchain manifest with the flat device ReleaseManifest
// the artifacts catalog and `install.sh` consume (entry/node+supervisor, files).
const deviceManifest = process.argv.includes('--device-manifest')
const dsh =
  arg('--dsh', process.env.DSH_INSTALL ?? join(homedir(), '.local', 'lib', 'node_modules', '@deepseek-ai', 'dsh'))
if (!existsSync(join(dsh, 'package.json'))) {
  console.error(`DSH host is not available at ${dsh}`)
  process.exit(1)
}
const compatible = arg('--compatible')
const nodePath = arg('--node', process.execPath)
const claudePath = arg(
  '--claude',
  join(homedir(), '.local', 'share', 'claude', 'versions', '2.1.308'),
)
const codexDir = arg(
  '--codex',
  join(homedir(), '.local', 'lib', 'node_modules', '@openai', 'codex'),
)

const toolchain = await import(
  pathToFileURL(join(REPO, 'packages', 'control', 'lib', 'artifacts', 'index.js')).href
)

try {
  const plan = toolchain.resolveToolchainPlan({
    repoRoot: REPO,
    nodePath,
    claudePath,
    codexDir,
    dshDir: dsh,
    ...(compatible === undefined ? {} : { compatibleUpTo: [compatible] }),
  })
  const manifest = toolchain.packToolchainRelease({
    plan,
    directory: resolve(out),
    launch: {
      launcherSource: join(REPO, 'scripts', 'deploy', 'broker-launcher.mjs'),
      runScript: join(REPO, 'scripts', 'deploy', 'run.sh'),
      serviceUnit: join(REPO, 'scripts', 'deploy', 'starhive-broker.service'),
      profileDir: join(REPO, 'scripts', 'deploy', 'profile'),
    },
  })
  const manifestPath = join(resolve(out), 'manifest.json')
  const written = JSON.parse(readFileSync(manifestPath, 'utf8'))
  if (written.releaseDigest !== manifest.releaseDigest) {
    console.error('packed manifest digest did not round-trip')
    process.exit(1)
  }
  console.log(`release: ${resolve(out)}`)
  console.log(`releaseDigest: ${manifest.releaseDigest}`)
  let deviceRelease
  if (deviceManifest) {
    deviceRelease = toolchain.releaseManifestFromToolchain({
      directory: resolve(out),
      manifest: written,
    })
    console.log(`deviceReleaseDigest: ${deviceRelease.releaseDigest}`)
    console.log(`deviceReleaseFiles: ${deviceRelease.files.length}`)
  }
  for (const item of manifest.items) {
    console.log(`item: ${item.id} ${item.version} ${item.sha256 ?? 'system'}`)
  }
} catch (error) {
  console.error(`pack failed: ${error instanceof Error ? error.message : 'unknown'}`)
  process.exit(1)
}
