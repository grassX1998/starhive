#!/usr/bin/env node
/**
 * m5-recovery-assert child fixture.
 *
 * Runs the **real** durable stores (control StoreService/TransportInbox and node
 * NodeStore) in a separate process so the parent can kill it at five semantic
 * crash points: inbox commit, ack, intent, external side effect, processed.
 *
 * Exit code 42 means "injected crash"; 0 means the requested step finished.
 * Results are printed as one JSON line prefixed with `RESULT `.
 *
 * Usage:
 *   node scripts/m5-recovery-child.mjs --db <path> --home <dir> --mode <mode>
 *        [--peer dev_x] [--message msg_x] [--boot <uuid>] [--now-offset <ms>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && index + 1 < args.length ? args[index + 1] : fallback
}

const mode = arg('mode', 'help')
const dbPath = arg('db')
const home = arg('home', dirname(dbPath ?? join(HERE, 'tmp')))
const peer = arg('peer', 'dev_m5recovery_peer')
const message = arg('message', `msg_${randomUUID()}`)
const boot = arg('boot', randomUUID())
const nowOffset = Number(arg('now-offset', '0'))
const evidence = join(home, 'evidence')

if (mode === 'help' || dbPath === undefined) {
  console.log('modes: inbox-commit ack intent side-effect side-effect-uncertain processed retry no-handler conflict reconcile-atomic node-outbox-sent node-outbox-ack node-inbox')
  process.exit(dbPath === undefined ? 2 : 0)
}
mkdirSync(evidence, { recursive: true })

const CONTRACTS = await load('packages/contracts/lib/index.js')
const CONTROL = await load('packages/control/lib/transport/index.js')
const CONTROL_STORE = await load('packages/control/lib/core/store/index.js')
const NODE_CORE = await load('packages/node/lib/core/index.js')

const { envelopeV2Schema, newMessageId, newCorrelationId, newTaskId, newAttemptId, newDeviceId, newAgentId } = CONTRACTS

function dispatchEnvelope({ messageId = message, taskId = newTaskId(), prompt = 'm5 recovery' } = {}) {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'task.dispatch',
    messageId,
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 1,
    payload: {
      taskId,
      attemptId: newAttemptId(),
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: newAgentId(), version: '1', deviceId: newDeviceId() },
      prompt,
      input: { mode: 'session', prompt },
    },
  })
}

function eventBatch() {
  // seq 2 is duplicated; seq 4 is a hole after 3.
  const event = (seq) => ({
    streamId: 'stream-m5',
    epoch: 1,
    seq,
    type: 'task.status',
    occurredAt: new Date().toISOString(),
    data: { seq },
  })
  return envelopeV2Schema.parse({
    v: 2,
    type: 'event.batch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 1,
    // seq 1 is duplicated; seq 3 is a hole.
    payload: { events: [event(0), event(1), event(1), event(2), event(4)] },
  })
}

function writeResult(payload) {
  console.log(`RESULT ${JSON.stringify(payload)}`)
}

function crash(point) {
  console.log(`CRASH ${point}`)
  if (process.env.M5_NO_CRASH === '1') return
  process.exit(42)
}

function marker(name) {
  return join(evidence, name)
}

function controlStore() {
  return new CONTROL_STORE.StoreService({ home, dbPath })
}

function makeDrainer(store, inbox, { offset = nowOffset } = {}) {
  return new CONTROL.DurableInboxDrainer({
    inbox,
    bootId: boot,
    now: () => Date.now() + offset,
  })
}

async function controlCrashFlow() {
  const store = controlStore()
  const inbox = new CONTROL.TransportInbox(store)
  // Reuse the persisted envelope on restart: messageId identity must match.
  const previous = inbox.getDurable(peer, message)
  const envelope = previous?.envelope ?? dispatchEnvelope()
  const committed = inbox.commitDurable({
    peerDeviceId: peer,
    peerEnrollmentId: `enr_${peer}`,
    admissionRevision: 1,
    envelope,
  })
  if (committed.outcome !== 'inserted' && committed.outcome !== 'duplicate') {
    writeResult({ ok: false, committed })
    store.close()
    process.exit(1)
  }

  if (mode === 'inbox-commit') {
    writeResult({ ok: true, point: 'inbox-commit', committed })
    crash('inbox-commit')
  }
  if (mode === 'ack') {
    // "ack" is committed only because the inbox row is durable.
    writeFileSync(marker('ack.ok'), new Date().toISOString())
    writeResult({ ok: true, point: 'ack', committed })
    crash('ack')
  }

  const drainer = makeDrainer(store, inbox)
  drainer.register('task.dispatch', async (context) => {
    const intentPath = marker(`intent.${envelope.messageId}`)
    const resultPath = marker(`result.${envelope.messageId}`)
    const sidePath = marker('side-effects.log')
    const sideDone = marker(`side-done.${envelope.messageId}`)
    const blindPath = marker('blind-effects.log')

    if (!existsSync(intentPath)) writeFileSync(intentPath, 'intent')

    if (mode === 'intent') {
      writeResult({ ok: true, point: 'intent' })
      crash('intent')
    }

    if (mode === 'side-effect' || mode === 'side-effect-uncertain') {
      if (mode === 'side-effect-uncertain') {
        if (!existsSync(blindPath)) {
          appendFileSync(blindPath, 'blind\n')
          writeResult({ ok: true, point: 'blind-side-effect' })
          crash('blind-side-effect')
        }
        // The external action exists but has no evidence tying it to this intent.
        throw new CONTROL.DurableRecoveryRequiredError('evidence_missing')
      }
      if (!existsSync(sideDone)) {
        appendFileSync(sidePath, `${envelope.messageId}\n`)
        writeFileSync(sideDone, 'done')
        writeResult({ ok: true, point: 'side-effect' })
        crash('side-effect')
      }
      // Evidence exists: adopt the original result, never run the effect again.
    }

    if (mode === 'retry') {
      throw new CONTROL.DurableRetryableError('temporary')
    }

    store.withTx(() => {
      writeFileSync(resultPath, JSON.stringify({ adopted: true }))
      context.markProcessed()
    })

    if (mode === 'processed') {
      writeResult({ ok: true, point: 'processed' })
      crash('processed')
    }
  })

  drainer.markReady()
  const result = await drainer.drain()
  drainer.stop()
  writeResult({
    ok: true,
    mode,
    result,
    row: inbox.getDurable(peer, envelope.messageId),
    blocked: inbox.listDurableBlocked(),
    retryWait: inbox.listDueDurable(boot, new Date(Date.now() + 60_000).toISOString(), 10),
  })
  store.close()
}

async function controlConflict() {
  const store = controlStore()
  const inbox = new CONTROL.TransportInbox(store)
  const first = dispatchEnvelope({ messageId: message, prompt: 'first' })
  const second = dispatchEnvelope({ messageId: message, prompt: 'second' })
  const a = inbox.commitDurable({ peerDeviceId: peer, peerEnrollmentId: 'e', admissionRevision: 1, envelope: first })
  const b = inbox.commitDurable({ peerDeviceId: peer, peerEnrollmentId: 'e', admissionRevision: 1, envelope: second })
  writeResult({ ok: true, first: a, second: b, count: inbox.countDurable(), row: inbox.getDurable(peer, message) })
  store.close()
}

async function controlNoHandler() {
  const store = controlStore()
  const inbox = new CONTROL.TransportInbox(store)
  const envelope = CONTRACTS.envelopeV2Schema.parse({
    v: 2,
    type: 'agent.command',
    messageId: message,
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 1,
    payload: {
      operationId: `op_${randomUUID()}`,
      requestKey: `req_${randomUUID()}`,
      requestHash: 'a'.repeat(64),
      action: 'terminate',
      instanceId: `ins_${randomUUID()}`,
      expectedGeneration: 0,
    },
  })
  inbox.commitDurable({ peerDeviceId: peer, peerEnrollmentId: 'e', admissionRevision: 1, envelope })
  const drainer = makeDrainer(store, inbox)
  drainer.markReady()
  const result = await drainer.drain()
  drainer.stop()
  writeResult({ ok: true, result, row: inbox.getDurable(peer, envelope.messageId), blocked: inbox.listDurableBlocked() })
  store.close()
}

async function controlReconcile() {
  const store = controlStore()
  const projector = new CONTROL.DurableReconcileProjector(store)
  const batch = eventBatch()
  // First: a completed projection inside a transaction that throws must roll
  // back dedupe, projection and cursor together.
  let rolledBack = false
  try {
    projector.applyBatch(peer, batch.payload, {
      complete: () => {
        rolledBack = true
        throw new Error('simulate crash before processed')
      },
    })
  } catch {
    // expected
  }
  const cursorAfterRollback = projector.getCursor(peer, 'stream-m5')
  const countAfterRollback = projector.countEvents(peer, 'stream-m5')

  const applied = projector.applyBatch(peer, batch.payload)
  const duplicate = projector.applyBatch(peer, batch.payload)

  const hole = eventBatch()
  hole.payload.events = hole.payload.events
    .filter((event) => event.seq === 0 || event.seq === 4)
    .map((event) => ({ ...event, streamId: 'stream-hole' }))
  projector.applyBatch(peer, hole.payload)

  writeResult({
    ok: true,
    rolledBack,
    cursorAfterRollback,
    countAfterRollback,
    applied: {
      inserted: applied.inserted,
      duplicates: applied.duplicates,
      cursor: projector.getCursor(peer, 'stream-m5'),
    },
    duplicate: { inserted: duplicate.inserted, duplicates: duplicate.duplicates },
    hole: {
      cursor: projector.getCursor(peer, 'stream-hole'),
      count: projector.countEvents(peer, 'stream-hole'),
    },
  })
  store.close()
}

async function nodeOutbox(point) {
  const store = new NODE_CORE.NodeStore({ path: dbPath })
  const envelope = dispatchEnvelope()
  store.insertOutboxV2(envelope)
  store.markOutboxAttempt(envelope.messageId)
  if (point === 'acked') store.markOutboxAcked(envelope.messageId)
  const row = store.getOutbox(envelope.messageId)
  writeResult({ ok: true, point, row, unacked: store.listUnackedOutbox().length })
  store.close()
  if (point === 'sent-no-ack') crash('node-outbox-sent')
}

async function controlLegacy() {
  const store = controlStore()
  const inbox = new CONTROL.TransportInbox(store)
  writeResult({
    ok: true,
    blocked: inbox.listDurableBlocked(),
    count: inbox.countDurable(),
    processed: inbox.countDurable('processed'),
  })
  store.close()
}

async function nodeInboxCrash() {
  const store = new NODE_CORE.NodeStore({ path: dbPath })
  const envelope = dispatchEnvelope()
  const committed = store.commitDurableInbox('control', '', 1, envelope)
  const rowId = committed.outcome === 'inserted' ? committed.rowId : 1
  store.claimDurableInbox(rowId, 'task.dispatch', 'boot-old')
  writeResult({
    ok: true,
    row: store.getDurableInbox('control', envelope.messageId),
  })
  store.close()
  crash('node-inbox-processing')
}

async function nodeInbox() {
  const store = new NODE_CORE.NodeStore({ path: dbPath })
  const previous = store.getDurableInbox('control', message)
  const envelope = previous?.envelope ?? dispatchEnvelope()
  const durable = new NODE_CORE.DurableNodeInbox({
    store,
    bootId: boot,
    now: () => Date.now() + nowOffset,
  })
  const committed = store.commitDurableInbox('control', '', 1, envelope)
  let handled = 0
  durable.register('task.dispatch', (context) => {
    handled += 1
    context.markProcessed()
  })
  durable.markReady()
  const result = await durable.drain()
  durable.stop()
  writeResult({
    ok: true,
    committed,
    result,
    handled,
    row: store.getDurableInbox('control', envelope.messageId),
    unacked: store.listUnackedOutbox().length,
  })
  store.close()
}

switch (mode) {
  case 'inbox-commit':
  case 'ack':
  case 'intent':
  case 'side-effect':
  case 'side-effect-uncertain':
  case 'processed':
  case 'retry':
  case 'conflict':
  case 'no-handler':
  case 'reconcile-atomic':
  case 'legacy':
    if (mode === 'conflict') await controlConflict()
    else if (mode === 'no-handler') await controlNoHandler()
    else if (mode === 'reconcile-atomic') await controlReconcile()
    else if (mode === 'legacy') await controlLegacy()
    else await controlCrashFlow()
    break
  case 'node-outbox-sent':
    await nodeOutbox('sent-no-ack')
    break
  case 'node-outbox-ack':
    await nodeOutbox('acked')
    break
  case 'node-inbox':
    await nodeInbox()
    break
  case 'node-inbox-crash':
    await nodeInboxCrash()
    break
  default:
    console.error(`unknown mode: ${mode}`)
    process.exit(2)
}
