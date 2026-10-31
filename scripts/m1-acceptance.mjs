#!/usr/bin/env node
/**
 * M1 end-to-end acceptance (control + node on one host).
 *
 * Assembly:
 *   - control: a real Cordis Context mounting core-store, core-policy,
 *     transport (secure mTLS), devices, tasks and agents (no DSH web server);
 *   - node: a real NodeSecureClient plus a NodeExecService instantiated with
 *     an in-script MockDshDriver. The executor is the same product class the
 *     node-exec plugin builds; only the DSH driver is a mock.
 *
 * Evidence: .tmp/evidence/m1-acceptance/ by default; PUBLISH_EVIDENCE=1
 *           publishes to docs/evidence/m1-acceptance/ (results.json, logs/*.log).
 * Run:      node scripts/m1-acceptance.mjs [--build]
 *
 * Exit code: 0 when every item is PASS or BLOCKED by a recorded defect; 1 on
 * an unexpected FAIL/crash. Blocked items carry defect records with repro.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'
import {
  createSecureClient,
  seedDeviceIdentity,
  waitForActive,
} from './lib/secure.mjs'
import { startMockLlm } from './lib/mock-llm.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm1-acceptance')
const LOGS = join(ARTIFACTS, 'logs')
const TOKEN = 'm1-acceptance-token'
const CONTROL_DEVICE = 'dev_controlhost'
const PRIMARY_DEVICE = 'dev_m1primary'
const CRASH_DEVICE = 'dev_m1crash'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm1-user' }
const SCOPE = 'm1-acceptance'
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control', '@starhive/node']

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

const runtimeErrors = []
function captureRuntimeError(kind, error) {
  const entry = { kind, message: String(error?.stack ?? error), at: new Date().toISOString() }
  runtimeErrors.push(entry)
  console.error(`[m1-acceptance] ${kind}:`, entry.message)
}
process.on('uncaughtException', (error) => captureRuntimeError('uncaughtException', error))
process.on('unhandledRejection', (error) => captureRuntimeError('unhandledRejection', error))

async function waitFor(predicate, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(10)
  }
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) newest = Math.max(newest, newestMtime(path))
    else newest = Math.max(newest, statSync(path).mtimeMs)
  }
  return newest
}

function libStale() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/tasks/index.js'],
    ['packages/node/src', 'packages/node/lib/exec/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function runBuild(log) {
  const started = Date.now()
  for (const pkg of BUILD_PACKAGES) {
    const result = spawnSync('pnpm', ['--filter', pkg, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    log.push(`$ pnpm --filter ${pkg} run build -> ${result.status}`)
    log.push(result.stdout ?? '')
    log.push(result.stderr ?? '')
    if (result.status !== 0) return false
  }
  log.push(`build finished in ${Date.now() - started}ms`)
  return true
}

async function loadRuntime() {
  const load = (path) => import(pathToFileURL(join(REPO, path)).href)
  const [contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin, nodeExec] =
    await Promise.all([
      load('packages/contracts/lib/index.js'),
      load('packages/control/lib/core/store/index.js'),
      load('packages/control/lib/core/policy/index.js'),
      load('packages/control/lib/transport/index.js'),
      load('packages/control/lib/devices/index.js'),
      load('packages/control/lib/tasks/index.js'),
      load('packages/control/lib/agents/index.js'),
      load('packages/node/lib/exec/index.js'),
    ])
  return { contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin, nodeExec }
}

// ---------------------------------------------------------------------------
// mock DSH driver (same seam MockDshDriver uses in node-exec tests)
// ---------------------------------------------------------------------------

class MockDshDriver {
  constructor() {
    this.mode = 'complete'
    this.cancelObservation = 'aborted'
    this.cancelSettlesPrompt = true
    this.sessions = new Map()
    this.counters = { create: 0, resume: 0, prompt: 0, cancel: 0, dispose: 0, read: 0 }
    this.created = 0
  }

  async createSession(options = {}) {
    this.counters.create += 1
    const sessionId = options.sessionId ?? `mock-session-${++this.created}`
    if (this.sessions.has(sessionId)) throw new Error(`session ${sessionId} already exists`)
    this.sessions.set(sessionId, { id: sessionId, events: [], turn: 0, pending: undefined })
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
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) return
    if (session.pending !== undefined) {
      const pending = session.pending
      session.pending = undefined
      pending.reject(new Error(`session ${session.id} disposed while prompting`))
    }
  }

  async prompt(handle, options) {
    this.counters.prompt += 1
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) throw new Error(`session ${handle.sessionId} does not exist`)
    session.turn += 1
    const turn = session.turn
    this.append(session, 'turn/start', { turn })
    this.append(session, 'user/message', {
      id: `user-${turn}`,
      role: 'user',
      content: [{ type: 'text', text: options.text }],
      source: { kind: 'user' },
    })
    if (this.mode === 'fail') throw new Error('mock prompt failed')
    if (this.mode === 'pending') {
      return new Promise((resolvePromise, rejectPromise) => {
        session.pending = { turn, resolve: resolvePromise, reject: rejectPromise }
      })
    }
    return this.complete(session, turn)
  }

  async cancel(handle) {
    this.counters.cancel += 1
    const startedAt = Date.now()
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) throw new Error(`session ${handle.sessionId} does not exist`)
    const pending = session.pending
    if (pending === undefined) {
      return { requested: true, observed: 'idle', turn: null, reason: null, elapsedMs: Date.now() - startedAt }
    }
    if (!this.cancelSettlesPrompt) {
      return {
        requested: true,
        observed: this.cancelObservation,
        turn: pending.turn,
        reason: null,
        elapsedMs: Date.now() - startedAt,
      }
    }
    if (this.cancelObservation === 'aborted') {
      const reason = { kind: 'aborted', reason: { kind: 'user' } }
      this.append(session, 'turn/end', { turn: pending.turn, reason })
      session.pending = undefined
      pending.resolve({ requestId: 'canceled', turn: pending.turn, reason, assistantText: null })
      return { requested: true, observed: 'aborted', turn: pending.turn, reason, elapsedMs: Date.now() - startedAt }
    }
    const reason = { kind: 'completed' }
    this.append(session, 'turn/end', { turn: pending.turn, reason })
    session.pending = undefined
    pending.resolve({ requestId: 'canceled', turn: pending.turn, reason, assistantText: 'completed before cancel' })
    return {
      requested: true,
      observed: this.cancelObservation,
      turn: pending.turn,
      reason,
      elapsedMs: Date.now() - startedAt,
    }
  }

  async readTranscript(sessionId, options = {}) {
    this.counters.read += 1
    const session = this.sessions.get(sessionId)
    if (session === undefined) throw new Error(`session ${sessionId} does not exist`)
    const offset = options.offset ?? 0
    const limit = options.limit ?? 200
    const events = session.events.slice(offset, offset + limit)
    const nextSeq = events.length === 0 ? offset : (events[events.length - 1]?.seq ?? offset) + 1
    return { events, nextSeq, hasMore: offset + events.length < session.events.length }
  }

  release(sessionId, reasonKind = 'completed') {
    const session = this.sessions.get(sessionId)
    const pending = session?.pending
    if (session === undefined || pending === undefined) return
    const reason = { kind: reasonKind }
    this.append(session, 'turn/end', { turn: pending.turn, reason })
    session.pending = undefined
    pending.resolve({
      requestId: 'released',
      turn: pending.turn,
      reason,
      assistantText: reasonKind === 'completed' ? 'released' : null,
    })
  }

  sessionIds() {
    return [...this.sessions.keys()]
  }

  complete(session, turn) {
    const assistantText = `mock ok ${turn}`
    this.append(session, 'assistant/message', {
      turn,
      step: 1,
      message: {
        id: `assistant-${turn}`,
        role: 'assistant',
        content: [{ type: 'text', text: assistantText }],
        source: { kind: 'model', provider: 'mock', model: 'group/main' },
      },
      stream: [],
    })
    const reason = { kind: 'completed' }
    this.append(session, 'turn/end', { turn, reason })
    return { requestId: 'complete', turn, reason, assistantText }
  }

  append(session, type, data) {
    session.events.push({ type, seq: session.events.length, time: 1_700_000_000_000 + session.events.length, data })
  }
}

// ---------------------------------------------------------------------------
// assembly helpers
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
    name: `m1-${agentDefId.slice(-6)}`,
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy(),
    snapshot: sha256(`m1-acceptance:${agentDefId}:${deviceId}`),
  }
}

async function mountControl(runtime, { home, port = 0, withAgents = true }) {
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
    home,
    host: '127.0.0.1',
    port,
    path: '/node',
    ackTimeoutMs: 1_000,
    drainIntervalMs: 20,
    drainBatchSize: 100,
    bootstrap: { enabled: false },
  })
  await mount(devicesPlugin.plugin, {
    selfDeviceId: CONTROL_DEVICE,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  const store = ctx.get('starhive.store')
  const gateway = ctx.get('starhive.transport')
  const devices = ctx.get('starhive.devices')
  const identities = new Map()
  for (const deviceId of [PRIMARY_DEVICE, CRASH_DEVICE]) {
    identities.set(
      deviceId,
      seedDeviceIdentity({ store, transport: gateway, root: join(home, 'identities'), deviceId }),
    )
  }
  await mount(tasksPlugin.plugin, {})
  if (withAgents) {
    await mount(agentsPlugin.plugin, {
      definitions: [
        makeSeed(runtime.primaryAgentId, PRIMARY_DEVICE),
        makeSeed(runtime.crashAgentId, CRASH_DEVICE),
      ],
    })
  }
  // The secure gateway only admits devices to `active` after every durable
  // consumer is registered; the api plugin normally does this at assembly end.
  gateway.markConsumersReady?.()
  return {
    ctx,
    fibers,
    store,
    policy: ctx.get('starhive.policy'),
    gateway,
    devices,
    tasks: ctx.get('starhive.tasks'),
    agents: ctx.get('starhive.agents'),
    identities,
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          console.error('[m1-acceptance] control fiber dispose failed', error)
        }
      }
    },
  }
}

function ensureDeviceIdentity(control, deviceId) {
  if (!control.identities.has(deviceId)) {
    control.identities.set(
      deviceId,
      seedDeviceIdentity({
        store: control.store,
        transport: control.gateway,
        root: join(control.store.home, 'identities'),
        deviceId,
      }),
    )
  }
  return control.identities.get(deviceId)
}

async function mountNode(runtime, { control, home, deviceId, driver }) {
  const identity = ensureDeviceIdentity(control, deviceId)
  const { nodeExec } = runtime
  const client = createSecureClient(identity, { home: join(home, 'secure') })
  client.start()
  await waitForActive(client, 10_000, `${deviceId} active`)
  // The secure bridge owns dispatch/cancel; the service only needs identity
  // fields plus a no-op legacy send.
  const core = {
    config: { deviceId, databasePath: ':memory:' },
    send: () => undefined,
  }
  const exec = new nodeExec.NodeExecService({
    core,
    driver,
    home,
    databasePath: join(home, 'exec.db'),
    workRoot: join(home, 'work'),
    killTimeoutMs: 500,
    confirmTimeoutMs: 1_000,
  })
  nodeExec.attachSecureExec(client, exec)
  exec.start()
  return {
    client,
    core,
    exec,
    driver,
    home,
    deviceId,
    identity,
    async dispose({ closeExec = true } = {}) {
      if (closeExec) {
        try {
          await exec.close()
          await sleep(100)
        } catch (error) {
          console.error('[m1-acceptance] exec close failed', error)
        }
      }
      client.stop()
    },
  }
}

/** Lift a v1 envelope shell to the v2 wire the secure link carries. */
function toV2Envelope(runtime, control, deviceId, envelope) {
  const revision = control.gateway.getAdmissionRevision?.(deviceId)
  return runtime.contracts.envelopeV2Schema.parse({
    v: 2,
    type: envelope.type,
    messageId: envelope.messageId,
    correlationId: envelope.correlationId,
    sentAt: envelope.sentAt,
    ...(revision === undefined ? {} : { admissionRevision: revision }),
    payload: envelope.payload,
  })
}

