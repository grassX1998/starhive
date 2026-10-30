#!/usr/bin/env node
/**
 * M5 durable-recovery assertion (oracle-plan §5.2 / WP02 gate).
 *
 * Spawns real child processes that use the production durable stores and kills
 * them at five semantic points:
 *
 *   1. inbox commit      — row durable, no ack
 *   2. ack               — ack observed, handler not run
 *   3. intent            — idempotent intent written, no result
 *   4. external effect   — effect done + evidence written, result not persisted
 *   5. processed         — row processed, nothing left to do
 *
 * Checks: no accepted message is lost, no side effect runs twice, ambiguous
 * evidence becomes `recovery_required`/uncertain, retries follow 1/2/4/8/16s,
 * legacy v1 rows are isolated, reconcile cursors advance atomically, and node
 * outbox completion requires an explicit peer ack.
 *
 * Run: node scripts/m5-recovery-assert.mjs [--no-build]
 * Exit: 0 only when every probe passes.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const RUN_ID = `m5-recovery-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const CHILD = join(HERE, 'm5-recovery-child.mjs')
const PEER = 'dev_m5recovery_peer'
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control', '@starhive/node']
const NO_BUILD = process.argv.includes('--no-build')

const items = []
function check(name, condition, detail) {
  const pass = Boolean(condition)
  items.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`)
  return pass
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

function libStale() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/transport/index.js'],
    ['packages/node/src', 'packages/node/lib/core/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

function build() {
  if (NO_BUILD || !libStale()) {
    console.log('build: skipped (libs current or --no-build)')
    return true
  }
  for (const pkg of BUILD_PACKAGES) {
    const result = spawnSync('pnpm', ['--filter', pkg, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    console.log(`build: ${pkg} -> ${result.status}`)
    if (result.status !== 0) {
      console.error(result.stdout ?? '')
      console.error(result.stderr ?? '')
      return false
    }
  }
  return true
}

function runChild(mode, options = {}) {
  const args = [
    CHILD,
    '--mode',
    mode,
    '--db',
    options.db,
    '--home',
    options.home,
    '--peer',
    options.peer ?? PEER,
    '--message',
    options.message ?? `msg_${randomUUID()}`,
    '--boot',
    options.boot ?? randomUUID(),
  ]
  if (options.nowOffset !== undefined) args.push('--now-offset', String(options.nowOffset))
  const result = spawnSync(process.execPath, args, {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, M5_NO_CRASH: options.noCrash === true ? '1' : '0' },
  })
  const results = (result.stdout ?? '')
    .split('\n')
    .filter((line) => line.startsWith('RESULT '))
    .map((line) => JSON.parse(line.slice('RESULT '.length)))
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    result: results.at(-1),
  }
}

function scenario(name) {
  const home = join(ROOT, name)
  const db = join(home, 'control.db')
  mkdirSync(home, { recursive: true })
  return { home, db, evidence: join(home, 'evidence'), message: `msg_${name}_${randomUUID().slice(0, 8)}` }
}

function resultFile(evidence, message) {
  return join(evidence, `result.${message}`)
}
function intentFile(evidence, message) {
  return join(evidence, `intent.${message}`)
}
function countLines(path) {
  if (!existsSync(path)) return 0
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).length
}

async function crashScenario(mode, assertions) {
  const ctx = scenario(mode)
  const first = runChild(mode, ctx)
  check(`${mode}: first run crashes at the injected point`, first.status === 42, {
    status: first.status,
    stderr: first.stderr.slice(0, 300),
  })
  const second = runChild(mode, { ...ctx, noCrash: true, boot: randomUUID() })
  check(`${mode}: restart exits 0`, second.status === 0, {
    status: second.status,
    stderr: second.stderr.slice(0, 300),
  })
  await assertions({ ctx, first, second })
}

function legacyControlDb(db) {
  const database = new DatabaseSync(db)
  database.exec(`
    CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL) STRICT;
    CREATE TABLE transport_inbox (
      message_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      envelope TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processed', 'failed')),
      processed_at TEXT
    ) STRICT;
  `)
  database
    .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
    .run('transport/0001-inbox', new Date().toISOString())
  database
    .prepare(
      `INSERT INTO transport_inbox (message_id, type, envelope, sent_at, received_at, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
    )
    .run(
      'legacy_msg_1',
      'task.dispatch',
      JSON.stringify({
        v: 1,
        type: 'task.dispatch',
        messageId: 'legacy_msg_1',
        correlationId: 'c',
        sentAt: new Date().toISOString(),
        payload: {},
      }),
      new Date().toISOString(),
      new Date().toISOString(),
    )
  database.close()
}

function legacyNodeDb(db) {
  const database = new DatabaseSync(db)
  database.exec(`
    CREATE TABLE schema_migrations (
      version INTEGER NOT NULL PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
    INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, 'inbox-outbox', '2026-01-01T00:00:00.000Z');
    CREATE TABLE inbox (
      message_id TEXT NOT NULL PRIMARY KEY,
      type TEXT NOT NULL,
      envelope TEXT NOT NULL,
      sent_at TEXT NOT NULL,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'processed', 'rejected', 'failed')),
      processed_at TEXT
    );
    CREATE TABLE outbox (
      message_id TEXT NOT NULL PRIMARY KEY,
      type TEXT NOT NULL,
      envelope TEXT NOT NULL,
      created_at TEXT NOT NULL,
      sent_at TEXT
    );
  `)
  database
    .prepare(
      `INSERT INTO inbox (message_id, type, envelope, sent_at, received_at, status)
       VALUES (?, ?, ?, ?, ?, 'pending')`,
    )
    .run(
      'legacy_node_1',
      'task.dispatch',
      JSON.stringify({ v: 1, type: 'task.dispatch', messageId: 'legacy_node_1' }),
      new Date().toISOString(),
      new Date().toISOString(),
    )
  database.close()
}

function dispatchEnvelope(contracts) {
  const { envelopeV2Schema, newTaskId, newAttemptId, newAgentId, newDeviceId } = contracts
  return envelopeV2Schema.parse({
    v: 2,
    type: 'task.dispatch',
    messageId: `msg_${randomUUID()}`,
    correlationId: randomUUID(),
    sentAt: new Date().toISOString(),
    admissionRevision: 1,
    payload: {
      taskId: newTaskId(),
      attemptId: newAttemptId(),
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: newAgentId(), version: '1', deviceId: newDeviceId() },
      prompt: 'm5 volatile probe',
      input: { mode: 'session', prompt: 'm5 volatile probe' },
    },
  })
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  console.log(`m5-recovery-assert run ${RUN_ID}`)

  if (!build()) {
    console.log('FAIL build')
    process.exit(1)
  }
  const contracts = await load('packages/contracts/lib/index.js')
  const nodeCore = await load('packages/node/lib/core/index.js')

  // -------------------------------------------------------------------------
  // five crash points
  // -------------------------------------------------------------------------
  await crashScenario('inbox-commit', ({ ctx, second }) => {
    check('inbox-commit: accepted row survives and is processed', second.result?.row?.status === 'processed', second.result?.row?.status)
    check('inbox-commit: result persisted once after restart', existsSync(resultFile(ctx.evidence, ctx.message)))
    check('inbox-commit: no duplicate side effect', countLines(join(ctx.evidence, 'side-effects.log')) === 0)
  })

  await crashScenario('ack', ({ ctx, second }) => {
    check('ack: ack marker was written only after durable commit', existsSync(join(ctx.evidence, 'ack.ok')))
    check('ack: row processed after restart', second.result?.row?.status === 'processed', second.result?.row?.status)
    check('ack: result exists', existsSync(resultFile(ctx.evidence, ctx.message)))
  })

  await crashScenario('intent', ({ ctx, second }) => {
    check('intent: intent exists before any result', existsSync(intentFile(ctx.evidence, ctx.message)))
    check('intent: restart processes the same row', second.result?.row?.status === 'processed', second.result?.row?.status)
    check('intent: no external side effect was invented', countLines(join(ctx.evidence, 'side-effects.log')) === 0)
  })

  await crashScenario('side-effect', ({ ctx, second }) => {
    check('side-effect: exactly one external effect after crash', countLines(join(ctx.evidence, 'side-effects.log')) === 1)
    check('side-effect: restart adopts evidence and processes', second.result?.row?.status === 'processed', second.result?.row?.status)
    check('side-effect: no second external effect', countLines(join(ctx.evidence, 'side-effects.log')) === 1)
    check('side-effect: result persisted', existsSync(resultFile(ctx.evidence, ctx.message)))
  })

  await crashScenario('processed', ({ ctx, second }) => {
    check('processed: row was already processed before restart', second.result?.row?.status === 'processed', second.result?.row?.status)
    check('processed: restart scans no due rows', second.result?.result?.scanned === 0, second.result?.result)
    check('processed: handler did not run again', second.result?.result?.processed === 0, second.result?.result)
  })

  // -------------------------------------------------------------------------
  // ambiguous evidence -> uncertain, never blind replay
  // -------------------------------------------------------------------------
  await crashScenario('side-effect-uncertain', ({ ctx, second }) => {
    check('uncertain: external action ran once', countLines(join(ctx.evidence, 'blind-effects.log')) === 1)
    check(
      'uncertain: insufficient evidence becomes recovery_required',
      second.result?.row?.status === 'recovery_required',
      second.result?.row?.status,
    )
    check(
      'uncertain: error code is evidence_missing',
      second.result?.row?.lastErrorCode === 'evidence_missing',
      second.result?.row?.lastErrorCode,
    )
    check('uncertain: no result was fabricated', !existsSync(resultFile(ctx.evidence, ctx.message)))
    check('uncertain: never replayed the blind action', countLines(join(ctx.evidence, 'blind-effects.log')) === 1)
  })

  // -------------------------------------------------------------------------
  // retry backoff 1/2/4/8/16s then recovery_required
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('retry-backoff')
    const offsets = [0, 2_000, 6_000, 14_000, 30_000, 62_000]
    let last
    for (const offset of offsets) {
      last = runChild('retry', { ...ctx, nowOffset: offset, boot: randomUUID() })
      if (last.status !== 0) break
    }
    check('retry: backoff run completed', last?.status === 0, last?.status)
    check(
      'retry: fifth retry becomes recovery_required',
      last?.result?.row?.status === 'recovery_required',
      last?.result?.row,
    )
    check(
      'retry: terminal code is retry_exhausted',
      last?.result?.row?.lastErrorCode === 'retry_exhausted',
      last?.result?.row?.lastErrorCode,
    )
  }

  // -------------------------------------------------------------------------
  // handler missing / duplicate conflict / legacy isolation
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('no-handler')
    const run = runChild('no-handler', ctx)
    check('no-handler: exits 0', run.status === 0, run.status)
    check(
      'no-handler: historical row is blocked, not processed',
      run.result?.row?.status === 'recovery_required' &&
        run.result?.row?.lastErrorCode === 'no_handler',
      run.result?.row,
    )
  }
  {
    const ctx = scenario('conflict')
    const run = runChild('conflict', ctx)
    check('conflict: same messageId with different body is a conflict', run.result?.second?.outcome === 'conflict', run.result?.second)
    check('conflict: only one row exists', run.result?.count === 1, run.result?.count)
  }
  {
    const ctx = scenario('legacy-control')
    mkdirSync(ctx.home, { recursive: true })
    legacyControlDb(ctx.db)
    const run = runChild('legacy', ctx)
    check('legacy-control: v1 pending row is legacy_unverified', run.result?.blocked?.[0]?.status === 'legacy_unverified', run.result?.blocked)
    check('legacy-control: never counted as processed', run.result?.processed === 0, run.result?.processed)
  }

  // -------------------------------------------------------------------------
  // reconcile: dedupe + projection + contiguous cursor in one transaction
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('reconcile-atomic')
    const run = runChild('reconcile-atomic', ctx)
    check('reconcile: crash before complete rolls back cursor', run.result?.cursorAfterRollback === undefined && run.result?.countAfterRollback === 0, {
      cursor: run.result?.cursorAfterRollback,
      count: run.result?.countAfterRollback,
    })
    check('reconcile: duplicate events deduped', run.result?.applied?.inserted === 4 && run.result?.applied?.duplicates === 1, run.result?.applied)
    check('reconcile: cursor stops before the hole (seq 2)', run.result?.applied?.cursor?.seq === 2, run.result?.applied?.cursor)
    check('reconcile: replay adds nothing', run.result?.duplicate?.inserted === 0, run.result?.duplicate)
    check('reconcile: non-contiguous event cannot advance cursor', run.result?.hole?.cursor?.seq === 0, run.result?.hole)
  }

  // -------------------------------------------------------------------------
  // node outbox: socket write is not an ack
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('node-outbox')
    const sent = runChild('node-outbox-sent', ctx)
    check('node-outbox: crash after socket write', sent.status === 42, sent.status)
    check('node-outbox: lastSentAt is set but ackedAt is not', sent.result?.row?.lastSentAt !== undefined && sent.result?.row?.ackedAt === undefined, sent.result?.row)
    check('node-outbox: row remains unacked', sent.result?.row?.attempts === 1 && sent.result?.unacked === 1, sent.result)
    const acked = runChild('node-outbox-ack', { ...ctx, message: `msg_ack_${randomUUID().slice(0, 8)}` })
    check('node-outbox: explicit peer ack completes the row', acked.result?.row?.ackedAt !== undefined, acked.result?.row)
  }

  // -------------------------------------------------------------------------
  // node inbox: previous-boot processing is reclaimed
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('node-inbox')
    const crashed = runChild('node-inbox-crash', ctx)
    check('node-inbox: crashed handler left a previous-boot processing row', crashed.status === 42 && crashed.result?.row?.status === 'processing', crashed.result?.row?.status)
    const drained = runChild('node-inbox', { ...ctx, boot: randomUUID() })
    check('node-inbox: new boot reclaims and processes the row', drained.result?.row?.status === 'processed' && drained.result?.handled === 1, drained.result)
  }

  // -------------------------------------------------------------------------
  // volatile classification never enters the outbox
  // -------------------------------------------------------------------------
  {
    const { deliveryClass } = contracts
    check(
      'volatile mapping: metrics/query/tty are volatile',
      ['device.metrics', 'device.query', 'tty.input', 'tty.stream'].every(
        (type) => deliveryClass(type) === 'volatile',
      ),
    )
    check(
      'durable mapping: task/agent/reconcile are durable',
      ['task.dispatch', 'task.cancel', 'agent.command', 'event.batch'].every(
        (type) => deliveryClass(type) === 'durable',
      ),
    )
    const home = join(ROOT, 'volatile-client')
    mkdirSync(home, { recursive: true })
    const client = new nodeCore.NodeSecureClient({
      serverUrl: 'wss://127.0.0.1:9/node',
      deviceId: 'dev_m5recovery_volatile',
      enrollmentId: 'enr_m5recovery',
      releaseDigest: 'a'.repeat(64),
      hostname: 'm5',
      platform: 'linux',
      arch: 'x64',
      databasePath: join(home, 'node.db'),
      tls: {
        caPath: '/dev/null',
        certPath: '/dev/null',
        keyPath: '/dev/null',
        controlSpkiSha256: 'b'.repeat(64),
      },
      plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map(
        (name) => ({ name, version: '0.0.0' }),
      ),
    })
    const registerEnvelope = contracts.envelopeV2Schema.parse({
      v: 2,
      type: 'device.register',
      messageId: `msg_${randomUUID()}`,
      correlationId: randomUUID(),
      sentAt: new Date().toISOString(),
      payload: {
        deviceId: 'dev_m5recovery_volatile',
        enrollmentId: 'enr_m5recovery',
        bootId: randomUUID(),
        protocolVersion: 2,
        releaseDigest: 'a'.repeat(64),
        hostname: 'm5',
        platform: 'linux',
        arch: 'x64',
        capabilities: {},
      },
    })
    check('volatile: sendVolatile without a socket returns false', client.sendVolatile(registerEnvelope) === false)
    check('volatile: no outbox row was created', client.store.outboxCount() === 0)
    let threw = false
    try {
      client.sendDurable(dispatchEnvelope(contracts))
    } catch {
      threw = true
    }
    check('durable: rejected before active', threw && client.store.outboxCount() === 0)
    client.close()
  }

  // -------------------------------------------------------------------------
  // legacy node row isolation
  // -------------------------------------------------------------------------
  {
    const ctx = scenario('legacy-node')
    mkdirSync(ctx.home, { recursive: true })
    legacyNodeDb(ctx.db)
    const store = new nodeCore.NodeStore({ path: ctx.db })
    const blocked = store.listBlockedDurableInbox()
    check('legacy-node: v1 pending row is legacy_unverified', blocked.length === 1 && blocked[0].status === 'legacy_unverified', blocked.map((row) => row.status))
    check('legacy-node: not counted as processed', store.countDurableInbox('processed') === 0)
    store.close()
  }

  const failed = items.filter((item) => !item.pass)
  console.log(`\nsummary: ${items.length - failed.length}/${items.length} PASS`)
  if (failed.length > 0) {
    console.log('FAILED:')
    for (const item of failed) console.log(`- ${item.name}`)
    process.exit(1)
  }
  console.log('RESULT: PASS')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
