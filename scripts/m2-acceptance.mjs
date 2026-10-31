#!/usr/bin/env node
/**
 * M2 end-to-end acceptance: Todo state machine, INV-2 (Todo ≠ Task),
 * Todo↔Task back-links, subject grouping and the scenarios surface.
 *
 * Assembly mirrors scripts/m1-acceptance.mjs:
 *   - control: a real Cordis Context mounting core-store, core-policy,
 *     transport, devices, tasks, agents, scenarios and todo (no DSH web server);
 *   - node: a real NodeSecureClient + NodeExecService with an in-script
 *     MockDshDriver, so Todo dispatch produces a real Task that reaches
 *     `running` through real `started` receipts and stops on real control
 *     cancel envelopes.
 *   - every assertion goes through `createStarhiveApiHandler` endpoints, i.e. the
 *     same adapter the web client calls (`todo/*`, `tasks/*`, `scenarios/*`,
 *     `projects/*`, `resources/*`, `audit/list`).
 *
 * Evidence: .tmp/evidence/m2-acceptance/ by default; PUBLISH_EVIDENCE=1
 *           publishes to docs/evidence/m2-acceptance/ (results.json, summary.txt, logs/).
 * Run:      node scripts/m2-acceptance.mjs [--build]
 *
 * Exit code: 0 when every assertion passes; 1 otherwise.
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'
import { createSecureClient, seedDeviceIdentity, waitForActive } from './lib/secure.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm2-acceptance')
const LOGS = join(ARTIFACTS, 'logs')
const TOKEN = 'm1-acceptance-token'
const PRIMARY_DEVICE = 'dev_m2primary'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm2-user' }
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/control', '@starhive/node']

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

const runtimeErrors = []
function captureRuntimeError(kind, error) {
  const entry = { kind, message: String(error?.stack ?? error), at: new Date().toISOString() }
  runtimeErrors.push(entry)
  console.error(`[m2-acceptance] ${kind}:`, entry.message)
}
process.on('uncaughtException', (error) => captureRuntimeError('uncaughtException', error))
process.on('unhandledRejection', (error) => captureRuntimeError('unhandledRejection', error))

async function waitFor(predicate, timeoutMs = 8_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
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
    ['packages/control/src', 'packages/control/lib/api/index.js'],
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
  const [
    contracts,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    scenariosPlugin,
    todoPlugin,
    apiPlugin,
    nodeExec,
  ] = await Promise.all([
    load('packages/contracts/lib/index.js'),
    load('packages/control/lib/core/store/index.js'),
    load('packages/control/lib/core/policy/index.js'),
    load('packages/control/lib/transport/index.js'),
    load('packages/control/lib/devices/index.js'),
    load('packages/control/lib/tasks/index.js'),
    load('packages/control/lib/agents/index.js'),
    load('packages/control/lib/scenarios/index.js'),
    load('packages/control/lib/todo/index.js'),
    load('packages/control/lib/api/index.js'),
    load('packages/node/lib/exec/index.js'),
  ])
  return {
    contracts,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    scenariosPlugin,
    todoPlugin,
    apiPlugin,
    nodeExec,
  }
}

// ---------------------------------------------------------------------------
// mock DSH driver (the node-exec test seam)
// ---------------------------------------------------------------------------

class MockDshDriver {
  constructor() {
    this.mode = 'complete'
    this.sessions = new Map()
    this.counters = { create: 0, prompt: 0, cancel: 0 }
  }

  async createSession(options = {}) {
    this.counters.create += 1
    const sessionId = options.sessionId ?? `mock-session-${this.sessions.size + 1}`
    this.sessions.set(sessionId, { id: sessionId, pending: undefined })
    return { sessionId, agent: { sessionId } }
  }

  async resumeSession(options) {
    const session = this.sessions.get(options.sessionId)
    if (session === undefined) throw new Error(`session ${options.sessionId} does not exist`)
    return { sessionId: session.id, agent: { sessionId: session.id } }
  }

  async disposeSession(handle) {
    const session = this.sessions.get(handle.sessionId)
    if (session?.pending !== undefined) {
      const pending = session.pending
      session.pending = undefined
      pending.reject(new Error(`session ${session.id} disposed while prompting`))
    }
  }

  async prompt(handle, options) {
    this.counters.prompt += 1
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) throw new Error(`session ${handle.sessionId} does not exist`)
    if (this.mode === 'pending') {
      return new Promise((resolvePromise, rejectPromise) => {
        session.pending = { resolve: resolvePromise, reject: rejectPromise, text: options.text }
      })
    }
    return {
      requestId: 'complete',
      turn: 1,
      reason: { kind: 'completed' },
      assistantText: 'mock ok',
    }
  }

  async cancel(handle) {
    this.counters.cancel += 1
    const session = this.sessions.get(handle.sessionId)
    if (session === undefined) throw new Error(`session ${handle.sessionId} does not exist`)
    const pending = session.pending
    if (pending === undefined) {
      return { requested: true, observed: 'idle', turn: null, reason: null, elapsedMs: 0 }
    }
    const reason = { kind: 'aborted', reason: { kind: 'user' } }
    session.pending = undefined
    pending.resolve({ requestId: 'canceled', turn: 1, reason, assistantText: null })
    return { requested: true, observed: 'aborted', turn: 1, reason, elapsedMs: 0 }
  }

  async readTranscript() {
    return { events: [], nextSeq: 0, hasMore: false }
  }

  /** Resolve one pending turn with completion evidence. */
  release(sessionId, reasonKind = 'completed') {
    const session = this.sessions.get(sessionId)
    const pending = session?.pending
    if (session === undefined || pending === undefined) return false
    const reason = { kind: reasonKind }
    session.pending = undefined
    pending.resolve({
      requestId: 'released',
      turn: 1,
      reason,
      assistantText: reasonKind === 'completed' ? 'released' : null,
    })
    return true
  }

  sessionIds() {
    return [...this.sessions.keys()]
  }
}

