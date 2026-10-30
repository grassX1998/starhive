/*
 * [RETIRED 2026-10-30] 本套件断言已与 v3 原生直达 UI 漂移（model-pill/composer-input/send
 * 等选择器在原生接线后不存在），其覆盖面（会话流+mock node 派发）已由 v3-web 断言接管。
 * 保留脚本仅供考古；不再纳入验证回路。证据快照见 docs/evidence/m1-web/（历史时点）。
 */
#!/usr/bin/env node
/**
 * M1 web assertion: control RPC bridge + web views over real data.
 *
 * Preconditions (provided by docs/evidence/m1-web/run.sh):
 *   - `dsh --profile default` is serving the web shell;
 *   - `@starhive/control/transport` is listening with the M1 node token;
 *   - the profile seeds `dev_starhive_desktop` / `agt_starhive_local`.
 *
 * The script plays a minimal node over the transport WS (register + ack +
 * receipts), then drives the browser over CDP:
 *   1. v3 shell: 56px rail, permanent 25% conversation column, four tabs,
 *      stock sidebar hidden, no main/sub switch and no terminal entry;
 *   2. the embedded stock `conversation.content` factory and the v3 composer
 *      submit through control (conversations/open + tasks/submit);
 *   3. a Todo proposal renders inside its subject group;
 *   4. no console errors remain.
 *
 * Note: v3 deliberately has no Admin view; task lifecycle/resolution coverage
 * lives in m1-acceptance's API-level checks.
 *
 * Evidence: .tmp/evidence/m1-web/ by default; PUBLISH_EVIDENCE=1 publishes to
 *           docs/evidence/m1-web/.
 *
 * Usage:
 *   node scripts/m1-web-assert.mjs <url> --transport ws://127.0.0.1:8791/node
 *     [--node-token token] [--json report.json] [--dom-dir dir] [--shot-dir dir]
 *     [--wait-ms 15000] [--chrome path]
 *
 * Exit code 0 only when every check passes.
 */
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evidenceRoot } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const EVIDENCE = evidenceRoot(REPO, 'm1-web')

const requireFromControl = createRequire(
  new URL('../packages/control/package.json', import.meta.url),
)
const { WebSocket: NodeWebSocket } = requireFromControl('ws')

const args = process.argv.slice(2)
const url = args.shift()
if (!url) {
  console.error('usage: m1-web-assert.mjs <url> --transport ws://... [options]')
  process.exit(2)
}