/** Deliver a control→node envelope over the secure `/node` channel. */
function sendToDevice(runtime, control, deviceId, envelope) {
  control.gateway.sendDurable(deviceId, toV2Envelope(runtime, control, deviceId, envelope))
}

function makeDispatchEnvelope(runtime, { taskId, attemptId, agentDefId, deviceId, kind = 'job', runtimeName = 'dsh', prompt, input }) {
  const { envelopeSchema, ENVELOPE_VERSION, newMessageId, newCorrelationId } = runtime.contracts
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.dispatch',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId,
      attemptId,
      kind,
      runtime: runtimeName,
      dispatchTarget: { agentDefId, version: 'v1', deviceId },
      prompt,
      input,
    },
  })
}

function makeCancelEnvelope(runtime, { taskId, attemptId, reason }) {
  const { envelopeSchema, ENVELOPE_VERSION, newMessageId, newCorrelationId } = runtime.contracts
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.cancel',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: { taskId, attemptId, ...(reason === undefined ? {} : { reason }) },
  })
}

function queryAudit(dbPath, action) {
  const db = new DatabaseSync(dbPath)
  try {
    return db
      .prepare('SELECT actor, action, subject, detail, created_at FROM audit_log WHERE action = ? ORDER BY id')
      .all(action)
  } finally {
    db.close()
  }
}

