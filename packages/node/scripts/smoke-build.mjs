#!/usr/bin/env node
/**
 * Build smoke test: import the real `lib` entry (not src) and exercise the
 * bundled node:sqlite path. tsup/esbuild strips `node:` prefixes by default,
 * which turns `node:sqlite` into the unresolvable `sqlite`; this catches it.
 */
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const entry = new URL('../lib/core/index.js', import.meta.url)
const source = readFileSync(entry, 'utf8')

if (!source.includes("'node:sqlite'") && !source.includes('"node:sqlite"')) {
  throw new Error(
    `${entry.pathname} lost the node: protocol prefix for sqlite (set removeNodeProtocol: false)`,
  )
}

const mod = await import(pathToFileURL(entry.pathname).href)

for (const exportName of ['name', 'inject', 'provide', 'Config', 'apply', 'NodeCore', 'NodeStore']) {
  if (!(exportName in mod)) throw new Error(`lib entry is missing export ${exportName}`)
}
if (mod.name !== 'starhive-node-core') throw new Error(`unexpected plugin name: ${mod.name}`)

const store = new mod.NodeStore({ path: ':memory:' })
const migrations = store.appliedMigrations()
store.close()
if (migrations.length !== 1) {
  throw new Error(`expected one migration in the built store, got ${migrations.length}`)
}

console.log(`[starhive-node build smoke] imported ${entry.pathname}; node:sqlite intact; migrations=${migrations.length}`)
