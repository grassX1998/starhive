#!/usr/bin/env node
/**
 * v3 web assertion: the v3.4 layout baseline over real control data.
 *
 * Preconditions (provided by docs/evidence/v3-web/run.sh):
 *   - `dsh --profile default` is serving the web shell from a fresh
 *     STARHIVE_HOME (the profile seeds the v3 roadmap ToDo rows and the
 *     `scn_starhive_dev` scenario at apply);
 *   - `@starhive/control/transport` is listening with the M1 node token.
 *
 * What this checks:
 *   1. 56px icon rail (new conversation + settings) and the permanent 25%
 *      conversation column (min 260px); stock sidebar hidden, no stock main
 *      conversation, no overlay topbar, no terminal DOM;
 *   2. exactly four tabs: ToDo (default) / Scenario / Flow / Device;
 *   3. ToDo: seven peer group chips, roadmap selected, 20 seeded rows with
 *      scenario badges and "未关联 Flow"; chip filtering (linked=0,
 *      unlinked+linked=20, clear=20) including delivered rows;
 *   4. legacy decision flow still works: propose → accept → dispatch → task
 *      facts/audit;
 *   5. the conversation column is native-direct: a stock composer prompt gets
 *      a streamed mock-LLM reply, "+" creates exactly one native session with
 *      no starhive chat/task RPC, A/B switching matches the header title and
 *      `data-conversation-session`, drafts survive switching and reload, and a
 *      manual rename is not overwritten by the native title provider;
 *   6. Scenario / Flow / Device are plain "待讨论" placeholders.
 *
 * Usage:
 *   node scripts/v3-web-assert.mjs <url> --transport ws://127.0.0.1:8795/node
 *     [--node-token token] [--json report.json] [--dom-dir dir] [--shot-dir dir]
 *     [--wait-ms 20000] [--chrome path]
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
  console.error('usage: v3-web-assert.mjs <url> --transport ws://... [options]')
  process.exit(2)
}

const opts = {
  transport: null,
  nodeToken: 'starhive-m1-node',
  json: null,
  domDir: null,
  shotDir: null,
  waitMs: 20000,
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
  console.error('--transport is required (e.g. ws://127.0.0.1:8795/node)')
  process.exit(2)
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const nowIso = () => new Date().toISOString()
const randomId = () => globalThis.crypto.randomUUID()

// ---------------------------------------------------------------------------
// contrast helpers (light-theme evidence)
// ---------------------------------------------------------------------------

const parseRgb = (value) => {
  const match = /rgba?\(([^)]+)\)/.exec(value ?? '')
  if (match === null) return null
  const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number)
  if (parts.length < 3 || parts.slice(0, 3).some((part) => !Number.isFinite(part))) return null
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

const channelLuminance = (value) => {
  const channel = value / 255
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
}

const luminance = ({ r, g, b }) =>
  0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b)

const contrastRatio = (foreground, background) => {
  const first = parseRgb(foreground)
  const second = parseRgb(background)
  if (first === null || second === null) return null
  const a = luminance(first)
  const b = luminance(second)
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const isRgb = (value, expected) => {
  const parsed = parseRgb(value)
  return (
    parsed !== null &&
    parsed.r === expected[0] &&
    parsed.g === expected[1] &&
    parsed.b === expected[2]
  )
}

const ratioOf = (entry) =>
  entry === null || entry === undefined ? null : contrastRatio(entry.color, entry.bg)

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
          publicKey: 'v3-web-assert',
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
      const evidence = { kind: 'result', outcome: 'succeeded', artifacts: [] }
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
// dependency-free CDP driver
// ---------------------------------------------------------------------------

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-v3-cdp-'))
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
  { stdio: 'ignore', env: { ...process.env, TZ: 'Asia/Shanghai' } },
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
  // Deterministic local timezone for the session date/time assertions.
  await client.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' })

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

  const text = async (selector) =>
    evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)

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

  /**
   * Call one native Typert Remote endpoint from the page. The stock client uses
   * `connection.rpc.call('/api', '<namespace>/<method>', { args })`, which the
   * browser implements as POST `/api/<namespace>/<method>` with this envelope;
   * the same owner session authorizes it. Blank-session probes need the native
   * create verb (the UI reuses a blank instead of creating a second one).
   */
  const nativeCall = async (endpoint, args = {}) => {
    const body = JSON.stringify({
      type: 'client-request',
      rpcId: randomId(),
      method: endpoint,
      payload: { args },
    })
    return evaluate(`fetch('/api/${endpoint}', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: ${JSON.stringify(body)},
    }).then((response) => response.json()).then((value) => value.result)`)
  }

  // Network-level recorder for starhive API traffic. The client calls RPC over
  // the connection WebSocket (`{method:'starhive', payload:{endpoint,...}}`),
  // while native controller calls post `/api/<namespace>/<method>`. The
  // session-management endpoints are real control endpoints (sm-projects/*,
  // sessions-managed/list, session-project/set, clock-reset/record).
  await client.send('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__starhiveRpcLog = []
      window.__starhiveFetchLog = []
      const originalSend = WebSocket.prototype.send
      WebSocket.prototype.send = function (data) {
        try {
          if (typeof data === 'string') {
            const frame = JSON.parse(data)
            const endpoint = frame?.payload?.endpoint
            if (frame?.method === 'starhive' || typeof endpoint === 'string') {
              window.__starhiveRpcLog.push({
                method: typeof frame?.method === 'string' ? frame.method : null,
                endpoint: typeof endpoint === 'string' ? endpoint : null,
                at: Date.now(),
              })
            }
          }
        } catch {}
        return originalSend.call(this, data)
      }
      const originalFetch = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        let envelope = null
        try { envelope = init?.body ? JSON.parse(init.body) : null } catch {}
        const response = await originalFetch(input, init)
        const endpoint = envelope?.payload?.endpoint
        const method = typeof envelope?.method === 'string' ? envelope.method : null
        if (typeof endpoint === 'string') {
          window.__starhiveFetchLog.push({
            method,
            endpoint,
            payload: envelope?.payload?.payload ?? null,
            at: Date.now(),
          })
        } else if (method !== null && init?.method === 'POST') {
          window.__starhiveFetchLog.push({
            method,
            endpoint: null,
            payload: envelope?.payload ?? null,
            at: Date.now(),
          })
        }
        return response
      }
    })()`,
  })

  await client.send('Page.navigate', { url })
  const ready = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-rail] [data-starhive-action="new-conversation"]') && document.querySelector('[data-starhive-panel="starhive"] [data-starhive-chat]') && document.querySelector('[data-starhive-panel="starhive"] [data-starhive-view="todo"]'))`,
  )
  checks.push({ name: 'v3 shell ready (rail + chat column + ToDo)', ok: ready, value: ready })
  await dismissPreviewNotice()
  await sleep(300)

  // ---------------------------------------------------------- layout/routes
  await checkExpression('default hash is #/todo', `location.hash === '#/todo'`)
  await checkExpression(
    'exactly four workspace tabs in order',
    `(() => {
      const ids = Array.from(document.querySelectorAll('[data-starhive-tab]')).map((n) => n.getAttribute('data-starhive-tab'))
      return JSON.stringify(ids) === JSON.stringify(['todo', 'scenario', 'flow', 'device'])
    })()`,
  )
  await checkExpression(
    'ToDo tab is current by default',
    `document.querySelector('[data-starhive-tab="todo"]')?.getAttribute('aria-current') === 'page'`,
  )
  await checkExpression(
    'stock sidebar is hidden by CSS',
    `(() => {
      const node = document.querySelector('[data-slot="sidebar"]')
      return node !== null && getComputedStyle(node).display === 'none'
    })()`,
  )
  await checkExpression(
    'stock main conversation is not mounted',
    `document.querySelector('[data-slot="main"] [data-slot="main.conversation"]') === null`,
  )
  await checkExpression('old overlay topbar is gone', `document.querySelector('[data-starhive-topbar]') === null`)
  await checkExpression(
    'no main/sub conversation switch',
    `document.querySelector('[data-starhive-conv-mode]') === null && document.querySelectorAll('[data-starhive-conv-mode]').length === 0`,
  )
  await checkExpression(
    'no terminal entry or xterm DOM',
    `document.querySelector('[data-starhive-terminal]') === null
      && document.querySelector('[data-starhive-view="term"]') === null
      && document.querySelector('.xterm') === null`,
  )
  await checkExpression(
    'chat column is 25% of the work area',
    `(() => {
      const work = document.querySelector('[data-starhive-work]')
      const chat = document.querySelector('[data-starhive-chat]')
      if (work === null || chat === null) return false
      const w = work.getBoundingClientRect().width
      const c = chat.getBoundingClientRect().width
      return w > 0 && c >= 260 && Math.abs(c / w - 0.25) < 0.02
    })()`,
  )
  await checkExpression(
    'rail is 56px wide',
    `(() => {
      const rail = document.querySelector('[data-starhive-rail]')
      return rail !== null && Math.abs(rail.getBoundingClientRect().width - 56) < 1
    })()`,
  )
  await click('[data-starhive-action="open-settings"]')
  const settingsMenu = await waitUntil(
    `document.querySelectorAll('[data-starhive-settings-item]').length === 2`,
  )
  checks.push({ name: 'settings menu has two placeholder items', ok: settingsMenu, value: settingsMenu })
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))')

  // ------------------------------------------------------------- ToDo group
  await checkExpression(
    'seven subject group chips, roadmap selected',
    `(() => {
      const chips = Array.from(document.querySelectorAll('[data-starhive-todo-group-tab]'))
      const ids = chips.map((n) => n.getAttribute('data-starhive-todo-group-tab'))
      const expected = ['device','agent','scenario','project','roadmap','review','system']
      return JSON.stringify(ids) === JSON.stringify(expected)
        && document.querySelector('[data-starhive-todo-group-tab="roadmap"]')?.getAttribute('aria-pressed') === 'true'
    })()`,
  )
  const roadmapReady = await waitUntil(
    `document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo]').length === 20`,
  )
  checks.push({ name: 'roadmap group renders all 20 seeded rows', ok: roadmapReady, value: roadmapReady })
  await checkExpression(
    'every roadmap row has the starhive-dev scene badge',
    `(() => {
      const rows = Array.from(document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo]'))
      return rows.length === 20 && rows.every((row) => row.querySelector('[data-starhive-todo-scenario="scn_starhive_dev"]') !== null)
    })()`,
  )
  await checkExpression(
    'every roadmap row shows 未关联 Flow (no invented flow)',
    `(() => {
      const rows = Array.from(document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo]'))
      return rows.length === 20 && rows.every((row) => row.querySelector('[data-starhive-todo-flow="unlinked"]') !== null)
    })()`,
  )
  await checkExpression(
    '20 rows split into 14 proposed + 1 deferred + 5 delivered',
    `(() => {
      const proposed = document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo-status="proposed"] [data-starhive-todo]').length
      const deferred = document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo-status="deferred"] [data-starhive-todo]').length
      const delivered = document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo-status="delivered"] [data-starhive-todo]').length
      return proposed === 14 && deferred === 1 && delivered === 5
    })()`,
  )
  await checkExpression(
    'delivered rows have no decision actions',
    `(() => {
      const rows = Array.from(document.querySelectorAll('[data-starhive-todo-group="roadmap"] [data-starhive-todo][data-todo-delivered="true"]'))
      return rows.length === 5 && rows.every((row) => row.querySelector('[data-starhive-action^="todo-"]') === null)
    })()`,
  )
  await checkExpression(
    'roadmap count starts at 20 / 20',
    `(document.querySelector('[data-starhive-todo-count]')?.textContent ?? '').includes('显示 20 / 20')`,
  )

  // ---------------------------------------------- light theme + contrast
  await checkExpression(
    'shell uses the light color scheme',
    `!getComputedStyle(document.querySelector('.sh-shell')).colorScheme.includes('dark')`,
  )
  await checkExpression(
    'embedded conversation uses the stock light bg-base',
    `(() => {
      const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
      if (embed === null) return false
      const bg = getComputedStyle(embed).backgroundColor
      const parsed = /rgba?\\(([^)]+)\\)/.exec(bg)
      if (parsed === null) return false
      const [r, g, b] = parsed[1].split(/[\\s,/]+/).filter(Boolean).map(Number)
      return r >= 250 && g >= 250 && b >= 250
    })()`,
  )
  const contrastProbe = await evaluate(`(() => {
    const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
    if (embed === null) return null
    const holder = document.createElement('div')
    holder.setAttribute('data-v3-contrast-probe', '')
    holder.innerHTML = '<p class="Y0dWHa_markdownPayload">primary probe</p><p class="wSkVaW_crumb">tertiary probe</p>'
    embed.append(holder)
    const colorOf = (node, pseudo) => (node === null ? null : getComputedStyle(node, pseudo ?? null).color)
    const backgroundOf = (node) => {
      let current = node
      while (current !== null) {
        const background = getComputedStyle(current).backgroundColor
        if (background !== 'rgba(0, 0, 0, 0)' && background !== 'transparent') return background
        current = current.parentElement
      }
      return 'rgb(255, 255, 255)'
    }
    const entry = (node) => (node === null ? null : { color: colorOf(node), bg: backgroundOf(node) })
    const stockPrimary = holder.querySelector('.Y0dWHa_markdownPayload')
    const stockTertiary = holder.querySelector('.wSkVaW_crumb')
    const primary = document.querySelector('.sh-button-primary')
    const activeCount = document.querySelector('[data-starhive-todo-group-tab][aria-pressed="true"] .sh-count')
    const result = {
      embedBackground: getComputedStyle(embed).backgroundColor,
      embedTertiary: getComputedStyle(embed).getPropertyValue('--dsw-alias-label-tertiary').trim(),
      stockPrimary: entry(stockPrimary),
      stockTertiary: entry(stockTertiary),
      rowTitle: entry(document.querySelector('[data-starhive-todo-group="roadmap"] [data-starhive-todo] h3')),
      intro: entry(document.querySelector('.sh-todo-intro')),
      meta: entry(document.querySelector('.sh-todo-meta')),
      badge: entry(document.querySelector('.sh-badge')),
      primaryBackground: primary === null ? null : getComputedStyle(primary).backgroundColor,
      primaryColor: primary === null ? null : getComputedStyle(primary).color,
      activeCount: entry(activeCount),
    }
    holder.remove()
    return result
  })()`)
  if (contrastProbe === null) {
    check('light contrast probe injected into the embedded slot', false, null)
  } else {
    check(
      'embedded stock tertiary override resolves to #6c6c74',
      contrastProbe.embedTertiary === '#6c6c74',
      contrastProbe.embedTertiary,
    )
    check(
      'embedded stock tertiary text is exactly #6c6c74',
      contrastProbe.stockTertiary !== null && isRgb(contrastProbe.stockTertiary.color, [108, 108, 116]),
      contrastProbe.stockTertiary,
    )
    const bodyChecks = [
      ['ToDo row title', contrastProbe.rowTitle],
      ['embedded stock primary text', contrastProbe.stockPrimary],
    ]
    for (const [label, entry] of bodyChecks) {
      const ratio = ratioOf(entry)
      check(`${label} contrast >= 7`, ratio !== null && ratio >= 7, {
        ratio,
        ...entry,
      })
    }
    const smallChecks = [
      ['ToDo intro', contrastProbe.intro],
      ['ToDo meta', contrastProbe.meta],
      ['ToDo badge', contrastProbe.badge],
      ['embedded stock tertiary text', contrastProbe.stockTertiary],
      ['active group count', contrastProbe.activeCount],
    ]
    for (const [label, entry] of smallChecks) {
      const ratio = ratioOf(entry)
      check(`${label} contrast >= 4.5`, ratio !== null && ratio >= 4.5, {
        ratio,
        ...entry,
      })
    }
    check(
      'primary button computed background is #3a3a40 (specificity fixed)',
      isRgb(contrastProbe.primaryBackground, [58, 58, 64]),
      contrastProbe.primaryBackground,
    )
    const primaryRatio = contrastRatio(contrastProbe.primaryColor, contrastProbe.primaryBackground)
    check('primary button label contrast >= 4.5', primaryRatio !== null && primaryRatio >= 4.5, {
      ratio: primaryRatio,
      color: contrastProbe.primaryColor,
      bg: contrastProbe.primaryBackground,
    })
  }
  await snapshot('todo-roadmap')

  // ------------------------------------------------------ roadmap filtering
  await click('[data-starhive-filter-flow="linked"]')
  const linkedEmpty = await waitUntil(
    `(document.querySelector('[data-starhive-todo-count]')?.textContent ?? '').includes('显示 0 / 20')
      && document.querySelector('[data-starhive-todo-empty]') !== null`,
  )
  checks.push({ name: 'linked-only filter yields 0 rows + explicit empty state', ok: linkedEmpty, value: linkedEmpty })
  await click('[data-starhive-filter-flow="unlinked"]')
  const bothFlow = await waitUntil(
    `(document.querySelector('[data-starhive-todo-count]')?.textContent ?? '').includes('显示 20 / 20')`,
  )
  checks.push({ name: 'unlinked + linked (same-dimension OR) yields 20', ok: bothFlow, value: bothFlow })
  await click('[data-starhive-action="clear-filters"]')
  const cleared = await waitUntil(
    `(document.querySelector('[data-starhive-todo-count]')?.textContent ?? '').includes('显示 20 / 20')
      && document.querySelectorAll('[data-starhive-filter-flow][aria-pressed="true"], [data-starhive-filter-scene][aria-pressed="true"]').length === 0`,
  )
  checks.push({ name: 'clear filters restores 20 and resets chip state', ok: cleared, value: cleared })
  await click('[data-starhive-filter-scene="scn_starhive_dev"]')
  await waitUntil(`document.querySelector('[data-starhive-filter-scene="scn_starhive_dev"]')?.getAttribute('aria-pressed') === 'true'`)
  await checkExpression(
    'scene filter is a real starhive-dev chip and keeps 20',
    `(document.querySelector('[data-starhive-filter-scene="scn_starhive_dev"]')?.textContent ?? '').includes('starhive 开发')
      && (document.querySelector('[data-starhive-todo-count]')?.textContent ?? '').includes('显示 20 / 20')`,
  )
  await click('[data-starhive-filter-scene="scn_starhive_dev"]')

  // ------------------------------------- decisions still work (project group)
  const proposed = await apiCall('todo/propose', {
    subject: 'project:v3-web',
    subjectKind: 'project',
    title: 'v3 web decision flow',
    body: 'proposed by the v3 assertion',
    dedupKey: 'v3-web-project-todo',
  })
  const projectTodo = proposed?.ok === true ? proposed.value.todo : null
  check('todo/propose through the RPC bridge', projectTodo !== null, proposed)
  // The view loaded before this RPC proposal; refresh once so the project row
  // is present when its group chip is selected.
  await click('[data-starhive-view="todo"] [data-starhive-action="refresh"]')
  await sleep(400)
  await click('[data-starhive-todo-group-tab="project"]')
  const projectRowReady = await waitUntil(
    `document.querySelector('[data-starhive-todo-group="project"] [data-starhive-todo="${projectTodo?.id ?? ''}"]') !== null`,
  )
  checks.push({ name: 'project group shows the proposed Todo', ok: projectRowReady, value: projectRowReady })
  await click(`[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-action="todo-accept"]`)
  const accepted = await waitUntil(
    `(() => {
      const row = document.querySelector('[data-starhive-todo="${projectTodo?.id ?? ''}"]')
      return row !== null && row.getAttribute('data-todo-status') === 'accepted'
        && row.querySelector('[data-starhive-todo-dispatch]') !== null
    })()`,
  )
  checks.push({ name: 'accept → row accepted with dispatch form', ok: accepted, value: accepted })
  await setValue(
    `[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-todo-prompt]`,
    'v3 web dispatch prompt',
  )
  await click(`[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-action="todo-dispatch"]`)
  const dispatched = await waitUntil(
    `(() => {
      const notice = document.querySelector('[data-starhive-notice="ok"]')
      const row = document.querySelector('[data-starhive-todo="${projectTodo?.id ?? ''}"]')
      return notice !== null && notice.textContent.includes('已派发任务')
        && row !== null && row.querySelector('[data-starhive-todo-task]') !== null
    })()`,
  )
  checks.push({ name: 'dispatch creates a Task linked on the Todo row', ok: dispatched, value: dispatched })
  const mockSawDispatch = await (async () => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      if (mock.stats.dispatches.some((item) => item.prompt === 'v3 web dispatch prompt')) return true
      await sleep(100)
    }
    return false
  })()
  check('mock node received the Todo dispatch', mockSawDispatch, mockSawDispatch)
  let terminal = false
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const value = await evaluate(`(() => {
      const row = document.querySelector('[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-todo-task]')
      if (row === null) return false
      const status = row.getAttribute('data-task-status')
      return status === 'succeeded' || status === 'failed' || status === 'cancelled'
    })()`)
    if (value === true) {
      terminal = true
      break
    }
    await evaluate(`document.querySelector('[data-starhive-view="todo"] [data-starhive-action="refresh"]')?.click()`)
    await sleep(300)
  }
  check('linked Task reaches a terminal status', terminal, terminal)
  await click(`[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-action="todo-task-detail"]`)
  const detailLoaded = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-todo="${projectTodo?.id ?? ''}"] [data-starhive-task-detail] [data-starhive-audit]'))`,
  )
  checks.push({ name: 'task detail loads attempt timeline + audit', ok: detailLoaded, value: detailLoaded })
  await snapshot('todo-project-detail')

  // -------------------------------------------------- native-direct conversation
  await click('[data-starhive-todo-group-tab="roadmap"]')

  const nativeSession = () =>
    evaluate(`document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') ?? null`)
  const headerTitle = async () =>
    (await evaluate(`(document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim()`)) ?? ''
  const composerText = () =>
    evaluate(`(() => {
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      if (input === null) return ''
      return (input.innerText ?? input.textContent ?? '').trim()
    })()`)
  const chatText = () =>
    evaluate(`document.querySelector('[data-starhive-embed="conversation.content"]')?.innerText ?? ''`)
  const typeInComposer = async (value) => {
    const focused = await evaluate(`(() => {
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      if (input === null) return false
      input.focus()
      const range = document.createRange()
      range.selectNodeContents(input)
      range.collapse(false)
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
      return true
    })()`)
    if (focused !== true) return false
    await client.send('Input.insertText', { text: value })
    await sleep(200)
    return true
  }
  const sendNative = () =>
    evaluate(`(() => {
      const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
      if (embed === null) return false
      // The stock composer button label is localized; match the send verb.
      const pattern = /send|发送|送信|enviar|envoyer|senden|отправить/i
      const button = Array.from(embed.querySelectorAll('[data-conversation-region="composer"] button'))
        .find((node) => pattern.test(node.getAttribute('aria-label') ?? ''))
      if (button === undefined || button.disabled) return false
      button.click()
      return true
    })()`)
  const openHistory = async () => {
    await click('[data-starhive-session-picker]')
    return waitUntil(`document.querySelector('[data-starhive-session-history]') !== null`)
  }
  const closeHistory = async () => {
    await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))')
    await sleep(150)
  }
  const historyEntries = () =>
    evaluate(`Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => ({
      id: node.getAttribute('data-starhive-session-id'),
      title: (node.querySelector('strong')?.textContent ?? '').trim(),
      current: node.getAttribute('aria-current') === 'true',
      retain: Number(node.getAttribute('data-starhive-session-retain') ?? '0'),
      main: Number(node.getAttribute('data-starhive-session-main') ?? '0'),
    }))`)
  const historyIds = () =>
    evaluate(
      `Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id'))`,
    )
  const clickHistorySession = (id) =>
    evaluate(`(() => {
      const entry = Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]'))
        .find((node) => node.getAttribute('data-starhive-session-id') === ${JSON.stringify(id)})
      if (entry === undefined) return false
      entry.click()
      return true
    })()`)

  // The fresh harness boots through the stock restore path: the default
  // Workspace holds one blank native session, and the column binds it through
  // the explicit SessionProvider.
  const nativeReady = await waitUntil(`(() => {
    const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
    if (embed === null) return false
    const marker = embed.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session')
    const input = embed.querySelector('[data-composer-input]')
    return Boolean(marker) && input !== null && input.getAttribute('aria-disabled') !== 'true'
  })()`)
  checks.push({ name: 'native conversation content is bound and editable', ok: nativeReady, value: nativeReady })
  const sessionA = await nativeSession()
  checks.push({
    name: 'native session id is projected into the column',
    ok: typeof sessionA === 'string' && sessionA.length > 0,
    value: sessionA,
  })
  const initialTitle = await headerTitle()
  check('a restored blank native session reads 新会话', initialTitle === '新会话', initialTitle)

  // Network snapshot: from here on, the native chat must issue no starhive
  // conversation/task/transcript RPC. Assertion probes (tasks/list) are
  // filtered out below.
  const rpcStart = await evaluate(`(window.__starhiveRpcLog ?? []).length`)
  const fetchStart = await evaluate(`(window.__starhiveFetchLog ?? []).length`)
  const tasksBefore = await apiCall('tasks/list', {})
  const taskCountBefore = tasksBefore?.ok === true ? tasksBefore.value.length : -1

  const typedAlpha = await typeInComposer('alpha message from the v3 assertion')
  const composerHasAlpha = (await composerText()).includes('alpha message')
  checks.push({
    name: 'the stock composer accepts typed text',
    ok: typedAlpha === true && composerHasAlpha,
    value: await composerText(),
  })
  const sentAlpha = await sendNative()
  check('the stock send button submits the prompt', sentAlpha === true, sentAlpha)
  const alphaReply = await waitUntil(
    `(document.querySelector('[data-starhive-embed="conversation.content"]')?.innerText ?? '').includes('mock ok')`,
    25000,
  )
  check('the mock LLM streams the assistant reply into the chat', alphaReply, alphaReply)
  const alphaUser = (await chatText()).includes('alpha message')
  check('the chat renders the submitted user message', alphaUser, alphaUser)
  const autoTitled = await waitUntil(
    `(() => {
      const title = (document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim()
      return title.length > 0 && title !== '新会话'
    })()`,
    20000,
  )
  const titleA = await headerTitle()
  checks.push({ name: 'the native title provider auto-names the first prompt', ok: autoTitled, value: titleA })

  const tasksAfter = await apiCall('tasks/list', {})
  const taskCountAfter = tasksAfter?.ok === true ? tasksAfter.value.length : -1
  check(
    'the native chat creates no starhive Task',
    taskCountBefore >= 0 && taskCountAfter === taskCountBefore,
    { before: taskCountBefore, after: taskCountAfter },
  )
  const chatRpcEndpoints = await evaluate(
    `(window.__starhiveRpcLog ?? []).slice(${rpcStart}).filter((entry) => entry.method === 'starhive').map((entry) => entry.endpoint)`,
  )
  const chatFetchEndpoints = await evaluate(
    `(window.__starhiveFetchLog ?? []).slice(${fetchStart}).filter((entry) => entry.method === 'starhive' && entry.endpoint !== 'tasks/list').map((entry) => entry.endpoint)`,
  )
  const forbiddenEndpoints = [...chatRpcEndpoints, ...chatFetchEndpoints].filter(
    (endpoint) =>
      typeof endpoint === 'string' &&
      (endpoint === 'tasks/submit' ||
        endpoint.startsWith('conversations/') ||
        endpoint.startsWith('transcript/')),
  )
  check(
    'native chat issues zero starhive conversation/task/transcript RPC calls',
    forbiddenEndpoints.length === 0,
    { rpc: chatRpcEndpoints, fetch: chatFetchEndpoints },
  )

  // "+" creates exactly one native session even when clicked repeatedly; the
  // in-flight guard is synchronous.
  await openHistory()
  await waitUntil(
    `document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]').length >= 1`,
  )
  const entriesBefore = await historyEntries()
  await closeHistory()
  await evaluate(`(() => {
    const button = document.querySelector('[data-starhive-action="new-conversation"]')
    if (button === null) return false
    button.click()
    button.click()
    button.click()
    return true
  })()`)
  const createdB = await waitUntil(
    `(() => {
      const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
      const marker = embed?.querySelector('[data-conversation-session]')?.getAttribute('data-conversation-session')
      const title = (document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim()
      const input = embed?.querySelector('[data-composer-input]')
      return Boolean(marker) && marker !== ${JSON.stringify(sessionA)} && title === '新会话'
        && input !== null && input.getAttribute('aria-disabled') !== 'true'
    })()`,
    25000,
  )
  const sessionB = await nativeSession()
  checks.push({
    name: 'three rapid + clicks create exactly one native session (in-flight guard)',
    ok: createdB && typeof sessionB === 'string' && sessionB !== sessionA,
    value: sessionB,
  })
  await openHistory()
  const listGrew = await waitUntil(
    `document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]').length === ${entriesBefore.length + 1}`,
  )
  const entriesAfterCreate = await historyEntries()
  checks.push({
    name: '+ adds exactly one row to the native session list',
    ok: listGrew,
    value: { before: entriesBefore.length, after: entriesAfterCreate.length },
  })
  const selectedNew = entriesAfterCreate.filter((entry) => entry.current).map((entry) => entry.id)
  check(
    'the newly created native session is the selected row',
    selectedNew.length === 1 && selectedNew[0] === sessionB,
    selectedNew,
  )
  await closeHistory()

  // Rename B before its first prompt: the manual title must pin the native
  // title provider for the later turn.
  await click('[data-starhive-action="rename-conversation"]')
  await waitUntil(`Boolean(document.querySelector('[data-starhive-rename-input]'))`)
  await setValue('[data-starhive-rename-input]', '手动标题')
  await sleep(150)
  const renameValueBefore = await evaluate(
    `document.querySelector('[data-starhive-rename-input]')?.value ?? null`,
  )
  await evaluate(
    `document.querySelector('[data-starhive-rename-input]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`,
  )
  const renamedB = await waitUntil(
    `(document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim() === '手动标题'`,
  )
  const renameDiagnostic = await evaluate(`(() => ({
    title: (document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim(),
    input: document.querySelector('[data-starhive-rename-input]')?.value ?? null,
    formOpen: document.querySelector('[data-starhive-rename-form]') !== null,
    notice: document.querySelector('[data-starhive-notice="error"]')?.textContent ?? null,
    before: ${JSON.stringify(renameValueBefore)},
  }))()`)
  checks.push({
    name: 'inline rename commits through the native session rename verb',
    ok: renamedB,
    value: renameDiagnostic,
  })
  const typedBeta = await typeInComposer('beta message from the v3 assertion')
  const sentBeta = typedBeta === true ? await sendNative() : false
  check('the second native session accepts a prompt', sentBeta === true, sentBeta)
  const betaReply = await waitUntil(
    `(document.querySelector('[data-starhive-embed="conversation.content"]')?.innerText ?? '').includes('beta message from the v3 assertion')
      && (document.querySelector('[data-starhive-embed="conversation.content"]')?.innerText ?? '').includes('mock ok')`,
    25000,
  )
  check('the second session shows its own streamed reply', betaReply, betaReply)
  await sleep(600)
  const titleBKept = await headerTitle()
  check('a manual rename is not overwritten by the native title provider', titleBKept === '手动标题', titleBKept)

  // A/B switching: header title and data-conversation-session follow the
  // native selection, and the unselected session's messages never leak in.
  await openHistory()
  const entriesForA = await historyEntries()
  const rowA = entriesForA.find((entry) => entry.id === sessionA)
  const clickedA = rowA === undefined ? false : await clickHistorySession(sessionA)
  const switchedA = await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionA)}`,
  )
  const titleOnA = await headerTitle()
  const textOnA = await chatText()
  check(
    'history click binds session A; header title matches the listed row',
    clickedA === true && switchedA && rowA !== undefined && titleOnA === rowA.title,
    { clickedA, switchedA, title: titleOnA, rowTitle: rowA?.title },
  )
  check(
    'session A shows its own reply and not session B messages',
    textOnA.includes('alpha message') && !textOnA.includes('beta message'),
    textOnA.slice(-200),
  )

  await openHistory()
  const entriesForB = await historyEntries()
  const rowB = entriesForB.find((entry) => entry.id === sessionB)
  const clickedB = rowB === undefined ? false : await clickHistorySession(sessionB)
  const switchedB = await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionB)}`,
  )
  await sleep(300)
  const titleOnB = await headerTitle()
  const textOnB = await chatText()
  check(
    'history click binds session B; manual title and listed row agree',
    clickedB === true && switchedB && titleOnB === '手动标题' && rowB?.title === '手动标题',
    { clickedB, switchedB, title: titleOnB, rowTitle: rowB?.title },
  )
  check(
    'session B keeps its own messages and no session A content',
    textOnB.includes('beta message') && !textOnB.includes('alpha message'),
    textOnB.slice(-200),
  )

  // Drafts are native per-session storage: switch away and back, then reload.
  await typeInComposer('draft beta')
  await sleep(250)
  await openHistory()
  await clickHistorySession(sessionA)
  await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionA)}`,
  )
  await typeInComposer('draft alpha')
  await sleep(250)
  await openHistory()
  await clickHistorySession(sessionB)
  await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionB)}`,
  )
  const betaDraftKept = await waitUntil(
    `(() => {
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      return input !== null && (input.innerText ?? input.textContent ?? '').includes('draft beta')
    })()`,
  )
  check('switching A → B restores B\'s native draft', betaDraftKept, await composerText())
  await openHistory()
  await clickHistorySession(sessionA)
  await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionA)}`,
  )
  const alphaDraftKept = await waitUntil(
    `(() => {
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      return input !== null && (input.innerText ?? input.textContent ?? '').includes('draft alpha')
    })()`,
  )
  check('switching B → A restores A\'s native draft', alphaDraftKept, await composerText())

  // Retain hygiene: repeated switching must leave at most one retained
  // starhiveChatColumn reference and exactly one mainView selection.
  await openHistory()
  const retention = await historyEntries()
  await closeHistory()
  const ours = retention.filter((entry) => entry.retain > 0)
  const maxRetain = retention.reduce((max, entry) => Math.max(max, entry.retain), 0)
  const mains = retention.filter((entry) => entry.main > 0)
  check(
    'repeated switching leaves no leaked retained references',
    maxRetain <= 1 && ours.length <= 1 && mains.length === 1 && mains[0]?.retain === 1,
    retention,
  )

  // Switching the right-hand view must not unmount or reset the chat column.
  await click('[data-starhive-tab="scenario"]')
  await waitUntil(`location.hash === '#/scenario' && Boolean(document.querySelector('[data-starhive-view="scenario"]'))`)
  await click('[data-starhive-tab="todo"]')
  await waitUntil(`location.hash === '#/todo' && Boolean(document.querySelector('[data-starhive-view="todo"]'))`)
  const domainKeptChat = await nativeSession()
  const domainKeptDraft = await composerText()
  check(
    'switching the right-hand view keeps the chat and draft mounted',
    domainKeptChat === sessionA && domainKeptDraft.includes('draft alpha'),
    { session: domainKeptChat, draft: domainKeptDraft },
  )

  // Reload: the native selection and the per-session draft both survive.
  await client.send('Page.reload', { ignoreCache: true })
  const shellRestored = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-chat]'))`,
  )
  checks.push({ name: 'shell remounts after reload', ok: shellRestored, value: shellRestored })
  await dismissPreviewNotice()
  const restoredA = await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionA)}`,
    25000,
  )
  check('reload restores the last native session selection', restoredA, await nativeSession())
  const reloadedDraft = await waitUntil(
    `(() => {
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      return input !== null && (input.innerText ?? input.textContent ?? '').includes('draft alpha')
    })()`,
    15000,
  )
  check('reload restores the session draft from native storage', reloadedDraft, await composerText())

  // ------------------------------------------------- blank-session auto-cleanup
  // A completely empty native Session is archived when the user leaves it.
  // DSH has no Session delete verb, so Workspace archive is the strongest
  // public removal; this column filters archived ids out of the picker, which
  // is the visual deletion the user asked for. The stock UI only ever reuses
  // one blank, so the two-blank probe creates them through the native create
  // verb; both must still be switchable through the picker.
  const workspaceInit = await nativeCall('workspace/initializeDefault')
  const cleanupWorkspaceId =
    workspaceInit?.ok === true ? workspaceInit.value?.workspace?.workspaceId : undefined
  check(
    'native workspace resolves for blank-session probes',
    typeof cleanupWorkspaceId === 'string' && cleanupWorkspaceId.length > 0,
    workspaceInit,
  )
  const createdC = await nativeCall('session/create', {
    request: { workspaceId: cleanupWorkspaceId },
  })
  const createdD = await nativeCall('session/create', {
    request: { workspaceId: cleanupWorkspaceId },
  })
  const blankC = createdC?.ok === true ? createdC.value?.sessionId : undefined
  const blankD = createdD?.ok === true ? createdD.value?.sessionId : undefined
  check(
    'two blank native sessions are created for the cleanup probe',
    typeof blankC === 'string' && typeof blankD === 'string' && blankC !== blankD,
    { createdC, createdD },
  )

  const markerIs = (id) =>
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(id)}`
  const settledPhase =
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-content-phase]')?.getAttribute('data-content-phase') === 'active'`

  await openHistory()
  const blanksListed = await waitUntil(
    `(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id')))
      return ids.has(${JSON.stringify(blankC)}) && ids.has(${JSON.stringify(blankD)})
    })()`,
    15000,
  )
  check('both blank sessions reach the picker list', blanksListed, { blankC, blankD })

  // Leave session A (it has messages) for the first blank: A must survive.
  const clickedC = await clickHistorySession(blankC)
  const selectedC = await waitUntil(markerIs(blankC), 15000)
  await waitUntil(settledPhase, 15000)
  await openHistory()
  const afterLeaveA = await historyIds()
  check(
    'a session with messages survives being left',
    clickedC === true && selectedC && afterLeaveA.includes(sessionA),
    { clickedC, selectedC, afterLeaveA },
  )

  // Leave the first blank for the second blank: C must be archived away.
  const clickedD = await clickHistorySession(blankD)
  const selectedD = await waitUntil(`${markerIs(blankD)} && ${settledPhase}`, 15000)
  await openHistory()
  const cleanedC = await waitUntil(
    `(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id')))
      return !ids.has(${JSON.stringify(blankC)}) && ids.has(${JSON.stringify(blankD)}) && ids.has(${JSON.stringify(sessionA)})
    })()`,
    15000,
  )
  const afterPickerCleanup = await historyEntries()
  check(
    'leaving a blank session through the picker removes it from the list',
    clickedD === true && selectedD && cleanedC && afterPickerCleanup.every((entry) => entry.id !== blankC),
    { clickedD, selectedD, cleanedC, entries: afterPickerCleanup.map((entry) => entry.id) },
  )
  await closeHistory()

  // An unsent native draft is not a turn: the Host still reports the Session
  // as blank, so cleanup must consult the stock draft document and keep it.
  const draftTyped = await typeInComposer('unsent blank draft probe')
  const draftPersisted = await waitUntil(
    `(() => {
      const raw = localStorage.getItem('dsh.conversation.' + ${JSON.stringify(blankD)})
      if (raw === null) return false
      try {
        const stored = JSON.parse(raw)
        const draft = stored?.draft
        const text = typeof draft === 'string' ? draft : (draft?.text ?? '')
        return text.includes('unsent blank draft probe')
      } catch {
        return false
      }
    })()`,
    10000,
  )
  const createdG = await nativeCall('session/create', {
    request: { workspaceId: cleanupWorkspaceId },
  })
  const blankG = createdG?.ok === true ? createdG.value?.sessionId : undefined
  await openHistory()
  const gListed = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-session-history] [data-starhive-session-id="' + ${JSON.stringify(blankG)} + '"]'))`,
    15000,
  )
  const clickedG = gListed ? await clickHistorySession(blankG) : false
  const selectedG = await waitUntil(`${markerIs(blankG)} && ${settledPhase}`, 15000)
  await openHistory()
  const draftKept = await waitUntil(
    `(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id')))
      return ids.has(${JSON.stringify(blankD)}) && ids.has(${JSON.stringify(blankG)})
    })()`,
    15000,
  )
  check(
    'a blank session with an unsent native draft survives being left',
    draftTyped === true && draftPersisted && clickedG === true && selectedG && draftKept,
    { draftTyped, draftPersisted, clickedG, selectedG, draftKept },
  )

  // "+" from a blank Session: the new Session is selected before the old
  // blank one is cleaned, so the flow never waits on the archive call.
  await closeHistory()
  await evaluate(`(() => {
    const button = document.querySelector('[data-starhive-action="new-conversation"]')
    if (button === null) return false
    button.click()
    return true
  })()`)
  const createdE = await waitUntil(
    `(() => {
      const marker = document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session')
      const title = (document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim()
      return typeof marker === 'string' && marker !== ${JSON.stringify(blankG)} && title === '新会话'
    })()`,
    25000,
  )
  const sessionE = await nativeSession()
  await openHistory()
  const cleanedG = await waitUntil(
    `(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id')))
      return !ids.has(${JSON.stringify(blankG)}) && ids.has(${JSON.stringify(sessionE)})
    })()`,
    15000,
  )
  check(
    '"+" from a blank session removes the previous blank from the list',
    createdE && cleanedG,
    { createdE, sessionE, cleanedG },
  )

  // A running Session must never be archived: the Host would refuse with
  // `workspace/session-active`. The mock's slow model keeps the probe
  // deterministically running while the user leaves it; select it through the
  // stock model menu so the client applies the same session-local choice.
  const modelMenuOpened = await evaluate(`(() => {
    const trigger = document.querySelector('[data-slot="conversation.input.model"] button')
    if (trigger === null) return false
    trigger.click()
    return true
  })()`)
  const modelMenuReady = await waitUntil(
    `document.querySelector('[role="menuitem"]') !== null || document.querySelector('[data-model-id="group/slow"]') !== null`,
    10000,
  )
  // A selected model opens the root pane ("Model" cell); drill into the list.
  const modelCellClicked = await evaluate(`(() => {
    const cell = Array.from(document.querySelectorAll('[role="menuitem"]'))
      .find((node) => /model|模型/i.test(node.textContent ?? ''))
    if (cell === undefined) return false
    cell.click()
    return true
  })()`)
  const slowItemShown = await waitUntil(
    `Boolean(document.querySelector('[data-model-id="group/slow"]'))`,
    10000,
  )
  const slowItemClicked =
    slowItemShown === true
      ? await evaluate(`(() => {
          const node = document.querySelector('[data-model-id="group/slow"]')
          const item = node?.closest('[role="menuitemradio"]') ?? node
          if (item === null || item === undefined) return false
          item.click()
          return true
        })()`)
      : false
  const slowModelApplied = await waitUntil(
    `Boolean(document.querySelector('[data-slot="conversation.input.model"] [data-model-id="group/slow"]'))`,
    10000,
  )
  check(
    'the running probe selects the slow mock model',
    modelMenuOpened === true && modelMenuReady && slowItemClicked === true && slowModelApplied,
    { modelMenuOpened, modelMenuReady, modelCellClicked, slowItemShown, slowItemClicked, slowModelApplied },
  )
  const typedRunning = await typeInComposer('running guard probe from the v3 assertion')
  const sentRunning = typedRunning === true ? await sendNative() : false
  const runningNow = await waitUntil(
    `(document.querySelector('.sh-chat-head small')?.textContent ?? '').includes('运行中')`,
    10000,
  )
  await openHistory()
  const clickedBackA = await clickHistorySession(sessionA)
  const backOnA = await waitUntil(markerIs(sessionA), 15000)
  await openHistory()
  const runningKept = await waitUntil(
    `(() => {
      const ids = new Set(Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-id]')).map((node) => node.getAttribute('data-starhive-session-id')))
      return ids.has(${JSON.stringify(sessionE)})
    })()`,
    15000,
  )
  check(
    'a running session survives being left',
    sentRunning === true && runningNow && clickedBackA === true && backOnA && runningKept,
    { typedRunning, sentRunning, runningNow, clickedBackA, backOnA, runningKept },
  )
  await closeHistory()
  // Stop the slow turn so no request outlives the evidence run.
  await nativeCall('session/cancel', { request: { sessionId: sessionE } })

  // ------------------------------------------- session management (v6, docs/21 §1.3)
  // The session-management control endpoints are real (sm-projects/*,
  // sessions-managed/list, session-project/set, clock-reset/record); native
  // pin / archive / unarchive run through the Host and are asserted through
  // the fetch recorder.
  await checkExpression(
    'rail exposes exactly the three session-management zones',
    `(() => {
      const ids = Array.from(document.querySelectorAll('[data-starhive-rail-zone]')).map((node) => node.getAttribute('data-starhive-rail-zone'))
      return JSON.stringify(ids) === JSON.stringify(['chat', 'project', 'archive'])
        && document.querySelector('[data-starhive-rail-zone="chat"]')?.getAttribute('aria-pressed') === 'true'
    })()`,
  )
  const managedListCalled = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'sessions-managed/list')`,
  )
  check('the left column reads the sessions-managed projection', managedListCalled, managedListCalled)
  await click('[data-starhive-rail-zone="project"]')
  const projectZone = await waitUntil(
    `document.querySelector('[data-starhive-zone="project"]') !== null && document.querySelector('[data-starhive-embed="conversation.content"]') === null`,
  )
  check('project rail switches the left column to the project list', projectZone, projectZone)
  await click('[data-starhive-rail-zone="archive"]')
  const archiveZone = await waitUntil(`document.querySelector('[data-starhive-zone="archive"]') !== null`)
  check('archive rail switches the left column to the archive list', archiveZone, archiveZone)
  await click('[data-starhive-rail-zone="chat"]')
  const chatZone = await waitUntil(
    `document.querySelector('[data-starhive-session-picker]') !== null && document.querySelector('[data-starhive-embed="conversation.content"]') !== null`,
  )
  check('chat rail returns to the conversation column', chatZone, chatZone)

  await openHistory()
  const rowMetrics = await waitUntil(`(() => {
    const rows = Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-row]'))
    if (rows.length === 0) return false
    return rows.every((row) => {
      const height = row.getBoundingClientRect().height
      return height >= 25 && height <= 27
    })
  })()`)
  check(
    'session rows use the flat 26px single-line rhythm',
    rowMetrics,
    await evaluate(
      `Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-row]')).map((row) => row.getBoundingClientRect().height)`,
    ),
  )
  const noSelectedFx = await evaluate(`(() => {
    const row = Array.from(document.querySelectorAll('[data-starhive-session-history] [data-starhive-session-row]'))
      .find((node) => node.querySelector('[aria-current="true"]') !== null)
    if (row === undefined) return null
    const background = getComputedStyle(row).backgroundColor
    return { background, transparent: background === 'rgba(0, 0, 0, 0)' || background === 'transparent' }
  })()`)
  check(
    'the current session row has no selected background',
    noSelectedFx !== null && noSelectedFx.transparent,
    noSelectedFx,
  )

  const timeProbe = await evaluate(`(() => {
    const row = document.querySelector('[data-starhive-session-row="' + ${JSON.stringify(sessionA)} + '"]')
    if (row === null) return null
    const epoch = Number(row.getAttribute('data-starhive-time'))
    if (!Number.isFinite(epoch)) return null
    const date = new Date(epoch)
    const pad = (value) => String(value).padStart(2, '0')
    return {
      shownDate: row.querySelector('[data-starhive-session-date]')?.textContent ?? '',
      expectedDate: date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()),
      expectedTime: pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes()),
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    }
  })()`)
  check(
    'session date tag renders the browser-local date',
    timeProbe !== null && timeProbe.zone === 'Asia/Shanghai' && timeProbe.shownDate === timeProbe.expectedDate,
    timeProbe,
  )
  const headerTime = await text('[data-starhive-session-picker] small')
  check(
    'session header shows the browser-local time',
    timeProbe !== null && headerTime.includes(timeProbe.expectedTime),
    { headerTime, expected: timeProbe?.expectedTime },
  )

  const clipboardInstalled = await evaluate(`(() => {
    window.__copiedText = null
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async (text) => { window.__copiedText = text } },
      })
      return true
    } catch {
      return false
    }
  })()`)
  await click(`[data-starhive-session-copy="${sessionA}"]`)
  const copied = await waitUntil(`window.__copiedText === ${JSON.stringify(sessionA)}`)
  const copyToast = await waitUntil(
    `(document.querySelector('[data-starhive-toast]')?.textContent ?? '').includes('已复制会话 ID')`,
  )
  check(
    'row copy writes the session id to the clipboard',
    clipboardInstalled === true && copied && copyToast,
    { clipboardInstalled, copied, copyToast },
  )

  const clipboardFails = await evaluate(`(() => {
    try {
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: { writeText: async () => { throw new Error('denied') } },
      })
      return true
    } catch {
      return false
    }
  })()`)
  await click(`[data-starhive-session-copy="${sessionA}"]`)
  const copyFallback = await waitUntil(`(() => {
    const input = document.querySelector('[data-starhive-copy-fallback-input]')
    return input !== null && input.value === ${JSON.stringify(sessionA)}
  })()`)
  check(
    'copy falls back to a readonly dialog when the clipboard is denied',
    clipboardFails === true && copyFallback,
    copyFallback,
  )
  await evaluate('document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))')
  await sleep(150)
  // Escape also closes the history popover (both listeners share the key).
  await openHistory()

  await click(`[data-starhive-session-star="${sessionA}"]`)
  const pinnedOn = await waitUntil(`(() => {
    const button = document.querySelector('[data-starhive-session-star="${sessionA}"]')
    if (button === null || button.getAttribute('aria-pressed') !== 'true') return false
    return button.querySelector('svg')?.classList.contains('on') === true
  })()`)
  const pinCalled = await evaluate(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.method === 'workspace/pinSession')`,
  )
  const starFill = await evaluate(`(() => {
    const svg = document.querySelector('[data-starhive-session-star="${sessionA}"] svg')
    return svg === null ? null : getComputedStyle(svg).fill
  })()`)
  check(
    'star toggle pins natively and lights the gold star',
    pinnedOn && pinCalled && /rgb\\(224, 170, 0\\)|224, 170, 0/.test(starFill ?? ''),
    { pinnedOn, pinCalled, starFill },
  )
  await click(`[data-starhive-session-star="${sessionA}"]`)
  const unpinned = await waitUntil(`(() => {
    const button = document.querySelector('[data-starhive-session-star="${sessionA}"]')
    return button !== null && button.getAttribute('aria-pressed') === 'false'
  })()`)
  const clockUnstar = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'clock-reset/record' && entry.payload?.nativeSessionId === ${JSON.stringify(sessionA)} && entry.payload?.kind === 'unstar')`,
  )
  const unpinCalled = await evaluate(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.method === 'workspace/unpinSession')`,
  )
  check(
    'unstar unpins natively and records the 7-day clock reset',
    unpinned && clockUnstar && unpinCalled,
    { unpinned, clockUnstar, unpinCalled },
  )

  // ---------------------------------------------------------------- projects
  await closeHistory()
  await click('[data-starhive-rail-zone="project"]')
  await waitUntil(`document.querySelector('[data-starhive-zone="project"]') !== null`)
  await click('[data-starhive-action="project-new"]')
  const projectModal = await waitUntil(`document.querySelector('[data-starhive-project-name-input]') !== null`)
  await setValue('[data-starhive-project-name-input]', '客户端整理')
  await click('[data-starhive-project-save]')
  const projectCreated = await waitUntil(
    `(document.querySelector('[data-starhive-project] .sh-project-name strong')?.textContent ?? '') === '客户端整理'`,
  )
  const projectId = await evaluate(
    `document.querySelector('[data-starhive-project]')?.getAttribute('data-starhive-project') ?? null`,
  )
  const upsertCalled = await evaluate(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'sm-projects/upsert' && entry.payload?.name === '客户端整理')`,
  )
  check(
    'project create calls projects/upsert and renders the accordion row',
    projectModal && projectCreated && typeof projectId === 'string' && upsertCalled,
    { projectModal, projectCreated, projectId, upsertCalled },
  )
  const expandedAfterCreate = await evaluate(
    `document.querySelector('[data-starhive-project-toggle="${projectId}"]')?.getAttribute('aria-expanded') === 'true'`,
  )
  if (expandedAfterCreate !== true) await click(`[data-starhive-project-toggle="${projectId}"]`)
  const emptyMembers = await waitUntil(
    `(document.querySelector('[data-starhive-project-count="${projectId}"]')?.textContent ?? '').includes('0 个成员会话')
      && document.querySelector('[data-starhive-project-members="${projectId}"]') !== null`,
  )
  check('a new project starts with zero members', emptyMembers, emptyMembers)

  await click('[data-starhive-rail-zone="chat"]')
  await waitUntil(`document.querySelector('[data-starhive-session-picker]') !== null`)
  await openHistory()
  await click(`[data-starhive-session-more="${sessionA}"]`)
  await waitUntil(`document.querySelector('[data-starhive-action="session-set-project"]') !== null`)
  await click('[data-starhive-action="session-set-project"]')
  const pickModal = await waitUntil(`document.querySelector('[data-starhive-project-pick]') !== null`)
  const pickSet = await evaluate(`(() => {
    const select = document.querySelector('[data-starhive-project-pick]')
    if (select === null) return false
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set
    if (setter === undefined) return false
    setter.call(select, ${JSON.stringify(projectId)})
    select.dispatchEvent(new Event('change', { bubbles: true }))
    return true
  })()`)
  await click('[data-starhive-project-pick-save]')
  const memberSet = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'session-project/set' && entry.payload?.nativeSessionId === ${JSON.stringify(sessionA)} && entry.payload?.projectId === ${JSON.stringify(projectId)})`,
  )
  check(
    '加入项目 writes session-project/set for the session',
    pickModal && pickSet && memberSet,
    { pickModal, pickSet, memberSet },
  )

  await click('[data-starhive-rail-zone="project"]')
  const expandedForMembers = await evaluate(
    `document.querySelector('[data-starhive-project-toggle="${projectId}"]')?.getAttribute('aria-expanded') === 'true'`,
  )
  if (expandedForMembers !== true) await click(`[data-starhive-project-toggle="${projectId}"]`)
  const memberVisible = await waitUntil(`(() => {
    const article = document.querySelector('[data-starhive-project="${projectId}"]')
    if (article === null) return false
    const count = article.querySelector('[data-starhive-project-count]')?.textContent ?? ''
    if (!count.includes('1 个成员会话')) return false
    const member = article.querySelector('[data-starhive-project-members] [data-starhive-session-row="${sessionA}"]')
    return member !== null && member.querySelector('[data-starhive-project-exempt]') !== null
  })()`)
  const memberDiagnostic = memberVisible
    ? null
    : await evaluate(`(() => {
        const article = document.querySelector('[data-starhive-project="${projectId}"]')
        return {
          projects: Array.from(document.querySelectorAll('[data-starhive-project]')).map((node) => node.getAttribute('data-starhive-project')),
          article: article === null ? null : article.outerHTML.slice(0, 2000),
          calls: window.__starhiveFetchLog ?? [],
        }
      })()`)
  check(
    'project members show the exemption badge and count',
    memberVisible,
    memberDiagnostic ?? memberVisible,
  )

  await click(`[data-starhive-project-more="${projectId}"]`)
  await waitUntil(`document.querySelector('[data-starhive-project-rename="${projectId}"]') !== null`)
  await click(`[data-starhive-project-rename="${projectId}"]`)
  await waitUntil(`document.querySelector('[data-starhive-project-name-input]') !== null`)
  await setValue('[data-starhive-project-name-input]', '客户端整理 v2')
  await click('[data-starhive-project-save]')
  const renamed = await waitUntil(
    `(document.querySelector('[data-starhive-project="${projectId}"] .sh-project-name strong')?.textContent ?? '') === '客户端整理 v2'`,
  )
  check('project rename updates the accordion row', renamed, renamed)
  await click(`[data-starhive-project-more="${projectId}"]`)
  await waitUntil(`document.querySelector('[data-starhive-project-delete="${projectId}"]') !== null`)
  await click(`[data-starhive-project-delete="${projectId}"]`)
  const deleted = await waitUntil(
    `document.querySelector('[data-starhive-project="${projectId}"]') === null`,
  )
  const deleteCalled = await evaluate(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'sm-projects/delete' && entry.payload?.projectId === ${JSON.stringify(projectId)})`,
  )
  check(
    'project delete calls projects/delete and removes the row',
    deleted && deleteCalled,
    { deleted, deleteCalled },
  )

  // ----------------------------------------------------------- manual archive
  await click('[data-starhive-rail-zone="chat"]')
  await waitUntil(`document.querySelector('[data-starhive-session-picker]') !== null`)
  await openHistory()
  await click(`[data-starhive-session-more="${sessionA}"]`)
  await waitUntil(`document.querySelector('[data-starhive-action="session-archive"]') !== null`)
  await click('[data-starhive-action="session-archive"]')
  const archiveCalled = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.method === 'workspace/archiveSession')`,
  )
  const jumped = await waitUntil(
    `(() => {
      const marker = document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session')
      const title = (document.querySelector('[data-starhive-session-title]')?.textContent ?? '').trim()
      return typeof marker === 'string' && marker !== ${JSON.stringify(sessionA)} && title === '新会话'
    })()`,
    25000,
  )
  check(
    'one-step archive archives natively and jumps to a new session',
    archiveCalled && jumped,
    { archiveCalled, jumped },
  )
  await openHistory()
  const goneFromChat = await waitUntil(
    `document.querySelector('[data-starhive-session-row="${sessionA}"]') === null`,
  )
  check('the archived session leaves the chat list', goneFromChat, goneFromChat)
  await closeHistory()

  // --------------------------------------------------------- archive zone
  await click('[data-starhive-rail-zone="archive"]')
  const archivedListed = await waitUntil(
    `document.querySelector('[data-starhive-archive-row="${sessionA}"]') !== null`,
  )
  const archiveCount = await text('[data-starhive-archive-count]')
  check(
    'the archived session is listed in the archive zone',
    archivedListed && archiveCount.includes('个会话'),
    { archivedListed, archiveCount },
  )
  await click(`[data-starhive-archive-open="${sessionA}"]`)
  const readonly = await waitUntil(
    `(() => {
      const note = document.querySelector('[data-starhive-archive-note]')
      const embed = document.querySelector('[data-starhive-embed="conversation.content"]')
      if (note === null || embed === null) return false
      if (!note.textContent.includes('已归档 · 只读')) return false
      if (embed.getAttribute('data-starhive-readonly') !== 'true') return false
      const composer = embed.querySelector('[data-conversation-region="composer"]')
      return composer === null || getComputedStyle(composer).display === 'none'
    })()`,
    20000,
  )
  check('opening an archived session is read-only with the composer hidden', readonly, readonly)
  const archivedTranscript = await waitUntil(
    `(document.querySelector('[data-starhive-embed="conversation.content"]')?.innerText ?? '').includes('alpha message from the v3 assertion')`,
    20000,
  )
  check('the archived transcript stays readable', archivedTranscript, archivedTranscript)
  await click('[data-starhive-action="archive-restore"]')
  const restoreCalled = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.method === 'workspace/unarchiveSession')`,
  )
  const restoreClock = await waitUntil(
    `(window.__starhiveFetchLog ?? []).some((entry) => entry.endpoint === 'clock-reset/record' && entry.payload?.nativeSessionId === ${JSON.stringify(sessionA)} && entry.payload?.kind === 'restore')`,
  )
  const restoredOnA = await waitUntil(
    `document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-session]')?.getAttribute('data-conversation-session') === ${JSON.stringify(sessionA)}`,
    25000,
  )
  check(
    'restore unarchives natively, records the clock reset and reopens the session',
    restoreCalled && restoreClock && restoredOnA,
    { restoreCalled, restoreClock, restoredOnA },
  )
  await click('[data-starhive-rail-zone="archive"]')
  const archiveEmpty = await waitUntil(
    `document.querySelector('[data-starhive-archive-row="${sessionA}"]') === null`,
  )
  check('a restored session leaves the archive zone', archiveEmpty, archiveEmpty)
  await click('[data-starhive-rail-zone="chat"]')
  await waitUntil(`document.querySelector('[data-starhive-session-picker]') !== null`)

  // No self-built chat surface: the stock composer chain (send/approval/stop)
  // is the only one, and it is visible.
  await checkExpression(
    'no self-built composer, transcript or model menu DOM',
    `document.querySelector('[data-starhive-composer], [data-starhive-composer-input], [data-starhive-transcript], [data-starhive-model-pill], [data-starhive-model-menu], [data-starhive-last-task]') === null`,
  )
  await checkExpression(
    'the stock composer region is mounted and visible',
    `(() => {
      const region = document.querySelector('[data-starhive-embed="conversation.content"] [data-conversation-region="composer"]')
      const input = document.querySelector('[data-starhive-embed="conversation.content"] [data-composer-input]')
      return region !== null && input !== null && getComputedStyle(region).display !== 'none'
    })()`,
  )
  await checkExpression(
    'conversation column shows no implementation jargon',
    `(() => {
      const text = document.querySelector('[data-starhive-chat]')?.textContent ?? ''
      const jargon = ['web-conv', 'sessionRefs', 'nextSeq', 'transcript', 'conversations/open', 'tasks/submit', 'entry=direct']
      return jargon.every((term) => !text.includes(term))
    })()`,
  )
  await snapshot('conversation')
  // ------------------------------------------------------- three empty views
  for (const [tab, view, title] of [
    ['scenario', 'scenario', 'Scenario'],
    ['flow', 'flow', 'Flow'],
    ['device', 'device', 'Device'],
  ]) {
    // Device is a real region: the shell exposes `data-starhive-route`, while
    // the placeholder views keep their `data-starhive-view` marker.
    const selector =
      tab === 'device' ? '[data-starhive-route="device"]' : `[data-starhive-view="${view}"]`
    await click(`[data-starhive-tab="${tab}"]`)
    const mounted = await waitUntil(
      `location.hash === '#/${tab}' && Boolean(document.querySelector('${selector}'))`,
    )
    checks.push({ name: `${title} route shows its placeholder`, ok: mounted, value: mounted })
    if (tab === 'device') {
      // WP10 landed the real device workspace (three areas), not a placeholder.
      await checkExpression(
        'Device mounts the real device workspace region',
        `(() => {
          const node = document.querySelector('[data-starhive-route="device"]')
          return node !== null && node.querySelector('.sh-device') !== null
            && node.querySelector('.sh-device-main') !== null
            && node.querySelector('.sh-device-column') !== null
            && !(node.textContent ?? '').includes('待与用户讨论后设计')
        })()`,
      )
    } else {
      await checkExpression(
        `${title} is a plain 待讨论 placeholder`,
        `(() => {
          const node = document.querySelector('[data-starhive-view="${view}"]')
          return node !== null && (node.textContent ?? '').includes('待与用户讨论后设计')
            && node.querySelector('button') === null && node.querySelector('input') === null
        })()`,
      )
    }
    await snapshot(view)
  }
  await click('[data-starhive-tab="todo"]')
  await waitUntil(`location.hash === '#/todo'`)

  // --------------------------------------------------------- responsive shell
  for (const width of [1440, 1024, 800, 390]) {
    await client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await sleep(250)
    const noOverflow = await evaluate(
      `document.documentElement.scrollWidth <= ${width + 1}`,
    )
    check(`no horizontal overflow at ${width}px`, noOverflow, noOverflow)
    if (width <= 800) {
      const stacked = await evaluate(`(() => {
        const chat = document.querySelector('[data-starhive-chat]')
        const domain = document.querySelector('[data-starhive-domain]')
        if (chat === null || domain === null) return false
        return chat.getBoundingClientRect().top < domain.getBoundingClientRect().top
      })()`)
      check(`conversation-first stacked layout at ${width}px`, stacked, stacked)
    }
  }
  await client.send('Emulation.setDeviceMetricsOverride', {
    width: 1280,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  })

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
    projectTodoId: projectTodo?.id ?? null,
  }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  exitCode = report.pass ? 0 : 1
} catch (error) {
  console.error('v3-web-assert failed:', error)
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
