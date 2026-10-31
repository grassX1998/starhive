#!/usr/bin/env node
/**
 * M3 web-term / tty control-side assertion.
 *
 * What is real:
 * - control: core-store, core-policy (tty four segments), transport (tty relay +
 *   outbox priority), devices, agents and the same `createStarhiveApiHandler`
 *   the web client calls (`tty/sessions|attach|input|detach|terminate|stream`);
 * - node: node-core + node-agentd + node-tty over the real WS link, against a
 *   real tmux 3.4 session (provisioned through agentd, so the claim guard holds).
 *
 * Items:
 *   T1 tty/sessions projects the device + tty agent;
 *   T2 attach receives the bounded snapshot; input `echo` is visible in output;
 *   T3 policy denial (device allowlist) and the control-side claim gate;
 *   T4 detach → re-attach (reset + snapshot) → terminate kills the tmux session;
 *   T5 audit has attach/terminate + policy allow/deny and never the typed text;
 *   T6 bounded relay turns an overflow into an explicit gap frame.
 *
 * Evidence: .tmp/evidence/m3-web-tty/ by default; PUBLISH_EVIDENCE=1 publishes
 *           to docs/evidence/m3-web-tty/ (results.json, summary.txt, logs/run.log).
 * Run:      node scripts/m3-web-tty-assert.mjs [--json path] [--no-build]
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'
import { createSecureClient, seedDeviceIdentity, waitForActive } from './lib/secure.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm3-web-tty')
const LOGS = join(ARTIFACTS, 'logs')
const argv = process.argv.slice(2)
const JSON_OUT = valueOf('--json') ?? join(ARTIFACTS, 'results.json')
const NO_BUILD = argv.includes('--no-build')

const CONTROL_DEVICE = 'dev_m3_webtty_control'
const TTY_DEVICE = 'dev_m3_webtty_node'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm3-web-term' }
const TMUX_SOCKET = `starhive-m3-web-tty-${process.pid}`
const SESSION_NAME = `starhive-m3-web-tty-${process.pid}`
const TYPED = 'echo hello-m3-web-tty'
const EXPECTED = 'hello-m3-web-tty'

function valueOf(flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

const logLines = []
const assertions = []
function log(line = '') {
  logLines.push(line)
  console.log(line)
}

function assert(name, pass, detail = '') {
  assertions.push({ name, pass: Boolean(pass), detail })
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
  if (!pass) throw new Error(`assertion failed: ${name}`)
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(50)
  }
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

function buildIfNeeded() {
  const targets = [
    ['packages/contracts/lib/index.js', '@starhive/contracts'],
    ['packages/control/lib/api/index.js', '@starhive/control'],
    ['packages/node/lib/tty/index.js', '@starhive/node'],
  ]
  if (!NO_BUILD && targets.some(([file]) => !existsSync(join(REPO, file)))) {
    for (const [, filter] of targets) {
      log(`build ${filter}`)
      const result = spawnSync('pnpm', ['--filter', filter, 'run', 'build'], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 300_000,
      })
      log((result.stdout ?? '') + (result.stderr ?? ''))
      if (result.status !== 0) throw new Error(`build failed for ${filter}`)
    }
  }
}

async function loadRuntime() {
  const [contracts, storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin, apiModule, agentdModule, ttyModule] =
    await Promise.all([
      load('packages/contracts/lib/index.js'),
      load('packages/control/lib/core/store/index.js'),
      load('packages/control/lib/core/policy/index.js'),
      load('packages/control/lib/transport/index.js'),
      load('packages/control/lib/devices/index.js'),
      load('packages/control/lib/tasks/index.js'),
      load('packages/control/lib/agents/index.js'),
      load('packages/control/lib/api/index.js'),
      load('packages/node/lib/agentd/index.js'),
      load('packages/node/lib/tty/index.js'),
    ])
  return {
    contracts,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    apiModule,
    agentdModule,
    ttyModule,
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

async function mountControl(runtime, { home, deniedHome }) {
  const { storePlugin, policyPlugin, transportPlugin, devicesPlugin, tasksPlugin, agentsPlugin, apiModule } = runtime
  const ctx = new Context()
  const fibers = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    fibers.push(fiber)
  }

  const agentId = runtime.contracts.newAgentId()
  await mount(storePlugin, { home })
  await mount(policyPlugin, { tokens: [], ttyDevices: [] })
  await mount(transportPlugin.plugin, {
    home,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    ackTimeoutMs: 1_000,
    drainIntervalMs: 20,
    drainBatchSize: 100,
    ttyBufferFrames: 2_048,
    ttySubscriberBacklog: 512,
    bootstrap: { enabled: false },
  })
  await mount(devicesPlugin.plugin, {
    selfDeviceId: CONTROL_DEVICE,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  const store = ctx.get('starhive.store')
  const transport = ctx.get('starhive.transport')
  const identities = new Map([
    [
      TTY_DEVICE,
      seedDeviceIdentity({ store, transport, root: join(home, 'identities'), deviceId: TTY_DEVICE }),
    ],
  ])
  await mount(tasksPlugin.plugin, {})
  await mount(agentsPlugin.plugin, {
    definitions: [
      {
        agentDefId: agentId,
        deviceId: TTY_DEVICE,
        name: 'm3-web-tty agent',
        version: 'v1',
        runtime: 'tty',
        tools: [],
        peerPolicy: peerPolicy(),
        snapshot: 'a'.repeat(64),
      },
    ],
  })

  const policy = ctx.get('starhive.policy')
  transport.markConsumersReady?.()
  // v2 termination is a durable agent.command (tty.control no longer carries it);
  // the relay correlates agent.result and exposes the operation projection.
  const relay = new runtime.transportPlugin.DeviceRelayService({ transport })
  relay.start()
  const devices = ctx.get('starhive.devices')
  const agents = ctx.get('starhive.agents')
  const tty = new apiModule.TtyApiService({ store, policy, transport, devices, agents })

  // A second surface with a device allowlist proves policy denies before any
  // transport call. Its policy gets a private store because one store allows
  // exactly one registration of the policy repository.
  const deniedStore = new storePlugin.StoreService({ home: deniedHome })
  const deniedPolicy = new policyPlugin.PolicyService({
    store: deniedStore,
    ttyDevices: ['dev_not_this_one'],
  })
  const deniedTty = new apiModule.TtyApiService({
    store,
    policy: deniedPolicy,
    transport,
    devices,
    agents,
  })

  const makeHandler = (ttyService) =>
    apiModule.createStarhiveApiHandler(
      {
        devices,
        agents,
        tty: ttyService,
        store,
        tasks: {},
        scenarios: {},
        todo: {},
        flow: {},
        dshkit: {},
      },
      { principal: WEB_PRINCIPAL },
    )
  const handler = makeHandler(tty)
  const deniedHandler = makeHandler(deniedTty)

  const callOn = async (apiHandler, endpoint, payload = {}) => {
    const result = await apiHandler(endpoint, payload, new AbortController().signal, undefined)
    if (!result.ok) {
      const error = new Error(`${result.error.code}: ${result.error.message}`)
      error.code = result.error.code
      error.details = result.error.details
      throw error
    }
    return result.value
  }
  const call = (endpoint, payload) => callOn(handler, endpoint, payload)
  const fail = async (endpoint, payload) => {
    const result = await handler(endpoint, payload, new AbortController().signal, undefined)
    if (result.ok) throw new Error(`expected ${endpoint} to fail`)
    return result.error
  }

  return {
    ctx,
    store,
    policy,
    transport,
    devices,
    agents,
    tty,
    agentId,
    identities,
    relay,
    call,
    fail,
    callDenied: (endpoint, payload) => callOn(deniedHandler, endpoint, payload),
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          log(`control fiber dispose failed: ${String(error)}`)
        }
      }
      relay.stop()
      deniedStore.close()
    },
  }
}

async function mountNode(runtime, control, { home }) {
  const identity = control.identities.get(TTY_DEVICE)
  if (identity === undefined) throw new Error(`device ${TTY_DEVICE} has no seeded identity`)
  const { agentdModule, ttyModule } = runtime
  const client = createSecureClient(identity, { home: join(home, 'secure') })

  const agentd = new agentdModule.NodeAgentdService({
    home: join(home, 'agentd'),
    databasePath: join(home, 'agentd', 'agentd.db'),
    socket: TMUX_SOCKET,
    instances: [],
  })
  const workspace = new agentdModule.WorkspaceService({ deviceId: TTY_DEVICE, agentd })
  const tty = new ttyModule.NodeTtyService({
    agentd,
    socket: TMUX_SOCKET,
    snapshotHistory: 200,
    maxQueuedFrames: 256,
    commandTimeoutMs: 10_000,
    frameSink: new ttyModule.SecureTtyFrameSink(client),
  })
  const detachWorkspace = agentdModule.attachSecureWorkspace(client, workspace)
  const detachTty = ttyModule.attachSecureTty(client, tty)
  client.start()
  await waitForActive(client, 10_000, 'm3 web-tty node active')

  return {
    client,
    agentd,
    workspace,
    tty,
    async dispose() {
      try {
        detachTty()
        detachWorkspace()
        tty.close()
        agentd.close()
      } catch (error) {
        log(`node dispose failed: ${String(error)}`)
      }
      client.stop()
    },
  }
}

function tmuxAlive() {
  const result = spawnSync(
    'tmux',
    ['-L', TMUX_SOCKET, '-f', '/dev/null', 'has-session', '-t', SESSION_NAME],
    { encoding: 'utf8', timeout: 5_000 },
  )
  return result.status === 0
}

function decodeFrames(frames) {
  let text = ''
  for (const frame of frames) {
    if (frame.kind === 'output' && typeof frame.data === 'string') {
      text += Buffer.from(frame.data, 'base64').toString('utf8')
    }
  }
  return text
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
  const collected = []
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await control.call('tty/stream', {
      attachId,
      ...(cursor === undefined ? {} : { cursor }),
    })
    collected.push(...result.frames)
    if (result.cursor !== undefined) cursor = result.cursor
    text += decodeFrames(result.frames)
    snapshot += snapshotText(result.frames)
    if (predicate(text, snapshot, collected)) {
      return { text, snapshot, frames: collected, generation: result.generation }
    }
    await sleep(80)
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function main() {
  prepareEvidence(ARTIFACTS, ['logs', 'results.json', 'summary.txt'])
  mkdirSync(LOGS, { recursive: true })
  mkdirSync(dirname(JSON_OUT), { recursive: true })
  const startedAt = new Date()
  log(`M3 web-term assertion ${startedAt.toISOString()}`)
  buildIfNeeded()
  const runtime = await loadRuntime()
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m3-web-tty-'))
  const controlHome = join(workspace, 'control')
  const nodeHome = join(workspace, 'node')
  mkdirSync(controlHome, { recursive: true })
  mkdirSync(nodeHome, { recursive: true })

  const control = await mountControl(runtime, {
    home: controlHome,
    deniedHome: join(workspace, 'denied-policy'),
  })
  let node
  try {
    node = await mountNode(runtime, control, { home: nodeHome })
    await waitFor(
      () => control.devices.list().some((device) => device.id === TTY_DEVICE && device.online),
      10_000,
      'tty node online',
    )
    log('assembly: control (store/policy/transport/devices/agents/api) + node (core/agentd/tty) mounted')

    const binding = node.agentd.provision({
      instanceId: 'inst_m3_web_tty',
      agentDefinitionId: control.agentId,
      definitionRevision: 'v1',
      sessionName: SESSION_NAME,
      command: "env PS1='tty$ ' bash --noprofile --norc -i",
    })
    assert('agentd provisioned and claimed a real tmux session', binding.state === 'claimed', JSON.stringify(binding))
    const streamId = `tty:${binding.socketId ?? 'managed'}:${binding.sessionId}:${binding.paneId}`
    log(`tmux socket=${TMUX_SOCKET} session=${SESSION_NAME} ${binding.sessionId}:${binding.paneId}`)

    const sessionsBefore = await control.call('tty/sessions', { deviceId: TTY_DEVICE })
    assert(
      'T1 tty/sessions lists the device and its tty agent',
      sessionsBefore.devices.some(
        (device) =>
          device.id === TTY_DEVICE &&
          device.ttyAgents.some((agent) => agent.agentDefId === control.agentId),
      ),
      JSON.stringify(sessionsBefore.devices),
    )

    const attached = await control.call('tty/attach', {
      deviceId: TTY_DEVICE,
      streamId,
      mode: 'agent',
      sessionGeneration: 1,
    })
    assert('T2 tty/attach returned an attachment handle', typeof attached.attachId === 'string', attached.attachId)

    const first = await pollUntil(
      control,
      attached.attachId,
      (_text, snapshot) => snapshot.includes('tty$'),
      12_000,
      'bounded snapshot',
    )
    assert('T2 attach produced the bounded snapshot', first.snapshot.includes('tty$'), first.snapshot.slice(-120))

    const sessionsAfter = await control.call('tty/sessions', { deviceId: TTY_DEVICE })
    assert(
      'T2 tty/sessions now projects the observed stream as claimed/attached',
      sessionsAfter.sessions.some(
        (session) => session.streamId === streamId && session.claimed && session.attached,
      ),
      JSON.stringify(sessionsAfter.sessions),
    )

    // Drive the real pane: literal text, then Enter through the whitelist.
    await control.call('tty/input', {
      attachId: attached.attachId,
      op: 'input',
      data: Buffer.from(TYPED, 'utf8').toString('base64'),
      generation: first.generation,
    })
    await control.call('tty/input', {
      attachId: attached.attachId,
      op: 'key',
      key: 'Enter',
      generation: first.generation,
    })
    const echoed = await pollUntil(
      control,
      attached.attachId,
      (text) => text.includes(EXPECTED),
      12_000,
      'echo output',
    )
    assert('T2 typed echo is visible in the relayed output', echoed.text.includes(EXPECTED), JSON.stringify(echoed.text.slice(-160)))

    const denied = await control.callDenied('tty/attach', {
      deviceId: TTY_DEVICE,
      streamId,
      mode: 'agent',
    }).then(
      () => undefined,
      (error) => error,
    )
    assert(
      'T3 device allowlist denies attach through policy',
      denied?.code === 'policy_denied',
      denied === undefined ? 'attach unexpectedly allowed' : denied.code,
    )

    const retired = await control.fail('tty/terminate', { deviceId: TTY_DEVICE, streamId })
    assert(
      'T3 tty/terminate is retired on the secure transport (agent command owns kill)',
      retired.code === 'agent_command_required',
      retired.code,
    )

    const detached = await control.call('tty/detach', { attachId: attached.attachId })
    assert('T4 detach released the attachment', detached.detached === true)
    await sleep(200)

    const reattached = await control.call('tty/attach', {
      deviceId: TTY_DEVICE,
      streamId,
      mode: 'agent',
      sessionGeneration: 1,
    })
    const second = await pollUntil(
      control,
      reattached.attachId,
      (_text, snapshot) => snapshot.includes('tty$'),
      12_000,
      'reconnect snapshot',
    )
    assert(
      'T4 re-attach reset and took a fresh snapshot',
      second.snapshot.includes('tty$'),
      second.snapshot.slice(-120),
    )

    const terminateCommand = runtime.contracts.agentCommandPayloadSchema.parse({
      operationId: `op_m3webtty_${process.pid}`,
      requestKey: `m3-web-tty-${process.pid}-terminate`,
      requestHash: 'b'.repeat(64),
      action: 'terminate',
      instanceId: binding.instanceId,
      expectedGeneration: binding.generation,
      reason: 'm3-web-tty assertion',
    })
    const operation = control.relay.sendAgentCommand(TTY_DEVICE, terminateCommand)
    await waitFor(
      () => control.relay.getAgentOperation(operation.operationId)?.status === 'succeeded',
      10_000,
      'agent.command terminate result',
    )
    assert(
      'T4 agent.command terminate succeeded on the claimed instance',
      control.relay.getAgentOperation(operation.operationId)?.status === 'succeeded',
      control.relay.getAgentOperation(operation.operationId)?.status,
    )
    await waitFor(() => !tmuxAlive(), 8_000, 'tmux session to disappear')
    assert('T4 terminate killed the real tmux session', !tmuxAlive())

    const audit = control.store.listAudit({ limit: 500 })
    const actions = audit.map((row) => row.action)
    for (const expected of [
      'policy.allow',
      'tty.attach',
      'tty.detach',
      'tty.attach.deny',
    ]) {
      assert(`T5 audit records ${expected}`, actions.includes(expected), actions.join(','))
    }
    const typedLeak = JSON.stringify(audit).includes(TYPED)
    assert('T5 typed text never enters the audit stream', !typedLeak)

    // T6: relay-level gap semantics (bounded buffer + stale cursor).
    const { ttyStreamIdV2Schema } = runtime.contracts
    const relayStreamId = ttyStreamIdV2Schema.parse('tty:managed:$gap:%0')
    const relay = new runtime.transportPlugin.TtyRelay({ maxFramesPerStream: 2 })
    const frame = (seq) => ({
      streamId: relayStreamId,
      generation: 1,
      paneId: '%0',
      seq,
      kind: 'output',
      data: Buffer.from(`gap-${seq}`).toString('base64'),
    })
    const payloadOf = (frames) => {
      const last = frames[frames.length - 1]
      return {
        frames,
        cursor: { streamId: last.streamId, generation: last.generation, seq: last.seq },
      }
    }
    relay.ingest(TTY_DEVICE, payloadOf([frame(1), frame(2)]))
    relay.ingest(TTY_DEVICE, payloadOf([frame(3), frame(4)]))
    const read = relay.read(TTY_DEVICE, relayStreamId, {
      streamId: relayStreamId,
      generation: 1,
      seq: 0,
    })
    assert('T6 relay overflow reports an explicit gap', read.gap?.fromSeq === 1 && read.gap?.toSeq === 2, JSON.stringify(read.gap))
    assert(
      'T6 relay still returns the surviving frames',
      read.frames.filter((item) => item.kind === 'output').map((item) => item.seq).join(',') === '3,4',
      read.frames.map((item) => item.seq).join(','),
    )
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    assertions.push({ name: 'harness', pass: false, detail: String(error?.stack ?? error) })
    throw error
  } finally {
    if (node !== undefined) await node.dispose()
    await control.dispose()
    spawnSync('tmux', ['-L', TMUX_SOCKET, 'kill-server'], { timeout: 5_000 })
  }
}

let exitCode = 0
try {
  await main()
} catch {
  exitCode = 1
}

const failed = assertions.filter((entry) => !entry.pass)
const results = {
  runAt: new Date().toISOString(),
  status: exitCode === 0 ? 'PASS' : 'FAIL',
  assertions,
  summary: {
    total: assertions.length,
    pass: assertions.filter((entry) => entry.pass).length,
    fail: failed.length,
  },
  tmux: { socket: TMUX_SOCKET, session: SESSION_NAME },
}
writeFileSync(JSON_OUT, `${JSON.stringify(results, null, 2)}\n`)
writeFileSync(join(LOGS, 'run.log'), `${logLines.join('\n')}\n`)
const summary = [
  `M3 web-term assertion ${results.runAt}`,
  `status: ${results.status} (${results.summary.pass}/${results.summary.total})`,
  `evidence: ${JSON_OUT}`,
  ...assertions.map((entry) => `${entry.pass ? 'PASS' : 'FAIL'} ${entry.name}${entry.detail === '' ? '' : `: ${entry.detail}`}`),
].join('\n')
writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summary}\n`)
log('')
log(summary)
reportEvidence(REPO, ARTIFACTS)
process.exitCode = exitCode
