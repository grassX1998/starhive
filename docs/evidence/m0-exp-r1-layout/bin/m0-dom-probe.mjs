#!/usr/bin/env node
/**
 * M0 experiment DOM probe (one-off; derived from scripts/rv2-dom-assert.mjs).
 *
 * Authenticates once with the launch token, then visits each mode URL in the
 * same browser context and records DOM assertions, outerHTML, a screenshot,
 * and page console output.
 *
 * Usage:
 *   node m0-dom-probe.mjs --base http://127.0.0.1:3082 --token TOKEN \
 *     --out-dir ../dom --shot-dir ../shots --log-dir ../logs --json ../logs/e1-assert.json
 *
 * Exit code 0 only when every mode passes every assertion.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const args = process.argv.slice(2)
const opts = {
  base: null,
  token: null,
  outDir: null,
  shotDir: null,
  logDir: null,
  json: null,
  waitMs: 30000,
  chrome: null,
  modes: ['starhive', 'conversation'],
}
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--base') opts.base = value
  else if (flag === '--token') opts.token = value
  else if (flag === '--out-dir') opts.outDir = value
  else if (flag === '--shot-dir') opts.shotDir = value
  else if (flag === '--log-dir') opts.logDir = value
  else if (flag === '--json') opts.json = value
  else if (flag === '--wait-ms') opts.waitMs = Number(value)
  else if (flag === '--chrome') opts.chrome = value
  else if (flag === '--mode') opts.modes = value.split(',')
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}
if (!opts.base || !opts.token) {
  console.error('usage: m0-dom-probe.mjs --base <url> --token <token> [--out-dir d] ...')
  process.exit(2)
}

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m0-cdp-'))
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

const consoleLog = []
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
        consoleLog.push(`[console.${message.params.type}] ${text}`)
      } else if (message.method === 'Runtime.exceptionThrown') {
        consoleLog.push(
          `[page exception] ${message.params.exceptionDetails?.exception?.description ?? ''}`,
        )
      } else if (message.method === 'Log.entryAdded') {
        consoleLog.push(`[log.${message.params.entry.level}] ${message.params.entry.text}`)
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

const SHARED = [
  ['stock root rendered', '[data-slot="root"]', 'present'],
  ['stock sidebar slot', '[data-slot="sidebar"]', 'present'],
  ['stock main slot', '[data-slot="main"]', 'present'],
  ['stock rightbar slot', '[data-slot="rightbar"]', 'present'],
  ['stock shell.bottom slot', '[data-slot="shell.bottom"]', 'present'],
  ['stock shell.overlay slot', '[data-slot="shell.overlay"]', 'present'],
  ['injected overlay topbar', '[data-slot="shell.overlay"] [data-m0exp="topbar"]', 'present'],
  ['no data-slot-error', '[data-slot-error]', 'absent'],
]
const MODE_ASSERTIONS = {
  starhive: [
    ['keyed main=starhive panel', '[data-m0exp="panel"][data-m0exp-panel="starhive"]', 'present'],
    ['panel upper region', '[data-m0exp="upper"]', 'present'],
    ['panel lower terminal placeholder', '[data-m0exp="lower"] [data-m0exp="terminal"]', 'present'],
    [
      'stock conversation.content embedded in upper',
      '[data-m0exp="upper"] [data-conversation-content]',
      'present',
    ],
    [
      'stock conversation composer embedded',
      '[data-m0exp="upper"] [data-conversation-region="composer"]',
      'present',
    ],
    [
      'stock conversation body slots rendered',
      '[data-m0exp="upper"] [data-slot="conversation.composer.bar"]',
      'present',
    ],
    ['stock main=conversation not selected', '[data-slot="main.conversation"]', 'absent'],
  ],
  conversation: [
    ['stock main=conversation selected', '[data-slot="main"] [data-slot="main.conversation"]', 'present'],
    ['starhive panel not selected', '[data-m0exp="panel"]', 'absent'],
    ['overlay topbar survives switching', '[data-slot="shell.overlay"] [data-m0exp="topbar"]', 'present'],
  ],
}

let exitCode = 1
try {
  await waitForDevtools()
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
  const page = targets.find((target) => target.type === 'page')
  if (!page) throw new Error('no page target')
  const client = await connect(page.webSocketDebuggerUrl)
  await client.send('Page.enable')
  await client.send('Runtime.enable')
  await client.send('Log.enable')

  const evaluate = async (expression) => {
    const result = await client.send('Runtime.evaluate', { expression, returnByValue: true })
    return result.result?.value
  }
  const waitForSelector = async (selector, timeout = opts.waitMs) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) return true
      } catch {
        /* navigating */
      }
      await sleep(200)
    }
    return false
  }

  // Authenticate once; the launch token exchanges for the browser cookie.
  await client.send('Page.navigate', { url: `${opts.base}/?token=${encodeURIComponent(opts.token)}` })
  if (!(await waitForSelector('[data-slot="root"]'))) throw new Error('stock root never rendered')

  const results = {}
  let allPass = true
  for (const mode of opts.modes) {
    const readySelector = mode === 'starhive' ? '[data-m0exp="panel"]' : '[data-slot="main.conversation"]'
    await client.send('Page.navigate', { url: `${opts.base}/?m0exp=${mode}` })
    const ready = await waitForSelector(readySelector)
    // Allow late plugin/async render (session retain, factory mount) to settle.
    await sleep(1500)

    const checks = []
    for (const [name, selector, want] of [...SHARED, ...(MODE_ASSERTIONS[mode] ?? [])]) {
      const present = (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) === true
      checks.push({ name, selector, want, ok: want === 'present' ? present : !present })
    }
    const failedPluginsText = await evaluate(
      `document.body.innerText.includes('Failed to load plugins')`,
    )
    checks.push({
      name: 'no failed-plugins boot card',
      selector: 'body text "Failed to load plugins"',
      want: 'absent',
      ok: failedPluginsText !== true,
    })
    const slotErrorCount = await evaluate('document.querySelectorAll("[data-slot-error]").length')
    const starhiveSlotCount = await evaluate('document.querySelectorAll("[data-m0exp]").length')

    // E1 coexistence: switch in-page through the injected overlay topbar
    // (selectPanel(null) ⇄ selectPanel('starhive')), no reload.
    if (mode === 'starhive') {
      await evaluate(`document.querySelector('[data-m0exp="tab-conversation"]')?.click()`)
      const switchedToStock = await waitForSelector('[data-slot="main.conversation"]', 10000)
      const panelHidden = (await evaluate(`Boolean(document.querySelector("[data-m0exp='panel']"))`)) === false
      await evaluate(`document.querySelector('[data-m0exp="tab-starhive"]')?.click()`)
      const switchedBack = await waitForSelector('[data-m0exp="panel"]', 10000)
      await sleep(500)
      checks.push({
        name: 'in-page switch to stock main=conversation',
        selector: 'click [data-m0exp="tab-conversation"]',
        want: 'present',
        ok: switchedToStock && panelHidden,
      })
      checks.push({
        name: 'in-page switch back to keyed main=starhive',
        selector: 'click [data-m0exp="tab-starhive"]',
        want: 'present',
        ok: switchedBack,
      })
    }

    const html = await evaluate('document.documentElement.outerHTML')
    if (opts.outDir) {
      mkdirSync(opts.outDir, { recursive: true })
      writeFileSync(join(opts.outDir, `e1-${mode}.html`), html)
    }
    if (opts.shotDir) {
      mkdirSync(opts.shotDir, { recursive: true })
      const shot = await client.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
      })
      writeFileSync(join(opts.shotDir, `e1-${mode}.png`), Buffer.from(shot.data, 'base64'))
    }
    const modePass = ready && checks.every((check) => check.ok)
    allPass = allPass && modePass
    results[mode] = {
      url: `${opts.base}/?m0exp=${mode}`,
      ready,
      pass: modePass,
      slotErrorCount,
      starhiveSlotCount,
      checks,
    }
    console.error(`[${mode}] ${modePass ? 'PASS' : 'FAIL'}`)
    for (const check of checks) {
      console.error(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.want} ${check.name} (${check.selector})`)
    }
  }

  const report = { pass: allPass, modes: results }
  if (opts.json) {
    mkdirSync(dirname(opts.json), { recursive: true })
    writeFileSync(opts.json, JSON.stringify(report, null, 2))
  }
  if (opts.logDir) {
    mkdirSync(opts.logDir, { recursive: true })
    writeFileSync(join(opts.logDir, 'e1-page-console.log'), consoleLog.join('\n') + '\n')
  }
  console.log(JSON.stringify(report, null, 2))
  exitCode = allPass ? 0 : 1
  client.close()
} catch (error) {
  console.error('m0-dom-probe failed:', error)
  if (opts.logDir) {
    mkdirSync(opts.logDir, { recursive: true })
    writeFileSync(join(opts.logDir, 'e1-page-console.log'), consoleLog.join('\n') + '\n')
  }
} finally {
  cleanup()
  process.exit(exitCode)
}
