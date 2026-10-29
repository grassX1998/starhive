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

// node-exec is a separate plugin entry; it also owns node:sqlite (lease ledger).
const execEntry = new URL('../lib/exec/index.js', import.meta.url)
const execSource = readFileSync(execEntry, 'utf8')
if (!execSource.includes("'node:sqlite'") && !execSource.includes('"node:sqlite"')) {
  throw new Error(
    `${execEntry.pathname} lost the node: protocol prefix for sqlite (set removeNodeProtocol: false)`,
  )
}
const execMod = await import(pathToFileURL(execEntry.pathname).href)
for (const exportName of [
  'name',
  'inject',
  'provide',
  'Config',
  'apply',
  'NodeExecService',
  'ExecStore',
  'CommandRunner',
]) {
  if (!(exportName in execMod)) throw new Error(`exec entry is missing export ${exportName}`)
}
if (execMod.name !== 'starhive-node-exec') {
  throw new Error(`unexpected exec plugin name: ${execMod.name}`)
}

const execStore = new execMod.ExecStore({ path: ':memory:' })
const execMigrations = execStore.appliedMigrations()
execStore.close()
if (execMigrations.length !== 1) {
  throw new Error(`expected one migration in the built exec store, got ${execMigrations.length}`)
}

console.log(
  `[starhive-node build smoke] imported ${entry.pathname} + ${execEntry.pathname}; ` +
    `node:sqlite intact; migrations=${migrations.length}/${execMigrations.length}`,
)
