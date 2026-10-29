#!/usr/bin/env node
/**
 * M3 node bootstrap for a remote device (ivo-wsl).
 *
 * Runs a Cordis Context with node-core mounted as a plugin, then mounts
 * node-exec as a service. The DSH seam is a configurable mock
 * (`STARHIVE_DSH_DRIVER=mock`, the M3 default) so agent-message turns and event
 * projection are observable without a real DSH installation; `command` tasks
 * always use the real supervised process runner.
 *
 * Subcommands (default `run`):
 *   run                         connect to control and serve tasks
 *   seed-events --stream ID --from N --count C [--epoch E]
 *                               append projected events to the exec ledger
 *   wipe-events --stream ID     drop one stream from ledger + cursor (gap test)
 *   print-cursors               dump stream cursors/events for diagnostics
 *
 * Environment: STARHIVE_CONTROL_URL, STARHIVE_TOKEN, STARHIVE_DEVICE_ID,
 * STARHIVE_NODE_HOME (defaults live under ~/starhive).
 *
 * @module scripts/m3-node-bootstrap
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { plugin as nodeCorePlugin } from '../node/lib/core/index.js'
import { NodeExecService } from '../node/lib/exec/index.js'

const home = process.env.STARHIVE_NODE_HOME ?? join(process.env.HOME ?? '.', 'starhive', 'node')
const databasePath = join(home, 'exec.db')
const controlUrl = process.env.STARHIVE_CONTROL_URL ?? 'ws://127.0.0.1:8787/node'
const token = process.env.STARHIVE_TOKEN
const deviceId = process.env.STARHIVE_DEVICE_ID ?? 'dev_ivowsl'
const driverMode = process.env.STARHIVE_DSH_DRIVER ?? 'mock'

function log(message, meta) {
  const line = meta === undefined ? message : `${message} ${JSON.stringify(meta)}`
  console.log(`${new Date().toISOString()} ${line}`)
}

/** Deterministic in-memory DSH substitute (same seam node-exec uses). */
class MockDshDriver {
  constructor() {
    this.sessions = new Map()
    this.counters = { create: 0, resume: 0, prompt: 0, cancel: 0, dispose: 0, read: 0 }
  }

  async createSession(options = {}) {
    this.counters.create += 1
    const sessionId = options.sessionId ?? `mock-session-${this.sessions.size + 1}`
    this.sessions.set(sessionId, { id: sessionId, events: [], turn: 0 })
    return { sessionId, agent: { sessionId } }
  }

  async resumeSession(options) {
    this.counters.resume += 1
    const session = this.sessions.get(options.sessionId)
    if (session === undefined) throw new Error(`session ${options.sessionId} does not exist`)
    return { sessionId: session.id, agent: { sessionId: session.id } }
  }

  async disposeSession(handle) {
    this.counters.dispose += 1
    void handle
  }

  async prompt(handle, options) {
    this.counters.prompt += 1
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) throw new Error(`session ${handle.sessionId} does not exist`)
    session.turn += 1
    const turn = session.turn
    this.append(session, 'turn/start', { turn })
    this.append(session, 'user/message', { message: { role: 'user', content: [{ type: 'text', text: options.text }] } })
    this.append(session, 'assistant/message', {
      turn,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: `mock reply ${turn}` }],
        source: { kind: 'model', provider: 'mock', model: 'group/main' },
      },
    })
    this.append(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    return { requestId: `mock-${turn}`, turn, reason: { kind: 'completed' }, assistantText: `mock reply ${turn}` }
  }

  async cancel() {
    this.counters.cancel += 1
    return { requested: true, observed: 'idle', turn: null, reason: null, elapsedMs: 0 }
  }

  async readTranscript(sessionId, options = {}) {
    this.counters.read += 1
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new Error(`session ${sessionId} does not exist`)
    const offset = options.offset ?? 0
    const limit = options.limit ?? 200
    const events = session.events.slice(offset, offset + limit)
    return {
      events,
      nextSeq: events.length === 0 ? offset : (events[events.length - 1]?.seq ?? offset) + 1,
      hasMore: offset + events.length < session.events.length,
    }
  }

  append(session, type, data) {
    session.events.push({
      type,
      seq: session.events.length,
      time: 1_700_000_000_000 + session.events.length,
      data,
    })
  }
}

function openLedger() {
  return new DatabaseSync(databasePath)
}

