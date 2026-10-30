#!/usr/bin/env node
/**
 * WP06 metrics assertion (oracle-plan §2.6 / docs/21 §4.9).
 *
 * Covers four layers:
 *   1. deterministic sampler/service checks with injected sources and clock:
 *      first sample warming, CPU cumulative delta, BigInt decimal bytes, metric
 *      isolation, admission gating and latest-only backpressure;
 *   2. real `fs.statfs(..., {bigint:true})` probes for `/` and `$HOME`;
 *   3. a real TLS chain (SecureTransportGateway + NodeSecureClient +
 *      NodeMetricsService) sampling for 20 seconds, then offline/restart states
 *      and the `devices/metrics` read API;
 *   4. a 100-device × 120-sample accelerated load asserting the ring/budget
 *      bounds and zero SQLite sample rows.
 *
 * Run: node scripts/m5-metrics-assert.mjs [--no-build]
 * Exit: 0 only when every check passes.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const RUN_ID = `metrics-assert-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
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
    ['packages/control/src', 'packages/control/lib/devices/index.js'],
    ['packages/node/src', 'packages/node/lib/metrics/index.js'],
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

const iso = (ms) => new Date(ms).toISOString()
const BASE_MS = Date.parse('2026-01-01T00:00:00.000Z')

function fakeSources(overrides = {}) {
  return {
    cpu: () => [
      { idle: 100, total: 200, model: 'cpu-a' },
      { idle: 100, total: 200, model: 'cpu-a' },
    ],
    memory: () => ({ totalBytes: 1_000, freeBytes: 250 }),
    statfs: async () => ({ blocks: 10n, bsize: 100n, bfree: 4n, bavail: 2n }),
    ...overrides,
  }
}

function metricsPayload(contracts, { deviceId, bootId, seq, sampledAt = iso(BASE_MS) }) {
  return contracts.metricsPayloadSchema.parse({
    deviceId,
    bootId,
    seq,
    sampledAt,
    intervalMs: 5_000,
    cpu: { status: 'ok', logicalCpus: 4, usedPercent: 12.5 },
    memory: {
      status: 'ok',
      totalBytes: '8589934592',
      usedBytes: '4294967296',
      usedPercent: 50,
      semantics: 'total-minus-free-including-cache',
    },
    disk: {
      status: 'ok',
      path: '/home/m5-metrics',
      totalBytes: '1000',
      usedBytes: '600',
      availableBytes: '400',
      usedPercent: 60,
    },
  })
}

async function main() {
  rmSync(ROOT, { recursive: true, force: true })
  mkdirSync(ROOT, { recursive: true })
  console.log(`metrics-assert run ${RUN_ID}`)
  if (!build()) {
    console.log('FAIL build')
    process.exit(1)
  }

  const contracts = await load('packages/contracts/lib/index.js')
  const transport = await load('packages/control/lib/transport/index.js')
  const storeModule = await load('packages/control/lib/core/store/index.js')
  const devicesModule = await load('packages/control/lib/devices/index.js')
  // The public api entry pulls the whole web surface; the handler module is the
  // only piece this assertion needs and is also emitted by focused builds.
  const apiModule = await load('packages/control/lib/api/index.js').catch((error) =>
    load('packages/control/lib/api/handlers.js').catch(() => {
      throw error
    }),
  )
  const nodeCore = await load('packages/node/lib/core/index.js')
  const nodeMetrics = await load('packages/node/lib/metrics/index.js')

  // -------------------------------------------------------------------------
  // 1. deterministic sampler / service checks
  // -------------------------------------------------------------------------
  {
    let tick = 0
    const sampler = new nodeMetrics.MetricsSampler({
      home: '/home/m5-metrics',
      now: () => BASE_MS,
      sources: fakeSources({
        cpu: () =>
          tick++ === 0
            ? [
                { idle: 100, total: 200, model: 'cpu-a' },
                { idle: 100, total: 200, model: 'cpu-a' },
              ]
            : [
                { idle: 125, total: 300, model: 'cpu-a' },
                { idle: 125, total: 300, model: 'cpu-a' },
              ],
      }),
    })
    const first = await sampler.sample()
    const second = await sampler.sample()
    check(
      'sampler: first CPU sample is warming with null, never 0%',
      first.cpu.status === 'warming' && first.cpu.usedPercent === null,
      first.cpu,
    )
    check(
      'sampler: CPU uses the cumulative delta (75%)',
      second.cpu.status === 'ok' && second.cpu.usedPercent === 75,
      second.cpu,
    )
    check(
      'sampler: memory is total-minus-free including cache',
      second.memory.semantics === 'total-minus-free-including-cache' &&
        second.memory.totalBytes === '1000' &&
        second.memory.usedBytes === '750' &&
        second.memory.usedPercent === 75,
      second.memory,
    )
    check(
      'sampler: disk bytes are BigInt decimal strings',
      second.disk.status === 'ok' &&
        second.disk.totalBytes === '1000' &&
        second.disk.usedBytes === '600' &&
        second.disk.availableBytes === '200',
      second.disk,
    )

    const bigBlocks = 9_007_199_254_740_993n
    const bigBsize = 4_096n
    const big = new nodeMetrics.MetricsSampler({
      home: '/big',
      sources: fakeSources({
        statfs: async () => ({ blocks: bigBlocks, bsize: bigBsize, bfree: 1n, bavail: 2n }),
      }),
    })
    const bigDisk = (await big.sample()).disk
    check(
      'sampler: >2^53 byte counts survive as exact strings',
      bigDisk.totalBytes === (bigBlocks * bigBsize).toString() &&
        bigDisk.totalBytes === '36893488147419107328',
      bigDisk.totalBytes,
    )

    let brokenTick = 0
    const broken = new nodeMetrics.MetricsSampler({
      home: '/home/m5-metrics',
      sources: fakeSources({
        cpu: () =>
          brokenTick++ === 0
            ? [{ idle: 100, total: 200, model: 'cpu-a' }]
            : [{ idle: 150, total: 300, model: 'cpu-a' }],
        statfs: async () => {
          throw Object.assign(new Error('denied'), { code: 'EACCES' })
        },
      }),
    })
    const brokenFirst = await broken.sample()
    const brokenSecond = await broken.sample()
    check(
      'sampler: disk failure is isolated and carries a reason code',
      brokenSecond.cpu.status === 'ok' &&
        brokenSecond.memory.status === 'ok' &&
        brokenSecond.disk.status === 'unavailable' &&
        brokenSecond.disk.usedPercent === null &&
        brokenSecond.disk.reasonCode === 'statfs:EACCES',
      brokenSecond.disk,
    )
    check(
      'sampler: unavailable samples still validate against the contract',
      contracts.metricsPayloadSchema.safeParse({
        deviceId: 'dev_m5metrics',
        bootId: randomUUID(),
        seq: 1,
        sampledAt: brokenSecond.sampledAt,
        intervalMs: 5_000,
        cpu: brokenSecond.cpu,
        memory: brokenSecond.memory,
        disk: brokenSecond.disk,
      }).success,
    )

    const transportStub = {
      isActive: false,
      approvalRevision: 9,
      bootId: randomUUID(),
      sent: [],
      sendVolatile(envelope) {
        if (!this.isActive) return false
        this.sent.push(envelope)
        return true
      },
    }
    const service = new nodeMetrics.NodeMetricsService({
      deviceId: 'dev_m5metrics',
      transport: transportStub,
      home: '/home/m5-metrics',
      intervalMs: 1_000,
      sources: fakeSources(),
      now: () => BASE_MS,
    })
    await service.sampleOnce()
    await service.sampleOnce()
    await service.sampleOnce()
    check(
      'service: inactive admission never sends; backpressure keeps only the latest',
      transportStub.sent.length === 0 &&
        service.pendingSamples === 1 &&
        service.pendingEnvelope?.payload?.seq === 3,
      { pending: service.pendingEnvelope?.payload?.seq },
    )
    transportStub.isActive = true
    await service.sampleOnce()
    const envelope = transportStub.sent[0]
    check(
      'service: active send carries bootId, seq and admissionRevision',
      transportStub.sent.length === 1 &&
        envelope.type === 'device.metrics' &&
        envelope.admissionRevision === 9 &&
        envelope.payload.bootId === transportStub.bootId &&
        envelope.payload.seq === 4 &&
        service.pendingSamples === 0,
      { seq: envelope?.payload?.seq, revision: envelope?.admissionRevision },
    )
    check(
      'service: each envelope validates and stays under the 8KiB cap',
      contracts.envelopeV2Schema.safeParse(envelope).success &&
        contracts.utf8ByteLength(envelope.payload) <= contracts.METRICS_MAX_BYTES,
    )
  }

  // -------------------------------------------------------------------------
  // 2. real statfs probe on two filesystems
  // -------------------------------------------------------------------------
  {
    for (const path of ['/', homedir()]) {
      let raw
      try {
        raw = await statfs(path, { bigint: true })
      } catch (error) {
        check(`statfs probe: ${path}`, false, String(error))
        continue
      }
      check(
        `statfs probe: ${path} returns BigInt counters`,
        typeof raw.blocks === 'bigint' && typeof raw.bsize === 'bigint' && raw.bsize > 0n,
        { blocks: String(raw.blocks), bsize: String(raw.bsize) },
      )
      const sampler = new nodeMetrics.MetricsSampler({ home: path })
      const disk = (await sampler.sample()).disk
      check(
        `statfs probe: sampler encodes ${path} exactly`,
        disk.status === 'ok' &&
          disk.path === path &&
          disk.totalBytes === (raw.blocks * raw.bsize).toString() &&
          disk.usedBytes === ((raw.blocks - raw.bfree) * raw.bsize).toString() &&
          disk.availableBytes === (raw.bavail * raw.bsize).toString(),
        { total: disk.totalBytes, available: disk.availableBytes },
      )
    }
  }

  // -------------------------------------------------------------------------
  // 3. real TLS chain: node-metrics -> control registry
  // -------------------------------------------------------------------------
  const { ensureControlPki, issueDeviceCertificate, inspectCertificate } = transport
  const pki = ensureControlPki({ home: join(ROOT, 'control'), serverHost: '127.0.0.1' })
  const serverSpki = inspectCertificate(pki.serverCertPath).spkiSha256
  const deviceId = 'dev_m5metrics'
  const cert = issueDeviceCertificate({ pki, deviceId })
  const enrollmentId = `enr_${deviceId}`

  const store = new storeModule.StoreService({
    home: join(ROOT, 'store'),
    dbPath: join(ROOT, 'store', 'control.db'),
  })
  const gateway = new transport.SecureTransportGateway({
    store,
    pki,
    admission: {
      getAdmission(id) {
        if (id !== deviceId) return undefined
        return {
          deviceId,
          enrollmentId,
          approvalRevision: 1,
          approvalState: 'approved',
          spkiSha256: inspectCertificate(cert.certPath).spkiSha256,
        }
      },
    },
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    ackTimeoutMs: 2_000,
  })
  await gateway.start()
  gateway.markConsumersReady()

  const registry = new devicesModule.MetricsRegistry()
  const receivedEnvelopes = []
  gateway.onVolatile('device.metrics', (envelope) => {
    receivedEnvelopes.push(envelope)
    registry.ingest(envelope.payload)
  })

  const phases = []
  const client = new nodeCore.NodeSecureClient({
    serverUrl: gateway.url,
    deviceId,
    enrollmentId,
    releaseDigest: 'a'.repeat(64),
    hostname: 'metrics-host',
    platform: process.platform,
    arch: process.arch,
    plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map(
      (name) => ({ name, version: '0.0.0' }),
    ),
    heartbeatIntervalMs: 0,
    reconnectDelayMs: 100,
    reconnectJitterMs: 0,
    tls: {
      caPath: pki.caCertPath,
      certPath: cert.certPath,
      keyPath: cert.keyPath,
      controlSpkiSha256: serverSpki,
    },
    databasePath: join(ROOT, 'node', 'node.db'),
    onPhase: (phase) => phases.push(phase),
  })

  const nodeMetricsService = new nodeMetrics.NodeMetricsService({
    deviceId,
    transport: client,
    home: homedir(),
    intervalMs: 1_000,
  })

  client.start()
  await waitUntil(() => client.phase === 'active', 8_000, 'node active')
  nodeMetricsService.start()
  const sampleStart = Date.now()
  await sleep(20_000)
  const elapsed = Date.now() - sampleStart
  nodeMetricsService.stop()

  check('chain: node reaches active through the TLS admission gate', client.phase === 'active', phases)
  check(
    'chain: 20s of real sampling produced a stream',
    receivedEnvelopes.length >= 15 && elapsed >= 20_000,
    { samples: receivedEnvelopes.length, elapsedMs: elapsed },
  )
  const seqs = receivedEnvelopes.map((envelope) => envelope.payload.seq)
  check(
    'chain: seq strictly increases and bootId stays stable',
    seqs.every((seq, index) => index === 0 || seq > seqs[index - 1]) &&
      receivedEnvelopes.every((envelope) => envelope.payload.bootId === client.bootId),
    { first: seqs[0], last: seqs.at(-1), count: seqs.length },
  )
  check(
    'chain: every envelope is an active-admission device.metrics payload',
    receivedEnvelopes.every(
      (envelope) =>
        envelope.type === 'device.metrics' &&
        envelope.admissionRevision === 1 &&
        contracts.metricsPayloadSchema.safeParse(envelope.payload).success,
    ),
  )
  const liveView = registry.view(deviceId, { online: true })
  check(
    'chain: the newest sample is fresh on the control receive clock',
    liveView.state === 'fresh' && liveView.latest?.value.seq === seqs.at(-1),
    { state: liveView.state, seq: liveView.latest?.value.seq },
  )

  // Fake-clock freshness boundaries share the same registry shape.
  {
    let clock = BASE_MS
    const fresh = new devicesModule.MetricsRegistry({ now: () => clock })
    const payload = metricsPayload(contracts, { deviceId, bootId: randomUUID(), seq: 1 })
    fresh.ingest(payload, BASE_MS)
    clock = BASE_MS + 15_000
    const atBoundary = fresh.view(deviceId, { online: true }).state
    clock = BASE_MS + 15_001
    const afterBoundary = fresh.view(deviceId, { online: true }).state
    check(
      'freshness: <=15s fresh, 15001ms stale (control clock, not device time)',
      atBoundary === 'fresh' && afterBoundary === 'stale',
      { atBoundary, afterBoundary },
    )
  }

  // Offline and control-restart (missing) transitions.
  client.stop()
  await waitUntil(
    () => gateway.getConnectionPhase(deviceId) === 'disconnected',
    3_000,
    'node disconnected',
  )
  const offlineView = registry.view(deviceId, {
    online: gateway.getConnectionPhase(deviceId) === 'active',
  })
  check(
    'state: a disconnected device is offline while its last value is retained',
    offlineView.state === 'offline' && offlineView.latest?.value.seq === seqs.at(-1),
    { state: offlineView.state, seq: offlineView.latest?.value.seq },
  )
  const restarted = new devicesModule.MetricsRegistry()
  check(
    'state: a control restart starts from missing, not 0%',
    restarted.view(deviceId, { online: true }).state === 'missing' &&
      restarted.view(deviceId, { online: true }).latest === null,
  )

  // Read API against the same registry.
  {
    const handler = apiModule.createStarhiveApiHandler(
      {
        devices: {
          list: () => [],
          get: (id) =>
            id === deviceId
              ? { id, name: 'metrics-device', capabilities: {}, online: false }
              : undefined,
          getMetrics: (id, limit) => {
            const view = registry.view(id, { online: false })
            return { latest: view.latest, samples: registry.history(id, limit) }
          },
        },
      },
      { principal: { kind: 'web_user', userId: 'metrics-assert' } },
    )
    const signal = new AbortController().signal
    const ok = await handler('devices/metrics', { deviceId, limit: 5 }, signal, undefined)
    check(
      'read API: devices/metrics returns {latest, samples} with the limit applied',
      ok.ok === true &&
        ok.value.latest?.value.seq === seqs.at(-1) &&
        ok.value.samples.length === 5 &&
        ok.value.samples.at(-1).value.seq === seqs.at(-1),
      ok.ok ? { samples: ok.value.samples.length, latest: ok.value.latest?.value.seq } : ok.error,
    )
    const tooLarge = await handler('devices/metrics', { deviceId, limit: 121 }, signal, undefined)
    check(
      'read API: limit outside 1..120 is rejected',
      tooLarge.ok === false && tooLarge.error.code === 'invalid_request',
      tooLarge.ok ? tooLarge.value : tooLarge.error,
    )
    const unknown = await handler(
      'devices/metrics',
      { deviceId: 'dev_m5unknown' },
      signal,
      undefined,
    )
    check(
      'read API: unknown device is device_not_found',
      unknown.ok === false && unknown.error.code === 'device_not_found',
      unknown.ok ? unknown.value : unknown.error,
    )
  }

  nodeMetricsService.stop()
  client.close()
  await gateway.stop()
  store.close()

  // -------------------------------------------------------------------------
  // 4. 100 synthetic devices × 120 samples (10 minutes at 5s, accelerated)
  // -------------------------------------------------------------------------
  {
    const dbPath = join(ROOT, 'store', 'control.db')
    const countRows = () => {
      const db = new DatabaseSync(dbPath)
      try {
        const tables = db
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .all()
          .map((row) => row.name)
        let rows = 0
        for (const table of tables) rows += db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n
        const metricTables = db
          .prepare("SELECT name FROM sqlite_master WHERE name LIKE '%metric%' OR name LIKE '%sample%'")
          .all()
        return { rows, metricTables: metricTables.length, tables: tables.length }
      } finally {
        db.close()
      }
    }

    const before = countRows()
    const load = new devicesModule.MetricsRegistry()
    const bootId = randomUUID()
    const DEVICES = 100
    const INTERVALS = 120
    const startedAt = BASE_MS
    for (let interval = 0; interval < INTERVALS; interval += 1) {
      const at = startedAt + interval * 5_000
      for (let index = 0; index < DEVICES; index += 1) {
        const id = `dev_load_${String(index).padStart(3, '0')}`
        load.ingest(
          metricsPayload(contracts, { deviceId: id, bootId, seq: interval + 1, sampledAt: iso(at) }),
          at,
        )
      }
    }
    const stats = load.stats()
    const ringsBounded = Array.from({ length: DEVICES }, (_, index) => {
      const id = `dev_load_${String(index).padStart(3, '0')}`
      const history = load.history(id)
      return history.length === INTERVALS && history.at(-1).value.seq === INTERVALS
    }).every(Boolean)
    check(
      'load: 100 devices × 120 samples stay inside the per-device ring',
      ringsBounded && stats.devices === DEVICES && stats.samples === DEVICES * INTERVALS,
      { devices: stats.devices, samples: stats.samples },
    )
    check(
      'load: compact history stays under the 128MiB global budget',
      stats.bytes <= devicesModule.METRICS_HISTORY_BUDGET_BYTES && stats.bytes > 0,
      { bytes: stats.bytes, budget: devicesModule.METRICS_HISTORY_BUDGET_BYTES },
    )
    const after = countRows()
    check(
      'load: metrics add zero SQLite tables and zero rows',
      after.rows === before.rows &&
        after.metricTables === 0 &&
        before.metricTables === 0,
      { before, after },
    )

    const tight = new devicesModule.MetricsRegistry({ historyBudgetBytes: 1 })
    for (let seq = 1; seq <= 4; seq += 1) {
      tight.ingest(
        metricsPayload(contracts, { deviceId: 'dev_m5metrics', bootId, seq }),
        BASE_MS + seq,
      )
    }
    check(
      'budget: overflow trims history, keeps latest and raises historyTruncated',
      tight.historyTruncated &&
        tight.history('dev_m5metrics').length === 1 &&
        tight.latest('dev_m5metrics')?.value.seq === 4,
      tight.stats(),
    )
  }

  const failed = items.filter((item) => !item.pass)
  console.log(`\n${items.length - failed.length}/${items.length} checks passed`)
  if (failed.length > 0) {
    for (const item of failed) console.log(`FAILED: ${item.name}`)
    process.exitCode = 1
  }
  console.log(`evidence: .tmp/${RUN_ID}（临时目录，未发布）`)
}

main().catch((error) => {
  console.error('[metrics-assert] fatal', error)
  process.exit(1)
})