// ---------------------------------------------------------------------------
// assembly
// ---------------------------------------------------------------------------

function peerPolicy() {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: [], maxBytes: 1024 },
  }
}

async function mountControl(runtime, { home, port = 0 }) {
  const {
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    scenariosPlugin,
    todoPlugin,
    apiPlugin,
  } = runtime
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
    selfDeviceId: 'dev_m2control',
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  const store = ctx.get('starhive.store')
  const gateway = ctx.get('starhive.transport')
  const identities = new Map([
    [
      PRIMARY_DEVICE,
      seedDeviceIdentity({
        store,
        transport: gateway,
        root: join(home, 'identities'),
        deviceId: PRIMARY_DEVICE,
      }),
    ],
  ])
  await mount(tasksPlugin.plugin, {})
  await mount(agentsPlugin.plugin, { definitions: [runtime.primarySeed] })
  await mount(scenariosPlugin.plugin, {})
  await mount(todoPlugin.plugin, {})
  // The api handler is built directly (not mounted as a plugin), so the
  // assembly must mark durable consumers ready itself.
  gateway.markConsumersReady?.()

  const handler = apiPlugin.createStarhiveApiHandler(
    {
      devices: ctx.get('starhive.devices'),
      agents: ctx.get('starhive.agents'),
      tasks: ctx.get('starhive.tasks'),
      scenarios: ctx.get('starhive.scenarios'),
      todo: ctx.get('starhive.todo'),
      store,
      dshkit: {
        readTranscript: async () => ({
          sessionId: 'unused',
          fromSeq: 0,
          nextSeq: 0,
          hasMore: false,
          events: [],
        }),
      },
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
  const fail = async (endpoint, payload = {}) => {
    const result = await handler(endpoint, payload, new AbortController().signal, undefined)
    if (result.ok) throw new Error(`expected ${endpoint} to fail but it succeeded`)
    return result.error
  }

  return {
    ctx,
    fibers,
    store,
    gateway,
    devices: ctx.get('starhive.devices'),
    tasks: ctx.get('starhive.tasks'),
    agents: ctx.get('starhive.agents'),
    scenarios: ctx.get('starhive.scenarios'),
    todo: ctx.get('starhive.todo'),
    identities,
    call,
    fail,
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          console.error('[m2-acceptance] control fiber dispose failed', error)
        }
      }
    },
  }
}

async function mountNode(runtime, { control, home, deviceId, driver }) {
  const identity = control.identities.get(deviceId)
  if (identity === undefined) throw new Error(`device ${deviceId} has no seeded identity`)
  const { nodeExec } = runtime
  const client = createSecureClient(identity, { home: join(home, 'secure') })
  client.start()
  await waitForActive(client, 10_000, `${deviceId} active`)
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
    deviceId,
    async dispose() {
      try {
        await exec.close()
        await sleep(100)
      } catch (error) {
        console.error('[m2-acceptance] exec close failed', error)
      }
      client.stop()
    },
  }
}