function seedEvents(args) {
  const get = (name, fallback) => {
    const index = args.indexOf(name)
    return index === -1 ? fallback : args[index + 1]
  }
  const streamId = get('--stream', 'mock-session-1')
  const from = Number(get('--from', '0'))
  const count = Number(get('--count', '1'))
  const epoch = Number(get('--epoch', '0'))
  if (!Number.isInteger(from) || !Number.isInteger(count) || count < 1) {
    throw new Error('seed-events requires integer --from/--count')
  }
  const db = openLedger()
  try {
    const statement = db.prepare(
      `INSERT OR IGNORE INTO exec_stream_events
         (stream_id, epoch, seq, type, occurred_at, data)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    db.exec('BEGIN')
    for (let seq = from; seq < from + count; seq += 1) {
      statement.run(
        streamId,
        epoch,
        seq,
        'seeded/event',
        new Date().toISOString(),
        JSON.stringify({ seq, seeded: true }),
      )
    }
    db.exec('COMMIT')
    log('seeded events', { streamId, from, count, epoch })
  } finally {
    db.close()
  }
}

function wipeEvents(args) {
  const index = args.indexOf('--stream')
  const streamId = index === -1 ? undefined : args[index + 1]
  if (streamId === undefined) throw new Error('wipe-events requires --stream')
  const db = openLedger()
  try {
    db.exec('BEGIN')
    db.prepare('DELETE FROM exec_stream_events WHERE stream_id = ?').run(streamId)
    db.prepare('DELETE FROM exec_stream_cursors WHERE stream_id = ?').run(streamId)
    db.exec('COMMIT')
    log('wiped stream', { streamId })
  } finally {
    db.close()
  }
}

function printCursors() {
  const db = openLedger()
  try {
    const cursors = db
      .prepare('SELECT stream_id, epoch, seq FROM exec_stream_cursors ORDER BY stream_id')
      .all()
    const counts = db
      .prepare('SELECT stream_id, COUNT(*) AS count, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM exec_stream_events GROUP BY stream_id ORDER BY stream_id')
      .all()
    log('cursors', cursors)
    log('events', counts)
    console.log(JSON.stringify({ cursors, events: counts }))
  } finally {
    db.close()
  }
}

async function run() {
  mkdirSync(home, { recursive: true })
  if (token === undefined || token.length === 0) {
    throw new Error('STARHIVE_TOKEN is required')
  }
  log('starting node', { deviceId, controlUrl, home, driverMode })

  const ctx = new Context()
  const fiber = ctx.plugin(nodeCorePlugin, {
    serverUrl: controlUrl,
    deviceId,
    home,
    token,
    heartbeatIntervalMs: 30_000,
    reconnectDelayMs: 1_000,
    reconnectJitterMs: 250,
  })
  await fiber
  const core = ctx.get('nodeCore')
  if (core === undefined) throw new Error('nodeCore service is unavailable')

  const driver = driverMode === 'mock' ? new MockDshDriver() : undefined
  if (driver === undefined) {
    // A real DSH host is not part of the M3 remote package; fail loudly rather
    // than pretending a session ran.
    throw new Error(
      'real DSH driver is not bundled in the M3 remote package; set STARHIVE_DSH_DRIVER=mock',
    )
  }
  const exec = new NodeExecService({
    core,
    driver,
    home,
    databasePath,
    workRoot: join(home, 'work'),
    killTimeoutMs: 2_000,
    confirmTimeoutMs: 2_000,
    logger: {
      info: (message, meta) => log(message, meta),
      warn: (message, meta) => log(`WARN ${message}`, meta),
      error: (message, meta) => log(`ERROR ${message}`, meta),
    },
  })
  exec.start()
  core.onState((state) => log('connection state', { state }))

  let shuttingDown = false
  const shutdown = async (signal) => {
    if (shuttingDown) return
    shuttingDown = true
    log('shutting down', { signal })
    await exec.close().catch(() => {})
    core.close()
    try {
      await fiber.dispose()
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('uncaughtException', (error) => log('uncaughtException', { error: String(error?.stack ?? error) }))
  process.on('unhandledRejection', (error) => log('unhandledRejection', { error: String(error?.stack ?? error) }))

  // Keep the process alive; the heartbeat timer alone is unref'ed.
  setInterval(() => {}, 1 << 30)
}

async function main() {
  const [command = 'run', ...args] = process.argv.slice(2)
  switch (command) {
    case 'run':
      await run()
      return
    case 'seed-events':
      seedEvents(args)
      return
    case 'wipe-events':
      wipeEvents(args)
      return
    case 'print-cursors':
      printCursors()
      return
    default:
      throw new Error(`unknown command: ${command}`)
  }
}

main().catch((error) => {
  console.error(`${new Date().toISOString()} FATAL ${error?.stack ?? error}`)
  process.exit(1)
})
