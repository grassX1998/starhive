#!/usr/bin/env node
/**
 * WP04 node process for `scripts/m5-tty-privacy-assert.mjs`.
 *
 * Real `NodeSecureClient` (TLS 1.3 mTLS + admission) + real node-tty bridge
 * against an isolated tmux socket (`starhive-m5-tty-*`). tty requests arrive as
 * volatile envelopes and are handled in memory; `tty.stream` returns through
 * `sendVolatile`, never the outbox.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)

const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const {
  url,
  deviceId,
  enrollmentId,
  caPath,
  certPath,
  keyPath,
  controlSpkiSha256,
  home,
  databasePath,
  socket,
  sessionName,
} = config

const contracts = await load('packages/contracts/lib/index.js')
const core = await load('packages/node/lib/core/index.js')
const ttyModule = await load('packages/node/lib/tty/index.js')

function log(level, message, meta) {
  // Operation metadata only; typed input / terminal bytes never reach logs.
  process.stderr.write(
    `${JSON.stringify({ at: new Date().toISOString(), scope: 'm5-tty-node', level, message, meta })}\n`,
  )
}

const logger = {
  info: (message, meta) => log('info', message, meta),
  warn: (message, meta) => log('warn', message, meta),
  error: (message, meta) => log('error', message, meta),
}

function tmux(args) {
  return spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  })
}

const created = tmux([
  'new-session',
  '-d',
  '-s',
  sessionName,
  '-x',
  '120',
  '-y',
  '30',
  "env PS1='tty$ ' bash --noprofile --norc -i",
])
if (created.status !== 0) {
  log('error', 'tmux session creation failed', { status: created.status })
  process.exit(1)
}
const identity = tmux([
  'display-message',
  '-p',
  '-t',
  sessionName,
  '#{session_id}\t#{pane_id}',
])
const [sessionId, paneId] = String(identity.stdout ?? '').trim().split('\t')
if (sessionId === undefined || paneId === undefined) {
  log('error', 'tmux identity resolution failed')
  process.exit(1)
}
const streamId = contracts.ttyStreamIdFor({ socketId: 'managed', sessionId, paneId })

const client = new core.NodeSecureClient({
  serverUrl: url,
  deviceId,
  enrollmentId,
  releaseDigest: 'a'.repeat(64),
  hostname: 'm5-tty-privacy',
  platform: process.platform,
  arch: process.arch,
  plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map(
    (name) => ({ name, version: '0.0.0' }),
  ),
  tls: { caPath, certPath, keyPath, controlSpkiSha256 },
  home,
  databasePath,
  heartbeatIntervalMs: 0,
  reconnectDelayMs: 50,
  reconnectJitterMs: 0,
  logger,
  onPhase: (phase) => send({ event: 'phase', phase }),
})
client.onDurable('task.cancel', (context) => {
  context.markProcessed()
})

const secureSink = new ttyModule.SecureTtyFrameSink(client, logger)
let streamBytes = 0
const frameSink = {
  send(frames, cursor) {
    for (const frame of frames) {
      if (frame.kind === 'output' && typeof frame.data === 'string') {
        streamBytes += Buffer.from(frame.data, 'base64').length
      }
    }
    secureSink.send(frames, cursor)
  },
}
const service = new ttyModule.NodeTtyService({
  core: undefined,
  frameSink,
  tmux: new ttyModule.TmuxCliTty({ socket }),
  agentd: { isClaimedSession: (id) => id === sessionId },
  socket,
  socketId: 'managed',
  snapshotHistory: 200,
  maxQueuedFrames: 4_096,
  commandTimeoutMs: 8_000,
  logger,
})
const disposeTty = ttyModule.attachSecureTty(client, service, logger)
client.start()

function send(message) {
  if (process.send !== undefined) process.send(message)
}

function reply(id, fn) {
  try {
    send({ id, ok: true, value: fn() })
  } catch (error) {
    send({ id, ok: false, error: { code: error?.code ?? 'error', message: String(error?.message ?? error) } })
  }
}

process.on('message', (message) => {
  const { id, op } = message
  switch (op) {
    case 'info':
      reply(id, () => ({ socket, sessionName, sessionId, paneId, streamId, phase: client.phase }))
      return
    case 'phase':
      reply(id, () => client.phase)
      return
    case 'capture':
      reply(id, () =>
        String(
          tmux(['capture-pane', '-p', '-J', '-S', '-2000', '-t', paneId]).stdout ?? '',
        ),
      )
      return
    case 'disconnect':
      reply(id, () => {
        client.stop()
        return client.phase
      })
      return
    case 'reconnect':
      reply(id, () => {
        client.start()
        return client.phase
      })
      return
    case 'stats':
      reply(id, () => ({ streamBytes, phase: client.phase }))
      return
    case 'dbPath':
      reply(id, () => ({ databasePath, home }))
      return
    case 'stop':
      reply(id, () => true)
      disposeTty()
      service.close()
      client.stop()
      client.close()
      spawnSync('tmux', ['-L', socket, 'kill-server'], { timeout: 5_000 })
      process.exit(0)
      return
    default:
      reply(id, () => {
        throw new Error(`unknown op ${op}`)
      })
  }
})

send({ event: 'ready', streamId, sessionId, paneId, socket, databasePath })
