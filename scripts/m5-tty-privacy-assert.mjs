#!/usr/bin/env node
/**
 * WP04 tty volatile-channel assertion (oracle-plan §2.5 / §6 WP04 gate).
 *
 * Real processes:
 *   - control: `SecureTransportGateway` (TLS 1.3 mTLS) + control tty api;
 *   - node: `NodeSecureClient` + node-tty bridge;
 *   - tmux: isolated socket `starhive-m5-tty-*` (never a user session).
 *
 * Probes:
 *   1. unique random canary typed via `tty.input`, captured from real output;
 *   2. full-disk scan (control/node SQLite + WAL + tables + audit + normal and
 *      error logs) for the canary raw / base64 / base64url, including a
 *      malformed tty.input rejection;
 *   3. disconnect/reconnect does not replay input (pane history count);
 *   4. >1 MiB output flood: cancel and input control stay <500 ms and overflow
 *      produces an explicit gap frame;
 *   5. `terminate` is not an accepted v2 tty.control action;
 *   6. storage-layer purge removes known v1 tty rows; residual media is stated.
 *
 * Run: node scripts/m5-tty-privacy-assert.mjs [--no-build]
 * Exit: 0 only when every probe passes.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const RUN_ID = `m5-tty-privacy-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const TOKEN_DEVICE = ['dev', 'm5', 'tty', String(process.pid)].join('_')
const ENROLLMENT = `enr_${TOKEN_DEVICE}`
const CANARY = `canary_${randomUUID().replaceAll('-', '').slice(0, 20)}`
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control', '@starhive/node']
const NO_BUILD = process.argv.includes('--no-build')
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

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

function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

function libStale() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/transport/index.js'],
    ['packages/node/src', 'packages/node/lib/tty/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    try {
      if (!existsSync(libPath)) return true
      if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
    } catch {
      return true
    }
  }
  return false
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

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(50)
  }
  throw new Error(`timed out waiting for ${label}`)
}

/** One child with IPC request/reply + event fan-out. */
function startChild(name, script, configPath, logPath) {
  const out = createWriteStream(`${logPath}.log`, { flags: 'a' })
  const err = createWriteStream(`${logPath}.err.log`, { flags: 'a' })
  const child = spawn(process.execPath, [join(HERE, script), configPath], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env },
  })
  child.stdout.pipe(out)
  child.stderr.pipe(err)

  const pending = new Map()
  const eventListeners = new Set()
  const readyWaiters = []
  let nextId = 1
  let readyInfo

  child.on('message', (message) => {
    if (typeof message !== 'object' || message === null) return
    if (message.event === 'ready') {
      readyInfo = message
      for (const resolveReady of readyWaiters.splice(0)) resolveReady(message)
      return
    }
    if (message.id !== undefined) {
      const waiter = pending.get(message.id)
      if (waiter === undefined) return
      pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.ok) waiter.resolve(message.value)
      else {
        const error = new Error(message.error?.message ?? 'child error')
        error.code = message.error?.code
        waiter.reject(error)
      }
      return
    }
    if (message.event !== undefined) {
      for (const listener of [...eventListeners]) listener(message)
    }
  })

  const ready = new Promise((resolveReady) => {
    if (readyInfo !== undefined) resolveReady(readyInfo)
    else readyWaiters.push(resolveReady)
  })

  function request(op, payload = {}, timeoutMs = 10_000) {
    return new Promise((resolveRequest, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${name}: ${op} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve: resolveRequest, reject, timer })
      child.send({ id, op, payload })
    })
  }

  function waitEvent(listener, timeoutMs, label) {
    return new Promise((resolveEvent, reject) => {
      const timer = setTimeout(() => {
        eventListeners.delete(wrapped)
        reject(new Error(`${name}: timed out waiting for ${label}`))
      }, timeoutMs)
      const wrapped = (message) => {
        let matched = false
        try {
          matched = listener(message)
        } catch {
          matched = false
        }
        if (!matched) return
        clearTimeout(timer)
        eventListeners.delete(wrapped)
        resolveEvent(message)
      }
      eventListeners.add(wrapped)
    })
  }

  return {
    child,
    ready,
    request,
    waitEvent,
    async stop() {
      try {
        await request('stop', {}, 5_000)
      } catch {
        child.kill('SIGKILL')
      }
      await new Promise((resolveStop) => {
        if (child.exitCode !== null) resolveStop()
        else {
          child.once('exit', () => resolveStop())
          setTimeout(() => {
            child.kill('SIGKILL')
            resolveStop()
          }, 3_000).unref?.()
        }
      })
      out.end()
      err.end()
    },
  }
}

