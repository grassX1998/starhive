#!/usr/bin/env node
/**
 * M2 web assertion: `#/todo` and `#/scn` over real control data.
 *
 * Preconditions (provided by docs/evidence/m2-web/run.sh):
 *   - `dsh --profile default` is serving the web shell;
 *   - `@starhive/control/transport` is listening with the M1 node token;
 *   - the profile seeds `dev_starhive_desktop` / `agt_starhive_local` and the
 *     four initial scenarios.
 *
 * The script plays a minimal node over the transport WS (register + ack +
 * receipts), seeds seven Todo proposals through the RPC bridge (one per subject
 * kind), then drives the browser over CDP:
 *   1. `#/todo` renders the seven subject groups, each with its Todo;
 *   2. accept → dispatch creates a Task and the row shows Task facts;
 *   3. Task details load attempt/timeline/audit through `tasks/get` +
 *      `audit/list`;
 *   4. `#/scn` shows the four seeded scenarios, creates a Project and registers
 *      a Resource through the forms;
 *   5. no console errors remain.
 *
 * Usage:
 *   node scripts/m2-web-assert.mjs <url> --transport ws://127.0.0.1:8792/node
 *     [--node-token token] [--json report.json] [--dom-dir dir] [--shot-dir dir]
 *     [--wait-ms 15000] [--chrome path]
 *
 * Exit code 0 only when every check passes.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const requireFromControl = createRequire(
  new URL('../packages/control/package.json', import.meta.url),
)
const { WebSocket: NodeWebSocket } = requireFromControl('ws')

const args = process.argv.slice(2)
const url = args.shift()
if (!url) {
  console.error('usage: m2-web-assert.mjs <url> --transport ws://... [options]')
  process.exit(2)
}

const opts = {
  transport: null,
  nodeToken: 'starhive-m1-node',
  json: null,
  domDir: null,
  shotDir: null,
  waitMs: 15000,
  chrome: null,
  deviceId: 'dev_starhive_desktop',
}
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--transport') opts.transport = value
  else if (flag === '--node-token') opts.nodeToken = value
  else if (flag === '--json') opts.json = value
  else if (flag === '--dom-dir') opts.domDir = value
  else if (flag === '--shot-dir') opts.shotDir = value
  else if (flag === '--wait-ms') opts.waitMs = Number(value)
  else if (flag === '--chrome') opts.chrome = value
  else if (flag === '--device-id') opts.deviceId = value
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}
if (!opts.transport) {
  console.error('--transport is required (e.g. ws://127.0.0.1:8792/node)')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const nowIso = () => new Date().toISOString()
const randomId = () => globalThis.crypto.randomUUID()

// ---------------------------------------------------------------------------
// mock node over the transport gateway
// ---------------------------------------------------------------------------

function envelope(type, payload) {
  return {
    v: 1,
    type,
    messageId: randomId(),
    correlationId: randomId(),
    sentAt: nowIso(),
    payload,
  }
}

function startMockNode() {
  const stats = { dispatches: [], acks: 0, receipts: [], errors: [] }
  const socket = new NodeWebSocket(opts.transport, {
    headers: { Authorization: `Bearer ${opts.nodeToken}` },
  })

  const send = (value) => {
    if (socket.readyState === NodeWebSocket.OPEN) socket.send(JSON.stringify(value))
  }

  const receipt = (dispatch, evidence) =>
    send(
      envelope('task.receipt', {
        taskId: dispatch.payload.taskId,
        attemptId: dispatch.payload.attemptId,
        evidence,
      }),
    )

  const ready = new Promise((resolve, reject) => {
    socket.once('open', () => {
      send(
        envelope('device.register', {
          deviceId: opts.deviceId,
          publicKey: 'm2-web-assert',
          capabilities: { os: 'linux', role: 'mock-node' },
        }),
      )
      stats.registeredAt = nowIso()
      resolve()
    })
    socket.once('error', reject)
    socket.once('unexpected-response', (_request, response) =>
      reject(new Error(`transport handshake failed: HTTP ${response.statusCode}`)),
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
    if (message !== null && typeof message === 'object' && message.kind === 'transport.ack') {
      stats.acks += 1
      return
    }
    if (message?.type !== 'task.dispatch') return

    stats.dispatches.push({
      taskId: message.payload.taskId,
      attemptId: message.payload.attemptId,
      kind: message.payload.kind,
      runtime: message.payload.runtime,
      input: message.payload.input,
      prompt: message.payload.prompt,
      receivedAt: nowIso(),
    })
    send({
      kind: 'transport.ack',
      messageId: message.messageId,
      at: nowIso(),
      duplicate: false,
    })
    receipt(message, { kind: 'started' })
    setTimeout(() => {
      const evidence =
        message.payload.input?.mode === 'command' && (message.payload.input.args ?? []).includes('uncertain')
          ? { kind: 'uncertainty' }
          : { kind: 'result', outcome: 'succeeded', artifacts: [] }
      receipt(message, evidence)
      stats.receipts.push({ taskId: message.payload.taskId, evidence: evidence.kind })
    }, 150)
  })

  return {
    stats,
    ready,
    close: () => {
      try {
        socket.close()
      } catch {
        /* already closed */
      }
    },
  }
}