// ---------------------------------------------------------------------------
// item framework
// ---------------------------------------------------------------------------

const items = []
const logs = []

function log(line = '') {
  logs.push(line)
  console.log(line)
}

function makeItem(id, title) {
  const item = { id, title, status: 'PASS', detail: '', assertions: [], limitations: [] }
  const assert = (name, pass, detail = '') => {
    item.assertions.push({ name, pass, detail })
    log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail === '' ? '' : `: ${detail}`}`)
    if (!pass) item.status = 'FAIL'
    return pass
  }
  const partial = (reason) => {
    if (item.status === 'PASS') item.status = 'PARTIAL'
    item.limitations.push(reason)
    log(`PARTIAL ${id}: ${reason}`)
  }
  return { item, assert, partial }
}

function proposeTodo(control, fields) {
  return control.call('todo/propose', {
    title: fields.title ?? `m2 ${fields.dedupKey}`,
    body: fields.body ?? `m2 acceptance body ${fields.dedupKey}`,
    dedupKey: fields.dedupKey,
    ...fields,
  })
}

async function taskStatus(control, taskId) {
  const view = await control.call('tasks/get', { taskId })
  return view?.task.status
}

async function waitTaskStatus(control, taskId, status, label) {
  await waitFor(
    async () => (await taskStatus(control, taskId)) === status,
    8_000,
    label ?? `task ${taskId} -> ${status}`,
  )
}

// ---------------------------------------------------------------------------
// items
// ---------------------------------------------------------------------------

async function itemTodoNotTask(runtime, control, node) {
  const { item, assert } = makeItem(
    'todo.inv2',
    'Todo ≠ Task: dismiss leaves the running Task alone; task.cancel never reverts the Todo',
  )
  const driver = node.driver
  try {
    const proposed = await proposeTodo(control, {
      subject: 'project:prj_m2',
      subjectKind: 'project',
      dedupKey: 'm2-inv2-a',
      title: 'INV-2 dismiss while running',
    })
    const accepted = await control.call('todo/decide', {
      todoId: proposed.todo.id,
      action: 'accept',
      promptSupplement: '附带执行说明',
    })
    assert('accept → accepted', accepted.status === 'accepted', accepted.status)

    driver.mode = 'pending'
    const dispatched = await control.call('todo/dispatch', {
      todoId: proposed.todo.id,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'inv2 running task',
    })
    const taskId = dispatched.task.task.taskId
    assert(
      'dispatch links the Task id back onto the Todo',
      dispatched.todo.dispatchedTaskIds.includes(taskId),
      JSON.stringify(dispatched.todo.dispatchedTaskIds),
    )
    await waitTaskStatus(control, taskId, 'running', 'inv2 task running')
    const runningView = await control.call('tasks/get', { taskId })
    assert('task reached running through a started receipt', runningView.task.status === 'running', runningView.task.status)
    assert('task delivery advanced beyond pending', runningView.task.delivery !== 'pending', runningView.task.delivery)

    const dismissed = await control.call('todo/decide', {
      todoId: proposed.todo.id,
      action: 'dismiss',
    })
    assert('accepted → dismissed is legal', dismissed.status === 'dismissed', dismissed.status)
    await sleep(120)
    assert(
      'dismiss left the Task running (INV-2)',
      (await taskStatus(control, taskId)) === 'running',
      await taskStatus(control, taskId),
    )

    const sessionId = driver.sessionIds().at(-1)
    assert('running turn has a node session to release', sessionId !== undefined)
    driver.release(sessionId, 'completed')
    await waitTaskStatus(control, taskId, 'succeeded', 'inv2 task succeeded after release')
    const afterDismiss = await control.call('todo/get', { todoId: proposed.todo.id })
    assert('Task advanced only on its own evidence', (await taskStatus(control, taskId)) === 'succeeded')
    assert('Todo stayed dismissed after Task success', afterDismiss.status === 'dismissed', afterDismiss.status)
    assert(
      'dispatchedTaskIds survived the Todo decision',
      afterDismiss.dispatchedTaskIds.includes(taskId),
      JSON.stringify(afterDismiss.dispatchedTaskIds),
    )

    const todoAudit = await control.call('audit/list', { subject: `todo:${proposed.todo.id}` })
    assert(
      'todo audit remains queryable (propose/decide/dispatch)',
      ['todo.propose', 'todo.decide', 'todo.dispatch'].every((action) =>
        todoAudit.some((row) => row.action === action),
      ),
      todoAudit.map((row) => row.action).join(','),
    )
    const taskAudit = await control.call('audit/list', { subject: `task:${taskId}` })
    assert('task audit visible through audit/list', taskAudit.length > 0, `${taskAudit.length} rows`)

    // task.cancel must not revert the Todo either.
    const proposed2 = await proposeTodo(control, {
      subject: 'project:prj_m2',
      subjectKind: 'project',
      dedupKey: 'm2-inv2-b',
      title: 'INV-2 cancel does not touch Todo',
    })
    await control.call('todo/decide', { todoId: proposed2.todo.id, action: 'accept' })
    driver.mode = 'pending'
    const dispatched2 = await control.call('todo/dispatch', {
      todoId: proposed2.todo.id,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'inv2 cancel task',
    })
    const taskId2 = dispatched2.task.task.taskId
    await waitTaskStatus(control, taskId2, 'running', 'inv2 task2 running')
    const cancel = await control.call('tasks/cancel', { taskId: taskId2, reason: 'm2 cancel probe' })
    assert('cancelRequested recorded on the Task', cancel.cancelRequested === true, JSON.stringify(cancel))
    await waitTaskStatus(control, taskId2, 'cancelled', 'inv2 task2 cancelled')
    const todo2 = await control.call('todo/get', { todoId: proposed2.todo.id })
    assert('Task cancel did not revert the Todo status', todo2.status === 'accepted', todo2.status)
    assert(
      'Task cancel kept the back-link intact',
      todo2.dispatchedTaskIds.includes(taskId2),
      JSON.stringify(todo2.dispatchedTaskIds),
    )
    const cancelAudit = await control.call('audit/list', { subject: `task:${taskId2}` })
    assert(
      'cancel completion audit recorded on the Task',
      cancelAudit.some((row) => row.action === 'task.cancel.completed'),
      cancelAudit.map((row) => row.action).join(','),
    )
  } finally {
    driver.mode = 'complete'
  }
  items.push(item)
}

async function itemStateMachine(runtime, control) {
  const { item, assert } = makeItem('todo.state-machine', 'Todo decision transitions (legal + illegal) through api endpoints')

  const accepted = await proposeTodo(control, { subject: 'system:m2-sm-1', subjectKind: 'system', dedupKey: 'm2-sm-accept' })
  const afterAccept = await control.call('todo/decide', { todoId: accepted.todo.id, action: 'accept' })
  assert('proposed → accepted', afterAccept.status === 'accepted', afterAccept.status)
  const afterDismiss = await control.call('todo/decide', { todoId: accepted.todo.id, action: 'dismiss' })
  assert('accepted → dismissed', afterDismiss.status === 'dismissed', afterDismiss.status)

  const rejected = await proposeTodo(control, { subject: 'system:m2-sm-2', subjectKind: 'system', dedupKey: 'm2-sm-reject' })
  const afterReject = await control.call('todo/decide', { todoId: rejected.todo.id, action: 'reject' })
  assert('proposed → rejected', afterReject.status === 'rejected', afterReject.status)

  const deferred = await proposeTodo(control, { subject: 'system:m2-sm-3', subjectKind: 'system', dedupKey: 'm2-sm-defer' })
  const afterDefer = await control.call('todo/decide', { todoId: deferred.todo.id, action: 'defer' })
  assert('proposed → deferred', afterDefer.status === 'deferred', afterDefer.status)
  const afterRestart = await control.call('todo/decide', { todoId: deferred.todo.id, action: 'accept' })
  assert('deferred → accepted (restart edge)', afterRestart.status === 'accepted', afterRestart.status)

  const terminalAccept = await control.fail('todo/decide', {
    todoId: rejected.todo.id,
    action: 'accept',
  })
  assert('rejected → accepted is refused', terminalAccept.code === 'illegal_transition', terminalAccept.code)
  const terminalDismiss = await control.fail('todo/decide', {
    todoId: accepted.todo.id,
    action: 'dismiss',
  })
  assert('dismissed → dismissed is refused (terminal)', terminalDismiss.code === 'illegal_transition', terminalDismiss.code)
  const repeatAccept = await control.fail('todo/decide', {
    todoId: deferred.todo.id,
    action: 'accept',
  })
  assert('accepted → accepted is refused', repeatAccept.code === 'illegal_transition', repeatAccept.code)
  const badAction = await control.fail('todo/decide', {
    todoId: deferred.todo.id,
    action: 'propose',
  })
  assert('unknown decision action is rejected by zod', badAction.code === 'invalid_request', badAction.code)
  const missing = await control.fail('todo/decide', {
    todoId: 'todo_missing',
    action: 'accept',
  })
  assert('unknown Todo is not found', missing.code === 'todo_not_found', missing.code)
  const notAccepted = await control.fail('todo/dispatch', {
    todoId: rejected.todo.id,
    agentDefId: 'agt_missing',
    deviceId: PRIMARY_DEVICE,
  })
  assert('dispatch requires an existing agent first', notAccepted.code === 'agent_not_found', notAccepted.code)

  const stillProposed = await proposeTodo(control, { subject: 'system:m2-sm-4', subjectKind: 'system', dedupKey: 'm2-sm-not-accepted' })
  const dispatchProposed = await control.fail('todo/dispatch', {
    todoId: stillProposed.todo.id,
    agentDefId: runtime.primaryAgentId,
    deviceId: PRIMARY_DEVICE,
  })
  assert('dispatch of a non-accepted Todo is refused', dispatchProposed.code === 'todo_not_accepted', dispatchProposed.code)

  items.push(item)
}

async function itemOneTodoManyTasks(runtime, control, node) {
  const { item, assert } = makeItem('todo.multi-task', 'one accepted Todo dispatches two Tasks and links both')
  const driver = node.driver
  const beforeSessions = driver.sessionIds().length
  try {
    const proposed = await proposeTodo(control, {
      subject: 'project:prj_multi',
      subjectKind: 'project',
      dedupKey: 'm2-multi-task',
      title: 'one Todo, two Tasks',
    })
    await control.call('todo/decide', { todoId: proposed.todo.id, action: 'accept' })
    driver.mode = 'pending'
    const first = await control.call('todo/dispatch', {
      todoId: proposed.todo.id,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'multi task one',
    })
    const second = await control.call('todo/dispatch', {
      todoId: proposed.todo.id,
      agentDefId: runtime.primaryAgentId,
      deviceId: PRIMARY_DEVICE,
      prompt: 'multi task two',
    })
    assert('two dispatches create distinct Tasks', first.task.task.taskId !== second.task.task.taskId)
    const todo = await control.call('todo/get', { todoId: proposed.todo.id })
    assert(
      'both Task ids are linked back in dispatch order',
      JSON.stringify(todo.dispatchedTaskIds) ===
        JSON.stringify([first.task.task.taskId, second.task.task.taskId]),
      JSON.stringify(todo.dispatchedTaskIds),
    )
    const firstView = await control.call('tasks/get', { taskId: first.task.task.taskId })
    const secondView = await control.call('tasks/get', { taskId: second.task.task.taskId })
    assert('first Task carries its own prompt', firstView.task.prompt === 'multi task one', firstView.task.prompt)
    assert('second Task carries its own prompt', secondView.task.prompt === 'multi task two', secondView.task.prompt)
    await waitTaskStatus(control, first.task.task.taskId, 'running', 'multi task one running')
    await waitTaskStatus(control, second.task.task.taskId, 'running', 'multi task two running')
  } finally {
    for (const sessionId of driver.sessionIds().slice(beforeSessions)) driver.release(sessionId, 'completed')
    driver.mode = 'complete'
  }
  items.push(item)
}

async function itemSubjectGrouping(control) {
  const { item, assert } = makeItem('todo.subjects', 'seven subject kinds group correctly (with roadmap inference)')
  const kinds = ['device', 'agent', 'scenario', 'project', 'roadmap', 'review', 'system']
  const expected = new Map()
  for (const kind of kinds) {
    const result = await proposeTodo(control, {
      subject: `${kind}:m2-group`,
      subjectKind: kind,
      dedupKey: `m2-group-${kind}`,
      title: `group ${kind}`,
    })
    expected.set(result.todo.id, kind)
  }
  const inferred = await proposeTodo(control, {
    subject: 'roadmap:q4-plan',
    dedupKey: 'm2-group-roadmap-inferred',
    title: 'roadmap inferred from subject prefix',
  })
  assert('subject prefix infers roadmap when subjectKind is omitted', inferred.todo.subjectKind === 'roadmap', inferred.todo.subjectKind)

  const all = await control.call('todo/list')
  const byKind = Object.fromEntries(kinds.map((kind) => [kind, all.filter((todo) => todo.subjectKind === kind)]))
  for (const [todoId, kind] of expected) {
    const found = byKind[kind].some((todo) => todo.id === todoId)
    assert(`kind ${kind} holds its Todo`, found, todoId)
  }
  assert('all seven kinds have a non-empty group', kinds.every((kind) => byKind[kind].length > 0))
  assert('grouping is a partition (counts sum to list length)', kinds.reduce((sum, kind) => sum + byKind[kind].length, 0) === all.length)
  const filtered = await control.call('todo/list', { subjectKind: 'roadmap' })
  assert('todo/list filters by subject kind', filtered.every((todo) => todo.subjectKind === 'roadmap') && filtered.length >= 2, `${filtered.length} roadmap todos`)
  const oursProposed = all.filter((todo) => expected.has(todo.id))
  assert('all grouping probes remain proposed', oursProposed.every((todo) => todo.status === 'proposed'), `${oursProposed.length} todos`)
  items.push(item)
}

async function itemScenarios(control) {
  const { item, assert } = makeItem('scenarios.crud', 'four seeded scenarios + Project CRUD + guarded scenario delete + resources')
  const seeds = await control.call('scenarios/list')
  const ids = seeds.map((scenario) => scenario.id)
  for (const id of ['scn_work', 'scn_quant', 'scn_nas', 'scn_agents']) {
    assert(`seed ${id} exists`, ids.includes(id), ids.join(','))
  }
  assert('four initial scenarios present (需求#3)', ['scn_work', 'scn_quant', 'scn_nas', 'scn_agents'].every((id) => ids.includes(id)))

  const created = await control.call('projects/upsert', {
    name: 'starhive',
    repoPath: '/home/work/starhive',
    scenarioId: 'scn_work',
  })
  assert('project create', created.created === true && created.project.scenarioId === 'scn_work', JSON.stringify(created.project))
  const projectId = created.project.id

  const listed = await control.call('projects/list', { scenarioId: 'scn_work' })
  assert('project read by scenario', listed.some((project) => project.id === projectId))
  const scenarioAfterCreate = await control.call('scenarios/get', { scenarioId: 'scn_work' })
  assert('scenario projectIds derived from the project', scenarioAfterCreate.projectIds.includes(projectId), JSON.stringify(scenarioAfterCreate.projectIds))

  const updated = await control.call('projects/upsert', {
    projectId,
    name: 'starhive-m2',
    repoPath: '/home/work/starhive',
    scenarioId: 'scn_work',
  })
  assert('project update', updated.created === false && updated.project.name === 'starhive-m2', updated.project.name)
  const listedAfterUpdate = await control.call('projects/list', { scenarioId: 'scn_work' })
  assert('project update is read back', listedAfterUpdate.some((project) => project.id === projectId && project.name === 'starhive-m2'))

  const refusedDelete = await control.fail('scenarios/delete', { scenarioId: 'scn_work' })
  assert('deleting a scenario with projects is refused', refusedDelete.code === 'scenario_has_projects', refusedDelete.code)

  const deletedProject = await control.call('projects/delete', { projectId })
  assert('project delete', deletedProject.deleted === true)
  const listedAfterDelete = await control.call('projects/list', { scenarioId: 'scn_work' })
  assert('project delete is read back', listedAfterDelete.every((project) => project.id !== projectId))

  const deletedScenario = await control.call('scenarios/delete', { scenarioId: 'scn_work' })
  assert('scenario delete after projects are gone', deletedScenario.deleted === true)
  const afterDelete = await control.call('scenarios/list')
  assert('deleted scenario is absent', afterDelete.every((scenario) => scenario.id !== 'scn_work'))

  const resource = await control.call('resources/register', {
    description: 'm2 acceptance resource',
    deviceId: PRIMARY_DEVICE,
  })
  assert('resource registration (thin M2 form)', resource.created === true, resource.resource.id)
  const resources = await control.call('resources/list')
  assert(
    'resource read back',
    resources.some((entry) => entry.id === resource.resource.id && entry.description === 'm2 acceptance resource'),
    `${resources.length} resources`,
  )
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

  log(`M2 acceptance ${startedAt.toISOString()}`)
  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  log(`git head=${gitHead} dirty=${gitStatus.length > 0}`)

  if (argv.has('--build') || libStale()) {
    log('build: stale or missing lib output → building contracts/control/node')
    if (!runBuild(buildLog)) {
      writeFileSync(join(LOGS, 'build.log'), buildLog.join('\n'))
      const results = {
        runAt: startedAt.toISOString(),
        gitHead,
        gitStatus,
        buildFailed: true,
        items: [],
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
  runtime.primarySeed = {
    agentDefId: runtime.primaryAgentId,
    deviceId: PRIMARY_DEVICE,
    name: 'm2-primary',
    version: 'v1',
    runtime: 'dsh',
    tools: [],
    peerPolicy: peerPolicy(),
    snapshot: sha256(`m2-acceptance:${runtime.primaryAgentId}`),
  }

  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m2-acceptance-'))
  const controlHome = join(workspace, 'control')
  const nodeHome = join(workspace, 'node')
  mkdirSync(controlHome, { recursive: true })
  mkdirSync(nodeHome, { recursive: true })

  const control = await mountControl(runtime, { home: controlHome })
  const node = await mountNode(runtime, {
    control,
    home: nodeHome,
    deviceId: PRIMARY_DEVICE,
    driver: new MockDshDriver(),
  })

  try {
    await waitFor(
      () => control.devices.list().some((device) => device.id === PRIMARY_DEVICE && device.online),
      5_000,
      'm2 node online',
    )
    log('assembly: control plugins mounted (store/policy/transport/devices/tasks/agents/scenarios/todo/api); node-core + mock DSH driver active')

    await itemTodoNotTask(runtime, control, node)
    await itemStateMachine(runtime, control)
    await itemOneTodoManyTasks(runtime, control, node)
    await itemSubjectGrouping(control)
    await itemScenarios(control)
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    const { item } = makeItem('harness', 'assembly and probe loop')
    item.status = 'FAIL'
    item.detail = String(error?.stack ?? error)
    items.push(item)
  } finally {
    await node.dispose().catch(() => {})
    await control.dispose()
  }

  if (runtimeErrors.length > 0) {
    const { item } = makeItem('runtime', 'no uncaught/unhandled runtime errors')
    for (const entry of runtimeErrors) {
      item.assertions.push({ name: entry.kind, pass: false, detail: entry.message })
    }
    item.status = 'FAIL'
    items.push(item)
  }

  const failed = items.filter((item) => item.status === 'FAIL')
  const passed = items.filter((item) => item.status === 'PASS')
  const partial = items.filter((item) => item.status === 'PARTIAL')
  const assertionCount = items.reduce((sum, item) => sum + item.assertions.length, 0)
  const results = {
    runAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    gitHead,
    gitStatus,
    nodeVersion: process.version,
    assembly: {
      controlPlugins: [
        'core-store',
        'core-policy',
        'transport',
        'devices',
        'tasks',
        'agents',
        'scenarios',
        'todo',
        'api',
      ],
      nodePlugins: ['node-core'],
      executor: 'NodeExecService (product class) + in-script MockDshDriver',
      api: 'createStarhiveApiHandler endpoints (same adapter as the web client)',
    },
    items,
    runtimeErrors,
    summary: {
      pass: passed.map((item) => item.id),
      partial: partial.map((item) => item.id),
      fail: failed.map((item) => item.id),
      assertions: assertionCount,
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
      ...item.assertions.map(
        (a) => `${a.pass ? 'PASS' : 'FAIL'} ${a.name}${a.detail === '' ? '' : ` :: ${a.detail}`}`,
      ),
    ]
    writeFileSync(join(LOGS, `${item.id}.log`), `${lines.join('\n')}\n`)
  }
  const summaryText = [
    `M2 acceptance ${results.runAt}`,
    `git ${gitHead} (${gitStatus.length > 0 ? 'dirty' : 'clean'})`,
    `PASS: ${results.summary.pass.join(', ') || '-'}`,
    `PARTIAL: ${results.summary.partial.join(', ') || '-'}`,
    `FAIL: ${results.summary.fail.join(', ') || '-'}`,
    `assertions: ${assertionCount}`,
    `evidence: ${ARTIFACTS}`,
  ].join('\n')
  writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summaryText}\n`)
  log('')
  log(summaryText)
  reportEvidence(REPO, ARTIFACTS)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