function decodeOutput(frames) {
  let bytes = 0
  let text = ''
  for (const frame of frames) {
    if (frame.kind === 'output' && typeof frame.data === 'string') {
      const buffer = Buffer.from(frame.data, 'base64')
      bytes += buffer.length
      text += buffer.toString('utf8')
    }
  }
  return { bytes, text }
}

function snapshotText(frames) {
  return frames
    .filter((frame) => frame.kind === 'snapshot')
    .flatMap((frame) => frame.lines ?? [])
    .join('\n')
}

async function pollUntil(control, attachId, predicate, timeoutMs, label) {
  let cursor
  let text = ''
  let snapshot = ''
  let generation = 0
  const seen = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await control.request('poll', {
      attachId,
      ...(cursor === undefined ? {} : { cursor }),
    })
    seen.push(...result.frames)
    if (result.cursor !== undefined) cursor = result.cursor
    text += decodeOutput(result.frames).text
    snapshot += snapshotText(result.frames)
    generation = result.generation
    if (predicate(text, snapshot, seen)) {
      return { text, snapshot, frames: seen, generation, cursor }
    }
    await sleep(40)
  }
  throw new Error(`timed out waiting for ${label}`)
}

const canaryNeedles = (() => {
  const raw = Buffer.from(CANARY, 'utf8')
  return [
    { label: 'raw', needle: raw },
    { label: 'base64', needle: Buffer.from(raw.toString('base64'), 'utf8') },
    { label: 'base64url', needle: Buffer.from(raw.toString('base64url'), 'utf8') },
  ]
})()

function leaksIn(bufferOrText) {
  const buffer = Buffer.isBuffer(bufferOrText)
    ? bufferOrText
    : Buffer.from(bufferOrText, 'utf8')
  return canaryNeedles.filter(({ needle }) => buffer.includes(needle)).map(({ label }) => label)
}

function dumpTables(dbPath) {
  const db = new DatabaseSync(dbPath)
  const chunks = []
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
    for (const table of tables) {
      const name = String(table.name)
      if (name.startsWith('sqlite_')) continue
      try {
        chunks.push(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()))
      } catch {
        // FTS/shadow tables may not be selectable; raw file scan still covers them.
      }
    }
  } finally {
    db.close()
  }
  return chunks.join('\n')
}

function scanArtifact(label, buffers) {
  const leaks = []
  for (const [name, value] of Object.entries(buffers)) {
    if (value === undefined) continue
    const found = leaksIn(value)
    if (found.length > 0) leaks.push(`${name}:${found.join(',')}`)
  }
  return check(`privacy: ${label} has no canary (raw/base64/base64url)`, leaks.length === 0, leaks)
}

