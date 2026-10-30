#!/usr/bin/env node
/**
 * WP07 crash fixture for `scripts/m5-workspace-assert.mjs`.
 *
 * Runs the real `NodeAgentdService` + `WorkspaceService` against the fixture
 * socket/toolchain, and SIGKILLs itself at a semantic point:
 *
 * - `crash-after-intent`: intent row committed, no `new-session` yet;
 * - `crash-after-create`: session created, binding not yet written.
 *
 * The parent then replays the same requestKey; the session count must stay 1.
 *
 * Usage: node scripts/m5-workspace-child.mjs <config.json>
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const agentdModule = await load('packages/node/lib/agentd/index.js')

const silent = { info: () => {}, warn: () => {}, error: () => {} }
const agentd = new agentdModule.NodeAgentdService({
  socket: config.socket,
  home: config.home,
  databasePath: config.dbPath,
  logger: silent,
})

function kill(point) {
  process.kill(process.pid, 'SIGKILL')
  throw new Error(`SIGKILL failed at ${point}`)
}

const hooks =
  config.mode === 'crash-after-intent'
    ? { afterIntent: () => kill('after-intent') }
    : config.mode === 'crash-after-create'
      ? { afterCreate: () => kill('after-create') }
      : {}

const service = new agentdModule.WorkspaceService({
  deviceId: config.deviceId,
  homeDir: config.homeDir,
  allowedRoots: [{ id: 'home', path: config.homeDir }],
  tmuxSockets: [
    {
      socketId: 'managed',
      mode: 'managed',
      selector: { kind: 'name', value: config.socket },
      binary: config.tmuxBinary,
    },
  ],
  toolchain: { dir: config.toolchainDir, releaseDigest: config.releaseDigest },
  agentd,
  hooks,
  logger: silent,
})

try {
  const result = await service.executeAgentCommand(config.command)
  console.log(`RESULT ${JSON.stringify(result)}`)
} finally {
  agentd.close()
}
