#!/usr/bin/env node
/**
 * Headless-Chromium R1 DOM assertion for the starhive web client (M0).
 *
 * The DSH web UI is a client-rendered React app; `curl` only sees the boot
 * HTML. This driver talks CDP directly over Node's built-in WebSocket so no
 * extra dependency (playwright/puppeteer) is required.
 *
 * Checks:
 *   - stock root/sidebar/main/rightbar anchors and stock conversation remain;
 *   - the injected starhive topbar (5 tabs) + keyed main panel are present;
 *   - no shadow root registration/artifact remains (`[data-starhive-shell]`,
 *     a `root` shadow registration with `priority`);
 *   - tab clicks and hash changes switch conversation ↔ starhive with the
 *     correct placeholder view, and zero slot errors are left behind;
 *   - `?starhive-error=1` renders the visible error card while the stock root
 *     survives.
 *
 * Usage:
 *   node scripts/rv2-dom-assert.mjs <url> [--json report.json]
 *     [--out dom.html] [--dom-dir dir] [--shot shot.png] [--shot-dir dir]
 *     [--wait-ms 15000] [--chrome path]
 *
 * Exit code 0 only when every check passes.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const url = args.shift()
if (!url) {
  console.error('usage: rv2-dom-assert.mjs <url> [--json f] [--out f] [--dom-dir d] [--shot f] [--shot-dir d] [--wait-ms n]')
  process.exit(2)
}

const opts = {
  json: null,
  out: null,
  domDir: null,
  shot: null,
  shotDir: null,
  waitMs: 15000,
  chrome: null,
}
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--json') opts.json = value
  else if (flag === '--out') opts.out = value
  else if (flag === '--dom-dir') opts.domDir = value
  else if (flag === '--shot') opts.shot = value
  else if (flag === '--shot-dir') opts.shotDir = value
  else if (flag === '--wait-ms') opts.waitMs = Number(value)
  else if (flag === '--chrome') opts.chrome = value
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-cdp-'))
const port = 9333 + Math.floor(Math.random() * 200)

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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

const consoleErrors = []
const consoleMessages = []
const checks = []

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
        console.error(`[console.${message.params.type}] ${text}`)
        consoleMessages.push(text)
        if (message.params.type === 'error') consoleErrors.push(text)
      } else if (message.method === 'Runtime.exceptionThrown') {
        const text = message.params.exceptionDetails?.exception?.description ?? 'page exception'
        console.error('[page exception]', text)
        consoleErrors.push(text)
      } else if (message.method === 'Log.entryAdded') {
        const entry = message.params.entry
        console.error(`[log.${entry.level}] ${entry.text}`)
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
let exitCode = 1

try {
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
    height: 800,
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

  const waitUntil = async (expression, timeout = 8000) => {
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

  const check = async (name, expression) => {
    const value = await evaluate(expression)
    const ok = value === true
    checks.push({ name, ok, expression, value })
    if (!ok) console.error(`CHECK FAILED: ${name} (${expression}) -> ${JSON.stringify(value)}`)
    return ok
  }

  const checkEqual = async (name, expression, expected) => {
    const value = await evaluate(expression)
    const ok = JSON.stringify(value) === JSON.stringify(expected)
    checks.push({ name, ok, expression, expected, value })
    if (!ok) console.error(`CHECK FAILED: ${name} -> ${JSON.stringify(value)} (expected ${JSON.stringify(expected)})`)
    return ok
  }

  const click = async (selector) => {
    const value = await evaluate(`(() => {
      const node = document.querySelector(${JSON.stringify(selector)})
      if (node === null) return false
      node.click()
      return true
    })()`)
    checks.push({ name: `click ${selector}`, ok: value === true, value })
    return value === true
  }

  const setHash = async (hash) => {
    await evaluate(`location.hash = ${JSON.stringify(hash)}`)
  }

  const snapshot = async (kind) => {
    const html = await evaluate('document.documentElement.outerHTML')
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    if (opts.domDir) {
      mkdirSync(opts.domDir, { recursive: true })
      writeFileSync(join(opts.domDir, `${kind}.html`), html)
    }
    if (opts.shotDir) {
      mkdirSync(opts.shotDir, { recursive: true })
      writeFileSync(join(opts.shotDir, `${kind}.png`), Buffer.from(shot.data, 'base64'))
    }
    return { html, shot }
  }

  const navigate = async (target) => {
    await client.send('Page.navigate', { url: target })
    await waitUntil(`Boolean(document.querySelector('[data-starhive-topbar]') || document.querySelector('[data-starhive-error]'))`, opts.waitMs)
  }

  /** Dismiss the stock first-run "Preview Notice" so evidence screenshots show the shell. */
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

  // ---------------------------------------------------------------- initial
  await navigate(url)
  const ready = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-topbar="r1"]') && document.querySelector('[data-slot="root"]'))`,
    opts.waitMs,
  )
  checks.push({ name: 'ready', ok: ready, value: ready })
  await dismissPreviewNotice()
  await sleep(250)
  const iconsApplied = consoleMessages.some((message) => message.includes('[starhive-web-icons] client apply() active'))
  checks.push({ name: 'icons module applied as child plugin', ok: iconsApplied, value: iconsApplied })

  await check('stock root anchor', `Boolean(document.querySelector('[data-slot="root"]'))`)
  await check('stock sidebar anchor', `Boolean(document.querySelector('[data-slot="sidebar"]'))`)
  await check('stock main anchor', `Boolean(document.querySelector('[data-slot="main"]'))`)
  await check('stock rightbar anchor', `Boolean(document.querySelector('[data-slot="rightbar"]'))`)
  await check('stock conversation occupant', `Boolean(document.querySelector('[data-slot="main"] [data-slot="main.conversation"]'))`)
  await checkEqual('initial route is conversation', `location.hash`, '#/')
  await check('conversation tab current', `Boolean(document.querySelector('[data-starhive-tab="conversation"][aria-current="page"]'))`)
  await check('starhive panel absent on conversation', `!document.querySelector('[data-starhive-panel="starhive"]')`)
  await check('no legacy shadow root marker', `!document.querySelector('[data-starhive-shell], .sh-root')`)
  await checkEqual('five tabs present', `document.querySelectorAll('[data-starhive-tab]').length`, 5)
  await checkEqual('normal slot errors are zero', `document.querySelectorAll('[data-slot-error],[data-starhive-error]').length`, 0)

  const bundle = await evaluate(`(async () => {
    const boot = window.__DSH_BOOT__
    const entry = boot && Array.isArray(boot.entries) ? boot.entries.find((item) => item.id === '@starhive/web') : undefined
    if (entry === undefined) return { ok: false, reason: 'boot entry @starhive/web missing' }
    const response = await fetch(new URL(entry.url, location.href))
    const text = await response.text()
    return {
      ok: true,
      bytes: text.length,
      registersIcons: text.includes('id: "@starhive/web-icons"'),
      registersShell: text.includes('id: "@starhive/web"'),
      hasShadowRootMarker: text.includes('data-starhive-shell'),
      hasPriorityRoot: /priority\\s*:\\s*-?\\d/.test(text) || /name\\s*:\\s*["']root["']/.test(text),
    }
  })()`)
  checks.push({
    name: 'bundle registers both modules and no shadow root',
    ok:
      bundle?.ok === true &&
      bundle.registersIcons === true &&
      bundle.registersShell === true &&
      bundle.hasShadowRootMarker === false &&
      bundle.hasPriorityRoot === false,
    value: bundle,
  })

  await snapshot('conversation')

  // ---------------------------------------------- tab clicks: conversation → starhive
  for (const [index, route] of [
    { tab: 'scenario', hash: '#/scn', view: 'scn' },
    { tab: 'flow', hash: '#/flow', view: 'flow' },
    { tab: 'architecture', hash: '#/arch', view: 'arch' },
    { tab: 'admin', hash: '#/admin', view: 'admin' },
  ].entries()) {
    await click(`[data-starhive-tab="${route.tab}"]`)
    const switched = await waitUntil(
      `Boolean(document.querySelector('[data-starhive-panel="starhive"][data-starhive-route] [data-starhive-view="${route.view}"]')) && location.hash === ${JSON.stringify(route.hash)}`,
    )
    checks.push({ name: `tab ${route.tab} selects starhive`, ok: switched, value: switched })
    await checkEqual(`tab ${route.tab} updates hash`, `location.hash`, route.hash)
    await check(`tab ${route.tab} is current`, `Boolean(document.querySelector('[data-starhive-tab="${route.tab}"][aria-current="page"]'))`)
    await check(`view ${route.view} rendered`, `Boolean(document.querySelector('[data-starhive-view="${route.view}"]'))`)
    await check('lower terminal placeholder', `Boolean(document.querySelector('[data-starhive-terminal="placeholder"]')) && document.body.textContent.includes('starhive terminal (M1)')`)
    await check('stock conversation unmounted', `!document.querySelector('[data-slot="main"] [data-slot="main.conversation"]')`)
    await checkEqual(`slot errors after ${route.tab}`, `document.querySelectorAll('[data-slot-error]').length`, 0)
    if (index === 0) await snapshot('starhive')
  }

  await click('[data-starhive-tab="conversation"]')
  const backToConversation = await waitUntil(
    `Boolean(document.querySelector('[data-slot="main"] [data-slot="main.conversation"]')) && !document.querySelector('[data-starhive-panel="starhive"]') && location.hash === '#/'`,
  )
  checks.push({ name: 'conversation tab returns to stock conversation', ok: backToConversation, value: backToConversation })
  await check('conversation tab current after return', `Boolean(document.querySelector('[data-starhive-tab="conversation"][aria-current="page"]'))`)

  // ------------------------------------------------------ hash-driven switching
  await setHash('#/flow')
  const hashFlow = await waitUntil(`Boolean(document.querySelector('[data-starhive-view="flow"]')) && location.hash === '#/flow'`)
  checks.push({ name: 'hash #/flow selects starhive flow view', ok: hashFlow, value: hashFlow })
  await check('hash #/flow marks flow tab current', `Boolean(document.querySelector('[data-starhive-tab="flow"][aria-current="page"]'))`)

  await setHash('#/')
  const hashConversation = await waitUntil(
    `Boolean(document.querySelector('[data-slot="main"] [data-slot="main.conversation"]')) && location.hash === '#/'`,
  )
  checks.push({ name: 'hash #/ returns to conversation', ok: hashConversation, value: hashConversation })

  // --------------------------------------------- deep link: fresh load at #/arch
  const archUrl = new URL(url)
  archUrl.hash = '#/arch'
  await client.send('Page.navigate', { url: archUrl.toString() })
  await sleep(300)
  await client.send('Page.reload', { ignoreCache: true })
  const deepLink = await waitUntil(
    `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-view="arch"]')) && location.hash === '#/arch' && Boolean(document.querySelector('[data-starhive-tab="architecture"][aria-current="page"]'))`,
    opts.waitMs,
  )
  checks.push({ name: 'fresh load at #/arch opens starhive arch view', ok: deepLink, value: deepLink })
  await dismissPreviewNotice()

  // final normal evidence = starhive arch state
  const normal = await snapshot('starhive-arch')
  if (opts.out) writeFileSync(opts.out, normal.html)
  if (opts.shot) writeFileSync(opts.shot, Buffer.from(normal.shot.data, 'base64'))

  const normalConsoleErrors = [...consoleErrors]
  checks.push({
    name: 'normal mode console errors zero',
    ok: normalConsoleErrors.length === 0,
    value: normalConsoleErrors,
  })

  // --------------------------------------------------------------- error mode
  // The launch token URL 303-redirects to `./`, dropping its query. Rebuild the
  // URL from the authenticated page so the debug flag survives without a token.
  const errorUrl = new URL(await evaluate('location.href'))
  errorUrl.searchParams.delete('token')
  errorUrl.searchParams.set('starhive-error', '1')
  errorUrl.hash = '#/scn'
  await client.send('Page.navigate', { url: errorUrl.toString() })
  const errorShown = await waitUntil(`Boolean(document.querySelector('[data-starhive-error="render"]'))`, opts.waitMs)
  checks.push({ name: '?starhive-error=1 renders visible error card', ok: errorShown, value: errorShown })
  await dismissPreviewNotice()
  await check('stock root survives error mode', `Boolean(document.querySelector('[data-slot="root"]'))`)
  await checkEqual('error mode has no renderer slot crash', `document.querySelectorAll('[data-slot-error]').length`, 0)
  await snapshot('error')

  const slotErrors = await evaluate(
    `Array.from(document.querySelectorAll('[data-slot-error]')).map((node) => node.getAttribute('data-slot-error'))`,
  )
  const starhiveErrorMarkers = await evaluate(
    `Array.from(document.querySelectorAll('[data-starhive-error]')).map((node) => node.getAttribute('data-starhive-error'))`,
  )
  checks.push({
    name: 'error mode shows exactly one visible boundary card',
    ok: JSON.stringify(starhiveErrorMarkers) === JSON.stringify(['render']),
    value: starhiveErrorMarkers,
  })

  const failed = checks.filter((item) => !item.ok)
  const report = {
    pass: ready && failed.length === 0,
    url,
    ready,
    checks,
    failed: failed.map((item) => item.name),
    slotErrors,
    starhiveErrorMarkers,
    normalConsoleErrors,
    consoleErrors,
    starhiveConsole: consoleMessages.filter((message) => message.includes('starhive')),
    bundle,
  }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
  console.log(JSON.stringify(report, null, 2))
  exitCode = report.pass ? 0 : 1
} catch (error) {
  console.error('rv2-dom-assert failed:', error)
  const report = { pass: false, url, checks, consoleErrors, error: String(error?.stack ?? error) }
  if (opts.json) writeFileSync(opts.json, `${JSON.stringify(report, null, 2)}\n`)
} finally {
  client?.close()
  cleanup()
  process.exit(exitCode)
}