function queryAll(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath)
  try {
    return db.prepare(sql).all(...params)
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// item framework
// ---------------------------------------------------------------------------

const items = []
const defects = []
const logs = []

function log(line = '') {
  logs.push(line)
  console.log(line)
}

function makeItem(id, title) {
  const item = { id, title, status: 'PASS', detail: '', assertions: [], limitations: [] }
  const addAssertion = (name, pass, detail = '') => {
    item.assertions.push({ name, pass, detail })
    log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail === '' ? '' : `: ${detail}`}`)
    if (!pass) item.status = 'FAIL'
    return pass
  }
  const block = (reason) => {
    if (item.status !== 'FAIL') item.status = 'BLOCKED'
    item.detail = reason
    log(`BLOCKED ${id}: ${reason}`)
  }
  const partial = (reason) => {
    if (item.status === 'PASS') item.status = 'PARTIAL'
    item.limitations.push(reason)
    log(`PARTIAL ${id}: ${reason}`)
  }
  return { item, addAssertion, block, partial }
}

function recordDefect(defect) {
  defects.push(defect)
  log(`DEFECT ${defect.id}: ${defect.title}`)
}

// ---------------------------------------------------------------------------
// probes + node-level checks
// ---------------------------------------------------------------------------

async function probeContractDispatchInput(runtime, control) {
  const { item, addAssertion, block } = makeItem('contract.dispatch-input', 'TaskService.submit can build a dispatch envelope')
  let probeTaskId
  try {
    const result = control.tasks.submit({
      entry: 'direct',
      principal: WEB_PRINCIPAL,
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
      prompt: 'm1 acceptance contract probe',
      requestKey: { key: 'probe', requestHash: sha256('probe'), callerScope: SCOPE },
    })
    addAssertion('submit returns a queued task', result.task.task.status === 'queued', result.task.task.status)
    item.detail = 'submit succeeded'
    probeTaskId = result.task.task.taskId
  } catch (error) {
    addAssertion('submit returns a queued task', false, `${error?.name}: ${error?.message}`)
    item.status = 'BLOCKED'
    item.detail = 'TaskService.submit throws before persisting: contracts require payload.input but tasks builds no input.'
    recordDefect({
      id: 'D1',
      severity: 'BLOCKER',
      title: 'TaskService.submit cannot produce a valid task.dispatch envelope',
      repro: [
        'node --input-type=module -e "…new TaskService({store,policy,transport}).submit({...})"',
        '=> ZodError path ["payload","input"] Required',
      ],
      evidence: String(error?.stack ?? error),
      impact: 'Every control-originated task (direct/relay/tool/agent_message) fails at acceptance; all control e2e items are unreachable.',
      suggestedFix:
        'Either make dispatchPayloadSchema.input optional again or have TaskService.#dispatchEnvelope emit input (session/message/command) from SubmitInput, and add the field to SubmitInput/types.',
    })
    block('D1: TaskService.submit throws on dispatchPayloadSchema.input')
  }
  if (probeTaskId !== undefined) {
    // Let the probe task finish so later node-probe counter baselines are stable.
    try {
      await waitFor(
        () => control.tasks.get(probeTaskId)?.task.status === 'succeeded',
        8_000,
        'contract probe task succeeded',
      )
      addAssertion('probe task completes through the real node', true)
    } catch (error) {
      addAssertion('probe task completes through the real node', false, String(error?.message ?? error))
    }
  }
  items.push(item)
  return item.status !== 'BLOCKED'
}

async function probeOfflineQueue(runtime, control) {
  const { item, addAssertion } = makeItem('mailbox.offline', 'Offline target queues (queued+deadline→stalled)')
  const offlineDevice = 'dev_m1offline'
  const unknownDevice = 'dev_m1unknown'
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-mailbox-offline-'))
  // Register the device with a real short-lived node, then disconnect: the
  // devices domain remembers it while liveness derives offline.
  const offlineNode = await mountNode(runtime, {
    control,
    home: join(workspace, 'node-offline'),
    deviceId: offlineDevice,
    driver: new MockDshDriver(),
  })
  try {
    await waitFor(
      () => control.devices.list().some((device) => device.id === offlineDevice),
      5_000,
      'offline device registered',
    )
  } finally {
    await offlineNode.dispose().catch(() => {})
  }
  await waitFor(
    () => control.devices.list().some((device) => device.id === offlineDevice && !device.online),
    5_000,
    'offline device marked offline',
  )

  try {
    const resolved = control.agents.resolveTarget({
      taskId: 'tsk_probe_offline',
      kind: 'message',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: offlineDevice },
    })
    addAssertion('offline target resolves to a queueable target', true, JSON.stringify(resolved))
  } catch (error) {
    addAssertion('offline target resolves to a queueable target', false, `${error?.name}/${error?.code}: ${error?.message}`)
  }

  let unknownRejected = false
  try {
    control.agents.resolveTarget({
      taskId: 'tsk_probe_unknown',
      kind: 'message',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: unknownDevice },
    })
  } catch (error) {
    unknownRejected = error?.code === 'device_offline'
  }
  addAssertion('unknown device is still rejected', unknownRejected)

  const deadline = new Date(Date.now() - 1_000).toISOString()
  try {
    const submitted = control.tasks.submit({
      entry: 'direct',
      principal: WEB_PRINCIPAL,
      kind: 'message',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: offlineDevice },
      prompt: 'offline message',
      deadline,
      requestKey: { key: 'offline', requestHash: sha256('offline'), callerScope: SCOPE },
    })
    const taskId = submitted.task.task.taskId
    addAssertion('offline message accepted as queued', submitted.task.task.status === 'queued', submitted.task.task.status)
    const stalled = control.tasks.sweepStalled(new Date())
    const view = control.tasks.get(taskId)
    addAssertion(
      'expired deadline marks the queued task stalled',
      view?.task.status === 'queued' && view?.task.stalled === true && stalled.includes(taskId),
      `status=${view?.task.status} stalled=${view?.task.stalled}`,
    )
  } catch (error) {
    addAssertion('offline message accepted as queued', false, `${error?.name}/${error?.code}: ${error?.message}`)
  }
  items.push(item)
}

function probeBacklinkStatic(runtime) {
  void runtime
  const { item, addAssertion } = makeItem('backlink.static', 'nativeSessionId is back-linked to Conversation (static)')
  const agentsSource = readFileSync(join(REPO, 'packages/control/src/agents/service.ts'), 'utf8')
  const tasksSource = readFileSync(join(REPO, 'packages/control/src/tasks/service.ts'), 'utf8')
  const receiptSource = readFileSync(join(REPO, 'packages/contracts/src/receipt.ts'), 'utf8')
  const attachDefined = /attachSession\s*\(/.test(agentsSource)
  const tasksPort = /setSessionLinker\s*\(/.test(tasksSource) && /#linkStartedSession\(/.test(tasksSource)
  const agentsWiring = /setSessionLinker\s*\(/.test(agentsSource) && /attachSession\s*\(/.test(agentsSource)
  const receiptCarriesSession = /nativeSessionId/.test(receiptSource)
  addAssertion('attachSession is defined', attachDefined)
  addAssertion('tasks invokes a session linker after a started receipt', tasksPort)
  addAssertion('agents wires attachSession as the session linker', agentsWiring)
  addAssertion('task.receipt started evidence carries nativeSessionId', receiptCarriesSession)
  if (!attachDefined || !tasksPort || !agentsWiring || !receiptCarriesSession) {
    item.detail = 'Back-link wiring is incomplete; see the failed static assertions.'
  }
  items.push(item)
}

async function nodeProbeComplete(runtime, control, node) {
  const { item, addAssertion } = makeItem('node.dsh.complete', 'node-exec dsh turn → started+result receipts over real WS')
  const { newTaskId, newAttemptId } = runtime.contracts
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  node.driver.mode = 'complete'
  const before = node.driver.counters.prompt
  const envelope = makeDispatchEnvelope(runtime, {
    taskId,
    attemptId,
    agentDefId: runtime.primaryAgentId,
    deviceId: PRIMARY_DEVICE,
    prompt: 'node-level complete probe',
    input: { mode: 'session', prompt: 'node-level complete probe' },
  })
  sendToDevice(runtime, control, PRIMARY_DEVICE, envelope)
  await waitFor(() => node.exec.store.getTerminalReceipt(taskId) !== undefined, 8_000, `${taskId} terminal receipt`)
  const receipts = node.exec.store.listReceipts(taskId)
  const terminal = node.exec.store.getTerminalReceipt(taskId)
  addAssertion('started receipt emitted once', receipts.filter((r) => r.kind === 'started').length === 1)
  addAssertion('result succeeded receipt emitted', terminal?.evidence.kind === 'result' && terminal.evidence.outcome === 'succeeded', JSON.stringify(terminal?.evidence))
  addAssertion('driver prompt ran exactly once', node.driver.counters.prompt - before === 1)
  addAssertion('lease is terminal succeeded', node.exec.store.getLease(taskId)?.status === 'succeeded')
  // Control-side inbox processed the receipt through the real transport.
  await waitFor(
    () => {
      const rows = queryAll(control.store.dbPath, "SELECT status FROM transport_durable_inbox WHERE type = 'task.receipt' AND envelope LIKE ?", `%${taskId}%`)
      return rows.length > 0 && rows.every((row) => row.status === 'processed')
    },
    5_000,
    'control inbox processed receipts',
  )
  addAssertion('control transport inbox processed receipts', true)
  items.push(item)
}

async function nodeProbeCancelBeforeExecution(runtime, control, node) {
  const { item, addAssertion } = makeItem('node.cancel.before', 'cancel before execution; late dispatch does not run')
  const { newTaskId, newAttemptId } = runtime.contracts
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  node.driver.mode = 'complete'
  const before = node.driver.counters.prompt
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeCancelEnvelope(runtime, { taskId, attemptId, reason: 'cancel before dispatch' }))
  await waitFor(() => node.exec.store.getTerminalReceipt(taskId) !== undefined, 5_000, 'cancel-before receipt')
  const first = node.exec.store.getTerminalReceipt(taskId)
  addAssertion('cancel_before_execution receipt persisted', first?.evidence.kind === 'cancel_before_execution', JSON.stringify(first?.evidence))
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeDispatchEnvelope(runtime, {
      taskId,
      attemptId,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'late dispatch must not execute',
      input: { mode: 'session', prompt: 'late dispatch must not execute' },
    }),
  )
  await sleep(300)
  addAssertion('late dispatch did not prompt the driver', node.driver.counters.prompt - before === 0)
  addAssertion('lease stayed cancelled', node.exec.store.getLease(taskId)?.status === 'cancelled')
  addAssertion('no second terminal receipt', node.exec.store.listReceipts(taskId).filter((r) => r.kind !== 'started').length === 1)
  items.push(item)
}

async function nodeProbeDshRunningCancel(runtime, control, node) {
  const { item, addAssertion } = makeItem('node.cancel.dsh', 'running dsh cancel → stop(llm_turn_aborted)')
  const { newTaskId, newAttemptId } = runtime.contracts
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  node.driver.mode = 'pending'
  node.driver.cancelObservation = 'aborted'
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeDispatchEnvelope(runtime, {
      taskId,
      attemptId,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'pending turn to cancel',
      input: { mode: 'session', prompt: 'pending turn to cancel' },
    }),
  )
  await waitFor(() => node.exec.store.getLease(taskId)?.status === 'running', 5_000, 'lease running')
  const promptCalls = node.driver.counters.prompt
  const cancelCalls = node.driver.counters.cancel
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeCancelEnvelope(runtime, { taskId, attemptId }))
  await waitFor(() => node.exec.store.getTerminalReceipt(taskId) !== undefined, 5_000, 'stop receipt')
  const terminal = node.exec.store.getTerminalReceipt(taskId)
  addAssertion('stop evidence is llm_turn_aborted', terminal?.evidence.kind === 'stop' && terminal.evidence.source === 'llm_turn_aborted', JSON.stringify(terminal?.evidence))
  addAssertion('lease is cancelled', node.exec.store.getLease(taskId)?.status === 'cancelled')
  addAssertion('driver prompt/cancel called once', node.driver.counters.prompt - promptCalls === 0 && node.driver.counters.cancel - cancelCalls === 1)
  node.driver.mode = 'complete'
  items.push(item)
}

async function nodeProbeCommandCancel(runtime, control, node) {
  const { item, addAssertion } = makeItem('node.cancel.command', 'running command cancel → SIGTERM → stop(process_exit)')
  const { newTaskId, newAttemptId } = runtime.contracts
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeDispatchEnvelope(runtime, {
      taskId,
      attemptId,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'sleep for cancel',
      input: { mode: 'command', command: 'sleep', args: ['30'] },
    }),
  )
  await waitFor(() => node.exec.store.getLease(taskId)?.status === 'running', 5_000, 'command lease running')
  sendToDevice(runtime, control, PRIMARY_DEVICE, makeCancelEnvelope(runtime, { taskId, attemptId }))
  await waitFor(() => node.exec.store.getTerminalReceipt(taskId) !== undefined, 8_000, 'command stop receipt')
  const terminal = node.exec.store.getTerminalReceipt(taskId)
  addAssertion('stop evidence is process_exit', terminal?.evidence.kind === 'stop' && terminal.evidence.source === 'process_exit', JSON.stringify(terminal?.evidence))
  addAssertion('lease is cancelled', node.exec.store.getLease(taskId)?.status === 'cancelled')
  const summary = node.exec.store.getLease(taskId)?.resultSummary
  addAssertion('termination was confirmed by a signal', summary?.signal !== null && summary?.signal !== undefined, JSON.stringify(summary))
  items.push(item)
}

async function nodeProbeCrashRecovery(runtime, control, crash) {
  const { item, addAssertion } = makeItem('node.crash.recover', 'executor crash → uncertainty; duplicate dispatch is not re-injected')
  const { newTaskId, newAttemptId } = runtime.contracts
  const taskId = newTaskId()
  const attemptId = newAttemptId()
  crash.driver.mode = 'pending'
  sendToDevice(runtime, control, CRASH_DEVICE, makeDispatchEnvelope(runtime, {
      taskId,
      attemptId,
      agentDefId: runtime.crashAgentId,
      deviceId: CRASH_DEVICE,
      prompt: 'prompt committed, then crash',
      input: { mode: 'session', prompt: 'prompt committed, then crash' },
    }),
  )
  await waitFor(() => crash.exec.store.getLease(taskId)?.status === 'running', 5_000, 'crash lease running')
  await waitFor(() => crash.driver.counters.prompt === 1, 5_000, 'prompt committed')
  const committedPrompts = crash.driver.counters.prompt
  // Crash: kill the ledger handle without any terminal claim, then reconnect a
  // fresh core+executor over the same database (what a process restart sees).
  crash.exec.store.close()
  crash.client.stop()
  const driver2 = new MockDshDriver()
  const client2 = createSecureClient(crash.identity, { home: join(crash.home, 'secure-restart') })
  client2.start()
  await waitForActive(client2, 10_000, 'replayed node active')
  const exec2 = new runtime.nodeExec.NodeExecService({
    core: { config: { deviceId: CRASH_DEVICE, databasePath: ':memory:' }, send: () => undefined },
    driver: driver2,
    home: crash.home,
    databasePath: join(crash.home, 'exec.db'),
    workRoot: join(crash.home, 'work'),
    killTimeoutMs: 500,
    confirmTimeoutMs: 1_000,
  })
  runtime.nodeExec.attachSecureExec(client2, exec2)
  exec2.start()
  await waitFor(() => exec2.store.getTerminalReceipt(taskId) !== undefined, 5_000, 'recovery uncertainty receipt')
  const terminal = exec2.store.getTerminalReceipt(taskId)
  addAssertion('recovery reports uncertainty', terminal?.evidence.kind === 'uncertainty', JSON.stringify(terminal?.evidence))
  addAssertion('prompt had been committed before the crash', committedPrompts === 1)
  addAssertion('recovery did not re-inject the prompt', driver2.counters.prompt === 0)
  // A duplicate dispatch for the same task must not start a new turn.
  sendToDevice(runtime, control, CRASH_DEVICE, makeDispatchEnvelope(runtime, {
      taskId,
      attemptId,
      agentDefId: runtime.crashAgentId,
      deviceId: CRASH_DEVICE,
      prompt: 'duplicate after uncertainty',
      input: { mode: 'session', prompt: 'duplicate after uncertainty' },
    }),
  )
  await sleep(300)
  addAssertion('duplicate dispatch after uncertainty did not run', driver2.counters.prompt === 0)
  addAssertion('duplicate dispatch did not mint a second uncertainty receipt', exec2.store.listReceipts(taskId).filter((r) => r.kind === 'uncertainty').length === 1)
  await exec2.close()
  client2.stop()
  items.push(item)
}

// ---------------------------------------------------------------------------
// control-level items (run only when D1 is fixed)
// ---------------------------------------------------------------------------

async function itemCancelBeforeControl(runtime) {
  const { item, addAssertion } = makeItem(
    'cancel.before.control',
    'control queued cancel → cancel_before_execution → cancelled; late dispatch does not execute',
  )
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m1-cancel-before-'))
  const control = await mountControl(runtime, { home: join(workspace, 'control'), withAgents: false })
  const driver = new MockDshDriver()
  const node = await mountNode(runtime, {
    control,
    home: join(workspace, 'node'),
    deviceId: 'dev_m1cancelbefore',
    driver,
  })
  const deviceId = 'dev_m1cancelbefore'
  try {
    await waitFor(() => control.gateway.getDevice(deviceId) !== undefined, 5_000, 'cancel-before node registered')
    // Pause the outbox so the Task stays queued while cancellation is recorded.
    control.gateway.drain = async () => undefined
    const submitted = control.tasks.submit({
      entry: 'direct',
      principal: WEB_PRINCIPAL,
      kind: 'job',
      runtime: 'dsh',
      dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId },
      prompt: 'cancel while queued',
      requestKey: { key: 'm1-cancel-before', requestHash: sha256('cancel before'), callerScope: SCOPE },
    })
    const taskId = submitted.task.task.taskId
    const attemptId = submitted.task.attempt.attemptId
    addAssertion('task accepted as queued', submitted.task.task.status === 'queued')
    const cancel = control.tasks.requestCancel(taskId, WEB_PRINCIPAL, 'queued cancel')
    addAssertion('cancelRequested fact set while queued', cancel.cancelRequested === true && cancel.status === 'queued')
    // Deliver the control-produced cancel envelope to the node before the
    // dispatch (the outbox is paused, so ordering is controlled by the harness).
    const rows = queryAll(
      control.store.dbPath,
      "SELECT payload FROM outbox WHERE topic = 'transport.envelope' AND status = 'pending' ORDER BY id",
    )
    const cancelEnvelope = rows
      .map((row) => JSON.parse(String(row.payload)).envelope)
      .find((envelope) => envelope.type === 'task.cancel' && envelope.payload.taskId === taskId)
    addAssertion('control outbox holds the task.cancel envelope', cancelEnvelope !== undefined)
    await node.exec.handleCancel(cancelEnvelope.payload)
    await waitFor(() => control.tasks.get(taskId)?.task.status === 'cancelled', 5_000, 'control cancelled')
    addAssertion('control reached cancelled before any dispatch', control.tasks.get(taskId)?.task.status === 'cancelled')
    const before = driver.counters.prompt
    // Resume delivery: the late dispatch now travels the real WS path.
    delete control.gateway.drain
    await control.gateway.drain()
    await sleep(400)
    addAssertion('late dispatch did not execute on the node', driver.counters.prompt - before === 0)
    addAssertion('node lease is cancelled', node.exec.store.getLease(taskId)?.status === 'cancelled')
    addAssertion('control status stayed cancelled', control.tasks.get(taskId)?.task.status === 'cancelled')
    const receipts = queryAll(
      control.store.dbPath,
      "SELECT message_id FROM transport_durable_inbox WHERE type = 'task.receipt' AND envelope LIKE ?",
      `%${taskId}%`,
    )
    addAssertion('duplicate cancel-before receipt deduped by inbox', receipts.length === 1, `${receipts.length} receipt rows`)
    addAssertion(
      'cancel-completed audit recorded',
      queryAudit(control.store.dbPath, 'task.cancel.completed').some((row) => String(row.subject) === `task:${taskId}`),
    )
  } finally {
    await node.dispose()
    await control.dispose()
  }
  items.push(item)
}

async function itemCommandCancelControl(runtime, control, node) {
  const { item, addAssertion } = makeItem('cancel.command.control', 'command running cancel through control → stop(process_exit) → cancelled')
  const submitted = control.tasks.submit({
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'control command cancel',
    command: { command: 'sleep', args: ['30'] },
    requestKey: { key: 'm1-command-cancel', requestHash: sha256('command cancel'), callerScope: SCOPE },
  })
  const taskId = submitted.task.task.taskId
  const attemptId = submitted.task.attempt.attemptId
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'running', 5_000, 'command task running')
  control.tasks.requestCancel(taskId, WEB_PRINCIPAL, 'command cancel')
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'cancelled', 8_000, 'command task cancelled')
  addAssertion('control reached cancelled', control.tasks.get(taskId)?.task.status === 'cancelled')
  const terminal = node.exec.store.getTerminalReceipt(taskId)
  addAssertion('node emitted stop(process_exit)', terminal?.evidence.kind === 'stop' && terminal.evidence.source === 'process_exit', JSON.stringify(terminal?.evidence))
  const summary = node.exec.store.getLease(taskId)?.resultSummary
  addAssertion('SIGTERM exit confirmed', summary?.signal === 'SIGTERM', JSON.stringify(summary))
  addAssertion(
    'cancel-completed audit recorded',
    queryAudit(control.store.dbPath, 'task.cancel.completed').some((row) => String(row.subject) === `task:${taskId}`),
  )
  void attemptId
  items.push(item)
}

async function itemRequestKey(runtime, control, node) {
  const { item, addAssertion } = makeItem('requestKey', 'same key/hash reuses Task and executes once; different hash conflicts')
  const { requestKeySchema, newTaskId } = runtime.contracts
  void newTaskId
  node.driver.mode = 'complete'
  const key = 'm1-request-key'
  const hash = sha256('same payload')
  const input = {
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'request key idempotency',
    requestKey: requestKeySchema.parse({ key, requestHash: hash, callerScope: SCOPE }),
  }
  const before = node.driver.counters.prompt
  const first = control.tasks.submit(input)
  const second = control.tasks.submit(input)
  addAssertion('first submit creates', first.created === true)
  addAssertion('second submit reuses the same Task', second.created === false && second.task.task.taskId === first.task.task.taskId)
  await waitFor(() => control.tasks.get(first.task.task.taskId)?.task.status === 'succeeded', 8_000, 'requestKey task succeeded')
  addAssertion('node executed exactly one turn', node.driver.counters.prompt - before === 1)
  const receipts = node.exec.store.listReceipts(first.task.task.taskId)
  addAssertion('started receipt exactly once', receipts.filter((r) => r.kind === 'started').length === 1)
  addAssertion('result receipt exactly once', receipts.filter((r) => r.kind === 'result').length === 1)
  let conflict
  try {
    control.tasks.submit({ ...input, requestKey: requestKeySchema.parse({ key, requestHash: sha256('different payload'), callerScope: SCOPE }) })
  } catch (error) {
    conflict = error
  }
  addAssertion('same key + different hash conflicts', conflict?.code === 'conflict', String(conflict?.message))
  items.push(item)
}

async function itemCancelRace(runtime, control, node) {
  const { item, addAssertion } = makeItem('cancel.race', 'cancel vs success: first evidence wins, audit complete')
  const taskIdProbe = 'tsk_probe_race'
  void taskIdProbe
  node.driver.mode = 'pending'
  const submitted = control.tasks.submit({
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'cancel race',
    requestKey: { key: 'm1-cancel-race', requestHash: sha256('cancel race'), callerScope: SCOPE },
  })
  const taskId = submitted.task.task.taskId
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'running', 5_000, 'race task running')
  const cancel = control.tasks.requestCancel(taskId, WEB_PRINCIPAL, 'race')
  addAssertion('cancelRequested fact set', cancel.cancelRequested === true)
  // Race the cancel with success evidence: first evidence wins.
  const applied = control.tasks.receiveReceipt({
    taskId,
    attemptId: submitted.task.attempt.attemptId,
    evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
  })
  addAssertion('success evidence applied while cancelRequested', applied.applied === true && applied.task?.task.status === 'succeeded', applied.outcome)
  const audits = queryAudit(control.store.dbPath, 'task.cancel.failed')
  addAssertion('cancel-failed audit recorded', audits.some((row) => String(row.subject) === `task:${taskId}`))
  node.driver.mode = 'complete'
  items.push(item)
}

async function itemAgentMessage(runtime, control, node) {
  const { item, addAssertion } = makeItem('agent.message', 'agent A → task(kind=message) → B controlled turn → receipt')
  const { newConversationId, newCorrelationId } = runtime.contracts
  void newConversationId
  void newCorrelationId
  const opened = control.agents.openConversation({
    agentDefId: runtime.primaryAgentId,
    deviceId: PRIMARY_DEVICE,
    topicKey: 'm1-mailbox',
    title: 'mailbox target',
    origin: 'agent_message',
  })
  const conversationId = opened.conversation.id
  control.agents.addDefinition({
    agentDefId: runtime.sourceAgentId,
    deviceId: PRIMARY_DEVICE,
    name: 'm1-source-agent',
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy({
      deliverableConversations: [conversationId],
      wakeableTargets: [runtime.primaryAgentId],
      requestableActions: { actions: [], resourceIds: [] },
      replyableData: { classes: ['summary'], maxBytes: 1024 },
    }),
    snapshot: sha256('m1-source-agent'),
  })
  node.driver.mode = 'complete'
  const before = node.driver.counters.prompt
  const submitted = control.tasks.submit({
    entry: 'agent_message',
    principal: { kind: 'agent', agentId: runtime.sourceAgentId },
    kind: 'message',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'hello B from A',
    conversationId,
    requestKey: { key: 'm1-message', requestHash: sha256('hello B from A'), callerScope: SCOPE },
    peerPolicy: peerPolicy({
      deliverableConversations: [conversationId],
      wakeableTargets: [runtime.primaryAgentId],
      requestableActions: { actions: [], resourceIds: [] },
      replyableData: { classes: ['summary'], maxBytes: 1024 },
    }),
    policyScope: {
      deliverableConversationId: conversationId,
      wakeableTarget: runtime.primaryAgentId,
      requestable: { actions: [], resourceIds: [] },
      reply: { classes: ['summary'], bytes: 16 },
    },
  })
  const taskId = submitted.task.task.taskId
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'succeeded', 8_000, 'message task succeeded')
  addAssertion('message task reached succeeded', control.tasks.get(taskId)?.task.status === 'succeeded')
  addAssertion('target executed one controlled turn', node.driver.counters.prompt - before === 1)
  const received = queryAll(control.store.dbPath, "SELECT envelope FROM transport_durable_inbox WHERE type = 'task.receipt' AND envelope LIKE ?", `%${taskId}%`)
  addAssertion('receipts delivered to control inbox', received.length >= 2, `${received.length} receipts`)
  // Item 7 runtime arm: the executed session is attached to the Conversation.
  const conversation = control.agents.getConversation(conversationId)
  const sessionIds = node.driver.sessionIds()
  addAssertion('conversation sessionRefs were populated', conversation.sessionRefs.length > 0, `sessionRefs=${JSON.stringify(conversation.sessionRefs)}; node sessions=${JSON.stringify(sessionIds)}`)
  items.push(item)
  return conversationId
}

async function itemBacklinkRuntime(runtime, control, node, conversationId) {
  const { item, addAssertion } = makeItem('backlink.runtime', 'execution nativeSessionId back-linked to Conversation')
  const conversation = control.agents.getConversation(conversationId)
  const sessionIds = node.driver.sessionIds()
  addAssertion('target session was created on the node', sessionIds.length > 0, JSON.stringify(sessionIds))
  addAssertion(
    'Conversation.sessionRefs contains the executed native session',
    conversation !== undefined && conversation.sessionRefs.some((ref) => sessionIds.includes(ref.nativeSessionId)),
    `sessionRefs=${JSON.stringify(conversation?.sessionRefs)} sessions=${JSON.stringify(sessionIds)}`,
  )

  // Direct entry arm (docs/21 §4.4): a conversation with no active session
  // resolves to new_session and the caller names the Conversation explicitly;
  // the node creates a native session and control back-links it.
  const directConversation = control.agents.openConversation({
    agentDefId: runtime.primaryAgentId,
    deviceId: PRIMARY_DEVICE,
    topicKey: 'm1-direct-backlink',
    title: 'direct backlink',
    origin: 'direct',
  })
  const beforeSessions = node.driver.sessionIds().length
  const submitted = control.tasks.submit({
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'direct entry creates a native session',
    conversationId: directConversation.conversation.id,
    requestKey: { key: 'm1-backlink-direct', requestHash: sha256('direct backlink'), callerScope: SCOPE },
  })
  await waitFor(() => control.tasks.get(submitted.task.task.taskId)?.task.status === 'succeeded', 8_000, 'direct backlink task succeeded')
  const newSessions = node.driver.sessionIds().slice(beforeSessions)
  addAssertion('direct entry created a native session on the node', newSessions.length === 1, JSON.stringify(newSessions))
  const afterDirect = control.agents.getConversation(directConversation.conversation.id)
  addAssertion(
    'direct entry Conversation.sessionRefs contains that native session',
    afterDirect !== undefined && afterDirect.sessionRefs.some((ref) => newSessions.includes(ref.nativeSessionId)),
    `sessionRefs=${JSON.stringify(afterDirect?.sessionRefs)} newSessions=${JSON.stringify(newSessions)}`,
  )

  items.push(item)
}

async function itemCrashResolve(runtime, control, crash) {
  const { item, addAssertion } = makeItem('crash.resolve', 'node crash → uncertain → human resolution → terminal + audit')
  const { newTaskId } = runtime.contracts
  void newTaskId
  crash.driver.mode = 'pending'
  const submitted = control.tasks.submit({
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.crashAgentId, version: 'v1', deviceId: CRASH_DEVICE },
    prompt: 'crash then manual resolution',
    requestKey: { key: 'm1-crash-resolve', requestHash: sha256('crash resolve'), callerScope: SCOPE },
  })
  const taskId = submitted.task.task.taskId
  const attemptId = submitted.task.attempt.attemptId
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'running', 5_000, 'crash task running')
  crash.exec.store.close()
  crash.client.stop()
  const driver2 = new MockDshDriver()
  const client2 = createSecureClient(crash.identity, { home: join(crash.home, 'secure-resolve') })
  client2.start()
  await waitForActive(client2, 10_000, 'crash node reconnect')
  const exec2 = new runtime.nodeExec.NodeExecService({
    core: { config: { deviceId: CRASH_DEVICE, databasePath: ':memory:' }, send: () => undefined },
    driver: driver2,
    home: crash.home,
    databasePath: join(crash.home, 'exec.db'),
    workRoot: join(crash.home, 'work'),
    killTimeoutMs: 500,
    confirmTimeoutMs: 1_000,
  })
  runtime.nodeExec.attachSecureExec(client2, exec2)
  exec2.start()
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'uncertain', 8_000, 'control uncertain')
  addAssertion('node recovery made the Task uncertain', control.tasks.get(taskId)?.task.status === 'uncertain')
  addAssertion('recovery did not re-inject the prompt', driver2.counters.prompt === 0)
  const resolved = control.tasks.resolve(taskId, 'failed', 'human', 'operator confirmed no side effect recorded', WEB_PRINCIPAL)
  addAssertion('human resolution reaches failed', resolved.task.status === 'failed')
  addAssertion('resolution audit recorded', queryAudit(control.store.dbPath, 'task.resolve').some((row) => String(row.subject) === `task:${taskId}`))
  const late = control.tasks.receiveReceipt({ taskId, attemptId, evidence: { kind: 'uncertainty' } })
  addAssertion('late evidence after resolution is ignored', late.applied === false && control.tasks.get(taskId)?.task.status === 'failed', late.outcome)
  await exec2.close()
  client2.stop()
  items.push(item)
}

async function itemRestart(runtime, control, node, { conversationId } = {}) {
  const { item, addAssertion } = makeItem('restart', 'control restart keeps task/attempt/conversation; duplicate receipt does not double-transition')
  node.driver.mode = 'pending'
  const submitted = control.tasks.submit({
    entry: 'direct',
    principal: WEB_PRINCIPAL,
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: runtime.primaryAgentId, version: 'v1', deviceId: PRIMARY_DEVICE },
    prompt: 'survive a control restart',
    requestKey: { key: 'm1-restart', requestHash: sha256('restart'), callerScope: SCOPE },
  })
  const taskId = submitted.task.task.taskId
  const attemptId = submitted.task.attempt.attemptId
  await waitFor(() => control.tasks.get(taskId)?.task.status === 'running', 5_000, 'restart task running')
  const home = control.store.home
  // Close control first: the task must survive a *control* restart, not a
  // node shutdown (node shutdown legitimately turns a live lease uncertain).
  await control.dispose()
  await node.dispose()
  const reopened = await mountControl(runtime, { home })
  try {
    await waitFor(() => reopened.tasks.get(taskId) !== undefined, 5_000, 'task after restart')
    const task = reopened.tasks.get(taskId)
    addAssertion('task survived', task?.task.taskId === taskId)
    addAssertion('status survived as running', task?.task.status === 'running', task?.task.status)
    addAssertion('attempt survived with the same id/token', task?.attempt.attemptId === attemptId && task?.attempts.length === 1, JSON.stringify(task?.attempts))
    if (conversationId !== undefined) {
      const conversation = reopened.agents.getConversation(conversationId)
      addAssertion('conversation record survived', conversation !== undefined && conversation.id === conversationId)
    }
    const duplicate = reopened.tasks.receiveReceipt({ taskId, attemptId, evidence: { kind: 'started' } })
    addAssertion('duplicate started receipt does not double-transition', duplicate.applied === false && reopened.tasks.get(taskId)?.task.status === 'running', duplicate.outcome)
    addAssertion('submit audit rows survived', queryAudit(reopened.store.dbPath, 'task.submit').some((row) => String(row.subject) === `task:${taskId}`))
  } finally {
    await reopened.dispose()
  }
  node.driver.mode = 'complete'
  items.push(item)
}

// ---------------------------------------------------------------------------
// rv3 regression
// ---------------------------------------------------------------------------

async function runRv3() {
  const { item, addAssertion } = makeItem('rv3', 'RV-3 local provider fixture (stream/5xx/attempts; no magpie)')
  const mock = await startMockLlm()
  try {
    const postBody = (model, stream) =>
      fetch(`${mock.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream, messages: [{ role: 'user', content: 'ping' }] }),
      })
    const streamed = await postBody('group/main', true)
    const streamText = await streamed.text()
    addAssertion('streaming reply is SSE with message_stop', streamed.status === 200 && streamText.includes('message_stop'))
    const failed = await postBody('group/error500', false)
    const failedBody = await failed.json()
    addAssertion('5xx surfaces a structured provider error', failed.status === 500 && failedBody.error?.type === 'api_error')
    addAssertion('per-model attempt counters stay local', mock.attempts['group/main'] === 1 && mock.attempts['group/error500'] === 1)
    writeFileSync(
      join(LOGS, 'rv3.log'),
      JSON.stringify({ attempts: mock.attempts, streamed: streamed.status, failed: failed.status }, null, 2),
    )
    item.detail = 'local mock provider; real DSH provider stack is no longer contacted'
  } finally {
    await mock.close()
  }
  items.push(item)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  prepareEvidence(ARTIFACTS, ['logs', 'results.json', 'summary.txt'])
  mkdirSync(LOGS, { recursive: true })
  const buildLog = []
  const argv = new Set(process.argv.slice(2))
  const startedAt = new Date()

  log(`M1 acceptance ${startedAt.toISOString()}`)
  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  log(`git head=${gitHead} dirty=${gitStatus.length > 0}`)

  if (argv.has('--build') || libStale()) {
    log('build: stale or missing lib output → building contracts/control/node')
    if (!runBuild(buildLog)) {
      writeFileSync(join(LOGS, 'build.log'), buildLog.join('\n'))
      log('BLOCKED build failed; see logs/build.log')
      const results = {
        runAt: startedAt.toISOString(),
        gitHead,
        gitStatus,
        buildFailed: true,
        items: [],
        defects: [],
      }
      writeFileSync(join(ARTIFACTS, 'results.json'), JSON.stringify(results, null, 2))
      reportEvidence(REPO, ARTIFACTS)
      process.exitCode = 1
      return
    }
  } else {
    log('build: lib output is newer than src; using it')
  }
  writeFileSync(join(LOGS, 'build.log'), buildLog.join('\n') || 'skipped: libs current\n')

  const runtime = await loadRuntime()
  const { newAgentId } = runtime.contracts
  runtime.primaryAgentId = newAgentId()
  runtime.crashAgentId = newAgentId()
  runtime.sourceAgentId = newAgentId()

  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m1-acceptance-'))
  const controlHome = join(workspace, 'control')
  const primaryHome = join(workspace, 'node-primary')
  const crashHome = join(workspace, 'node-crash')
  mkdirSync(controlHome, { recursive: true })
  mkdirSync(primaryHome, { recursive: true })
  mkdirSync(crashHome, { recursive: true })

  const control = await mountControl(runtime, { home: controlHome })
  const primaryDriver = new MockDshDriver()
  const crashDriver = new MockDshDriver()
  const primary = await mountNode(runtime, {
    control,
    home: primaryHome,
    deviceId: PRIMARY_DEVICE,
    driver: primaryDriver,
  })
  const crash = await mountNode(runtime, {
    control,
    home: crashHome,
    deviceId: CRASH_DEVICE,
    driver: crashDriver,
  })

  let conversationId
  let crash2
  try {
    await waitFor(
      () => {
        const list = control.devices.list()
        return [PRIMARY_DEVICE, CRASH_DEVICE].every((id) => list.some((device) => device.id === id && device.online))
      },
      5_000,
      'both nodes online in devices',
    )
    log('assembly: control plugins mounted; primary+crash node-core connected; mock DSH drivers active')

    const controlReady = await probeContractDispatchInput(runtime, control)
    await probeOfflineQueue(runtime, control)
    probeBacklinkStatic(runtime)

    await nodeProbeComplete(runtime, control, primary)
    await nodeProbeCancelBeforeExecution(runtime, control, primary)
    await nodeProbeDshRunningCancel(runtime, control, primary)
    await nodeProbeCommandCancel(runtime, control, primary)
    await nodeProbeCrashRecovery(runtime, control, crash)
    // The crash probe consumed the crash node's first executor; later control
    // scenarios need a fresh one.
    await crash.dispose({ closeExec: false }).catch(() => {})
    crash2 = await mountNode(runtime, {
      control,
      home: join(workspace, 'node-crash2'),
      deviceId: CRASH_DEVICE,
      driver: new MockDshDriver(),
    })
    await waitFor(() => control.devices.list().some((d) => d.id === CRASH_DEVICE && d.online), 5_000, 'crash node 2 online')

    if (controlReady) {
      await itemCancelBeforeControl(runtime)
      await itemCommandCancelControl(runtime, control, primary)
      await itemRequestKey(runtime, control, primary)
      await itemCancelRace(runtime, control, primary)
      conversationId = await itemAgentMessage(runtime, control, primary)
      await itemBacklinkRuntime(runtime, control, primary, conversationId)
      await itemCrashResolve(runtime, control, crash2)
      await itemRestart(runtime, control, primary, { conversationId })
    } else {
      for (const [id, title] of [
        ['cancel.before.control', 'control queued cancel → cancel_before_execution → cancelled'],
        ['cancel.command.control', 'command running cancel through control'],
        ['requestKey', 'same key/hash reuses Task and executes once'],
        ['cancel.race', 'cancel vs success: first evidence wins'],
        ['agent.message', 'agent A → task(kind=message) → B controlled turn'],
        ['backlink.runtime', 'execution nativeSessionId back-linked to Conversation'],
        ['crash.resolve', 'node crash → uncertain → human resolution'],
        ['restart', 'control restart keeps task/attempt/conversation'],
      ]) {
        const { item, block } = makeItem(id, title)
        block('D1: TaskService.submit cannot produce a valid dispatch envelope')
        items.push(item)
      }
    }

    await runRv3()
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    const { item } = makeItem('harness', 'assembly and probe loop')
    item.status = 'FAIL'
    item.detail = String(error?.stack ?? error)
    items.push(item)
  } finally {
    await crash2?.dispose({ closeExec: false }).catch?.(() => {})
    await crash.dispose({ closeExec: false }).catch?.(() => {})
    await primary.dispose().catch?.(() => {})
    await control.dispose()
  }

  if (runtimeErrors.some((entry) => entry.message.includes('database is not open'))) {
    recordDefect({
      id: 'D5',
      severity: 'MINOR',
      title: 'node-core shutdown races an in-flight handler and writes to a closed store',
      repro: [
        'Close NodeExecService while a dispatch handler is in flight, then dispose the node-core fiber',
        '=> unhandled ERR_INVALID_STATE "database is not open" from NodeStore.setInboxStatus',
      ],
      evidence: runtimeErrors.map((entry) => entry.message).join('\n---\n'),
      impact: 'A node restarting (or a test teardown) can log an unhandled rejection; delivery ack/processing state for the last envelope may be lost.',
      suggestedFix:
        'Track in-flight handlers in NodeCore and await/drain them in close() (or guard setInboxStatus after close and log once).',
    })
  }

  const failed = items.filter((item) => item.status === 'FAIL')
  const blocked = items.filter((item) => item.status === 'BLOCKED')
  const partial = items.filter((item) => item.status === 'PARTIAL')
  const passed = items.filter((item) => item.status === 'PASS')
  const results = {
    runAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    gitHead,
    gitStatus,
    nodeVersion: process.version,
    assembly: {
      controlPlugins: ['core-store', 'core-policy', 'transport', 'devices', 'tasks', 'agents'],
      nodePlugins: ['node-core'],
      executor: 'NodeExecService (product class) + in-script MockDshDriver',
      note: 'real DSH link is covered by RV-3/RV-4; this run targets the starhive pipeline',
    },
    items,
    defects,
    runtimeErrors,
    summary: {
      pass: passed.map((item) => item.id),
      partial: partial.map((item) => item.id),
      blocked: blocked.map((item) => item.id),
      fail: failed.map((item) => item.id),
    },
  }
  writeFileSync(join(ARTIFACTS, 'results.json'), JSON.stringify(results, null, 2))
  writeFileSync(join(LOGS, 'run.log'), logs.join('\n'))
  for (const item of items) {
    const lines = [
      `# ${item.id} — ${item.title}`,
      `status: ${item.status}`,
      ...(item.detail === '' ? [] : [`detail: ${item.detail}`]),
      ...item.limitations.map((line) => `limitation: ${line}`),
      ...item.assertions.map((a) => `${a.pass ? 'PASS' : 'FAIL'} ${a.name}${a.detail === '' ? '' : ` :: ${a.detail}`}`),
    ]
    writeFileSync(join(LOGS, `${item.id}.log`), `${lines.join('\n')}\n`)
  }
  const summaryText = [
    `M1 acceptance ${results.runAt}`,
    `git ${gitHead} (${gitStatus.length > 0 ? 'dirty' : 'clean'})`,
    `PASS: ${results.summary.pass.join(', ') || '-'}`,
    `PARTIAL: ${results.summary.partial.join(', ') || '-'}`,
    `BLOCKED: ${results.summary.blocked.join(', ') || '-'}`,
    `FAIL: ${results.summary.fail.join(', ') || '-'}`,
    `defects: ${defects.map((d) => `${d.id}(${d.severity})`).join(', ') || '-'}`,
    `evidence: ${ARTIFACTS}`,
  ].join('\n')
  writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summaryText}\n`)
  log('')
  log(summaryText)
  reportEvidence(REPO, ARTIFACTS)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