// ---------------------------------------------------------------------------
// CDP driver (same dependency-free approach as m1-web-assert.mjs)
// ---------------------------------------------------------------------------

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m2-cdp-'))
const port = 9733 + Math.floor(Math.random() * 200)

const chrome = spawn(
  chromeBin,
  [
    '--headless=new',
    '--no-sandbox',
    '--disable-gpu',
    '--disable-dev-shm-usage',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ],
  { stdio: 'ignore' },
)

const consoleErrors = []
const consoleMessages = []
const checks = []

async function waitForDevtools() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) return await response.json()
    } catch {
      /* retry */
    }
    await sleep(100)
  }
  throw new Error('chromium devtools endpoint did not come up')
}

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(wsUrl)
    const pending = new Map()
    let seq = 0
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && pending.has(message.id)) {
        const { resolve: done, reject: fail } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) fail(new Error(JSON.stringify(message.error)))
        else done(message.result)
        return
      }
      if (message.method === 'Runtime.consoleAPICalled') {
        const text = (message.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? arg.type)
          .join(' ')
        consoleMessages.push(text)
        if (message.params.type === 'error') consoleErrors.push(text)
      } else if (message.method === 'Runtime.exceptionThrown') {
        const text = message.params.exceptionDetails?.exception?.description ?? 'page exception'
        consoleErrors.push(text)
      } else if (message.method === 'Log.entryAdded') {
        const entry = message.params.entry
        if (entry.level === 'error') consoleErrors.push(entry.text)
      }
    })
    socket.addEventListener('error', (event) => reject(event.error ?? new Error('ws error')))
    socket.addEventListener('open', () =>
      resolve({
        send(method, params = {}) {
          const id = ++seq
          return new Promise((done, fail) => {
            pending.set(id, { resolve: done, reject: fail })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          socket.close()
        },
      }),
    )
  })
}

