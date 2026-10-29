#!/usr/bin/env node
/**
 * Minimal headless-Chromium DOM assertion for starhive stage-0 verification.
 *
 * The DSH web UI is a client-rendered React app; `curl` only sees the boot
 * HTML. This driver talks CDP directly over Node's built-in WebSocket so no
 * extra dependency (playwright/puppeteer) is required.
 *
 * Usage:
 *   node scripts/rv2-dom-assert.mjs <url> [--then-url url] --out <html> --shot <png> \
 *     --expect <css-selector> [--expect <css-selector> ...] \
 *     [--forbid <css-selector> ...] [--wait-ms 15000]
 *
 * Exit code 0 only when every --expect matched and every --forbid missed.
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const args = process.argv.slice(2)
const url = args.shift()
if (!url) {
  console.error('usage: rv2-dom-assert.mjs <url> [--out f] [--shot f] [--expect sel] [--forbid sel] [--wait-ms n]')
  process.exit(2)
}

const opts = { out: null, shot: null, expect: [], forbid: [], exprs: [], waitMs: 15000, chrome: null, thenUrl: null }
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--out') opts.out = value
  else if (flag === '--shot') opts.shot = value
  else if (flag === '--expect') opts.expect.push(value)
  else if (flag === '--forbid') opts.forbid.push(value)
  else if (flag === '--wait-ms') opts.waitMs = Number(value)
  else if (flag === '--then-url') opts.thenUrl = value
  else if (flag === '--assert-expr') opts.exprs.push(value)
  else if (flag === '--chrome') opts.chrome = value
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}

const chromeBin =
  opts.chrome ??
  join(
    process.env.HOME ?? '',
    '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome',
  )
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
      } else if (message.method === 'Runtime.exceptionThrown') {
        console.error('[page exception]', message.params.exceptionDetails?.exception?.description ?? '')
      } else if (message.method === 'Log.entryAdded') {
        console.error(`[log.${message.params.entry.level}] ${message.params.entry.text}`)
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
  await client.send('Page.navigate', { url })

  const deadline = Date.now() + opts.waitMs
  let ready = false
  while (Date.now() < deadline) {
    await sleep(250)
    try {
      const result = await client.send('Runtime.evaluate', {
        expression: 'Boolean(document.querySelector("[data-starhive-shell]"))',
        returnByValue: true,
      })
      if (result.result?.value === true) {
        ready = true
        break
      }
    } catch {
      /* page still navigating */
    }
  }

  if (opts.thenUrl) {
    // Second navigation in the same browser context (auth cookie from the
    // token URL is already stored), used to exercise ?starhive-error=1.
    await client.send('Page.navigate', { url: opts.thenUrl })
    await sleep(3000)
  }

  const evaluate = async (expression) => {
    const result = await client.send('Runtime.evaluate', { expression, returnByValue: true })
    return result.result?.value
  }

  const check = async (selector) =>
    (await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) === true

  const results = []
  for (const selector of opts.expect) results.push({ selector, ok: await check(selector), want: 'present' })
  for (const selector of opts.forbid) results.push({ selector, ok: !(await check(selector)), want: 'absent' })
  for (const expression of opts.exprs) {
    results.push({ expression, ok: (await evaluate(`Boolean(${expression})`)) === true, want: 'truthy' })
  }

  const html = await evaluate('document.documentElement.outerHTML')
  if (opts.out) writeFileSync(opts.out, html)
  if (opts.shot) {
    const shot = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })
    writeFileSync(opts.shot, Buffer.from(shot.data, 'base64'))
  }

  // Visible diagnostics: any slot error anchors or error cards left by the shell.
  const slotErrors = await evaluate(
    'Array.from(document.querySelectorAll("[data-slot-error],[data-starhive-error]")).map((n) => n.getAttribute("data-slot-error") || n.getAttribute("data-starhive-error"))',
  )

  const failed = results.filter((result) => !result.ok)
  console.log(JSON.stringify({ ready, url, slotErrors, results, pass: ready && failed.length === 0 }, null, 2))
  exitCode = ready && failed.length === 0 ? 0 : 1
  client.close()
} catch (error) {
  console.error('rv2-dom-assert failed:', error)
} finally {
  cleanup()
  process.exit(exitCode)
}
