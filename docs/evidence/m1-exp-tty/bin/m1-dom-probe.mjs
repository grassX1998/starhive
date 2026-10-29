#!/usr/bin/env node
/**
 * M1 experiment DOM probe (one-off; derived from the M0 CDP probe).
 *
 * Authenticates with the launch token, opens the experiment panel, waits for
 * xterm + the control-mode bridge connection, types `echo hello-tty` through
 * the real keyboard event path, and asserts the output came back. Then forces a
 * reconnect to exercise the bridge's reset+snapshot path.
 *
 * Exit 0 only when every assertion passes.
 *
 * Usage:
 *   node m1-dom-probe.mjs --base http://127.0.0.1:3083 --token TOKEN \
 *     --bridge http://127.0.0.1:3099 --out-dir ../dom --shot-dir ../shots \
 *     --log-dir ../logs --json ../logs/m1-assert.json
 */
import { spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

const args = process.argv.slice(2)
const opts = {
  base: null,
  token: null,
  bridge: 'http://127.0.0.1:3099',
  outDir: null,
  shotDir: null,
  logDir: null,
  json: null,
  waitMs: 30000,
  chrome: null,
}
while (args.length) {
  const flag = args.shift()
  const value = args.shift()
  if (flag === '--base') opts.base = value
  else if (flag === '--token') opts.token = value
  else if (flag === '--bridge') opts.bridge = value
  else if (flag === '--out-dir') opts.outDir = value
  else if (flag === '--shot-dir') opts.shotDir = value
  else if (flag === '--log-dir') opts.logDir = value
  else if (flag === '--json') opts.json = value
  else if (flag === '--wait-ms') opts.waitMs = Number(value)
  else if (flag === '--chrome') opts.chrome = value
  else {
    console.error(`unknown flag: ${flag}`)
    process.exit(2)
  }
}
if (!opts.base || !opts.token) {
  console.error('usage: m1-dom-probe.mjs --base <url> --token <token> [--bridge url] ...')
  process.exit(2)
}

const chromeBin =
  opts.chrome ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m1-cdp-'))
const port = 9733 + Math.floor(Math.random() * 200)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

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
const consoleErrors = []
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
        if (message.params.type === 'error') consoleErrors.push(text)
      } else if (message.method === 'Runtime.exceptionThrown') {
        const description = message.params.exceptionDetails?.exception?.description ?? ''
        consoleLog.push(`[page exception] ${description}`)
        consoleErrors.push(description)
      } else if (message.method === 'Log.entryAdded') {
        consoleLog.push(`[log.${message.params.entry.level}] ${message.params.entry.text}`)
        if (message.params.entry.level === 'error') consoleErrors.push(message.params.entry.text)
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

function keyInfo(char) {
  if (char === ' ') return { key: ' ', code: 'Space', vk: 32 }
  if (char === '-') return { key: '-', code: 'Minus', vk: 189 }
  if (/[a-z]/i.test(char)) {
    const upper = char.toUpperCase()
    return { key: char, code: `Key${upper}`, vk: upper.charCodeAt(0) }
  }
  if (/[0-9]/.test(char)) return { key: char, code: `Digit${char}`, vk: char.charCodeAt(0) }
  return { key: char, code: '', vk: char.charCodeAt(0) }
}

async function typeText(client, text) {
  for (const char of text) {
    const info = keyInfo(char)
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: info.key,
      code: info.code,
      text: char,
      unmodifiedText: char,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
    })
    await client.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: info.key,
      code: info.code,
      windowsVirtualKeyCode: info.vk,
      nativeVirtualKeyCode: info.vk,
    })
    await sleep(25)
  }
}