function cleanup() {
  try {
    chrome.kill('SIGKILL')
  } catch {
    /* already gone */
  }
  try {
    rmSync(userDataDir, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

let client
let mock
let exitCode = 1

const SUBJECT_KINDS = ['device', 'agent', 'scenario', 'project', 'roadmap', 'review', 'system']

try {
  mock = startMockNode()
  await mock.ready
  await sleep(300)

  await waitForDevtools()
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((target) => target.type === 'page')
  if (!page) throw new Error('no page target')
  client = await connect(page.webSocketDebuggerUrl)
  await client.send('Page.enable')
  await client.send('Runtime.enable')
  await client.send('Log.enable')
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })

  const evaluate = async (expression) => {
    const result = await client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate failed')
    }
    return result.result?.value
  }

  const waitUntil = async (expression, timeout = opts.waitMs) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if ((await evaluate(expression)) === true) return true
      } catch {
        /* page still navigating */
      }
      await sleep(100)
    }
    return false
  }

  const check = (name, value, detail) => {
    const ok = value === true
    checks.push({ name, ok, detail })
    if (!ok) console.error(`CHECK FAILED: ${name} -> ${JSON.stringify(detail)}`)
    return ok
  }

  const checkExpression = async (name, expression) => {
    const value = await evaluate(expression)
    return check(name, value === true, value)
  }

  const click = async (selector) => {
    const ok = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      if (node === null) return false
      node.click()
      return true
    })()`)
    return check(`click ${selector}`, ok === true, ok)
  }

  const setValue = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      if (node === null) return false
      const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
      if (setter === undefined) return false
      setter.call(node, ${JSON.stringify(value)})
      node.dispatchEvent(new Event('input', { bubbles: true }))
      return true
    })()`)
    return check(`set ${selector}`, ok === true, ok)
  }

  const setSelect = async (selector, value) => {
    const ok = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      if (!(node instanceof HTMLSelectElement)) return false
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
      if (setter === undefined) return false
      setter.call(node, ${JSON.stringify(value)})
      node.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()`)
    return check(`select ${selector}=${value}`, ok === true, ok)
  }

  const snapshot = async (kind) => {
    const html = await evaluate('document.documentElement.outerHTML')
    const shot = await client.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    })
    if (opts.domDir) {
      mkdirSync(opts.domDir, { recursive: true })
      writeFileSync(join(opts.domDir, `${kind}.html`), html)
    }
    if (opts.shotDir) {
      mkdirSync(opts.shotDir, { recursive: true })
      writeFileSync(join(opts.shotDir, `${kind}.png`), Buffer.from(shot.data, 'base64'))
    }
  }

  const dismissPreviewNotice = async () => {
    await sleep(200)
    const clicked = await evaluate(`(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Preview Notice"]')
      if (dialog === null) return false
      const buttons = Array.from(dialog.querySelectorAll('button'))
      const button = buttons.find((item) => /continue|继续/i.test(item.textContent ?? '')) ?? buttons[0]
      if (button === undefined) return false
      button.click()
      return true
    })()`)
    if (clicked) await sleep(300)
  }

  /** Call one starhive RPC endpoint from the page (owner-authenticated). */
  const apiCall = async (endpoint, payload) => {
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: randomId(),
      method: 'starhive',
      payload: { endpoint, payload },
    })
    return evaluate(`fetch('/api/starhive', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ${JSON.stringify(body)},
    }).then((response) => response.json()).then((value) => value.result)`)
  }

  await client.send('Page.navigate', { url })
  const ready = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-topbar="r1"]') && document.querySelector('[data-slot="main"] [data-slot="main.conversation"]'))`,
  )
  checks.push({ name: 'shell ready on main conversation (#/)', ok: ready, value: ready })
  await dismissPreviewNotice()
  await sleep(300)

  // ------------------------------------------------- seed seven Todos via RPC
  const todoIds = {}
  for (const kind of SUBJECT_KINDS) {
    const result = await apiCall('todo/propose', {
      subject: `${kind}:m2-web`,
      subjectKind: kind,
      title: `M2 web ${kind}`,
      body: `m2 web assertion todo for ${kind}`,
      dedupKey: `m2-web-${kind}`,
    })
    const todo = result?.ok === true ? result.value.todo : null
    todoIds[kind] = todo?.id ?? null
    checks.push({ name: `todo/propose ${kind} through the RPC bridge`, ok: todo !== null, value: result })
  }

  // --------------------------------------------------------------- #/todo
  const listProbe = await apiCall('todo/list', {})
  check(
    'RPC todo/list sees the seven seeded Todos',
    listProbe?.ok === true && Array.isArray(listProbe.value) && listProbe.value.length === 7,
    listProbe,
  )
  await click('[data-starhive-tab="todo"]')
  const todoReady = await waitUntil(
    `location.hash === '#/todo' && Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-view="todo"]'))`,
  )
  checks.push({ name: 'todo route shows the todo view', ok: todoReady, value: todoReady })
  const todoRowsReady = await waitUntil(
    `document.querySelectorAll('[data-starhive-view="todo"] [data-starhive-todo]').length >= 7`,
  )
  checks.push({ name: 'todo view loaded its seven Todos', ok: todoRowsReady, value: todoRowsReady })
  await checkExpression('todo tab is current', `Boolean(document.querySelector('[data-starhive-tab="todo"][aria-current="page"]'))`)
  await checkExpression(
    'all seven subject groups render',
    `(() => {
      const kinds = ${JSON.stringify(SUBJECT_KINDS)}
      return kinds.every((kind) => document.querySelector('[data-starhive-todo-group="' + kind + '"]') !== null)
    })()`,
  )
  for (const kind of SUBJECT_KINDS) {
    const id = todoIds[kind]
    const expression = `(() => {
      const group = document.querySelector('[data-starhive-todo-group="${kind}"]')
      if (group === null) return false
      const row = group.querySelector('[data-starhive-todo="${id}"]')
      if (row === null) return false
      if (row.getAttribute('data-todo-status') !== 'proposed') return false
      const firstStatus = group.querySelector('[data-starhive-todo-status]')
      return firstStatus !== null && firstStatus.getAttribute('data-starhive-todo-status') === 'proposed'
    })()`
    await checkExpression(`group ${kind} shows its proposed Todo (proposed segment first)`, expression)
  }
  await snapshot('todo-groups')

  // ------------------------------------------ accept → dispatch from the UI
  const dispatchId = todoIds.project
  const acceptSelector = `[data-starhive-todo="${dispatchId}"] [data-starhive-action="todo-accept"]`
  const acceptClicked = await evaluate(`(() => {
    const node = document.querySelector(${JSON.stringify(acceptSelector)})
    if (node === null) return false
    node.click()
    return true
  })()`)
  check('accept button clickable', acceptClicked === true, acceptClicked)
  const accepted = await waitUntil(
    `(() => {
      const row = document.querySelector('[data-starhive-todo="${dispatchId}"]')
      return row !== null && row.getAttribute('data-todo-status') === 'accepted'
        && row.querySelector('[data-starhive-todo-dispatch]') !== null
    })()`,
  )
  checks.push({ name: 'accept → row accepted with a dispatch form', ok: accepted, value: accepted })

  await setValue(`[data-starhive-todo="${dispatchId}"] [data-starhive-todo-prompt]`, 'm2 web dispatch prompt')
  await click(`[data-starhive-todo="${dispatchId}"] [data-starhive-action="todo-dispatch"]`)
  const dispatched = await waitUntil(
    `(() => {
      const notice = document.querySelector('[data-starhive-notice="ok"]')
      const row = document.querySelector('[data-starhive-todo="${dispatchId}"]')
      return notice !== null && notice.textContent.includes('已派发任务')
        && row !== null && row.querySelector('[data-starhive-todo-task]') !== null
    })()`,
  )
  checks.push({ name: 'dispatch creates a Task and links it on the Todo row', ok: dispatched, value: dispatched })
  const mockSawDispatch = await (async () => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      if (mock.stats.dispatches.some((item) => item.prompt === 'm2 web dispatch prompt')) return true
      await sleep(100)
    }
    return false
  })()
  check('mock node received the Todo dispatch', mockSawDispatch, mockSawDispatch)

  // Refresh until the linked Task shows terminal facts (the mock node acks).
  let terminal = false
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const value = await evaluate(`(() => {
      const row = document.querySelector('[data-starhive-todo="${dispatchId}"] [data-starhive-todo-task]')
      if (row === null) return false
      const status = row.getAttribute('data-task-status')
      return status === 'succeeded' || status === 'failed' || status === 'cancelled'
    })()`)
    if (value === true) {
      terminal = true
      break
    }
    await evaluate(`(() => {
      const button = document.querySelector('[data-starhive-view="todo"] [data-starhive-action="refresh"]')
      if (button !== null) button.click()
    })()`)
    await sleep(300)
  }
  check('linked Task shows terminal status/delivery facts', terminal, terminal)
  await checkExpression(
    'Task row exposes delivery/cancelRequested/stalled facts',
    `(() => {
      const row = document.querySelector('[data-starhive-todo="${dispatchId}"] [data-starhive-todo-task]')
      return row !== null && row.getAttribute('data-task-delivery') !== null
        && row.getAttribute('data-task-cancel-requested') !== null
        && row.getAttribute('data-task-stalled') !== null
    })()`,
  )

  await click(`[data-starhive-todo="${dispatchId}"] [data-starhive-action="todo-task-detail"]`)
  const detailLoaded = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-todo="${dispatchId}"] [data-starhive-task-detail] [data-starhive-audit]'))`,
  )
  checks.push({ name: 'task detail loads attempt timeline and audit rows', ok: detailLoaded, value: detailLoaded })
  await snapshot('todo-detail')

  // ---------------------------------------------------------------- #/scn
  await click('[data-starhive-tab="scenario"]')
  const scnReady = await waitUntil(
    `location.hash === '#/scn' && Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-view="scn"]'))`,
  )
  checks.push({ name: 'scenario route shows the scn view', ok: scnReady, value: scnReady })
  const scenariosReady = await waitUntil(
    `['scn_work', 'scn_quant', 'scn_nas', 'scn_agents'].every((id) => document.querySelector('[data-starhive-scenario="' + id + '"]') !== null)`,
  )
  checks.push({ name: 'four seeded scenario cards loaded', ok: scenariosReady, value: scenariosReady })
  await checkExpression(
    'four seeded scenarios render',
    `['scn_work', 'scn_quant', 'scn_nas', 'scn_agents'].every((id) => document.querySelector('[data-starhive-scenario="' + id + '"]') !== null)`,
  )

  await setValue('[data-starhive-project-name]', 'm2-web-project')
  await setValue('[data-starhive-project-repo]', '/repo/m2-web')
  await setSelect('[data-starhive-project-scenario]', 'scn_work')
  await click('[data-starhive-action="create-project"]')
  const projectCreated = await waitUntil(
    `(() => {
      const card = document.querySelector('[data-starhive-scenario="scn_work"]')
      if (card === null) return false
      const row = Array.from(card.querySelectorAll('[data-starhive-project]')).find((node) => node.textContent.includes('m2-web-project'))
      return row !== undefined
    })()`,
  )
  checks.push({ name: 'project form creates a project under the selected scenario', ok: projectCreated, value: projectCreated })

  await setValue('[data-starhive-resource-description]', 'm2 web resource')
  await setSelect('[data-starhive-resource-device]', opts.deviceId)
  await click('[data-starhive-action="register-resource"]')
  const resourceCreated = await waitUntil(
    `Array.from(document.querySelectorAll('[data-starhive-resource]')).some((node) => node.textContent.includes('m2 web resource'))`,
  )
  checks.push({ name: 'resource registry form registers a resource', ok: resourceCreated, value: resourceCreated })
  await snapshot('scenario')

  const normalConsoleErrors = [...consoleErrors]
  checks.push({
    name: 'console errors zero',
    ok: normalConsoleErrors.length === 0,
    value: normalConsoleErrors,
  })

  const failed = checks.filter((item) => !item.ok)
  const report = {
    pass: ready && failed.length === 0,
    url,
    transport: opts.transport,
    checks,
    failed: failed.map((item) => item.name),
    mockNode: mock.stats,
    consoleErrors,
    starhiveConsole: consoleMessages.filter((message) => message.includes('starhive')),
    todoIds,
  }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  exitCode = report.pass ? 0 : 1
} catch (error) {
  console.error('m2-web-assert failed:', error)
  const report = {
    pass: false,
    url,
    checks,
    mockNode: mock?.stats,
    consoleErrors,
    error: String(error?.stack ?? error),
  }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
} finally {
  mock?.close()
  client?.close()
  cleanup()
  process.exit(exitCode)
}
