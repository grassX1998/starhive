#!/usr/bin/env node
/**
 * Pack the portable bootstrap artifact (gateway-plan §2.1, WP05).
 *
 * Local-first and fail-closed: the portable Node binary comes from this host
 * (`--node`, default `process.execPath`), the client bundle is built from this
 * checkout, and every asset is read from the repo. Nothing is downloaded and no
 * `latest` is substituted. The output is a gzipped tar with an embedded
 * canonical `manifest.json` plus a `.sha256` sidecar.
 *
 * Usage:
 *   node scripts/bootstrap-pack.mjs --out .tmp/bootstrap
 *     [--node /path/to/node] [--minimum-glibc 2.28]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const TARGET_MIB = 64

function arg(name, fallback) {
  const at = process.argv.indexOf(name)
  return at === -1 ? fallback : process.argv[at + 1]
}

const out = arg('--out')
if (out === undefined) {
  console.error('usage: node scripts/bootstrap-pack.mjs --out <directory> [--node <bin>]')
  process.exit(2)
}
const outDir = resolve(out)
const nodePath = resolve(arg('--node', process.execPath))
const minimumGlibc = arg('--minimum-glibc', '2.28')
if (!/^\d+\.\d+$/.test(minimumGlibc)) {
  console.error('invalid --minimum-glibc')
  process.exit(2)
}
if (!existsSync(nodePath)) {
  console.error(`portable Node is not available at ${nodePath}`)
  process.exit(1)
}
const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : undefined
if (arch === undefined) {
  console.error(`unsupported host architecture: ${process.arch}`)
  process.exit(1)
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key])
    return sorted
  }
  return value
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function walk(root, prefix = '', out = []) {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    const stat = statSync(join(root, relative))
    if (stat.isDirectory()) walk(root, relative, out)
    else if (stat.isFile()) out.push(relative)
    else throw new Error(`unsupported file type: ${relative}`)
  }
  return out
}

function modeString(path) {
  const mode = statSync(path).mode & 0o777
  return `0${mode.toString(8).padStart(3, '0')}`
}

async function bundleClient(destination) {
  let build
  try {
    ;({ build } = await import('tsup'))
  } catch {
    throw new Error('tsup is required to pack the bootstrap artifact (pnpm install)')
  }
  await build({
    entry: { bootstrap: join(REPO, 'packages/node/src/bootstrap/cli.ts') },
    outDir: destination,
    format: ['esm'],
    platform: 'node',
    target: 'node22',
    bundle: true,
    dts: false,
    clean: true,
    sourcemap: false,
    removeNodeProtocol: false,
    outExtension: () => ({ js: '.mjs' }),
    // The device has no node_modules: bundle every package import except Node
    // builtins (esbuild keeps those external for `platform: 'node'`).
    noExternal: [/.*/],
    silent: true,
    esbuildOptions(options) {
      options.alias = {
        ...(options.alias ?? {}),
        '@starhive/contracts': join(REPO, 'packages/contracts/src/index.ts'),
      }
    },
  })
}

const work = join(outDir, `.bootstrap-work-${process.pid}`)
rmSync(work, { recursive: true, force: true })
mkdirSync(work, { recursive: true })

try {
  const runtimeDir = join(work, 'runtime', 'node')
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 })
  copyFileSync(nodePath, join(runtimeDir, 'node'))
  chmodSync(join(runtimeDir, 'node'), 0o755)

  await bundleClient(join(work, 'bootstrap'))
  const entry = join(work, 'bootstrap', 'bootstrap.mjs')
  if (!existsSync(entry)) throw new Error('client bundle was not produced')

  const assetsDir = join(work, 'assets')
  mkdirSync(assetsDir, { recursive: true, mode: 0o700 })
  const assets = [
    ['boot.sh', join(REPO, 'scripts/deploy/supervisor/boot.sh'), 0o755],
    ['starhive-broker.service', join(REPO, 'scripts/deploy/starhive-broker.service'), 0o644],
    [
      'starhive-broker-tmux.service',
      join(REPO, 'scripts/deploy/supervisor/starhive-broker-tmux.service'),
      0o644,
    ],
  ]
  for (const [name, source, mode] of assets) {
    if (!existsSync(source)) throw new Error(`missing asset: ${source}`)
    copyFileSync(source, join(assetsDir, name))
    chmodSync(join(assetsDir, name), mode)
  }

  const files = walk(work)
    .sort()
    .map((path) => ({
      mode: modeString(join(work, path)),
      path,
      sha256: sha256File(join(work, path)),
      size: statSync(join(work, path)).size,
    }))
  const manifest = {
    arch,
    entry: 'bootstrap/bootstrap.mjs',
    files,
    minimumGlibc,
    node: 'runtime/node/node',
    schemaVersion: 1,
  }
  writeFileSync(join(work, 'manifest.json'), JSON.stringify(canonical(manifest)), {
    mode: 0o600,
  })
  chmodSync(join(work, 'manifest.json'), 0o600)

  const tarPath = join(work, '.bootstrap.tar')
  const tar = spawnSync(
    'tar',
    [
      '--sort=name',
      '--mtime=@0',
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-cf',
      tarPath,
      '-C',
      work,
      'assets',
      'bootstrap',
      'manifest.json',
      'runtime',
    ],
    { encoding: 'utf8' },
  )
  if (tar.status !== 0) throw new Error(`tar failed: ${tar.stderr || tar.status}`)
  const archive = gzipSync(readFileSync(tarPath), { level: 9 })

  mkdirSync(outDir, { recursive: true, mode: 0o700 })
  const artifactPath = join(outDir, 'bootstrap.tar.gz')
  writeFileSync(artifactPath, archive, { mode: 0o644 })
  const digest = createHash('sha256').update(archive).digest('hex')
  writeFileSync(join(outDir, 'bootstrap.tar.gz.sha256'), `${digest}  bootstrap.tar.gz\n`, {
    mode: 0o644,
  })

  const sizeMiB = archive.length / (1024 * 1024)
  const summary = {
    artifact: artifactPath,
    sha256: digest,
    sizeBytes: archive.length,
    sizeMiB: Number(sizeMiB.toFixed(3)),
    targetMiB: TARGET_MIB,
    exceedsTarget: sizeMiB > TARGET_MIB,
    arch,
    minimumGlibc,
    node: nodePath,
    nodeVersion: process.version,
    files: files.length,
  }
  console.log(JSON.stringify(summary, null, 2))
  if (sizeMiB > TARGET_MIB) {
    console.error(
      `bootstrap artifact exceeds the ${TARGET_MIB}MiB target: ${sizeMiB.toFixed(2)}MiB (reported, not hidden)`,
    )
  }
} catch (error) {
  console.error(`pack failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
} finally {
  rmSync(work, { recursive: true, force: true })
}
