#!/usr/bin/env node
/**
 * Pack a local-first gateway release (gateway-plan §4, WP11).
 *
 * The release is `runtime/node/bin/node + lib/ + app/gateway.mjs + assets/…` and
 * a validated `manifest.json`. The implementation lives in
 * `control/gateways/release-installer` so local deployment and SSH upload use
 * exactly the same manifest/tree verification.
 *
 * Nothing is downloaded: the portable Node is this host's executable and the
 * gateway bundle must already be built (`pnpm --filter @starhive/gateway build`).
 *
 * Usage:
 *   node scripts/gateway-pack.mjs --out .tmp/gateway-release \
 *     [--node /path/to/node] [--gateway packages/gateway]
 *     [--compatible <previous-release-digest>] [--minimum-glibc 2.28]
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')

function arg(name, fallback) {
  const at = process.argv.indexOf(name)
  return at === -1 ? fallback : process.argv[at + 1]
}

function args(name) {
  const values = []
  for (let index = 0; index < process.argv.length; index += 1) {
    if (process.argv[index] === name) {
      const value = process.argv[index + 1]
      if (value !== undefined) values.push(value)
      index += 1
    }
  }
  return values
}

const out = arg('--out')
if (out === undefined) {
  console.error('usage: node scripts/gateway-pack.mjs --out <directory> [--node <bin>]')
  process.exit(2)
}
const gatewayDir = resolve(arg('--gateway', join(REPO, 'packages', 'gateway')))
const nodePath = resolve(arg('--node', process.execPath))
const minimumGlibc = arg('--minimum-glibc', '2.28')
const compatible = args('--compatible')
for (const digest of compatible) {
  if (!/^[a-f0-9]{64}$/.test(digest)) {
    console.error(`invalid --compatible digest: ${digest}`)
    process.exit(2)
  }
}
const controlLib = join(REPO, 'packages', 'control', 'lib', 'gateways', 'index.js')
if (!existsSync(controlLib)) {
  console.error('packages/control/lib is missing; build control before packing')
  process.exit(1)
}
if (!existsSync(join(gatewayDir, 'lib', 'index.js'))) {
  console.error(`packages/gateway/lib is missing at ${gatewayDir}; build the gateway first`)
  process.exit(1)
}

const gateways = await import(pathToFileURL(controlLib).href)
try {
  const manifest = gateways.packGatewayRelease({
    directory: resolve(out),
    nodePath,
    gatewayDir,
    compatibleUpTo: compatible,
    minimumGlibc,
  })
  console.log(`release: ${resolve(out)}`)
  console.log(`releaseDigest: ${manifest.releaseDigest}`)
  console.log(`treeDigest: ${manifest.treeDigest}`)
  console.log(`files: ${manifest.files.length}`)
} catch (error) {
  console.error(`gateway pack failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
