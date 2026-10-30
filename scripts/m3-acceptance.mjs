#!/usr/bin/env node
/**
 * M3 gate: flow full chain + tty full chain + cross-machine evidence reference.
 *
 * Items:
 *   G1 flow: publish command+human_approval → start → Task steps succeed →
 *      waiting_approval Todo → accept through `todo/decide` → run `succeeded`;
 *   G2 tty: spawn `scripts/m3-web-tty-assert.mjs` (real tmux) and require exit 0;
 *   G3 cross-machine: read the existing `docs/evidence/m3-crossmachine` result
 *      (not rerun; the remote host may be offline) and require PASS + 18 checks.
 *
 * Evidence: .tmp/evidence/m3-gate/ by default; PUBLISH_EVIDENCE=1 publishes to
 *           docs/evidence/m3-gate/ (results.json, summary.txt, logs/run.log).
 * Run:      node scripts/m3-acceptance.mjs [--build] [--no-build]
 */
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm3-gate')
const LOGS = join(ARTIFACTS, 'logs')
const CROSSMACHINE = join(REPO, 'docs', 'evidence', 'm3-crossmachine', 'results.json')
const WEB_TTY = join(evidenceRoot(REPO, 'm3-web-tty'), 'results.json')
const TOKEN = '{{SECRET_m3gate77}}'
const DEVICE = 'dev_m3gate_node'
const CONTROL_DEVICE = 'dev_m3gate_control'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm3-gate' }
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control']

const requireFromControl = createRequire(
  new URL('../packages/control/package.json', import.meta.url),
)
const { WebSocket: NodeWebSocket } = requireFromControl('ws')

const argv = new Set(process.argv.slice(2))
const logLines = []
const items = []

function log(line = '') {
  logLines.push(line)
  console.log(line)
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(30)
  }
}

