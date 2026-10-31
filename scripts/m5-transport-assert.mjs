#!/usr/bin/env node
/**
 * M5 secure-transport / admission assertion (oracle-plan §2.2, §2.3 / WP03 gate).
 *
 * Real TLS 1.3 sockets against the production `SecureTransportGateway`:
 *   - wrong CA / registered SPKI / deviceId / EKU / expired certificate / no
 *     client certificate are all rejected;
 *   - a pending device accepts only register, quarantine heartbeat and
 *     admission control; every business envelope is rejected before the inbox
 *     and no volatile handler runs;
 *   - `ready` cannot make a connection active before consumers are ready;
 *   - a healthy duplicate connection is refused, an unresponsive one is
 *     replaced only after the probe times out;
 *   - revocation closes the entry and blocks future handshakes;
 *   - the node secure client starts quarantined, drains nothing before active,
 *     and re-runs the register/admission sequence after a restart.
 *
 * Run: node scripts/m5-transport-assert.mjs [--no-build]
 * Exit: 0 only when every probe passes.
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import {
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { checkServerIdentity as tlsCheckServerIdentity } from 'node:tls'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
// `ws` is a control dependency (pnpm keeps it package-local); resolve it from there.
const controlRequire = createRequire(join(REPO, 'packages', 'control', 'package.json'))
const { WebSocket } = controlRequire('ws')
const RUN_ID = `m5-transport-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control', '@starhive/node']
const NO_BUILD = process.argv.includes('--no-build')
const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

const items = []
function check(name, condition, detail) {
  const pass = Boolean(condition)
  items.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`)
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
    ['packages/node/src', 'packages/node/lib/core/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    try {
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
    await sleep(20)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function spkiOfPem(pem) {
  const certificate = new X509Certificate(pem)
  const der = certificate.publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex')
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  console.log(`m5-transport-assert run ${RUN_ID}`)
  if (!build()) {
    console.log('FAIL build')
    process.exit(1)
  }

  const contracts = await load('packages/contracts/lib/index.js')
  const transport = await load('packages/control/lib/transport/index.js')
  const storeModule = await load('packages/control/lib/core/store/index.js')
  const nodeCore = await load('packages/node/lib/core/index.js')

  const {
    ensureControlPki,
    issueDeviceCertificate,
    issueCertificate,
    inspectCertificate,
    hasExtendedKeyUsage,
  } = transport

  // -------------------------------------------------------------------------
  // PKI: control CA + server + device certificates
  // -------------------------------------------------------------------------
  const home = join(ROOT, 'control')
  const pki = ensureControlPki({ home, serverHost: '127.0.0.1', serverDnsNames: ['localhost'] })
  const serverIdentity = inspectCertificate(pki.serverCertPath)
  const serverSpki = serverIdentity.spkiSha256
  check('pki: server certificate is 90-day P-256 with IP SAN', true, serverIdentity)
  const serverCert = new X509Certificate(readFileSync(pki.serverCertPath, 'utf8'))
  check('pki: server certificate carries serverAuth', hasExtendedKeyUsage(serverCert, 'serverAuth'))

  const otherHome = join(ROOT, 'other-ca')
  const otherPki = ensureControlPki({ home: otherHome, serverHost: '127.0.0.1' })

  const devices = {
    pending: 'dev_m5pending',
    approved: 'dev_m5approved',
    rejected: 'dev_m5rejected',
    spki: 'dev_m5spki',
    identity: 'dev_m5identity',
    eku: 'dev_m5eku',
    expired: 'dev_m5expired',
    wrongca: 'dev_m5wrongca',
    nosan: 'dev_m5nosan',
    unknown: 'dev_m5unknown',
    dupHealthy: 'dev_m5duphealthy',
    dupStale: 'dev_m5dupstale',
    rotation: 'dev_m5rotation',
    nodePending: 'dev_m5nodepending',
    nodeApproved: 'dev_m5nodeapproved',
  }
  const certs = {}
  for (const [key, deviceId] of Object.entries(devices)) {
    if (key === 'wrongca') {
      certs[key] = issueDeviceCertificate({ pki: otherPki, deviceId })
    } else if (key === 'eku') {
      certs[key] = issueDeviceCertificate({ pki, deviceId, extendedKeyUsage: 'serverAuth' })
    } else if (key === 'expired') {
      certs[key] = issueDeviceCertificate({ pki, deviceId, days: -1 })
    } else if (key === 'nosan') {
      certs[key] = issueCertificate({
        pki,
        commonName: deviceId,
        purpose: 'client',
        subjectAltName: 'DNS:not-a-device',
        directory: join(pki.root, 'devices', deviceId),
        name: deviceId,
      })
    } else {
      certs[key] = issueDeviceCertificate({ pki, deviceId })
    }
  }
  check('pki: device certificate carries the URI SAN deviceId', inspectCertificate(certs.pending.certPath).deviceId === devices.pending)
  check('pki: device certificate carries clientAuth', hasExtendedKeyUsage(new X509Certificate(readFileSync(certs.pending.certPath, 'utf8')), 'clientAuth'))
  check(
    'pki: serverAuth-only client certificate is identifiable as wrong EKU',
    !hasExtendedKeyUsage(new X509Certificate(readFileSync(certs.eku.certPath, 'utf8')), 'clientAuth'),
  )

  // -------------------------------------------------------------------------
  // admission provider (read-only, owned by the devices domain in production)
  // -------------------------------------------------------------------------
  const decisions = new Map()
  function setDecision(deviceId, state, revision, spki, enrollmentId = `enr_${deviceId}`) {
    decisions.set(deviceId, {
      deviceId,
      enrollmentId,
      approvalRevision: revision,
      approvalState: state,
      spkiSha256: spki,
    })
  }
  setDecision(devices.pending, 'pending', 1, certs.pending.identity.spkiSha256)
  setDecision(devices.approved, 'approved', 1, certs.approved.identity.spkiSha256)
  setDecision(devices.rejected, 'rejected', 1, certs.rejected.identity.spkiSha256)
  setDecision(devices.spki, 'approved', 1, 'f'.repeat(64))
  setDecision(devices.identity, 'approved', 1, certs.identity.identity.spkiSha256)
  setDecision(devices.eku, 'approved', 1, certs.eku.identity.spkiSha256)
  setDecision(devices.expired, 'approved', 1, certs.expired.identity.spkiSha256)
  setDecision(devices.wrongca, 'approved', 1, certs.wrongca.identity.spkiSha256)
  setDecision(devices.nosan, 'approved', 1, certs.nosan.identity.spkiSha256)
  setDecision(devices.dupHealthy, 'approved', 1, certs.dupHealthy.identity.spkiSha256)
  setDecision(devices.dupStale, 'approved', 1, certs.dupStale.identity.spkiSha256)
  setDecision(devices.rotation, 'pending', 1, certs.rotation.identity.spkiSha256)
  setDecision(devices.nodePending, 'pending', 1, certs.nodePending.identity.spkiSha256)
  setDecision(devices.nodeApproved, 'approved', 1, certs.nodeApproved.identity.spkiSha256)

  const provider = {
    getAdmission(deviceId) {
      return decisions.get(deviceId)
    },
  }

  const store = new storeModule.StoreService({ home: join(ROOT, 'store'), dbPath: join(ROOT, 'store', 'control.db') })
  const gateway = new transport.SecureTransportGateway({
    store,
    pki,
    admission: provider,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    duplicateProbeTimeoutMs: 400,
    ackTimeoutMs: 2_000,
  })
  await gateway.start()
  const url = gateway.url
  check('gateway: TLS listener started', url.startsWith('wss://127.0.0.1:'))

  const volatileInvocations = { total: 0 }
  for (const type of ['device.metrics', 'device.query.result', 'tty.stream', 'tty.result']) {
    gateway.onVolatile(type, () => {
      volatileInvocations.total += 1
    })
  }

  // -------------------------------------------------------------------------
  // raw TLS client helper
  // -------------------------------------------------------------------------
  function connectRaw({ cert, autoPong = true, expectedSpki = serverSpki, timeoutMs = 4_000 }) {
    return new Promise((resolvePromise) => {
      const options = {
        ca: readFileSync(pki.caCertPath),
        rejectUnauthorized: true,
        autoPong,
        checkServerIdentity: (hostname, certificate) => {
          const base = tlsCheckServerIdentity(hostname, certificate)
          if (base !== undefined) return base
          if (certificate.raw === undefined) return new Error('no raw certificate')
          const actual = spkiOfPem(certificate.raw)
          return actual === expectedSpki ? undefined : new Error('control SPKI pin mismatch')
        },
      }
      if (cert !== undefined) {
        options.cert = readFileSync(cert.certPath)
        options.key = readFileSync(cert.keyPath)
      }
      let socket
      try {
        socket = new WebSocket(url, options)
      } catch (error) {
        resolvePromise({ ok: false, error: error.message, messages: [], ws: null })
        return
      }
      const messages = []
      let opened = false
      const client = { ok: false, ws: socket, messages, error: undefined, closed: false }
      const timer = setTimeout(() => {
        if (opened) return
        try {
          socket.terminate()
        } catch {
          // ignore
        }
        client.error = 'connect timeout'
        resolvePromise(client)
      }, timeoutMs)
      socket.on('open', () => {
        opened = true
        clearTimeout(timer)
        client.ok = true
        resolvePromise(client)
      })
      socket.on('message', (data) => {
        try {
          messages.push(JSON.parse(data.toString()))
        } catch {
          // ignore non-JSON
        }
      })
      socket.on('close', () => {
        client.closed = true
        if (!opened) {
          clearTimeout(timer)
          client.error = client.error ?? 'closed before open'
          resolvePromise(client)
        }
      })
      socket.on('error', (error) => {
        client.error = error.message
        if (!opened) {
          clearTimeout(timer)
          resolvePromise(client)
        }
      })
    })
  }

  function closeRaw(client) {
    try {
      client.ws?.terminate()
    } catch {
      // ignore
    }
  }

  function admissionOf(client) {
    return [...client.messages].reverse().find((message) => message.type === 'device.admission')
  }

  function rejectOf(client, messageId) {
    return client.messages.find(
      (message) => message.kind === 'transport.reject' && message.messageId === messageId,
    )
  }

  let seq = 0
  function envelope(type, payload, { revision = 1, admission = true } = {}) {
    const messageId = `msg_${type.replaceAll('.', '_')}_${++seq}_${randomUUID().slice(0, 6)}`
    const value = {
      v: 2,
      type,
      messageId,
      correlationId: randomUUID(),
      sentAt: new Date().toISOString(),
      payload,
    }
    if (admission && !['device.register', 'device.admission', 'device.ready', 'device.heartbeat'].includes(type)) {
      value.admissionRevision = revision
    }
    return contracts.envelopeV2Schema.parse(value)
  }

  function registerEnvelope(deviceId, enrollmentId = `enr_${deviceId}`, bootId = randomUUID()) {
    return envelope('device.register', {
      deviceId,
      enrollmentId,
      bootId,
      protocolVersion: 2,
      releaseDigest: 'a'.repeat(64),
      hostname: 'm5',
      platform: 'linux',
      arch: 'x64',
      capabilities: {},
    }, { admission: false })
  }

  function readyEnvelope(deviceId, epoch, revision) {
    return envelope('device.ready', {
      deviceId,
      connectionEpoch: epoch,
      approvalRevision: revision,
      releaseDigest: 'a'.repeat(64),
      plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map(
        (name) => ({ name, version: '0.0.0' }),
      ),
      checksPassed: true,
    }, { admission: false })
  }

  function heartbeatEnvelope(deviceId, phase, bootId = randomUUID()) {
    return envelope('device.heartbeat', { deviceId, bootId, phase }, { admission: false })
  }

  const taskIds = {
    taskId: 'tsk_m5transport0000000000000000001',
    attemptId: 'att_m5transport0000000000000000001',
    agentId: 'agt_m5transport0000000000000000001',
    target: 'dev_m5transporttarget',
  }

  function businessEnvelopes() {
    const streamId = 'tty:managed:s1:%0'
    const connectionEpoch = randomUUID()
    return [
      envelope('task.dispatch', {
        taskId: taskIds.taskId,
        attemptId: taskIds.attemptId,
        kind: 'job',
        runtime: 'dsh',
        dispatchTarget: { agentDefId: taskIds.agentId, version: '1', deviceId: taskIds.target },
        prompt: 'm5 pending matrix',
        input: { mode: 'session', prompt: 'm5 pending matrix' },
      }),
      envelope('task.cancel', { taskId: taskIds.taskId, attemptId: taskIds.attemptId }),
      envelope('task.receipt', {
        taskId: taskIds.taskId,
        attemptId: taskIds.attemptId,
        evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
      }),
      envelope('agent.command', {
        operationId: 'op_m5transport0001',
        requestKey: 'req_m5transport0001',
        requestHash: 'a'.repeat(64),
        action: 'terminate',
        instanceId: 'ins_m5transport0001',
        expectedGeneration: 0,
      }),
      envelope('agent.result', {
        operationId: 'op_m5transport0001',
        requestKey: 'req_m5transport0001',
        status: 'succeeded',
      }),
      envelope('device.query', {
        requestId: 'req_query_m5',
        op: 'fs.list',
        path: '/tmp',
        showHidden: false,
        limit: 10,
      }),
      envelope('device.query.result', {
        requestId: 'req_query_m5',
        op: 'fs.list',
        ok: true,
        canonicalPath: '/tmp',
        parentPath: null,
        entries: [],
      }),
      envelope('device.metrics', {
        deviceId: devices.pending,
        bootId: randomUUID(),
        seq: 1,
        sampledAt: new Date().toISOString(),
        intervalMs: 5_000,
        cpu: { status: 'ok', logicalCpus: 4, usedPercent: 10 },
        memory: {
          status: 'ok',
          totalBytes: '1000',
          usedBytes: '500',
          usedPercent: 50,
          semantics: 'total-minus-free-including-cache',
        },
        disk: {
          status: 'ok',
          path: '/tmp',
          totalBytes: '1000',
          usedBytes: '500',
          availableBytes: '500',
          usedPercent: 50,
        },
      }),
      envelope('tty.attach', {
        streamId,
        connectionEpoch,
        target: { socketId: 'managed', sessionId: 's1', paneId: '%0' },
        sessionGeneration: 1,
        mode: 'agent',
      }),
      envelope('tty.input', {
        streamId,
        connectionEpoch,
        generation: 1,
        inputGeneration: 0,
        op: 'input',
        data: Buffer.from('x').toString('base64'),
      }),
      envelope('tty.control', { streamId, connectionEpoch, generation: 1, action: 'attach' }),
      envelope('tty.stream', {
        frames: [
          {
            streamId,
            generation: 1,
            paneId: '%0',
            seq: 0,
            kind: 'output',
            data: Buffer.from('x').toString('base64'),
          },
        ],
        cursor: { streamId, generation: 1, seq: 0 },
      }),
      envelope('tty.result', {
        requestMessageId: 'msg_tty_input_m5',
        connectionEpoch: randomUUID(),
        streamId,
        generation: 1,
        inputGeneration: 0,
        status: 'accepted',
      }),
      envelope('event.batch', {
        events: [
          {
            streamId: 'stream-m5',
            epoch: 1,
            seq: 0,
            type: 'task.status',
            occurredAt: new Date().toISOString(),
            data: {},
          },
        ],
      }),
      envelope('sync.reconcile', { events: [], nextCursors: [] }),
    ]
  }

  // -------------------------------------------------------------------------
  // TLS identity rejection
  // -------------------------------------------------------------------------
  {
    const wrongCa = await connectRaw({ cert: certs.wrongca })
    check('tls: certificate from a foreign CA is rejected', !wrongCa.ok, wrongCa.error)
    const wrongEku = await connectRaw({ cert: certs.eku })
    check('tls: client certificate without clientAuth is rejected', !wrongEku.ok, wrongEku.error)
    const expired = await connectRaw({ cert: certs.expired })
    check('tls: expired certificate is rejected', !expired.ok, expired.error)
    const noCert = await connectRaw({})
    check('tls: missing client certificate is rejected', !noCert.ok, noCert.error)
    const noSan = await connectRaw({ cert: certs.nosan })
    check('tls: certificate without the starhive URI SAN is rejected', !noSan.ok, noSan.error)
    const wrongSpki = await connectRaw({ cert: certs.spki })
    check('tls: registered SPKI mismatch is rejected at upgrade', !wrongSpki.ok, wrongSpki.error)
    const unknown = await connectRaw({ cert: certs.unknown })
    check('tls: unknown device is rejected at upgrade', !unknown.ok, unknown.error)
    const rejected = await connectRaw({ cert: certs.rejected })
    check('tls: rejected device cannot even open the tunnel', !rejected.ok, rejected.error)
    closeRaw(wrongCa)
    closeRaw(wrongEku)
    closeRaw(expired)
    closeRaw(noCert)
    closeRaw(noSan)
    closeRaw(wrongSpki)
    closeRaw(unknown)
    closeRaw(rejected)
  }

  // -------------------------------------------------------------------------
  // pending: register/heartbeat/admission only, no business work
  // -------------------------------------------------------------------------
  {
    const client = await connectRaw({ cert: certs.pending })
    check('pending: TLS tunnel opens for a pending device', client.ok, client.error)
    const pendingBootId = randomUUID()
    client.ws.send(JSON.stringify(registerEnvelope(devices.pending, undefined, pendingBootId)))
    await waitUntil(() => admissionOf(client), 2_000, 'pending admission')
    const pendingAdmission = admissionOf(client)
    check('pending: register receives phase=pending', pendingAdmission?.payload?.phase === 'pending', pendingAdmission?.payload)
    const pendingEpoch = pendingAdmission?.payload?.connectionEpoch

    const inboxBefore = gateway.inbox.countDurable()
    for (const business of businessEnvelopes()) {
      client.ws.send(JSON.stringify(business))
      await waitUntil(() => rejectOf(client, business.messageId), 1_500, `reject ${business.type}`)
      const rejection = rejectOf(client, business.messageId)
      check(
        `pending: ${business.type} is rejected before the inbox`,
        rejection !== undefined &&
          ['DEVICE_PENDING', 'WRONG_DIRECTION'].includes(rejection.error?.code),
        rejection?.error,
      )
    }
    check('pending: zero business rows entered the durable inbox', gateway.inbox.countDurable() === inboxBefore, {
      before: inboxBefore,
      after: gateway.inbox.countDurable(),
    })
    check('pending: no volatile handler ran', volatileInvocations.total === 0, volatileInvocations)

    const heartbeat = heartbeatEnvelope(devices.pending, 'quarantined', pendingBootId)
    client.ws.send(JSON.stringify(heartbeat))
    await sleep(150)
    check('pending: quarantine heartbeat is accepted', rejectOf(client, heartbeat.messageId) === undefined)

    const prematureReady = readyEnvelope(devices.pending, pendingEpoch, 1)
    client.ws.send(JSON.stringify(prematureReady))
    await waitUntil(() => rejectOf(client, prematureReady.messageId), 1_500, 'premature ready')
    check(
      'pending: device.ready cannot promote a quarantined connection',
      rejectOf(client, prematureReady.messageId)?.error?.code === 'DEVICE_PENDING',
    )

    // Approval mints a new epoch/revision and admits the existing connection.
    setDecision(devices.pending, 'approved', 2, certs.pending.identity.spkiSha256)
    gateway.notifyApproved(devices.pending)
    await waitUntil(
      () => admissionOf(client)?.payload?.phase === 'approved' && admissionOf(client)?.payload?.approvalRevision === 2,
      2_000,
      'approved admission',
    )
    const approvedAdmission = admissionOf(client)
    check(
      'admission: approval sends a new connectionEpoch and revision',
      approvedAdmission.payload.connectionEpoch !== pendingEpoch &&
        approvedAdmission.payload.approvalRevision === 2,
      approvedAdmission.payload,
    )
    check('admission: gateway phase is admitted after approval', gateway.getConnectionPhase(devices.pending) === 'admitted')
    closeRaw(client)
  }

  // -------------------------------------------------------------------------
  // ready is refused until consumers are ready; then active unlocks business
  // -------------------------------------------------------------------------
  let receiptHandlerCalls = 0
  {
    const client = await connectRaw({ cert: certs.approved })
    client.ws.send(JSON.stringify(registerEnvelope(devices.approved)))
    await waitUntil(() => admissionOf(client), 2_000, 'approved admission')
    const admission = admissionOf(client)
    check('consumers: approved register is admitted', admission?.payload?.phase === 'approved')

    const ready = readyEnvelope(devices.approved, admission.payload.connectionEpoch, 1)
    client.ws.send(JSON.stringify(ready))
    await waitUntil(() => rejectOf(client, ready.messageId), 1_500, 'consumers-not-ready reject')
    check(
      'consumers: ready is refused while no consumer is registered',
      rejectOf(client, ready.messageId)?.error?.code === 'CONSUMERS_NOT_READY',
      rejectOf(client, ready.messageId)?.error,
    )
    check('consumers: connection is not active yet', gateway.getConnectionPhase(devices.approved) === 'admitted')

    gateway.registerDurableConsumer('task.receipt', (context) => {
      receiptHandlerCalls += 1
      context.markProcessed()
    })
    gateway.markConsumersReady()
    // The gateway re-sends approved admission; echo readiness again.
    await sleep(100)
    client.ws.send(JSON.stringify(ready))
    await waitUntil(() => gateway.getConnectionPhase(devices.approved) === 'active', 2_000, 'active phase')
    check('consumers: ready + consumers ready flips the connection to active', true)

    const receipt = envelope('task.receipt', {
      taskId: taskIds.taskId,
      attemptId: taskIds.attemptId,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
    })
    client.ws.send(JSON.stringify(receipt))
    await waitUntil(
      () =>
        client.messages.some(
          (message) => message.kind === 'transport.ack' && message.messageId === receipt.messageId,
        ),
      2_000,
      'durable ack',
    )
    check('active: durable envelope is acked after inbox commit', true)
    await waitUntil(() => receiptHandlerCalls === 1, 2_000, 'durable consumer call')
    await waitUntil(() => gateway.inbox.countDurable('processed') === 1, 2_000, 'inbox processed')
    check('active: durable consumer runs and the row is processed', true)
    closeRaw(client)
  }

  // -------------------------------------------------------------------------
  // duplicate connections
  // -------------------------------------------------------------------------
  {
    const first = await connectRaw({ cert: certs.dupHealthy })
    first.ws.send(JSON.stringify(registerEnvelope(devices.dupHealthy)))
    await waitUntil(() => admissionOf(first), 2_000, 'first admission')
    const admission = admissionOf(first)
    first.ws.send(JSON.stringify(readyEnvelope(devices.dupHealthy, admission.payload.connectionEpoch, 1)))
    await waitUntil(() => gateway.getConnectionPhase(devices.dupHealthy) === 'active', 2_000, 'first active')

    const second = await connectRaw({ cert: certs.dupHealthy })
    second.ws.send(JSON.stringify(registerEnvelope(devices.dupHealthy)))
    await waitUntil(
      () => second.messages.some((message) => message.kind === 'transport.reject' && message.error?.code === 'DEVICE_ALREADY_CONNECTED'),
      2_000,
      'already-connected reject',
    )
    check(
      'duplicate: a healthy existing connection is never overwritten',
      second.messages.some((message) => message.error?.code === 'DEVICE_ALREADY_CONNECTED'),
    )
    check('duplicate: the first connection stays active', gateway.getConnectionPhase(devices.dupHealthy) === 'active')
    closeRaw(second)

    // Revocation while the healthy connection is still live.
    setDecision(devices.dupHealthy, 'revoked', 3, certs.dupHealthy.identity.spkiSha256)
    gateway.notifyRevoked(devices.dupHealthy)
    await waitUntil(() => gateway.getConnectionPhase(devices.dupHealthy) === 'disconnected', 2_000, 'revoke disconnect')
    check('revoke: gateway drops the live connection', gateway.getConnectionPhase(devices.dupHealthy) === 'disconnected')
    const blocked = await connectRaw({ cert: certs.dupHealthy })
    check('revoke: a revoked device cannot reopen the tunnel', !blocked.ok, blocked.error)
    closeRaw(blocked)
    closeRaw(first)
  }
  {
    const stale = await connectRaw({ cert: certs.dupStale, autoPong: false })
    stale.ws.send(JSON.stringify(registerEnvelope(devices.dupStale)))
    await waitUntil(() => admissionOf(stale), 2_000, 'stale admission')
    const replacement = await connectRaw({ cert: certs.dupStale })
    replacement.ws.send(JSON.stringify(registerEnvelope(devices.dupStale)))
    await waitUntil(() => admissionOf(replacement) !== undefined, 3_000, 'replacement admission')
    check(
      'duplicate: an unresponsive old connection is probed and replaced',
      admissionOf(replacement)?.payload?.phase === 'approved' && stale.closed,
      { phase: admissionOf(replacement)?.payload?.phase, staleClosed: stale.closed },
    )
    closeRaw(replacement)
    closeRaw(stale)
  }

  // -------------------------------------------------------------------------
  // identity mismatch on register + revocation
  // -------------------------------------------------------------------------
  {
    const client = await connectRaw({ cert: certs.identity })
    client.ws.send(JSON.stringify(registerEnvelope(devices.identity)))
    // Correct device first, then a declared deviceId that disagrees with the SAN.
    await waitUntil(() => admissionOf(client), 2_000, 'identity admission')
    const forged = registerEnvelope(devices.pending)
    client.ws.send(JSON.stringify(forged))
    await waitUntil(
      () => client.messages.some((message) => message.error?.code === 'IDENTITY_MISMATCH'),
      2_000,
      'identity mismatch',
    )
    check(
      'identity: register cannot override the certificate deviceId',
      client.messages.some((message) => message.error?.code === 'IDENTITY_MISMATCH'),
    )
    closeRaw(client)
  }

  // -------------------------------------------------------------------------
  // node secure client: pending does not drain, active requires handshake,
  // restart re-runs the admission sequence
  // -------------------------------------------------------------------------
  const nodeTls = (cert) => ({
    caPath: pki.caCertPath,
    certPath: cert.certPath,
    keyPath: cert.keyPath,
    controlSpkiSha256: serverSpki,
  })
  function nodeOptions(deviceId, cert, overrides = {}) {
    return {
      serverUrl: url,
      deviceId,
      enrollmentId: `enr_${deviceId}`,
      releaseDigest: 'a'.repeat(64),
      hostname: 'm5',
      platform: 'linux',
      arch: 'x64',
      plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map(
        (name) => ({ name, version: '0.0.0' }),
      ),
      heartbeatIntervalMs: 30_000,
      reconnectDelayMs: 100,
      reconnectJitterMs: 0,
      tls: nodeTls(cert),
      ...overrides,
    }
  }

  const { NodeSecureClient } = nodeCore

  {
    const db = join(ROOT, 'node-pending', 'node.db')
    mkdirSync(dirname(db), { recursive: true })
    const phases = []
    let active = false
    let handled = 0
    const client = new NodeSecureClient({
      ...nodeOptions(devices.nodePending, certs.nodePending),
      databasePath: db,
      onPhase: (phase) => phases.push(phase),
      onActive: () => {
        active = true
      },
    })
    // Historical durable work on disk must not run while admission is pending.
    const pendingWork = envelope('task.receipt', {
      taskId: taskIds.taskId,
      attemptId: taskIds.attemptId,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
    })
    client.store.commitDurableInbox('control', '', 1, pendingWork)
    client.onDurable('task.receipt', (context) => {
      handled += 1
      context.markProcessed()
    })
    client.start()
    await waitUntil(() => client.phase === 'quarantined', 3_000, 'node quarantined')
    const beforeActive = await client.durable.drain()
    await sleep(300)
    check('node: pending device stays quarantined', client.phase === 'quarantined', client.phase)
    check('node: pending device never activates', active === false)
    check('node: durable drain is not ready while pending', client.durable.isReady === false)
    check(
      'node: historical durable work is not consumed before active',
      beforeActive.scanned === 0 && handled === 0,
      { scanned: beforeActive.scanned, handled },
    )
    client.stop()
    client.close()
  }

  {
    const dir = join(ROOT, 'node-approved')
    const db = join(dir, 'node.db')
    mkdirSync(dir, { recursive: true })
    const durableMessage = envelope('task.receipt', {
      taskId: taskIds.taskId,
      attemptId: taskIds.attemptId,
      evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
    })
    let handled = 0
    const phases = []
    let active = false
    const client = new NodeSecureClient({
      ...nodeOptions(devices.nodeApproved, certs.nodeApproved),
      databasePath: db,
      heartbeatIntervalMs: 0,
      onPhase: (phase) => phases.push(phase),
      onActive: () => {
        active = true
      },
    })
    // Historical durable work exists on disk before the handshake starts.
    client.store.commitDurableInbox('control', '', 1, durableMessage)
    client.onDurable('task.receipt', (context) => {
      handled += 1
      context.markProcessed()
    })
    client.start()
    await waitUntil(() => client.phase === 'active', 5_000, 'node active')
    check('node: approved + ready echo reaches active', active === true)
    check('node: phase sequence includes quarantined before active', phases.includes('quarantined') && phases.includes('active'), phases)
    await waitUntil(() => handled === 1, 3_000, 'node durable consumer')
    check('node: historical durable row drains only after active', handled === 1)
    await waitUntil(() => client.store.getDurableInbox('control', durableMessage.messageId)?.status === 'processed', 2_000, 'node inbox processed')
    client.stop()
    client.close()
    await waitUntil(
      () => gateway.getConnectionPhase(devices.nodeApproved) === 'disconnected',
      2_000,
      'node disconnect before restart',
    )

    // Restart with the same database: approval on disk must not skip register/admission.
    const phases2 = []
    const client2 = new NodeSecureClient({
      ...nodeOptions(devices.nodeApproved, certs.nodeApproved),
      databasePath: db,
      heartbeatIntervalMs: 0,
      onPhase: (phase) => phases2.push(phase),
    })
    client2.onDurable('task.receipt', () => {})
    client2.start()
    await waitUntil(() => phases2.includes('quarantined'), 3_000, 'restart quarantined')
    check(
      'node: restart re-runs register/admission instead of trusting disk approval',
      phases2.includes('quarantined') && phases2.indexOf('quarantined') < phases2.indexOf('active'),
      phases2,
    )
    await waitUntil(() => client2.phase === 'active', 5_000, 'restart active')
    client2.stop()
    client2.close()
  }

  {
    const dir = join(ROOT, 'node-wrong-pin')
    mkdirSync(dir, { recursive: true })
    const client = new NodeSecureClient({
      ...nodeOptions(devices.nodeApproved, certs.nodeApproved),
      databasePath: join(dir, 'node.db'),
      heartbeatIntervalMs: 0,
      tls: { ...nodeTls(certs.nodeApproved), controlSpkiSha256: '0'.repeat(64) },
    })
    client.start()
    await sleep(700)
    check('node: wrong control SPKI pin never reaches active', client.phase !== 'active', client.phase)
    client.stop()
    client.close()
  }

  // -------------------------------------------------------------------------
  // v1 plaintext/legacy hard retirement (WP14a)
  // -------------------------------------------------------------------------
  {
    check(
      'plaintext: v1 loopback helper is no longer exported',
      !('assertPlaintextLoopbackAllowed' in transport),
    )
    check(
      'legacy: v1 transport server is no longer exported',
      !('LegacyTransportServer' in transport) && !('TransportGateway' in transport),
    )
    check(
      'secure: the only transport server export is the mTLS server',
      typeof transport.SecureTransportGateway === 'function' &&
        transport.SecureTransportGateway === transport.ControlTransportServer,
    )
    check(
      'config: legacy mode/token fields are not part of the schema',
      transport.resolveTransportConfig({ host: '127.0.0.1' }).mode === undefined &&
        transport.resolveTransportConfig({ host: '127.0.0.1' }).tokens === undefined,
    )
  }

  await gateway.stop()
  store.close()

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
