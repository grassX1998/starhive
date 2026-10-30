#!/usr/bin/env node
/**
 * M3 loopback acceptance for the reconcile loop (control + node, one host).
 *
 * Assembly: a real control store + transport gateway, a real node-core over WS,
 * and the real node-exec service with an in-script mock DSH driver. The mock
 * driver only replaces the DSH seam; the event ledger, `sync.reconcile`, the
 * transport outbox and the projection chain are product code.
 *
 * Scenarios:
 *   R1 live event.batch advances the control cursor and the projection;
 *   R2 node disconnect → events injected into the durable node ledger →
 *      reconnect → reconcile backfills a contiguous range;
 *   R3 source unavailable → explicit gap (never a silent splice);
 *   R4 unknown stream requested directly → explicit gap.
 *
 * Evidence: .tmp/evidence/m3-crossmachine/ by default; PUBLISH_EVIDENCE=1
 * publishes to docs/evidence/m3-crossmachine/ (logs/loopback.log,
 * results-loopback.json). Run: node scripts/m3-loopback-reconcile.mjs
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm3-crossmachine')
const LOGS = join(ARTIFACTS, 'logs')
const TOKEN = 'm3-loopback-token'
const DEVICE_ID = 'dev_m3loopback'
const CONTROL_HOME = 'dev_m3control'
const STREAM_ID = 'mock-session-1'

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const logLines = []
const assertions = []

function log(line = '') {
  logLines.push(line)
  console.log(line)
}

async function waitFor(predicate, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function assert(name, pass, detail = '') {
  assertions.push({ name, pass, detail })
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
  if (!pass) throw new Error(`assertion failed: ${name}${detail === '' ? '' : ` (${detail})`}`)
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

async function loadRuntime() {
  const [contracts, storePlugin, transportPlugin, nodeCorePlugin, nodeExec] = await Promise.all([
    load('packages/contracts/lib/index.js'),
    load('packages/control/lib/core/store/index.js'),
    load('packages/control/lib/transport/index.js'),
    load('packages/node/lib/core/index.js'),
    load('packages/node/lib/exec/index.js'),
  ])
  return { contracts, storePlugin, transportPlugin, nodeCorePlugin, nodeExec }
}

class LoopbackMockDriver {
  constructor() {
    this.sessions = new Map()
    this.counters = { create: 0, prompt: 0, read: 0 }
  }

  async createSession() {
    this.counters.create += 1
    const sessionId = `mock-session-${this.counters.create}`
    this.sessions.set(sessionId, { id: sessionId, events: [], turn: 0 })
    return { sessionId, agent: { sessionId } }
  }

  async resumeSession(options) {
    const session = this.sessions.get(options.sessionId)
    if (session === undefined) throw new Error(`session ${options.sessionId} does not exist`)
    return { sessionId: session.id, agent: { sessionId: session.id } }
  }

  async disposeSession() {}

  async prompt(handle) {
    this.counters.prompt += 1
    const session = this.sessions.get(handle.sessionId)
    session.turn += 1
    const turn = session.turn
    this.append(session, 'turn/start', { turn })
    this.append(session, 'user/message', { turn, text: 'loopback' })
    this.append(session, 'assistant/message', { turn, text: 'ok' })
    this.append(session, 'turn/end', { turn, reason: { kind: 'completed' } })
    return { requestId: 'complete', turn, reason: { kind: 'completed' }, assistantText: 'ok' }
  }

  async cancel() {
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

function makeDispatchEnvelope(contracts, { taskId, attemptId, prompt }) {
  const { envelopeSchema, ENVELOPE_VERSION, newMessageId, newCorrelationId, newAgentId } = contracts
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.dispatch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId,
      attemptId,
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: newAgentId(), version: 'v1', deviceId: DEVICE_ID },
      prompt,
      input: { mode: 'session', prompt },
    },
  })
}

function projected(seq, type = 'turn/event') {
  return {
    streamId: STREAM_ID,
    epoch: 0,
    seq,
    type,
    occurredAt: new Date().toISOString(),
    data: { seq },
  }
}

async function main() {
  // Shared scope with m3-crossmachine-acceptance.mjs: clear only our files.
  prepareEvidence(ARTIFACTS, ['results-loopback.json', 'logs/loopback.log'])
  mkdirSync(LOGS, { recursive: true })
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m3-loopback-'))
  const runtime = await loadRuntime()
  const { contracts, storePlugin, transportPlugin, nodeCorePlugin, nodeExec } = runtime

  const ctx = new Context()
  const fibers = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    fibers.push(fiber)
  }

  const projection = new Map()
  const projectionIssues = []
  function project(events) {
    for (const event of events) {
      const expected = projection.get(event.streamId) ?? 0
      if (event.seq === expected) {
        projection.set(event.streamId, expected + 1)
      } else if (event.seq > expected) {
        projectionIssues.push({ streamId: event.streamId, expected, got: event.seq })
        projection.set(event.streamId, event.seq + 1)
      }
      // seq < expected is a duplicate; keep the cursor.
    }
  }

  let nodeCore
  let exec
  try {
    await mount(storePlugin, { home: join(workspace, 'control') })
    await mount(transportPlugin.plugin, {
      mode: 'legacy',
      allowPlaintextLoopback: true,
      host: '127.0.0.1',
      port: 0,
      path: '/node',
      tokens: [TOKEN],
      ackTimeoutMs: 1_000,
      drainIntervalMs: 20,
      drainBatchSize: 100,
      reconcileMaxEvents: 500,
    })
    const store = ctx.get('starhive.store')
    const gateway = ctx.get('starhive.transport')
    gateway.onInbound('event.batch', (envelope) => project(envelope.payload.events))

    const nodeFiber = ctx.plugin(nodeCorePlugin.plugin, {
      serverUrl: gateway.url,
      deviceId: DEVICE_ID,
      home: join(workspace, 'node'),
      token: TOKEN,
      heartbeatIntervalMs: 0,
      reconnectDelayMs: 20,
      reconnectJitterMs: 0,
    })
    await nodeFiber
    fibers.push(nodeFiber)
    nodeCore = ctx.get('nodeCore')
    await waitFor(() => nodeCore.state === 'open', 5_000, 'node socket open')
    await waitFor(
      () => gateway.getDevice(DEVICE_ID) !== undefined,
      5_000,
      'device registration',
    )

    const driver = new LoopbackMockDriver()
    exec = new nodeExec.NodeExecService({
      core: nodeCore,
      driver,
      home: join(workspace, 'node'),
      databasePath: join(workspace, 'node', 'exec.db'),
      workRoot: join(workspace, 'node', 'work'),
    })
    exec.start()

    // R1: live event.batch through the real transport.
    const taskId = contracts.newTaskId()
    const attemptId = contracts.newAttemptId()
    gateway.sendToDevice(
      DEVICE_ID,
      makeDispatchEnvelope(contracts, { taskId, attemptId, prompt: 'loopback live events' }),
    )
    await waitFor(() => exec.store.getTerminalReceipt(taskId) !== undefined, 8_000, 'task done')
    await waitFor(() => (projection.get(STREAM_ID) ?? 0) >= 4, 5_000, 'live projection')
    const liveEvents = projection.get(STREAM_ID)
    assert('R1 live event.batch projected', liveEvents === 4, `projected seq 0..${liveEvents - 1}`)
    assert(
      'R1 control cursor matches the last live event',
      gateway.getReconcileCursors(DEVICE_ID).some(
        (cursor) => cursor.streamId === STREAM_ID && cursor.seq === liveEvents - 1,
      ),
      JSON.stringify(gateway.getReconcileCursors(DEVICE_ID)),
    )

    // R2: disconnect, append events only to the durable node ledger, reconnect.
    nodeCore.stop()
    await waitFor(
      () => gateway.getDevice(DEVICE_ID) === undefined,
      5_000,
      'node disconnect',
    )
    exec.store.appendStreamEvents([projected(4), projected(5), projected(6)])
    nodeCore.start()
    await waitFor(
      () => (projection.get(STREAM_ID) ?? 0) === 7,
      8_000,
      'reconcile backfill',
    )
    assert(
      'R2 reconcile backfilled the disconnected range',
      (projection.get(STREAM_ID) ?? 0) === 7 && projectionIssues.length === 0,
      `projection=${projection.get(STREAM_ID)} issues=${JSON.stringify(projectionIssues)}`,
    )
    assert(
      'R2 control cursor advanced to the reconciled tail',
      gateway.getReconcileCursors(DEVICE_ID).some(
        (cursor) => cursor.streamId === STREAM_ID && cursor.seq === 6,
      ),
      JSON.stringify(gateway.getReconcileCursors(DEVICE_ID)),
    )

    // R3: source unavailable — the ledger forgets the range the cursor needs.
    nodeCore.stop()
    await waitFor(() => gateway.getDevice(DEVICE_ID) === undefined, 5_000, 'node disconnect 2')
    exec.store.setStreamCursor(STREAM_ID, 10, 0)
    nodeCore.start()
    await waitFor(
      () => gateway.getReconcileGaps(DEVICE_ID).length > 0,
      8_000,
      'source_unavailable gap',
    )
    const sourceGap = gateway
      .getReconcileGaps(DEVICE_ID)
      .find((gap) => gap.reason === 'source_unavailable')
    assert(
      'R3 source unavailable is reported as an explicit gap',
      sourceGap !== undefined && sourceGap.fromSeq === 7 && sourceGap.toSeq === 10,
      JSON.stringify(sourceGap),
    )

    // R4: a stream the node never saw is reported as a gap, not an empty page.
    const responses = []
    gateway.onInbound('sync.reconcile', (envelope) => responses.push(envelope.payload))
    const request = contracts.envelopeSchema.parse({
      v: contracts.ENVELOPE_VERSION,
      type: 'sync.reconcile',
      messageId: contracts.newMessageId(),
      correlationId: contracts.newCorrelationId(),
      sentAt: new Date().toISOString(),
      payload: {
        streams: [{ streamId: 'ses_never_seen', fromSeq: 3 }],
        maxEvents: 10,
      },
    })
    gateway.sendToDevice(DEVICE_ID, request)
    await waitFor(() => responses.length > 0, 5_000, 'reconcile response')
    const unknownGap = responses[0]?.gaps?.find((gap) => gap.streamId === 'ses_never_seen')
    assert(
      'R4 unknown stream returns an explicit gap',
      unknownGap !== undefined && unknownGap.reason === 'stream_unknown',
      JSON.stringify(responses[0]?.gaps),
    )

    void store
    const result = {
      generatedAt: new Date().toISOString(),
      status: 'PASS',
      assertions,
      projection: Object.fromEntries(projection),
      cursors: gateway.getReconcileCursors(DEVICE_ID),
      gaps: gateway.getReconcileGaps(DEVICE_ID),
    }
    writeFileSync(join(ARTIFACTS, 'results-loopback.json'), `${JSON.stringify(result, null, 2)}\n`)
    log('')
    log(`RESULT PASS — ${assertions.length} assertions`)
    return 0
  } catch (error) {
    log(`RESULT FAIL — ${error instanceof Error ? error.stack : String(error)}`)
    writeFileSync(
      join(ARTIFACTS, 'results-loopback.json'),
      `${JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          status: 'FAIL',
          error: error instanceof Error ? error.message : String(error),
          assertions,
          projection: Object.fromEntries(projection),
        },
        null,
        2,
      )}\n`,
    )
    return 1
  } finally {
    try {
      if (exec !== undefined) await exec.close()
    } catch {}
    for (const fiber of fibers.splice(0).reverse()) {
      try {
        await fiber.dispose()
      } catch {}
    }
    if (nodeCore !== undefined) {
      try {
        nodeCore.close()
      } catch {}
    }
    rmSync(workspace, { recursive: true, force: true })
    writeFileSync(join(LOGS, 'loopback.log'), `${logLines.join('\n')}\n`)
  }
}

const exitCode = await main()
reportEvidence(REPO, ARTIFACTS)
process.exitCode = exitCode
