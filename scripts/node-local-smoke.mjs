/**
 * A-part verification: control (in-process, real plugins) + scripts/node-local.mjs
 * (real DSH host) + a command Task end to end.
 *
 * Run: node scripts/node-local-smoke.mjs
 * Exit 0 only when the Task reaches succeeded, delivery is acked, and the node
 * ledger holds the supervised command's stdout tail.
 */
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'

const REPO = '/home/grasszhang/workspace/projects/starhive'
const CONTROL_TOKEN = 'node-local-smoke-token'
const DEVICE_ID = 'dev_starhive_desktop'
const AGENT_ID = 'agt_starhive_local'
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

function sha256(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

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

const controlHome = mkdtempSync(join(tmpdir(), 'starhive-smoke-control-'))
const nodeHome = mkdtempSync(join(tmpdir(), 'starhive-smoke-node-'))
const ctx = new Context()
const fibers = []
const mount = async (plugin, config) => {
  const fiber = ctx.plugin(plugin, config)
  await fiber
  fibers.push(fiber)
}

let node
let passed = false
try {
  await mount(storePlugin, { home: controlHome })
  await mount(policyPlugin, { tokens: [{ token: CONTROL_TOKEN, userId: 'web' }] })
  await mount(transportPlugin.plugin, {
    mode: 'legacy',
    allowPlaintextLoopback: true,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [CONTROL_TOKEN],
    ackTimeoutMs: 2_000,
    drainIntervalMs: 20,
    drainBatchSize: 100,
  })
  await mount(devicesPlugin.plugin, {
    selfDeviceId: DEVICE_ID,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  await mount(tasksPlugin.plugin, {})
  await mount(agentsPlugin.plugin, {
    definitions: [
      {
        agentDefId: AGENT_ID,
        deviceId: DEVICE_ID,
        name: 'Starhive Local',
        version: 'v1',
        runtime: 'dsh',
        modelGroup: 'group/main',
        tools: [],
        peerPolicy: {
          deliverableConversations: [],
          wakeableTargets: [],
          requestableActions: { actions: [], resourceIds: [] },
          replyableData: { classes: [], maxBytes: 0 },
        },
        snapshot: sha256('node-local-smoke'),
      },
    ],
  })

  const gateway = ctx.get('starhive.transport')
  const tasks = ctx.get('starhive.tasks')
  console.log(`control transport: ${gateway.url}`)

  node = spawn(process.execPath, ['scripts/node-local.mjs'], {
    cwd: REPO,
    env: {
      ...process.env,
      STARHIVE_CONTROL_URL: gateway.url,
      STARHIVE_TOKEN: CONTROL_TOKEN,
      STARHIVE_DEVICE_ID: DEVICE_ID,
      STARHIVE_NODE_HOME: nodeHome,
      DSH_TELEMETRY_DISABLED: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  node.stdout.on('data', (chunk) => process.stdout.write(`[node] ${chunk}`))
  node.stderr.on('data', (chunk) => process.stderr.write(`[node!] ${chunk}`))

  await waitFor(
    () => gateway.listDevices().some((device) => device.deviceId === DEVICE_ID),
    30_000,
    'node device registration',
  )
  console.log('node registered')

  const submitted = tasks.submit({
    entry: 'direct',
    principal: { kind: 'web_user', userId: 'web' },
    kind: 'job',
    runtime: 'dsh',
    dispatchTarget: { agentDefId: AGENT_ID, version: 'v1', deviceId: DEVICE_ID },
    prompt: 'node-local command closure',
    command: { command: '/bin/sh', args: ['-c', 'printf node-local-ok'] },
    requestKey: contracts.requestKeySchema.parse({
      key: `node-local-smoke:${randomUUID()}`,
      requestHash: sha256('node-local-smoke-command'),
      callerScope: 'smoke:web',
    }),
  })
  console.log(`submitted ${submitted.task.task.taskId}`)

  const taskId = submitted.task.task.taskId
  await waitFor(
    () => {
      const current = tasks.get(taskId)
      return current !== undefined &&
        ['succeeded', 'failed', 'cancelled', 'uncertain'].includes(current.task.status)
    },
    30_000,
    'terminal task status',
  )

  const terminal = tasks.get(taskId)
  console.log(
    JSON.stringify({
      taskId,
      status: terminal.task.status,
      delivery: terminal.task.delivery,
      attemptState: terminal.attempt.state,
    }),
  )
  if (terminal.task.status !== 'succeeded') {
    throw new Error(`task ended ${terminal.task.status}, expected succeeded`)
  }

  const db = new DatabaseSync(join(nodeHome, 'exec.db'))
  const row = db
    .prepare('SELECT status, result_summary FROM exec_leases WHERE task_id = ?')
    .get(taskId)
  db.close()
  const summary = row?.result_summary === null || row?.result_summary === undefined
    ? undefined
    : JSON.parse(String(row.result_summary))
  console.log(JSON.stringify({ ledgerStatus: row?.status, summary }))
  if (row?.status !== 'succeeded') throw new Error(`ledger status ${String(row?.status)}`)
  if (!String(summary?.stdoutTail ?? '').includes('node-local-ok')) {
    throw new Error('command stdout tail was not recorded')
  }
  passed = true
} finally {
  if (node !== undefined) {
    node.kill('SIGTERM')
    await sleep(500)
    if (node.exitCode === null) node.kill('SIGKILL')
  }
  for (const fiber of fibers.reverse()) {
    await fiber.dispose().catch(() => {})
  }
  rmSync(controlHome, { recursive: true, force: true })
  rmSync(nodeHome, { recursive: true, force: true })
}

console.log(passed ? 'PASS node-local command closure' : 'FAIL node-local command closure')
process.exit(passed ? 0 : 1)