function makeItem(id, title) {
  const item = { id, title, status: 'PASS', detail: '', assertions: [] }
  const assert = (name, pass, detail = '') => {
    item.assertions.push({ name, pass: Boolean(pass), detail })
    log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail === '' ? '' : `: ${detail}`}`)
    if (!pass) item.status = 'FAIL'
    return pass
  }
  return { item, assert }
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
    ['packages/control/src', 'packages/control/lib/api/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function buildPackages() {
  for (const pkg of BUILD_PACKAGES) {
    const result = spawnSync('pnpm', ['--filter', pkg, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    log(`$ pnpm --filter ${pkg} run build -> ${result.status}`)
    if (result.status !== 0) {
      log((result.stdout ?? '') + (result.stderr ?? ''))
      throw new Error(`build failed for ${pkg}`)
    }
  }
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

async function loadRuntime() {
  const [contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin, todoPlugin, flowPlugin, nodeCorePlugin, apiModule] =
    await Promise.all([
      load('packages/contracts/lib/index.js'),
      load('packages/control/lib/core/store/index.js'),
      load('packages/control/lib/core/policy/index.js'),
      load('packages/control/lib/transport/index.js'),
      load('packages/control/lib/devices/index.js'),
      load('packages/control/lib/tasks/index.js'),
      load('packages/control/lib/agents/index.js'),
      load('packages/control/lib/todo/index.js'),
      load('packages/control/lib/flow/index.js'),
      load('packages/node/lib/core/index.js'),
      load('packages/control/lib/api/index.js'),
    ])
  return {
    contracts,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    todoPlugin,
    flowPlugin,
    nodeCorePlugin,
    apiModule,
  }
}

function peerPolicy() {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: [], maxBytes: 1024 },
  }
}

async function mountControl(runtime, { home }) {
  const {
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    todoPlugin,
    flowPlugin,
    apiModule,
  } = runtime
  const ctx = new Context()
  const fibers = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    fibers.push(fiber)
  }

  const agentId = runtime.contracts.newAgentId()
  await mount(storePlugin, { home })
  await mount(policyPlugin, { tokens: [{ token: TOKEN, userId: WEB_PRINCIPAL.userId }], ttyDevices: [] })
  await mount(transportPlugin.plugin, {
    mode: 'legacy',
    allowPlaintextLoopback: true,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TOKEN],
    ackTimeoutMs: 1_500,
    drainIntervalMs: 20,
    drainBatchSize: 100,
  })
  await mount(devicesPlugin.plugin, {
    selfDeviceId: CONTROL_DEVICE,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  await mount(tasksPlugin.plugin, {})
  await mount(agentsPlugin.plugin, {
    definitions: [
      {
        agentDefId: agentId,
        deviceId: DEVICE,
        name: 'm3-gate agent',
        version: 'v1',
        runtime: 'dsh',
        tools: [],
        peerPolicy: peerPolicy(),
        snapshot: 'b'.repeat(64),
      },
    ],
  })
  await mount(todoPlugin.plugin, {})
  await mount(flowPlugin.plugin, { webUserId: WEB_PRINCIPAL.userId, tickIntervalMs: 0 })

  const store = ctx.get('starhive.store')
  const handler = apiModule.createStarhiveApiHandler(
    {
      devices: ctx.get('starhive.devices'),
      agents: ctx.get('starhive.agents'),
      tasks: ctx.get('starhive.tasks'),
      todo: ctx.get('starhive.todo'),
      flow: ctx.get('starhive.flow'),
      store,
      scenarios: {},
      dshkit: {},
    },
    { principal: WEB_PRINCIPAL },
  )

  const call = async (endpoint, payload = {}) => {
    const result = await handler(endpoint, payload, new AbortController().signal, undefined)
    if (!result.ok) {
      const error = new Error(`${result.error.code}: ${result.error.message}`)
      error.code = result.error.code
      error.details = result.error.details
      throw error
    }
    return result.value
  }

  return {
    ctx,
    store,
    agentId,
    transport: ctx.get('starhive.transport'),
    call,
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          log(`control fiber dispose failed: ${String(error)}`)
        }
      }
    },
  }
}

/** Minimal node over the transport WS: register, ack, started+result receipts. */
function startMockNode(url) {
  const stats = { dispatches: [], acks: 0, receipts: [], errors: [] }
  const socket = new NodeWebSocket(url, {
    headers: { Authorization: `Bearer ${TOKEN}` },
  })
  const send = (value) => {
    if (socket.readyState === NodeWebSocket.OPEN) socket.send(JSON.stringify(value))
  }
  const envelope = (type, payload) => ({
    v: 1,
    type,
    messageId: globalThis.crypto.randomUUID(),
    correlationId: globalThis.crypto.randomUUID(),
    sentAt: new Date().toISOString(),
    payload,
  })
  const ready = new Promise((resolvePromise, rejectPromise) => {
    socket.once('open', () => {
      send(
        envelope('device.register', {
          deviceId: DEVICE,
          publicKey: 'm3-gate-mock',
          capabilities: { os: 'linux', role: 'mock-node' },
        }),
      )
      resolvePromise()
    })
    socket.once('error', rejectPromise)
    socket.once('unexpected-response', (_request, response) =>
      rejectPromise(new Error(`transport handshake failed: HTTP ${response.statusCode}`)),
    )
  })
  socket.on('message', (data) => {
    let message
    try {
      message = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
    } catch (error) {
      stats.errors.push(`parse: ${String(error)}`)
      return
    }
    if (message?.kind === 'transport.ack') {
      stats.acks += 1
      return
    }
    if (message?.type !== 'task.dispatch') return
    stats.dispatches.push({
      taskId: message.payload.taskId,
      kind: message.payload.kind,
      runtime: message.payload.runtime,
    })
    send({ kind: 'transport.ack', messageId: message.messageId, at: new Date().toISOString(), duplicate: false })
    const receipt = (evidence) =>
      send(
        envelope('task.receipt', {
          taskId: message.payload.taskId,
          attemptId: message.payload.attemptId,
          evidence,
        }),
      )
    receipt({ kind: 'started' })
    setTimeout(() => {
      receipt({ kind: 'result', outcome: 'succeeded', artifacts: [] })
      stats.receipts.push({ taskId: message.payload.taskId, kind: 'result' })
    }, 60)
  })
  return {
    stats,
    async dispose() {
      socket.terminate()
    },
    ready,
  }
}

async function itemFlow(control, node) {
  const { item, assert } = makeItem(
    'G1',
    'flow start → command step → human_approval (Todo) → succeeded',
  )
  try {
    const definition = await control.call('flow/definitions/publish', {
      name: 'm3-gate-flow',
      kind: 'automation',
      stepDefs: [
        {
          kind: 'command',
          agentDefId: control.agentId,
          deviceId: DEVICE,
          version: 'v1',
          command: 'echo',
          args: ['m3-gate-flow'],
        },
        { kind: 'human_approval', prompt: 'ship the M3 gate?' },
      ],
      trigger: { kind: 'manual', catchUp: 'skip' },
    })
    assert('flow definition published with two steps', definition.stepDefs.length === 2, definition.id)

    const run = await control.call('flow/start', { definitionId: definition.id })
    assert('flow start returned a running Run', run.status === 'running', run.status)

    await waitFor(
      async () => (await control.call('flow/runs/get', { runId: run.id }))?.status === 'waiting_approval',
      8_000,
      'flow waiting_approval',
    )
    const waiting = await control.call('flow/runs/get', { runId: run.id })
    assert('command step succeeded via a real Task receipt', waiting.stepAttempts[0]?.status === 'succeeded', JSON.stringify(waiting.stepAttempts[0]))
    assert('flow parked on the human approval step', waiting.stepAttempts[1]?.status === 'running', JSON.stringify(waiting.stepAttempts[1]))
    assert('node received exactly one dispatched step Task', node.stats.dispatches.length === 1, JSON.stringify(node.stats.dispatches))

    const todos = await control.call('todo/list', { status: 'proposed' })
    const approval = todos.find((todo) => todo.subjectId === run.id)
    assert('approval Todo was proposed', approval !== undefined, JSON.stringify(todos.map((todo) => todo.id)))
    assert('approval Todo carries the flow subject', approval?.subject === `flow:${run.id}:step:1`, approval?.subject)

    const decided = await control.call('todo/decide', {
      todoId: approval.id,
      action: 'accept',
    })
    assert('Todo accept is recorded', decided.status === 'accepted', decided.status)

    await waitFor(
      async () => (await control.call('flow/runs/get', { runId: run.id }))?.status === 'succeeded',
      8_000,
      'flow succeeded',
    )
    const finished = await control.call('flow/runs/get', { runId: run.id })
    assert('flow run reached succeeded', finished.status === 'succeeded', finished.status)
    assert(
      'both step attempts are succeeded',
      finished.stepAttempts.every((attempt) => attempt.status === 'succeeded'),
      JSON.stringify(finished.stepAttempts),
    )

    const audit = control.store.listAudit({ subject: `flowRun:${run.id}`, limit: 200 })
    const actions = audit.map((row) => row.action)
    for (const expected of [
      'flow.run.start',
      'flow.step.task_dispatched',
      'flow.step.approval_requested',
      'flow.step.succeeded',
      'flow.run.succeeded',
    ]) {
      assert(`flow audit records ${expected}`, actions.includes(expected), actions.join(','))
    }
  } finally {
    items.push(item)
  }
}

function itemTtyFromEvidence() {
  const { item, assert } = makeItem('G2', 'tty full chain through the real tmux assertion')
  const result = spawnSync('node', ['scripts/m3-web-tty-assert.mjs', '--no-build'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 180_000,
  })
  log((result.stdout ?? '') + (result.stderr ?? ''))
  assert('web-tty assertion exits 0', result.status === 0, `exit=${result.status}`)
  assert('web-tty evidence file exists', existsSync(WEB_TTY))
  if (existsSync(WEB_TTY)) {
    const evidence = JSON.parse(readFileSync(WEB_TTY, 'utf8'))
    assert('web-tty evidence status PASS', evidence.status === 'PASS', evidence.status)
    assert(
      'web-tty assertions all pass',
      evidence.summary?.fail === 0 && evidence.summary?.pass >= 20,
      JSON.stringify(evidence.summary),
    )
  }
  items.push(item)
}

function itemCrossMachine() {
  const { item, assert } = makeItem('G3', 'cross-machine evidence reference (m3-crossmachine)')
  assert('m3-crossmachine results.json exists', existsSync(CROSSMACHINE))
  if (existsSync(CROSSMACHINE)) {
    const evidence = JSON.parse(readFileSync(CROSSMACHINE, 'utf8'))
    assert('m3-crossmachine status PASS', evidence.status === 'PASS', evidence.status)
    assert(
      'm3-crossmachine holds 18 passing assertions',
      evidence.assertions?.length === 18 && evidence.assertions.every((entry) => entry.pass),
      `${evidence.assertions?.length ?? 0} assertions`,
    )
    assert(
      'cross-machine evidence was produced on a different host',
      evidence.remote?.device === 'dev_ivowsl',
      JSON.stringify(evidence.remote ?? {}),
    )
  }
  items.push(item)
}

async function main() {
  prepareEvidence(ARTIFACTS, ['logs', 'results.json', 'summary.txt'])
  mkdirSync(LOGS, { recursive: true })
  const startedAt = new Date()
  log(`M3 acceptance ${startedAt.toISOString()}`)
  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  log(`git head=${gitHead} dirty=${gitStatus.length > 0}`)

  if (!argv.has('--no-build') && (argv.has('--build') || libStale())) {
    log('build: stale or missing lib output → building contracts/control')
    buildPackages()
  }

  const runtime = await loadRuntime()
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m3-gate-'))
  const controlHome = join(workspace, 'control')
  mkdirSync(controlHome, { recursive: true })

  const control = await mountControl(runtime, { home: controlHome })
  const node = startMockNode(control.transport.url)
  try {
    await node.ready
    await waitFor(
      () => control.ctx.get('starhive.devices').list().some((device) => device.id === DEVICE && device.online),
      8_000,
      'm3 gate mock node online',
    )
    log('assembly: control (store/policy/transport/devices/tasks/agents/todo/flow/api) + mock node')
    await itemFlow(control, node)
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    const { item } = makeItem('harness', 'flow assembly')
    item.status = 'FAIL'
    item.detail = String(error?.stack ?? error)
    items.push(item)
  } finally {
    await node.dispose()
    await control.dispose()
  }

  itemTtyFromEvidence()
  itemCrossMachine()

  const failed = items.filter((item) => item.status === 'FAIL')
  const assertionCount = items.reduce((sum, item) => sum + item.assertions.length, 0)
  const results = {
    runAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    gitHead,
    gitStatus,
    nodeVersion: process.version,
    items,
    summary: {
      pass: items.filter((item) => item.status === 'PASS').map((item) => item.id),
      fail: failed.map((item) => item.id),
      assertions: assertionCount,
    },
  }
  writeFileSync(join(ARTIFACTS, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
  writeFileSync(join(LOGS, 'run.log'), `${logLines.join('\n')}\n`)
  for (const item of items) {
    const lines = [
      `# ${item.id} — ${item.title}`,
      `status: ${item.status}`,
      ...(item.detail === '' ? [] : [`detail: ${item.detail}`]),
      ...item.assertions.map(
        (entry) => `${entry.pass ? 'PASS' : 'FAIL'} ${entry.name}${entry.detail === '' ? '' : ` :: ${entry.detail}`}`,
      ),
    ]
    writeFileSync(join(LOGS, `${item.id}.log`), `${lines.join('\n')}\n`)
  }
  const summary = [
    `M3 acceptance ${results.runAt}`,
    `git ${gitHead} (${gitStatus.length > 0 ? 'dirty' : 'clean'})`,
    `PASS: ${results.summary.pass.join(', ') || '-'}`,
    `FAIL: ${results.summary.fail.join(', ') || '-'}`,
    `assertions: ${assertionCount}`,
    `evidence: ${ARTIFACTS}`,
  ].join('\n')
  writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summary}\n`)
  log('')
  log(summary)
  reportEvidence(REPO, ARTIFACTS)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
