#!/usr/bin/env node
/**
 * Build smoke test: import the real `lib` entry (not src) and exercise the
 * bundled node:sqlite path. tsup/esbuild strips `node:` prefixes by default,
 * which turns `node:sqlite` into the unresolvable `sqlite`; this catches it.
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const entry = new URL('../lib/core/index.js', import.meta.url)

/**
 * tsup splits shared modules into chunks, so the `node:sqlite` import may live
 * in a sibling file reached through a relative import. Walk the local module
 * graph before asserting the protocol prefix survived.
 */
function assertSqliteIntact(start) {
  const seen = new Set()
  const queue = [fileURLToPath(start)]
  while (queue.length > 0) {
    const file = queue.pop()
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    if (/from\s+['"]sqlite['"]/.test(source) || /require\(\s*['"]sqlite['"]\s*\)/.test(source)) {
      throw new Error(
        `${file} lost the node: protocol prefix for sqlite (set removeNodeProtocol: false)`,
      )
    }
    for (const match of source.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) {
      queue.push(resolve(dirname(file), match[1]))
    }
  }
  const graphHasSqlite = [...seen].some((file) =>
    /node:sqlite/.test(readFileSync(file, 'utf8')),
  )
  if (!graphHasSqlite) {
    throw new Error(
      `${start.pathname} module graph has no node:sqlite reference (set removeNodeProtocol: false)`,
    )
  }
}

assertSqliteIntact(entry)

const mod = await import(pathToFileURL(entry.pathname).href)

for (const exportName of ['name', 'inject', 'provide', 'Config', 'apply', 'NodeCore', 'NodeStore', 'DurableNodeInbox', 'NodeSecureClient']) {
  if (!(exportName in mod)) throw new Error(`lib entry is missing export ${exportName}`)
}
if (mod.name !== 'starhive-node-core') throw new Error(`unexpected plugin name: ${mod.name}`)

const store = new mod.NodeStore({ path: ':memory:' })
const migrations = store.appliedMigrations()
store.close()
if (migrations.length !== 3) {
  throw new Error(`expected three migrations in the built store, got ${migrations.length}`)
}

// node-exec is a separate plugin entry; it also owns node:sqlite (lease ledger).
const execEntry = new URL('../lib/exec/index.js', import.meta.url)
assertSqliteIntact(execEntry)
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
if (execMigrations.length !== 2) {
  throw new Error(`expected two migrations in the built exec store, got ${execMigrations.length}`)
}

// node-agentd is a separate plugin entry; it owns agentd.db (bindings + isolation).
const agentdEntry = new URL('../lib/agentd/index.js', import.meta.url)
const agentdMod = await import(pathToFileURL(agentdEntry.pathname).href)
for (const exportName of [
  'name',
  'inject',
  'provide',
  'Config',
  'apply',
  'NodeAgentdService',
  'AgentdStore',
  'TmuxCli',
]) {
  if (!(exportName in agentdMod)) {
    throw new Error(`agentd entry is missing export ${exportName}`)
  }
}
if (agentdMod.name !== 'starhive-node-agentd') {
  throw new Error(`unexpected agentd plugin name: ${agentdMod.name}`)
}
const agentdStore = new agentdMod.AgentdStore({ path: ':memory:' })
const agentdMigrations = agentdStore.appliedMigrations()
agentdStore.close()
// v2 adds the WP07 binding inputs and agent_intents table.
if (
  agentdMigrations.length !== 2 ||
  !agentdMigrations.includes(1) ||
  !agentdMigrations.includes(2)
) {
  throw new Error(
    `expected migrations [1, 2] in the built agentd store, got ${agentdMigrations.join(',')}`,
  )
}

// node-tty is the last separate plugin entry (parser + control bridge).
const ttyEntry = new URL('../lib/tty/index.js', import.meta.url)
const ttyMod = await import(pathToFileURL(ttyEntry.pathname).href)
for (const exportName of [
  'name',
  'inject',
  'provide',
  'Config',
  'apply',
  'NodeTtyService',
  'TmuxControlParser',
  'TtyFrameQueue',
]) {
  if (!(exportName in ttyMod)) throw new Error(`tty entry is missing export ${exportName}`)
}
if (ttyMod.name !== 'starhive-node-tty') {
  throw new Error(`unexpected tty plugin name: ${ttyMod.name}`)
}

// node-metrics is the sampling plugin entry (no database of its own).
const metricsEntry = new URL('../lib/metrics/index.js', import.meta.url)
const metricsMod = await import(pathToFileURL(metricsEntry.pathname).href)
for (const exportName of [
  'name',
  'inject',
  'provide',
  'Config',
  'apply',
  'NodeMetricsService',
  'MetricsSampler',
]) {
  if (!(exportName in metricsMod)) {
    throw new Error(`metrics entry is missing export ${exportName}`)
  }
}
if (metricsMod.name !== 'starhive-node-metrics') {
  throw new Error(`unexpected metrics plugin name: ${metricsMod.name}`)
}

console.log(
  `[starhive-node build smoke] imported ${entry.pathname} + ${execEntry.pathname} + ` +
    `${agentdEntry.pathname} + ${ttyEntry.pathname} + ${metricsEntry.pathname}; node:sqlite intact; ` +
    `migrations=${migrations.length}/${execMigrations.length}/${agentdMigrations.length}`,
)