const opts = {
  transport: null,
  nodeToken: 'starhive-m1-node',
  json: join(EVIDENCE, 'results.json'),
  domDir: join(EVIDENCE, 'dom'),
  shotDir: join(EVIDENCE, 'shots'),
  waitMs: 15000,
  chrome: null,
  deviceId: 'dev_starhive_desktop',
  transportWaitMs: 25000,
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
  else if (flag === '--transport-wait-ms') opts.transportWaitMs = Number(value)
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}
if (!opts.transport) {
  console.error('--transport is required (e.g. ws://127.0.0.1:8791/node)')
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
          publicKey: 'm1-web-assert',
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

    const commandArgs = message.payload.input?.mode === 'command' ? message.payload.input.args ?? [] : []
    const uncertain = commandArgs.includes('uncertain')
    setTimeout(() => {
      const evidence = uncertain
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
// CDP driver (same dependency-free approach as rv2-dom-assert.mjs)
// ---------------------------------------------------------------------------

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m1-cdp-'))
const port = 9533 + Math.floor(Math.random() * 200)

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

try {
  mock = startMockNode()
  await mock.ready
  // Give the gateway time to persist the device sighting before the UI lists it.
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

  await client.send('Page.navigate', { url })
  const ready = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-chat]'))`,
  )
  checks.push({ name: 'v3 shell ready (permanent chat column)', ok: ready, value: ready })
  await dismissPreviewNotice()
  await sleep(300)

  // ----------------------------------- v3 shell: rail + permanent chat column
  await checkExpression('default hash is #/todo', `location.hash === '#/todo'`)
  await checkExpression(
    'four workspace tabs are ToDo/Scenario/Flow/Device',
    `(() => {
      const ids = Array.from(document.querySelectorAll('[data-starhive-tab]')).map((n) => n.getAttribute('data-starhive-tab'))
      return JSON.stringify(ids) === JSON.stringify(['todo', 'scenario', 'flow', 'device'])
    })()`,
  )
  await checkExpression(
    'v3 rail, chat column and ToDo view are mounted',
    `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-rail]')
      && document.querySelector('[data-starhive-panel="starhive"] [data-starhive-chat]')
      && document.querySelector('[data-starhive-panel="starhive"] [data-starhive-view="todo"]'))`,
  )
  await checkExpression(
    'stock sidebar is hidden and stock main conversation is not mounted',
    `getComputedStyle(document.querySelector('[data-slot="sidebar"]')).display === 'none'
      && document.querySelector('[data-slot="main"] [data-slot="main.conversation"]') === null`,
  )
  await checkExpression(
    'no main/sub switch and no terminal entry',
    `document.querySelector('[data-starhive-conv-mode]') === null
      && document.querySelector('[data-starhive-terminal]') === null
      && document.querySelector('.xterm') === null`,
  )
  await snapshot('shell')

  // ------------------------- embedded factory + unified acceptance composer
  await checkExpression(
    'embedded stock conversation.content factory',
    `Boolean(document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-content]'))`,
  )
  await checkExpression(
    'starhive v3 composer present with a round send control',
    `Boolean(document.querySelector('[data-starhive-composer] [data-starhive-send][aria-label="发送消息"]'))`,
  )
  await click('[data-starhive-model-pill]')
  const agentOffered = await waitUntil(
    `Array.from(document.querySelectorAll('[data-starhive-model-menu] [data-starhive-model-option]')).some((node) => node.getAttribute('data-starhive-model-option') === 'agt_starhive_local')`,
    10000,
  )
  check('seeded agent offered in the model menu', agentOffered, agentOffered)
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))')

  await setValue('[data-starhive-composer-input]', 'm1 conversation turn')
  await waitUntil(`document.querySelector('[data-starhive-send]')?.disabled === false`)
  await click('[data-starhive-send]')
  const accepted = await waitUntil(
    `(() => { const node = document.querySelector('[data-starhive-notice="ok"]'); return node !== null && node.textContent.includes('已受理任务') })()`,
    10000,
  )
  checks.push({ name: 'composer submits through conversations/tasks', ok: accepted, value: accepted })
  const sessionDispatch = await (async () => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      if (mock.stats.dispatches.some((item) => item.input?.mode === 'session')) return true
      await sleep(100)
    }
    return false
  })()
  checks.push({ name: 'mock node received the session dispatch', ok: sessionDispatch, value: sessionDispatch })
  await snapshot('conversation')

  // -------------------------------------------------- ToDo proposal (v3)
  const proposed = await evaluate(`fetch('/api/starhive', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'client-request',
      rpcId: crypto.randomUUID(),
      method: 'starhive',
      payload: {
        endpoint: 'todo/propose',
        payload: { subject: 'system:m1', subjectKind: 'system', title: 'M1 验证待办', body: 'web 断言提案', dedupKey: 'm1-web-assert' },
      },
    }),
  }).then((response) => response.json()).then((body) => body.result?.ok === true)`)
  checks.push({ name: 'todo propose through the RPC bridge', ok: proposed === true, value: proposed })
  await click('[data-starhive-view="todo"] [data-starhive-action="refresh"]')
  await click('[data-starhive-todo-group-tab="system"]')
  const todoVisible = await waitUntil(
    `(() => { const node = document.querySelector('[data-starhive-todo]'); return node !== null && node.textContent.includes('M1 验证待办') })()`,
    10000,
  )
  checks.push({ name: 'todo proposal rendered in its subject group', ok: todoVisible, value: todoVisible })
  await snapshot('todo')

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
  }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  exitCode = report.pass ? 0 : 1
} catch (error) {
  console.error('m1-web-assert failed:', error)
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
