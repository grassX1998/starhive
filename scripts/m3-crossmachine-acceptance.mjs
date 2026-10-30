#!/usr/bin/env node
/**
 * M3 cross-machine acceptance: control on this host, node on ivo-wsl.
 *
 * What is real: control store/policy/transport/devices/tasks/agents, the WS
 * link over ZeroTier, node-core/node-exec on the remote host, command execution,
 * the node event ledger, and `sync.reconcile`. Only the DSH seam on the remote
 * node is a mock driver (STARHIVE_DSH_DRIVER=mock).
 *
 * Items:
 *   B1 remote deploy, registration and heartbeat online (devices.list);
 *   B2 A2 idempotency: same requestKey twice → one remote execution trace,
 *      one receipt per kind, over the real cross-machine link;
 *   B3 cross-machine agent message A→B (dsh mock) through the Task pipeline;
 *   B4 disconnect → injected ledger events → reconnect → reconcile backfill
 *      makes the control projection contiguous;
 *   B5 ledger wiped while the cursor stays ahead → explicit gap reported.
 *
 * Evidence: .tmp/evidence/m3-crossmachine/ by default; PUBLISH_EVIDENCE=1
 * publishes to docs/evidence/m3-crossmachine/ (results.json, summary.txt,
 * devices.json, reconcile.txt, logs/crossmachine.log, logs/node-ivo.log).
 *
 * Run: node scripts/m3-crossmachine-acceptance.mjs [--skip-deploy]
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm3-crossmachine')
const LOGS = join(ARTIFACTS, 'logs')
const DEPLOY = join(REPO, 'scripts', 'm3-deploy-ivowsl.sh')

const TOKEN = '{{SECRET_m3cross76}}'
const DEVICE_ID = 'dev_ivowsl'
const CONTROL_DEVICE = 'dev_controlhost'
const CONTROL_PORT = Number(process.env.M3_CONTROL_PORT ?? '8790')
const CONTROL_HOST = process.env.M3_CONTROL_HOST ?? '10.156.217.13'
const SSH_HOST = process.env.M3_IVOWSL_HOST ?? '10.156.217.191'
const SSH_PORT = process.env.M3_IVOWSL_PORT ?? '2222'
const SSH_USER = process.env.M3_IVOWSL_USER ?? 'grass'
const REMOTE_HOME = process.env.M3_REMOTE_HOME ?? `/home/${SSH_USER}/starhive`
const SCOPE = 'm3-crossmachine'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm3-user' }
const SKIP_DEPLOY = process.argv.includes('--skip-deploy')

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const logLines = []
const assertions = []
const projection = new Map()
const projectionIssues = []

function log(line = '') {
  logLines.push(line)
  console.log(line)
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

async function waitFor(predicate, timeoutMs = 15_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(50)
  }
}

function assert(name, pass, detail = '') {
  assertions.push({ name, pass, detail })
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
  if (!pass) throw new Error(`assertion failed: ${name}${detail === '' ? '' : ` (${detail})`}`)
}

function project(events) {
  for (const event of events) {
    const expected = projection.get(event.streamId) ?? 0
    if (event.seq === expected) {
      projection.set(event.streamId, expected + 1)
    } else if (event.seq > expected) {
      projectionIssues.push({ streamId: event.streamId, expected, got: event.seq })
      projection.set(event.streamId, event.seq + 1)
    }
  }
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

async function loadRuntime() {
  const [contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin] =
    await Promise.all([
      load('packages/contracts/lib/index.js'),
      load('packages/control/lib/core/store/index.js'),
      load('packages/control/lib/core/policy/index.js'),
      load('packages/control/lib/transport/index.js'),
      load('packages/control/lib/devices/index.js'),
      load('packages/control/lib/tasks/index.js'),
      load('packages/control/lib/agents/index.js'),
    ])
  return { contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin }
}

// ---------------------------------------------------------------------------
// remote helpers (BatchMode ssh, 3 attempts)
// ---------------------------------------------------------------------------

function sshArgs(command) {
  return ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'StrictHostKeyChecking=accept-new', '-p', SSH_PORT, `${SSH_USER}@${SSH_HOST}`, command]
}

function sshRun(command, { allowFailure = false } = {}) {
  let last
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const result = spawnSync('ssh', sshArgs(command), { encoding: 'utf8', timeout: 60_000 })
    last = result
    if (result.status === 0) return result
    log(`[ssh] attempt ${attempt} failed: ${String(result.stderr ?? '').trim()}`)
    if (attempt < 3) sleepSync(1_500)
  }
  if (allowFailure) return last
  throw new Error(`ssh failed (${last?.status}): ${String(last?.stderr ?? '')}`)
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function deploy(command, extra = []) {
  const result = spawnSync(DEPLOY, [command, ...extra], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 600_000,
    env: {
      ...process.env,
      M3_CONTROL_URL: `ws://${CONTROL_HOST}:${CONTROL_PORT}/node`,
      M3_TOKEN: TOKEN,
      M3_DEVICE_ID: DEVICE_ID,
    },
  })
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`
  log(`[deploy] ${command} exit=${result.status}\n${output.trim()}`)
  if (result.status !== 0) throw new Error(`deploy script ${command} failed with ${result.status}`)
  return output
}

function remoteNode(code, args = []) {
  const quotedArgs = args.map((arg) => `'${String(arg).replaceAll("'", "'\\''")}'`).join(' ')
  return sshRun(`node -e '${code}' ${quotedArgs}`)
}

function remoteReceiptCounts(taskId) {
  const code =
    'const {DatabaseSync}=require("node:sqlite");' +
    'const db=new DatabaseSync(process.argv[1]);' +
    'console.log(JSON.stringify(db.prepare("SELECT kind, COUNT(*) AS c FROM exec_receipts WHERE task_id = ? GROUP BY kind ORDER BY kind").all(process.argv[2])));'
  const output = remoteNode(code, [join(REMOTE_HOME, 'node', 'data', 'exec.db'), taskId]).stdout.trim()
  return JSON.parse(output)
}

function remoteLeaseSummary(taskId) {
  const code =
    'const {DatabaseSync}=require("node:sqlite");' +
    'const db=new DatabaseSync(process.argv[1]);' +
    'const row=db.prepare("SELECT status, mode, result_summary FROM exec_leases WHERE task_id = ?").get(process.argv[2]);' +
    'console.log(JSON.stringify(row ?? null));'
  const output = remoteNode(code, [join(REMOTE_HOME, 'node', 'data', 'exec.db'), taskId]).stdout.trim()
  return JSON.parse(output)
}

function remoteLedger(streamId) {
  const code =
    'const {DatabaseSync}=require("node:sqlite");' +
    'const db=new DatabaseSync(process.argv[1]);' +
    'const events=db.prepare("SELECT COUNT(*) AS count, MIN(seq) AS min_seq, MAX(seq) AS max_seq FROM exec_stream_events WHERE stream_id = ?").get(process.argv[2]);' +
    'const cursor=db.prepare("SELECT epoch, seq FROM exec_stream_cursors WHERE stream_id = ?").get(process.argv[2]);' +
    'console.log(JSON.stringify({events, cursor: cursor ?? null}));'
  return JSON.parse(
    remoteNode(code, [join(REMOTE_HOME, 'node', 'data', 'exec.db'), streamId]).stdout.trim(),
  )
}

// ---------------------------------------------------------------------------
// control assembly
// ---------------------------------------------------------------------------

function peerPolicy(overrides = {}) {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: [], maxBytes: 1024 },
    ...overrides,
  }
}

function makeSeed(agentDefId, deviceId) {
  return {
    agentDefId,
    deviceId,
    name: `m3-${agentDefId.slice(-6)}`,
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy(),
    snapshot: sha256(`m3-crossmachine:${agentDefId}:${deviceId}`),
  }
}

async function mountControl(runtime, { home }) {
  const { storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin } = runtime
  const ctx = new Context()
  const fibers = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    fibers.push(fiber)
  }
  await mount(storePlugin, { home })
  await mount(policyPlugin, { tokens: [{ token: TOKEN, userId: WEB_PRINCIPAL.userId }] })
  await mount(transportPlugin.plugin, {
    mode: 'legacy',
    allowPlaintextLoopback: true,
    host: '0.0.0.0',
    port: CONTROL_PORT,
    path: '/node',
    tokens: [TOKEN],
    ackTimeoutMs: 3_000,
    drainIntervalMs: 50,
    drainBatchSize: 100,
    reconcileMaxEvents: 500,
  })
  await mount(devicesPlugin.plugin, {
    selfDeviceId: CONTROL_DEVICE,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  await mount(tasksPlugin.plugin, {})
  await mount(agentsPlugin.plugin, { definitions: [runtime.targetSeed] })
  return {
    ctx,
    fibers,
    store: ctx.get('starhive.store'),
    gateway: ctx.get('starhive.transport'),
    devices: ctx.get('starhive.devices'),
    tasks: ctx.get('starhive.tasks'),
    agents: ctx.get('starhive.agents'),
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          console.error('[m3] control fiber dispose failed', error)
        }
      }
    },
  }
}

function transportInbox(taskId) {
  return (dbPath) => {
    const db = new DatabaseSync(dbPath)
    try {
      return db
        .prepare("SELECT type, envelope FROM transport_inbox WHERE type = 'task.receipt' AND envelope LIKE ?")
        .all(`%${taskId}%`)
        .map((row) => JSON.parse(String(row.envelope)))
    } finally {
      db.close()
    }
  }
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  // This scope is shared with m3-loopback-reconcile.mjs, so only clear the
  // files this run rewrites instead of the whole logs/ directory.
  prepareEvidence(ARTIFACTS, [
    'results.json',
    'summary.txt',
    'devices.json',
    'reconcile.txt',
    'logs/crossmachine.log',
    'logs/node-ivo.log',
  ])
  mkdirSync(LOGS, { recursive: true })
  const runtime = await loadRuntime()
  const { contracts } = runtime
  const { newAgentId, newMessageId, newCorrelationId } = contracts

  runtime.targetAgentId = newAgentId()
  runtime.sourceAgentId = newAgentId()
  runtime.targetSeed = makeSeed(runtime.targetAgentId, DEVICE_ID)

  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m3-crossmachine-'))
  const controlHome = join(workspace, 'control')
  mkdirSync(controlHome, { recursive: true })
  log(`M3 cross-machine acceptance ${new Date().toISOString()}`)
  log(`control ws://${CONTROL_HOST}:${CONTROL_PORT}/node device=${DEVICE_ID} remote=${SSH_USER}@${SSH_HOST}:${REMOTE_HOME}`)

  const control = await mountControl(runtime, { home: controlHome })
  control.gateway.onInbound('event.batch', (envelope) => project(envelope.payload.events))

  let remoteStarted = false
  let streamId
  const reconcileRows = []
  const devicesEvidence = {}

  const startRemote = () => {
    deploy('start')
    remoteStarted = true
  }
  const stopRemote = () => {
    deploy('stop')
    remoteStarted = false
  }

  try {
    // B1: deploy + registration + online.
    if (!SKIP_DEPLOY) deploy('deploy')
    startRemote()
    await waitFor(
      () => control.devices.list().some((device) => device.id === DEVICE_ID && device.online),
      30_000,
      `${DEVICE_ID} online in devices.list`,
    )
    const devices = control.devices.list()
    devicesEvidence.devices = devices
    devicesEvidence.gateway = control.gateway.listDevices().map((device) => ({
      deviceId: device.deviceId,
      connectionId: device.connectionId,
      lastSeenAt: device.lastSeenAt,
      capabilities: device.capabilities,
    }))
    assert(
      'B1 ivo-wsl registers and is online',
      devices.some((device) => device.id === DEVICE_ID && device.online),
      JSON.stringify(devices.find((device) => device.id === DEVICE_ID)),
    )
    // A heartbeat must also be observed (lastSeenAt advances without card flapping).
    const firstSeen = control.gateway.getDevice(DEVICE_ID)?.lastSeenAt
    await waitFor(
      () => control.gateway.getDevice(DEVICE_ID)?.lastSeenAt !== firstSeen,
      40_000,
      'heartbeat refresh',
    )
    assert('B1 heartbeat keeps the device seen', control.gateway.getDevice(DEVICE_ID) !== undefined)

    // B2: A2 idempotency across the real link.
    const commandKey = {
      callerScope: SCOPE,
      key: 'a2-command',
      requestHash: sha256('a2 command payload'),
    }
    const commandInput = {
      entry: 'direct',
      principal: WEB_PRINCIPAL,
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.targetAgentId, version: 'v1', deviceId: DEVICE_ID },
      prompt: 'a2 command marker',
      command: { command: 'bash', args: ['-c', 'echo m3 >> marker.txt'] },
      requestKey: commandKey,
    }
    const first = control.tasks.submit(commandInput)
    const second = control.tasks.submit(commandInput)
    assert('B2 first submit creates a Task', first.created === true)
    assert(
      'B2 retry with the same requestKey reuses the Task',
      second.created === false && second.task.task.taskId === first.task.task.taskId,
    )
    const commandTaskId = first.task.task.taskId
    const commandAttemptId = first.task.attempt.attemptId
    await waitFor(
      () => control.tasks.get(commandTaskId)?.task.status === 'succeeded',
      30_000,
      'remote command succeeded',
    )
    assert('B2 command task succeeded remotely', control.tasks.get(commandTaskId)?.task.status === 'succeeded')

    const markerPath = join(
      REMOTE_HOME,
      'node',
      'data',
      'work',
      commandTaskId,
      commandAttemptId,
      'marker.txt',
    )
    const marker = sshRun(`wc -l < '${markerPath}' && pwd && cat '${markerPath}'`)
    const markerLines = String(marker.stdout).trim().split('\n')
    assert(
      'B2 remote workdir has exactly one attempt trace',
      markerLines[0] === '1',
      `marker lines=${markerLines[0]}`,
    )
    const remoteReceipts = remoteReceiptCounts(commandTaskId)
    assert(
      'B2 remote ledger holds one receipt per kind',
      remoteReceipts.length === 2 && remoteReceipts.every((row) => Number(row.c) === 1),
      JSON.stringify(remoteReceipts),
    )
    const controlReceipts = transportInbox(commandTaskId)(control.store.dbPath)
    const controlKinds = controlReceipts.map((envelope) => envelope.payload.evidence.kind)
    assert(
      'B2 control inbox holds one receipt per kind',
      controlKinds.filter((kind) => kind === 'started').length === 1 &&
        controlKinds.filter((kind) => kind === 'result').length === 1,
      JSON.stringify(controlKinds),
    )
    assert(
      'B2 delivery was acked (not merely sent)',
      ['done'].includes(
        String(
          new DatabaseSync(control.store.dbPath)
            .prepare("SELECT status FROM outbox WHERE topic = 'transport.envelope' ORDER BY id DESC LIMIT 1")
            .get()?.status,
        ),
      ),
    )

    // B3: cross-machine agent message A → B with the mock DSH driver.
    const conversation = control.agents.openConversation({
      agentDefId: runtime.targetAgentId,
      deviceId: DEVICE_ID,
      topicKey: 'm3-mailbox',
      title: 'ivo-wsl target',
      origin: 'agent_message',
    })
    const conversationId = conversation.conversation.id
    control.agents.addDefinition({
      agentDefId: runtime.sourceAgentId,
      deviceId: CONTROL_DEVICE,
      name: 'm3-source-agent',
      version: 'v1',
      runtime: 'dsh',
      tools: [],
      peerPolicy: peerPolicy({
        deliverableConversations: [conversationId],
        wakeableTargets: [runtime.targetAgentId],
        requestableActions: { actions: [], resourceIds: [] },
        replyableData: { classes: ['summary'], maxBytes: 1024 },
      }),
      snapshot: sha256('m3-source-agent'),
    })
    const message = control.tasks.submit({
      entry: 'agent_message',
      principal: { kind: 'agent', agentId: runtime.sourceAgentId },
      kind: 'message',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.targetAgentId, version: 'v1', deviceId: DEVICE_ID },
      prompt: 'hello B from A across the wire',
      conversationId,
      requestKey: { callerScope: SCOPE, key: 'a2-agent-message', requestHash: sha256('agent message') },
      peerPolicy: peerPolicy({
        deliverableConversations: [conversationId],
        wakeableTargets: [runtime.targetAgentId],
        requestableActions: { actions: [], resourceIds: [] },
        replyableData: { classes: ['summary'], maxBytes: 1024 },
      }),
      policyScope: {
        deliverableConversationId: conversationId,
        wakeableTarget: runtime.targetAgentId,
        requestable: { actions: [], resourceIds: [] },
        reply: { classes: ['summary'], bytes: 16 },
      },
    })
    const messageTaskId = message.task.task.taskId
    await waitFor(
      () => control.tasks.get(messageTaskId)?.task.status === 'succeeded',
      30_000,
      'agent message turn succeeded',
    )
    const messageLease = remoteLeaseSummary(messageTaskId)
    const summary = messageLease?.result_summary ? JSON.parse(messageLease.result_summary) : undefined
    assert(
      'B3 agent message executed one DSH turn on ivo-wsl',
      messageLease?.status === 'succeeded' && summary?.mode === 'dsh' && typeof summary?.sessionId === 'string',
      JSON.stringify({ lease: messageLease?.status, mode: summary?.mode, sessionId: summary?.sessionId }),
    )
    const messageReceipts = remoteReceiptCounts(messageTaskId)
    assert(
      'B3 B-side turn produced started+result receipts',
      messageReceipts.length === 2 && messageReceipts.every((row) => Number(row.c) === 1),
      JSON.stringify(messageReceipts),
    )
    const sessionId = summary?.sessionId
    assert('B3 remote mock session exists', typeof sessionId === 'string', String(sessionId))
    streamId = sessionId

    await waitFor(
      () => (projection.get(streamId) ?? 0) >= 4,
      10_000,
      'cross-machine live event projection',
    )
    const liveCursorSeq = (projection.get(streamId) ?? 0) - 1
    assert(
      'B3 live event.batch projected across the wire',
      projectionIssues.length === 0 && liveCursorSeq >= 3,
      `cursor=${liveCursorSeq} issues=${JSON.stringify(projectionIssues)}`,
    )
    reconcileRows.push({
      phase: 'live',
      controlCursor: liveCursorSeq,
      nodeLedger: remoteLedger(streamId),
    })

    // B4: disconnect, seed ledger-only events, reconnect → reconcile.
    stopRemote()
    await waitFor(
      () => control.gateway.getDevice(DEVICE_ID) === undefined,
      15_000,
      'remote disconnect',
    )
    const seedFrom = liveCursorSeq + 1
    deploy('seed-events', [streamId, String(seedFrom), '3'])
    const seededLedger = remoteLedger(streamId)
    assert(
      'B4 events exist on the node while control is disconnected',
      Number(seededLedger.events?.max_seq ?? -1) >= seedFrom + 2,
      JSON.stringify(seededLedger),
    )
    startRemote()
    await waitFor(
      () => (projection.get(streamId) ?? 0) >= seedFrom + 3,
      30_000,
      'reconcile backfill after reconnect',
    )
    const afterBackfillCursor = (projection.get(streamId) ?? 0) - 1
    assert(
      'B4 reconcile restored a contiguous projection',
      projectionIssues.length === 0 && afterBackfillCursor === seedFrom + 2,
      `cursor=${afterBackfillCursor} expected=${seedFrom + 2} issues=${JSON.stringify(projectionIssues)}`,
    )
    assert(
      'B4 control cursor advanced to the reconciled tail',
      control.gateway.getReconcileCursors(DEVICE_ID).some(
        (cursor) => cursor.streamId === streamId && cursor.seq === afterBackfillCursor,
      ),
      JSON.stringify(control.gateway.getReconcileCursors(DEVICE_ID)),
    )
    reconcileRows.push({
      phase: 'backfill',
      controlCursorBefore: liveCursorSeq,
      controlCursorAfter: afterBackfillCursor,
      seededFrom: seedFrom,
      nodeLedger: remoteLedger(streamId),
      gaps: control.gateway.getReconcileGaps(DEVICE_ID),
    })

    // B5: wipe the source while control's cursor stays ahead → explicit gap.
    stopRemote()
    await waitFor(
      () => control.gateway.getDevice(DEVICE_ID) === undefined,
      15_000,
      'remote disconnect before wipe',
    )
    deploy('wipe-events', [streamId])
    startRemote()
    await waitFor(
      () =>
        control.gateway
          .getReconcileGaps(DEVICE_ID)
          .some((gap) => gap.streamId === streamId && gap.fromSeq === afterBackfillCursor + 1),
      30_000,
      'source_unavailable/stream_unknown gap',
    )
    const gap = control.gateway
      .getReconcileGaps(DEVICE_ID)
      .find((item) => item.streamId === streamId && item.fromSeq === afterBackfillCursor + 1)
    assert(
      'B5 unreadable source produces an explicit gap (no silent splice)',
      gap !== undefined && ['stream_unknown', 'source_unavailable'].includes(gap.reason),
      JSON.stringify(gap),
    )
    assert(
      'B5 projection did not invent events for the gap',
      (projection.get(streamId) ?? 0) === afterBackfillCursor + 1,
      `cursor=${(projection.get(streamId) ?? 0) - 1}`,
    )
    reconcileRows.push({ phase: 'gap', gap, nodeLedger: remoteLedger(streamId) })

    // Evidence.
    writeFileSync(join(ARTIFACTS, 'devices.json'), `${JSON.stringify(devicesEvidence, null, 2)}\n`)
    writeFileSync(
      join(ARTIFACTS, 'reconcile.txt'),
      reconcileRows
        .map((row, index) => `${index + 1}. ${JSON.stringify(row)}\n`)
        .join(''),
    )
    const result = {
      generatedAt: new Date().toISOString(),
      status: 'PASS',
      control: { url: `ws://${CONTROL_HOST}:${CONTROL_PORT}/node`, device: CONTROL_DEVICE },
      remote: { host: SSH_HOST, port: SSH_PORT, user: SSH_USER, home: REMOTE_HOME, device: DEVICE_ID },
      assertions,
      projection: Object.fromEntries(projection),
      projectionIssues,
      streamId,
      cursors: control.gateway.getReconcileCursors(DEVICE_ID),
      gaps: control.gateway.getReconcileGaps(DEVICE_ID),
    }
    writeFileSync(join(ARTIFACTS, 'results.json'), `${JSON.stringify(result, null, 2)}\n`)
    const summaryText = [
      `M3 cross-machine acceptance — ${new Date().toISOString()}`,
      `status: PASS (${assertions.length} assertions)`,
      `control: ws://${CONTROL_HOST}:${CONTROL_PORT}/node`,
      `remote: ${SSH_USER}@${SSH_HOST}:${REMOTE_HOME} (${DEVICE_ID}, online)`,
      '',
      ...assertions.map((item) => `${item.pass ? 'PASS' : 'FAIL'} ${item.name}${item.detail === '' ? '' : `: ${item.detail}`}`),
      '',
      `stream: ${streamId} liveCursor=${liveCursorSeq} reconciledCursor=${afterBackfillCursor}`,
      `gaps: ${JSON.stringify(control.gateway.getReconcileGaps(DEVICE_ID))}`,
      '',
      'A2: one remote attempt trace + one started/result receipt per retry pair.',
      'Reconcile: ledger backfilled the disconnected range; unreadable source reported a gap.',
      '',
      'Remote cleanup: scripts/m3-cleanup-ivowsl.sh [--purge]',
    ].join('\n')
    writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summaryText}\n`)
    log(summaryText)
    return 0
  } catch (error) {
    log(`RESULT FAIL — ${error instanceof Error ? error.stack : String(error)}`)
    const failure = {
      generatedAt: new Date().toISOString(),
      status: 'FAIL',
      error: error instanceof Error ? error.message : String(error),
      assertions,
      projection: Object.fromEntries(projection),
      projectionIssues,
      devices: devicesEvidence,
    }
    writeFileSync(join(ARTIFACTS, 'results.json'), `${JSON.stringify(failure, null, 2)}\n`)
    writeFileSync(
      join(ARTIFACTS, 'summary.txt'),
      `M3 cross-machine acceptance — FAIL\n${failure.error}\n${assertions
        .map((item) => `${item.pass ? 'PASS' : 'FAIL'} ${item.name}${item.detail === '' ? '' : `: ${item.detail}`}`)
        .join('\n')}\n`,
    )
    return 1
  } finally {
    try {
      const remoteLog = sshRun(`tail -n 200 '${REMOTE_HOME}/logs/node.log'`, { allowFailure: true })
      if (remoteLog?.stdout) writeFileSync(join(LOGS, 'node-ivo.log'), remoteLog.stdout)
    } catch {}
    if (remoteStarted && process.env.M3_KEEP_REMOTE !== '1') {
      try {
        deploy('stop')
      } catch (error) {
        log(`[deploy] stop failed: ${String(error)}`)
      }
    }
    await control.dispose()
    rmSync(workspace, { recursive: true, force: true })
    writeFileSync(join(LOGS, 'crossmachine.log'), `${logLines.join('\n')}\n`)
  }
}

const exitCode = await main()
reportEvidence(REPO, ARTIFACTS)
process.exitCode = exitCode
