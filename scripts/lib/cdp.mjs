/**
 * Dependency-free Chrome DevTools Protocol driver shared by web assertions.
 *
 * Uses Node's built-in `WebSocket` (Node 22) so no playwright/puppeteer
 * dependency is needed. `launchChrome` owns an isolated user-data dir and an
 * explicit child process; callers must close the returned handle.
 *
 * @module scripts/lib/cdp
 */
import { mkdtempSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep, waitFor } from './wait.mjs'
import { stopChild } from './process.mjs'

/** Chrome/Chromium binary; overridable for containers and CI. */
export const CHROME =
  process.env.CHROME_PATH ??
  process.env.CHROMIUM_PATH ??
  '/usr/bin/google-chrome'

/**
 * Connect to a DevTools WebSocket and expose `send` plus console capture.
 *
 * `consoleErrors`/`consoleMessages` may be shared arrays when a script keeps one
 * log across reconnects; otherwise per-connection arrays are returned.
 */
export function connectCdp(
  wsUrl,
  { consoleErrors = [], consoleMessages = [] } = {},
) {
  return new Promise((resolvePromise, rejectPromise) => {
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
    socket.addEventListener('error', (event) =>
      rejectPromise(event.error ?? new Error('CDP ws error')),
    )
    socket.addEventListener('open', () => {
      const send = (method, params = {}) =>
        new Promise((done, fail) => {
          seq += 1
          pending.set(seq, { resolve: done, reject: fail })
          socket.send(JSON.stringify({ id: seq, method, params }))
        })
      resolvePromise({
        send,
        consoleErrors,
        consoleMessages,
        close: () => socket.close(),
      })
    })
  })
}

/** Evaluate an expression in the page; returns the raw CDP result. */
export async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.exceptionDetails !== undefined) {
    throw new Error(result.exceptionDetails.text ?? 'evaluation failed')
  }
  return result.result?.value
}

/**
 * Launch headless Chromium on an ephemeral debugging port and return a handle.
 *
 * `port` may be pinned; otherwise a random port in 9950-9989 is tried. The
 * returned `close()` terminates the exact child PID and removes nothing outside
 * the isolated user-data dir.
 */
export async function launchChrome({ port, extraArgs = [], url = 'about:blank' } = {}) {
  const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-cdp-'))
  const desiredPort = port ?? 9950 + Math.floor(Math.random() * 40)
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-background-networking',
      `--remote-debugging-port=${desiredPort}`,
      `--user-data-dir=${userDataDir}`,
      ...extraArgs,
      url,
    ],
    { stdio: 'ignore' },
  )
  try {
    await waitFor(
      async () => {
        try {
          const response = await fetch(`http://127.0.0.1:${desiredPort}/json/version`)
          return response.ok
        } catch {
          return false
        }
      },
      12_000,
      'chromium devtools endpoint',
      100,
    )
    const targets = await (await fetch(`http://127.0.0.1:${desiredPort}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('no page target')
    return {
      child,
      port: desiredPort,
      userDataDir,
      wsUrl: page.webSocketDebuggerUrl,
      async close() {
        await stopChild(child)
      },
    }
  } catch (error) {
    await stopChild(child)
    throw error
  }
}

/** Wait until a page expression is truthy (navigations settle). */
export async function waitForExpression(cdp, expression, timeoutMs = 10_000, label = expression) {
  return waitFor(async () => Boolean(await evaluate(cdp, expression)), timeoutMs, label)
}