function readIfExists(path) {
  return existsSync(path) ? readFileSync(path) : undefined
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  const controlHome = join(ROOT, 'control')
  const nodeHome = join(ROOT, 'node')
  mkdirSync(controlHome, { recursive: true })
  mkdirSync(nodeHome, { recursive: true })
  mkdirSync(join(ROOT, 'logs'), { recursive: true })
  console.log(`m5-tty-privacy assertion ${new Date().toISOString()}`)
  console.log(`run root: ${ROOT}`)

  if (!build()) throw new Error('build failed')

  const contracts = await load('packages/contracts/lib/index.js')
  const transport = await load('packages/control/lib/transport/index.js')
  const storeModule = await load('packages/control/lib/core/store/index.js')
  const nodeCore = await load('packages/node/lib/core/index.js')
  const nodeTty = await load('packages/node/lib/tty/index.js')

  const pki = transport.ensureControlPki({ home: controlHome, serverHost: '127.0.0.1' })
  const deviceCert = transport.issueDeviceCertificate({
    pki,
    deviceId: TOKEN_DEVICE,
    enrollmentId: ENROLLMENT,
  })
  const serverSpki = transport.inspectCertificate(pki.serverCertPath).spkiSha256

  const controlDb = join(controlHome, 'control.db')
  const nodeDb = join(nodeHome, 'node.db')
  const controlConfig = join(ROOT, 'control-config.json')
  const nodeConfig = join(ROOT, 'node-config.json')
  writeFileSync(
    controlConfig,
    JSON.stringify({
      home: controlHome,
      dbPath: controlDb,
      deviceId: TOKEN_DEVICE,
      enrollmentId: ENROLLMENT,
      certSpkiSha256: deviceCert.identity.spkiSha256,
      pki,
      deviceName: 'm5-tty-node',
    }),
  )
  writeFileSync(
    nodeConfig,
    JSON.stringify({
      url: '',
      deviceId: TOKEN_DEVICE,
      enrollmentId: ENROLLMENT,
      caPath: pki.caCertPath,
      certPath: deviceCert.certPath,
      keyPath: deviceCert.keyPath,
      controlSpkiSha256: serverSpki,
      home: nodeHome,
      databasePath: nodeDb,
      socket: `starhive-m5-tty-${process.pid}`,
      sessionName: 'm5-tty',
    }),
  )

  const control = startChild('control', 'm5-tty-control-child.mjs', controlConfig, join(ROOT, 'logs', 'control'))
  const controlReady = await Promise.race([
    control.ready,
    sleep(10_000).then(() => {
      throw new Error('control child did not become ready')
    }),
  ])
  console.log(`control url: ${controlReady.url}`)

  const nodeConfigData = JSON.parse(readFileSync(nodeConfig, 'utf8'))
  nodeConfigData.url = controlReady.url
  writeFileSync(nodeConfig, JSON.stringify(nodeConfigData))
  const node = startChild('node', 'm5-tty-node-child.mjs', nodeConfig, join(ROOT, 'logs', 'node'))
  const nodeReady = await Promise.race([
    node.ready,
    sleep(10_000).then(() => {
      throw new Error('node child did not become ready')
    }),
  ])
  const streamId = nodeReady.streamId
  console.log(`stream: ${streamId}`)

  try {
    await waitUntil(async () => (await node.request('phase')) === 'active', 10_000, 'node active')
    check('admission: node reached active', true)

    const attached = await control.request('attach', { streamId, mode: 'ops_shell' })
    check('tty.attach: control bound a v2 attachment', typeof attached.attachId === 'string', {
      attachId: attached.attachId,
      connectionEpoch: attached.connectionEpoch,
    })
    const first = await pollUntil(
      control,
      attached.attachId,
      (_text, snapshot) => snapshot.includes('tty$'),
      10_000,
      'bounded snapshot',
    )
    check('tty.attach: snapshot arrived', first.snapshot.includes('tty$'), first.snapshot.slice(-80))
    check(
      'tty.attach: stream id carries the socket identity',
      streamId.startsWith('tty:managed:') && attached.streamId === streamId,
      streamId,
    )

    // 1) unique canary typed through the volatile input path.
    await control.request('input', {
      attachId: attached.attachId,
      op: 'input',
      data: Buffer.from(`echo ${CANARY}`, 'utf8').toString('base64'),
      generation: first.generation,
    })
    await control.request('input', {
      attachId: attached.attachId,
      op: 'key',
      key: 'Enter',
      generation: first.generation,
    })
    const echoed = await pollUntil(
      control,
      attached.attachId,
      (text) => text.includes(CANARY),
      10_000,
      'canary echo',
    )
    check('input: canary echoed from the real tmux pane', echoed.text.includes(CANARY))

    // Malformed input: the body carries the canary in an unknown field; the
    // rejection may only log a code.
    await control.request('sendMalformed', {
      payload: {
        streamId,
        connectionEpoch: attached.connectionEpoch,
        generation: first.generation,
        inputGeneration: 0,
        op: 'input',
        data: Buffer.from(CANARY, 'utf8').toString('base64'),
        command: `send-keys ${CANARY}`,
      },
    })
    // Valid schema but stale epoch: rejected with a code, body never logged.
    await control.request('sendMalformed', {
      payload: {
        streamId,
        connectionEpoch: '33333333-3333-4333-8333-333333333333',
        generation: first.generation,
        inputGeneration: 0,
        op: 'input',
        data: Buffer.from(CANARY, 'utf8').toString('base64'),
      },
    })
    await sleep(300)

    // 3) disconnect/reconnect must not replay the input.
    await node.request('disconnect')
    await sleep(400)
    await node.request('reconnect')
    await waitUntil(async () => (await node.request('phase')) === 'active', 10_000, 'reconnect active')
    const stale = await control
      .request('input', {
        attachId: attached.attachId,
        op: 'key',
        key: 'Enter',
        generation: first.generation,
      })
      .then(
        () => undefined,
        (error) => error,
      )
    check(
      'reconnect: old attachment epoch cannot send input (no replay)',
      stale?.code === 'stale_connection_epoch',
      stale?.code,
    )
    const reattached = await control.request('attach', { streamId, mode: 'ops_shell' })
    await pollUntil(
      control,
      reattached.attachId,
      (_text, snapshot) => snapshot.includes('tty$'),
      10_000,
      'reconnect snapshot',
    )
    const pane = await node.request('capture')
    const occurrences = pane.split(CANARY).length - 1
    check(
      'reconnect: input was not replayed (pane history has one command + one output)',
      occurrences === 2,
      { occurrences },
    )

    // 4) output flood: cancel/ack and input control must stay responsive.
    const before = await pollUntil(
      control,
      reattached.attachId,
      (_text, snapshot) => snapshot.includes('tty$'),
      10_000,
      'flood snapshot',
    )
    await control.request('input', {
      attachId: reattached.attachId,
      op: 'input',
      data: Buffer.from("head -c 2097152 /dev/zero | tr '\\0' 'A'", 'utf8').toString('base64'),
      generation: before.generation,
    })
    await control.request('input', {
      attachId: reattached.attachId,
      op: 'key',
      key: 'Enter',
      generation: before.generation,
    })

    await sleep(150)
    const cancel = await control.request('cancelLatency', {}, 10_000)
    check(
      'flood: durable cancel ack <500ms during output flood',
      cancel.ok === true && cancel.latencyMs < 500,
      cancel,
    )

    const resizeStarted = Date.now()
    const resize = await control.request('input', {
      attachId: reattached.attachId,
      op: 'resize',
      cols: 120,
      rows: 30,
      generation: before.generation,
    })
    const resizeResult = await control.waitEvent(
      (message) =>
        message.event === 'tty.result' &&
        message.payload?.requestMessageId === resize.requestMessageId,
      2_000,
      'tty.result for resize',
    )
    const resizeLatency = Date.now() - resizeStarted
    check(
      'flood: input-control tty.result <500ms during output flood',
      resizeResult.payload.status === 'accepted' && resizeLatency < 500,
      { latencyMs: resizeLatency, status: resizeResult.payload.status },
    )

    // Do not poll while the burst is in flight: the bounded relay/buffer must
    // overflow and surface an explicit gap instead of silently splicing.
    await sleep(1_500)
    let floodCursor
    let floodBytes = 0
    let floodGap = false
    let maxFrameBytes = 0
    const floodDeadline = Date.now() + 15_000
    while (Date.now() < floodDeadline) {
      const result = await control.request('poll', {
        attachId: reattached.attachId,
        ...(floodCursor === undefined ? {} : { cursor: floodCursor }),
      })
      if (result.cursor !== undefined) floodCursor = result.cursor
      floodBytes += decodeOutput(result.frames).bytes
      for (const frame of result.frames) {
        maxFrameBytes = Math.max(maxFrameBytes, Buffer.byteLength(JSON.stringify(frame)))
        if (frame.kind === 'control' && frame.event === 'gap') floodGap = true
      }
      if (floodGap || result.frames.length === 0) break
      await sleep(20)
    }
    const stats = await node.request('stats')
    check(
      'flood: more than 1 MiB of terminal output was produced',
      stats.streamBytes > 1_000_000,
      { streamBytes: stats.streamBytes },
    )
    check('flood: overflow surfaced an explicit gap frame', floodGap, {
      retainedBytes: floodBytes,
    })
    check(
      'flood: every received frame is ≤32 KiB',
      maxFrameBytes > 0 && maxFrameBytes <= contracts.TTY_MAX_FRAME_BYTES,
      { maxFrameBytes },
    )

    // 5) terminate is not a v2 tty.control action.
    const controlBase = {
      streamId,
      connectionEpoch: reattached.connectionEpoch,
      generation: before.generation,
    }
    check(
      'v2: tty.control rejects terminate',
      contracts.ttyControlRequestV2Schema.safeParse({ ...controlBase, action: 'terminate' })
        .success === false,
    )
    check(
      'v2: envelope parser rejects a tty.control terminate payload',
      contracts.parseEnvelopeV2({
        v: 2,
        type: 'tty.control',
        messageId: contracts.newMessageId(),
        correlationId: contracts.newCorrelationId(),
        sentAt: new Date().toISOString(),
        admissionRevision: 1,
        payload: { ...controlBase, action: 'terminate' },
      }).ok === false,
    )
    check(
      'v2: durable agent.command carries terminate',
      contracts.agentTerminateCommandSchema.safeParse({
        operationId: 'op_m5_tty',
        requestKey: 'm5-tty-terminate',
        requestHash: 'a'.repeat(64),
        action: 'terminate',
        instanceId: 'inst_m5_tty',
        expectedGeneration: 1,
      }).success === true,
    )
  } finally {
    await node.stop()
    await control.stop()
  }

  // -------------------------------------------------------------------------
  // 2) volatile bypass: no tty byte/control row reached either outbox/inbox
  // -------------------------------------------------------------------------
  function countRows(dbPath, sql) {
    const db = new DatabaseSync(dbPath)
    try {
      return Number(db.prepare(sql).get()?.n ?? 0)
    } finally {
      db.close()
    }
  }
  const controlTtyRows =
    countRows(controlDb, "SELECT COUNT(*) AS n FROM outbox WHERE payload LIKE '%\"type\":\"tty.%'") +
    countRows(controlDb, "SELECT COUNT(*) AS n FROM transport_inbox WHERE type LIKE 'tty.%'") +
    countRows(controlDb, "SELECT COUNT(*) AS n FROM transport_durable_inbox WHERE type LIKE 'tty.%'")
  check('bypass: control persisted zero tty rows (outbox/inbox)', controlTtyRows === 0, {
    controlTtyRows,
  })
  const nodeTtyRows =
    countRows(nodeDb, "SELECT COUNT(*) AS n FROM outbox WHERE type LIKE 'tty.%'") +
    countRows(nodeDb, "SELECT COUNT(*) AS n FROM inbox WHERE type LIKE 'tty.%'") +
    countRows(nodeDb, "SELECT COUNT(*) AS n FROM inbox_v2 WHERE type LIKE 'tty.%'")
  check('bypass: node persisted zero tty rows (outbox/inbox)', nodeTtyRows === 0, {
    nodeTtyRows,
  })

  // -------------------------------------------------------------------------
  // 2) privacy scan of DB/WAL/tables/audit/logs
  // -------------------------------------------------------------------------
  const controlDump = dumpTables(controlDb)
  const nodeDump = dumpTables(nodeDb)
  scanArtifact('control SQLite file', { db: readIfExists(controlDb) })
  scanArtifact('control WAL', { wal: readIfExists(`${controlDb}-wal`) })
  scanArtifact('control tables', { dump: controlDump })
  const auditLeak = leaksIn(controlDump)
  check('privacy: control audit/outbox/inbox rows carry no canary', auditLeak.length === 0, auditLeak)
  scanArtifact('node SQLite file', { db: readIfExists(nodeDb) })
  scanArtifact('node WAL', { wal: readIfExists(`${nodeDb}-wal`) })
  scanArtifact('node tables', { dump: nodeDump })
  const nodeLogs = [
    readIfExists(join(ROOT, 'logs', 'node.log')),
    readIfExists(join(ROOT, 'logs', 'node.err.log')),
  ]
  const controlLogs = [
    readIfExists(join(ROOT, 'logs', 'control.log')),
    readIfExists(join(ROOT, 'logs', 'control.err.log')),
  ]
  scanArtifact('node normal/error logs', {
    out: nodeLogs[0],
    err: nodeLogs[1],
  })
  scanArtifact('control normal/error logs', {
    out: controlLogs[0],
    err: controlLogs[1],
  })
  const malformedLogged = nodeLogs
    .filter((value) => value !== undefined)
    .some((value) => value.toString('utf8').includes('invalid v2 envelope'))
  check(
    'privacy: malformed tty.input produced an error log without the body',
    malformedLogged && nodeLogs.every((value) => value === undefined || leaksIn(value).length === 0),
    { malformedLogged },
  )

  // -------------------------------------------------------------------------
  // 6) storage-layer tty queue purge
  // -------------------------------------------------------------------------
  const legacyStore = new storeModule.StoreService({ home: controlHome, dbPath: controlDb })
  const legacyInbox = new transport.TransportInbox(legacyStore)
  const v1Envelope = contracts.envelopeSchema.parse({
    v: 1,
    type: 'tty.input',
    messageId: contracts.newMessageId(),
    correlationId: contracts.newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      streamId: 'tty:$0:%0',
      generation: 1,
      inputGeneration: 0,
      op: 'input',
      data: Buffer.from(CANARY).toString('base64'),
    },
  })
  const v2Envelope = contracts.envelopeV2Schema.parse({
    v: 2,
    type: 'tty.input',
    messageId: contracts.newMessageId(),
    correlationId: contracts.newCorrelationId(),
    sentAt: new Date().toISOString(),
    admissionRevision: 1,
    payload: {
      streamId: 'tty:managed:$0:%0',
      connectionEpoch: '44444444-4444-4444-8444-444444444444',
      generation: 1,
      inputGeneration: 0,
      op: 'input',
      data: Buffer.from(CANARY).toString('base64'),
    },
  })
  legacyInbox.insert(v1Envelope)
  legacyInbox.commitDurable({
    peerDeviceId: TOKEN_DEVICE,
    peerEnrollmentId: ENROLLMENT,
    admissionRevision: 1,
    envelope: v2Envelope,
  })
  legacyStore.withTx(() => {
    legacyStore.outbox.append({
      topic: 'transport.envelope.v2',
      payload: { deviceId: TOKEN_DEVICE, envelope: v2Envelope },
    })
  })
  const controlPurged = legacyInbox.purgeTtyQueue()
  legacyStore.close()
  const legacyControlRaw = readIfExists(controlDb)
  const legacyControlDump = dumpTables(controlDb)
  check(
    'cleanup: control storage purge removed every known tty row',
    controlPurged.legacyInbox >= 1 && controlPurged.durableInbox >= 1 && controlPurged.outbox >= 1,
    controlPurged,
  )
  check(
    'cleanup: control purge leaves no tty rows behind',
    !legacyControlDump.includes('"tty.input"') && !legacyControlDump.includes('"tty.stream"'),
  )
  const residualLegacyControl = leaksIn(legacyControlRaw)

  const nodeStore = new nodeCore.NodeStore({ path: nodeDb })
  nodeStore.insertInbox(v1Envelope)
  nodeStore.insertOutbox(v1Envelope)
  nodeStore.commitDurableInbox('control', '', 1, v2Envelope)
  const nodePurged = nodeStore.purgeTtyQueue()
  nodeStore.close()
  const legacyNodeRaw = readIfExists(nodeDb)
  const legacyNodeDump = dumpTables(nodeDb)
  check(
    'cleanup: node storage purge removed every known tty row',
    nodePurged.inbox >= 1 && nodePurged.outbox >= 1 && nodePurged.durableInbox >= 1,
    nodePurged,
  )
  check(
    'cleanup: node purge leaves no tty rows behind',
    !legacyNodeDump.includes('"tty.input"') && !legacyNodeDump.includes('"tty.stream"'),
  )
  const residualLegacyNode = leaksIn(legacyNodeRaw)

  const passed = items.filter((item) => item.pass).length
  const summary = [
    `m5-tty-privacy assertion ${new Date().toISOString()}`,
    `status: ${passed === items.length ? 'PASS' : 'FAIL'} (${passed}/${items.length})`,
    `canary: ${CANARY}`,
    ...items.map(
      (item) =>
        `${item.pass ? 'PASS' : 'FAIL'} ${item.name}${item.detail === undefined ? '' : ` :: ${JSON.stringify(item.detail)}`}`,
    ),
    'residual: deleting SQLite rows is not a media erase. WAL/backups/SSD free pages and any previously copied database may still contain historical tty bytes; this run keeps the canary out of the live control/node databases and logs, and the seeded purge probe reports raw-file residue explicitly.',
    `residual probe: control=${JSON.stringify(residualLegacyControl)} node=${JSON.stringify(residualLegacyNode)}`,
  ].join('\n')
  writeFileSync(join(ROOT, 'summary.txt'), `${summary}\n`)
  writeFileSync(
    join(ROOT, 'results.json'),
    `${JSON.stringify({ runAt: new Date().toISOString(), canary: CANARY, items, residual: { control: residualLegacyControl, node: residualLegacyNode } }, null, 2)}\n`,
  )
  console.log('')
  console.log(summary)

  if (passed !== items.length) process.exitCode = 1
}

try {
  await main()
} catch (error) {
  console.error(`HARNESS ERROR: ${error?.stack ?? error}`)
  process.exitCode = 1
}