async function pressEnter(client) {
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyDown',
    key: 'Enter',
    code: 'Enter',
    text: '\r',
    unmodifiedText: '\r',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  })
  await client.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 13,
    nativeVirtualKeyCode: 13,
  })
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
    const result = await client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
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
  const waitForExpression = async (expression, timeout = opts.waitMs, label = expression) => {
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      try {
        if (await evaluate(expression)) return true
      } catch {
        /* retry */
      }
      await sleep(200)
    }
    throw new Error(`timeout waiting for: ${label}`)
  }

  await client.send('Page.navigate', { url: `${opts.base}/?token=${encodeURIComponent(opts.token)}` })
  if (!(await waitForSelector('[data-slot="root"]'))) throw new Error('stock root never rendered')

  const modeUrl = `${opts.base}/?m1exp=starhive&m1bridge=${encodeURIComponent(opts.bridge)}`
  await client.send('Page.navigate', { url: modeUrl })

  const checks = []
  const push = (name, ok, extra = {}) => checks.push({ name, ok, ...extra })

  push('experiment panel selected', await waitForSelector('[data-m1exp="panel"]'))
  push('upper region present', await waitForSelector('[data-m1exp="upper"]'))
  push(
    'stock conversation.content embedded in upper',
    await waitForSelector('[data-m1exp="upper"] [data-conversation-content]'),
  )
  push(
    'stock conversation composer embedded',
    await waitForSelector('[data-m1exp="upper"] [data-conversation-region="composer"]'),
  )
  push('lower terminal region present', await waitForSelector('[data-m1exp="lower"] [data-m1exp="terminal"]'))

  let xtermReady = true
  try {
    await waitForExpression(
      `Boolean(window.__m1exp && window.__m1exp.term && window.__m1exp.status === 'open')`,
      opts.waitMs,
      'xterm + bridge open',
    )
  } catch (error) {
    xtermReady = false
    push('xterm + bridge open', false, { error: String(error) })
  }
  if (xtermReady) push('xterm + bridge open', true)

  push('xterm rendered in lower', await waitForSelector('[data-m1exp="terminal"] .xterm'))
  await sleep(1200)

  const beforeText = xtermReady ? await evaluate('window.__m1exp.getText()') : ''
  if (opts.shotDir) {
    mkdirSync(opts.shotDir, { recursive: true })
    const shot = await client.send('Page.captureScreenshot', { format: 'png' })
    writeFileSync(join(opts.shotDir, 'm1-before-typing.png'), Buffer.from(shot.data, 'base64'))
  }

  let inputPath = 'keyboard'
  if (xtermReady) {
    await evaluate(
      `document.querySelector('[data-m1exp="terminal"] .xterm-helper-textarea')?.focus(); true`,
    )
    await typeText(client, 'echo hello-tty')
    await pressEnter(client)

    try {
      await waitForExpression(
        `(window.__m1exp.getText().match(/hello-tty/g) || []).length >= 2`,
        8000,
        'hello-tty echoed twice',
      )
    } catch {
      // Fallback: still goes through xterm's onData -> WS path, but is not a
      // real keyboard event; recorded so the evidence is honest.
      inputPath = 'xterm-paste-fallback'
      await evaluate(`window.__m1exp.term.paste('echo hello-tty'); true`)
      await pressEnter(client)
      await waitForExpression(
        `(window.__m1exp.getText().match(/hello-tty/g) || []).length >= 2`,
        8000,
        'hello-tty echoed twice (fallback)',
      )
    }
  }

  const terminalText = xtermReady ? await evaluate('window.__m1exp.getText()') : ''
  const helloCount = (terminalText.match(/hello-tty/g) ?? []).length
  push('terminal shows hello-tty echo and output', helloCount >= 2, { helloCount, inputPath })
  push('no xterm/bridge errors reported by client', (await evaluate(
    'window.__m1exp ? window.__m1exp.errors.length : -1',
  )) === 0)

  const statsBefore = xtermReady ? await evaluate('window.__m1exp.stats()') : null
  const bridgeHealth = await (await fetch(`${opts.bridge}/health`)).json()
  push('bridge received typed input', bridgeHealth.inputCommands > 0 && bridgeHealth.inputBytes > 0, {
    inputCommands: bridgeHealth.inputCommands,
    inputBytes: bridgeHealth.inputBytes,
    frames: bridgeHealth.frames,
    maxBufferedAmount: bridgeHealth.maxBufferedAmount,
  })
  push('bridge stream identity', String(bridgeHealth.streamId || '').startsWith('tty:'), {
    streamId: bridgeHealth.streamId,
    generation: bridgeHealth.generation,
    paneId: bridgeHealth.paneId,
  })

  // Reconnect: bridge must repaint via reset+snapshot, terminal keeps hello-tty.
  let reconnectOk = false
  if (xtermReady) {
    const snapshotsBefore = await evaluate('window.__m1exp.snapshotCount')
    await evaluate('window.__m1exp.reconnect(); true')
    try {
      await waitForExpression(
        `window.__m1exp.status === 'open' && window.__m1exp.snapshotCount > ${snapshotsBefore}`,
        10000,
        'reconnect snapshot',
      )
      await waitForExpression(
        `window.__m1exp.getText().includes('hello-tty')`,
        8000,
        'snapshot restored hello-tty',
      )
      reconnectOk = true
    } catch (error) {
      console.error('reconnect check failed:', error.message)
    }
  }
  const statsAfter = xtermReady ? await evaluate('window.__m1exp.stats()') : null
  push('reconnect via reset+snapshot restores terminal', reconnectOk, {
    snapshotsBefore: statsBefore?.snapshotCount,
    snapshotsAfter: statsAfter?.snapshotCount,
    connectCount: statsAfter?.connectCount,
  })

  push('no data-slot-error', (await evaluate('document.querySelectorAll("[data-slot-error]").length')) === 0)
  push(
    'no failed-plugins boot card',
    (await evaluate('document.body.innerText.includes("Failed to load plugins")')) !== true,
  )
  push('no page console errors', consoleErrors.length === 0, { consoleErrors: consoleErrors.slice(0, 5) })

  const html = await evaluate('document.documentElement.outerHTML')
  if (opts.outDir) {
    mkdirSync(opts.outDir, { recursive: true })
    writeFileSync(join(opts.outDir, 'm1-starhive.html'), html)
  }
  if (opts.shotDir) {
    const shot = await client.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
    })
    writeFileSync(join(opts.shotDir, 'm1-final.png'), Buffer.from(shot.data, 'base64'))
  }

  const allPass = checks.every((check) => check.ok)
  const report = {
    pass: allPass,
    url: modeUrl,
    inputPath,
    helloCount,
    beforeTextTail: beforeText.split('\n').slice(-8),
    terminalTextTail: terminalText.split('\n').slice(-12),
    bridgeHealth: {
      ready: bridgeHealth.ready,
      streamId: bridgeHealth.streamId,
      generation: bridgeHealth.generation,
      frameCount: bridgeHealth.frames,
      snapshots: bridgeHealth.snapshots,
      inputCommands: bridgeHealth.inputCommands,
      inputBytes: bridgeHealth.inputBytes,
      maxBufferedAmount: bridgeHealth.maxBufferedAmount,
      outputBytes: bridgeHealth.outputBytes,
      parserCounts: bridgeHealth.parserCounts,
    },
    clientStats: statsAfter,
    checks,
  }
  if (opts.json) {
    mkdirSync(dirname(opts.json), { recursive: true })
    writeFileSync(opts.json, JSON.stringify(report, null, 2))
  }
  if (opts.logDir) {
    mkdirSync(opts.logDir, { recursive: true })
    writeFileSync(join(opts.logDir, 'm1-page-console.log'), `${consoleLog.join('\n')}\n`)
  }
  console.log(JSON.stringify(report, null, 2))
  for (const check of checks) {
    console.error(`  ${check.ok ? 'ok  ' : 'FAIL'} ${check.name}`)
  }
  exitCode = allPass ? 0 : 1
  client.close()
} catch (error) {
  console.error('m1-dom-probe failed:', error)
  if (opts.logDir) {
    mkdirSync(opts.logDir, { recursive: true })
    writeFileSync(join(opts.logDir, 'm1-page-console.log'), `${consoleLog.join('\n')}\n`)
  }
} finally {
  cleanup()
  process.exit(exitCode)
}
