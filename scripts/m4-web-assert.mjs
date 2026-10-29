#!/usr/bin/env node
/**
 * M4 web admin assertion: review / memory / vault blocks over the real DSH web
 * shell and the real `/api/starhive` bridge.
 *
 * The script seeds an isolated STARHIVE_HOME through the built control services
 * (review config + one result/Todo, a pending memory preference with a
 * watermark, and a locked vault holding one credential +Grant), boots
 * `dsh --profile default` against that home, drives headless Chromium over CDP,
 * and asserts:
 *   W1 #/admin renders the three M4 blocks;
 *   W2 the review form/result list and a real configure submission;
 *   W3 the memory queue confirm flow and index rebuild;
 *   W4 the vault unlock → credential/Grant list → lock flow.
 *
 * Evidence: docs/evidence/m4-web/ (results.json, summary.txt, logs/run.log, dom/).
 * Run:      node scripts/m4-web-assert.mjs [--no-build] [--chrome path]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = join(REPO, 'docs', 'evidence', 'm4-web')
const LOGS = join(ARTIFACTS, 'logs')
const DOM_DIR = join(ARTIFACTS, 'dom')
const argv = process.argv.slice(2)
const NO_BUILD = argv.includes('--no-build')
const CHROME =
  valueOf('--chrome') ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const PASSPHRASE = '{{SECRET_mwrixqvv}}'
const VAULT_SECRET = '{{SECRET_wkfaxsvo}}'
const TOKEN = 'starhive-m1-web'
const WEB_USER = 'web'

function valueOf(flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

const logLines = []
const assertions = []
function log(line = '') {
  logLines.push(line)
  console.log(line)
}

function assert(name, pass, detail = '') {
  assertions.push({ name, pass: Boolean(pass), detail })
  log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : `: ${detail}`}`)
  if (!pass) throw new Error(`assertion failed: ${name}`)
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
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

function buildIfNeeded() {
  if (NO_BUILD) return
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js', '@starhive/contracts'],
    ['packages/vault/src', 'packages/vault/lib/index.js', '@starhive/vault'],
    ['packages/control/src', 'packages/control/lib/api/index.js', '@starhive/control'],
    ['packages/web/src', 'packages/web/lib/client.js', '@starhive/web'],
  ]
  const stale = []
  for (const [src, lib, filter] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath) || newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) {
      stale.push(filter)
    }
  }
  for (const filter of stale) {
    log(`build ${filter}`)
    const result = spawnSync('pnpm', ['--filter', filter, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    log((result.stdout ?? '') + (result.stderr ?? ''))
    if (result.status !== 0) throw new Error(`build failed for ${filter}`)
  }
}

// ---------------------------------------------------------------------------
// seeding (in-process control services against the same STARHIVE_HOME)
// ---------------------------------------------------------------------------

function makeReviewTasks(runtime) {
  const listeners = new Set()
  let counter = 0
  const view = (taskId, status) => ({ task: { taskId, status } })
  return {
    submit() {
      counter += 1
      const taskId = runtime.contracts.taskIdSchema.parse(`tsk_m4web_${counter}`)
      queueMicrotask(() => {
        for (const listener of [...listeners]) listener(view(taskId, 'succeeded'))
      })
      return { created: true, task: view(taskId, 'queued') }
    },
    get(taskId) {
      return view(taskId, 'succeeded')
    },
    onTaskTerminal(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(25)
  }
}

async function seed(runtime, home) {
  const store = new runtime.storeModule.StoreService({ home })
  try {
    const now = Date.parse('2026-10-30T12:00:00.000Z')
    const policy = new runtime.policyModule.PolicyService({
      store,
      tokens: [{ token: TOKEN, userId: WEB_USER }],
      ttyDevices: [],
      now: () => now,
    })
    const principal = policy.authenticate('web_user', { token: TOKEN })
    const todo = new runtime.todoModule.TodoService({ store, now: () => now })
    const reviewTasks = makeReviewTasks(runtime)
    const flow = new runtime.flowModule.FlowService({
      store,
      tasks: reviewTasks,
      todo,
      now: () => now,
    })
    flow.open()
    const expertAgentDefId = runtime.contracts.newAgentId()
    const expertDeviceId = runtime.contracts.newDeviceId()
    const projectId = runtime.contracts.newProjectId()
    const output = JSON.stringify({
      evidenceSufficient: true,
      findings: [
        {
          title: 'M4 web seeded finding',
          severity: 'low',
          detail: 'seeded for the admin view',
          evidenceRefs: ['art_web_seed'],
        },
      ],
      evidenceRefs: ['art_web_seed'],
      conclusion: '可评估',
    })
    const review = new runtime.reviewModule.ReviewService({
      store,
      flow,
      todo,
      now: () => now,
      output: { readRunOutput: () => output },
    })
    review.configure({
      name: 'M4 web review',
      config: {
        targets: [{ kind: 'project', projectId }],
        expertAgentDefId,
        expertDeviceId,
        evidenceSources: ['logs:/var/log/starhive'],
        schedule: { kind: 'interval', intervalMs: 3_600_000, catchUp: 'skip' },
      },
    })
    const trigger = flow.listTriggers()[0]
    if (trigger === undefined) throw new Error('review trigger was not published')
    const run = flow.fireTrigger(trigger.triggerId)
    await waitFor(async () => flow.getRun(run.id)?.status === 'succeeded', 5_000, 'seeded review run')
    const processed = await review.processRun(run.id)
    flow.close()

    const conversationId = runtime.contracts.conversationIdSchema.parse('cnv_m4web')
    const events = [
      {
        seq: 0,
        type: 'user/message',
        time: now,
        data: {
          content: [
            {
              type: 'text',
              text: '[[memory:fact:project:prj_m4web#key=web-seed]] seeded project fact.',
            },
          ],
        },
      },
      {
        seq: 1,
        type: 'assistant/message',
        time: now + 1,
        data: {
          content: [{ type: 'text', text: '[[memory:preference:user#key=web-pref]] 偏好：先看证据再下结论。' }],
        },
      },
    ]
    const memory = new runtime.memoryModule.MemoryService({
      store,
      now: () => now,
      transcript: {
        listArchived: () => [
          { conversationId, nativeSessionId: 'ses_m4web', archivedEventSeq: events.length - 1 },
        ],
        readWindow({ fromSeq, toSeq }) {
          const end = toSeq === undefined ? events.length - 1 : Math.min(toSeq, events.length - 1)
          return {
            conversationId,
            nativeSessionId: 'ses_m4web',
            archivedEventSeq: events.length - 1,
            events: events.filter((event) => event.seq >= fromSeq && event.seq <= end),
          }
        },
      },
    })
    await memory.extractFromArchive({ conversationId })

    const provider = new runtime.vaultModule.LocalVaultProvider({ home })
    const vault = new runtime.vaultsvcModule.VaultService({
      store,
      policy,
      provider,
      lockPolicy: 'wait',
      now: () => now,
    })
    vault.unlock(PASSPHRASE)
    const credential = vault.put(principal, {
      label: 'M4 web upstream',
      secret: VAULT_SECRET,
      kind: 'high',
      note: 'admin view metadata only',
    })
    const issued = vault.issue(principal, {
      credId: credential.credId,
      uses: 2,
      expiresAt: new Date(now + 3_600_000).toISOString(),
      attemptId: runtime.contracts.newAttemptId(),
    })
    if (issued.status !== 'issued') throw new Error('seeded vault grant was not issued')
    vault.lock()

    return {
      credentials: vault.status().credentialCount,
      grantId: issued.grant.grantId,
      credentialId: credential.credId,
      reviewResultId: processed.results[0]?.resultId,
      reviewDefinitionId: processed.results[0]?.definitionId,
      projectId,
      expertAgentDefId,
      expertDeviceId,
    }
  } finally {
    store.close()
  }
}

// ---------------------------------------------------------------------------
// DSH boot
// ---------------------------------------------------------------------------

function startDsh(home, webPort, transportPort) {
  const output = []
  const child = spawn(
    process.env.DSH_BIN ?? 'dsh',
    ['--profile', 'default', '--port', String(webPort), '--host', '127.0.0.1', '--no-open'],
    {
      cwd: REPO,
      env: {
        ...process.env,
        STARHIVE_HOME: home,
        STARHIVE_TRANSPORT_PORT: String(transportPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const onData = (chunk) => {
    const text = chunk.toString('utf8')
    output.push(text)
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const ready = (async () => {
    const deadline = Date.now() + 90_000
    for (;;) {
      const combined = output.join('')
      const match = /dsh web:\s+(http:\/\/\S+)/.exec(combined)
      if (match !== null) return match[1]
      if (child.exitCode !== null) {
        throw new Error(`dsh exited early (${child.exitCode}):\n${combined.slice(-4_000)}`)
      }
      if (Date.now() > deadline) {
        throw new Error(`dsh did not print its web URL:\n${combined.slice(-4_000)}`)
      }
      await sleep(120)
    }
  })()
  return {
    child,
    ready,
    output,
    async dispose() {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      for (let attempt = 0; attempt < 40; attempt += 1) {
        if (child.exitCode !== null) return
        await sleep(100)
      }
      child.kill('SIGKILL')
    },
  }
}

// ---------------------------------------------------------------------------
// dependency-free CDP driver (same approach as m1/m2 web assertions)
// ---------------------------------------------------------------------------

function connectCdp(wsUrl) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = new WebSocket(wsUrl)
    const pending = new Map()
    const consoleErrors = []
    const consoleMessages = []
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
    socket.addEventListener('error', (event) => rejectPromise(event.error ?? new Error('CDP ws error')))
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

async function launchChrome() {
  const userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m4-web-cdp-'))
  const port = 9950 + Math.floor(Math.random() * 40)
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
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  )
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
        const page = targets.find((target) => target.type === 'page')
        if (page === undefined) throw new Error('no page target')
        return { child, wsUrl: page.webSocketDebuggerUrl, userDataDir }
      }
    } catch {
      /* retry */
    }
    await sleep(100)
  }
  child.kill('SIGKILL')
  throw new Error('chromium devtools endpoint did not come up')
}

async function evaluate(cdp, expression) {
  const result = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  })
  if (result.exceptionDetails !== undefined) {
    const detail = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
    throw new Error(`page evaluation failed: ${detail}`)
  }
  return result.result?.value
}

async function waitForExpression(cdp, expression, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try {
      if (await evaluate(cdp, expression)) return
    } catch {
      /* retry */
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(150)
  }
}

function fill(selector, value) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return false;
    const proto = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(element, ${JSON.stringify(value)});
    element.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`
}

function click(selector) {
  return `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (element === null) return false;
    element.click();
    return true;
  })()`
}

async function main() {
  mkdirSync(LOGS, { recursive: true })
  mkdirSync(DOM_DIR, { recursive: true })
  const startedAt = new Date()
  log(`M4 web assertion ${startedAt.toISOString()}`)
  buildIfNeeded()

  const [contracts, storeModule, policyModule, todoModule, flowModule, reviewModule, memoryModule, vaultsvcModule, vaultModule] =
    await Promise.all([
      load('packages/contracts/lib/index.js'),
      load('packages/control/lib/core/store/index.js'),
      load('packages/control/lib/core/policy/index.js'),
      load('packages/control/lib/todo/index.js'),
      load('packages/control/lib/flow/index.js'),
      load('packages/control/lib/review/index.js'),
      load('packages/control/lib/memory/index.js'),
      load('packages/control/lib/vaultsvc/index.js'),
      load('packages/vault/lib/index.js'),
    ])
  const runtime = {
    contracts,
    storeModule,
    policyModule,
    todoModule,
    flowModule,
    reviewModule,
    memoryModule,
    vaultsvcModule,
    vaultModule,
  }

  const home = mkdtempSync(join(tmpdir(), 'starhive-m4-web-home-'))
  let dsh
  let chrome
  let cdp
  let exitCode = 0
  try {
    const seeded = await seed(runtime, home)
    log(`seed: review=${seeded.reviewDefinitionId} result=${seeded.reviewResultId} credential=${seeded.credentialId} grant=${seeded.grantId}`)

    const webPort = 15_300 + Math.floor(Math.random() * 300)
    const transportPort = 19_300 + Math.floor(Math.random() * 400)
    dsh = startDsh(home, webPort, transportPort)
    const url = await dsh.ready
    log(`dsh ready: ${url}`)
    const adminUrl = `${url.split('#')[0]}#/admin`

    chrome = await launchChrome()
    cdp = await connectCdp(chrome.wsUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.navigate', { url: adminUrl })
    await waitForExpression(
      cdp,
      `document.readyState === 'complete' && document.querySelector('[data-starhive-card="review"]') !== null`,
      30_000,
      'admin view mount',
    )

    // W1: three blocks render.
    const blocks = await evaluate(
      cdp,
      `(() => {
        const ids = ['review', 'memory', 'vault'];
        return ids.map((id) => document.querySelector('[data-starhive-card="' + id + '"]') !== null);
      })()`,
    )
    assert('W1 review/memory/vault blocks render', blocks.every(Boolean), JSON.stringify(blocks))
    const rendered = await evaluate(
      cdp,
      `(() => ({
        reviewRows: document.querySelectorAll('[data-starhive-card="review"] [data-starhive-review]').length,
        resultRows: document.querySelectorAll('[data-starhive-card="review"] [data-starhive-review-result]').length,
        candidateRows: document.querySelectorAll('[data-starhive-card="memory"] [data-starhive-candidate]').length,
        watermarkRows: document.querySelectorAll('[data-starhive-card="memory"] [data-starhive-watermark]').length,
        credentialRows: document.querySelectorAll('[data-starhive-card="vault"] [data-starhive-credential]').length,
      }))()`,
    )
    assert('W1 seeded review configuration renders', rendered.reviewRows >= 1, JSON.stringify(rendered))
    assert('W1 seeded review result renders', rendered.resultRows >= 1, JSON.stringify(rendered))
    assert('W1 memory candidate queue renders', rendered.candidateRows >= 1, JSON.stringify(rendered))
    assert('W1 memory watermark renders', rendered.watermarkRows >= 1, JSON.stringify(rendered))
    assert('W1 vault credential metadata renders', rendered.credentialRows >= 1, JSON.stringify(rendered))

    // W2: the review form is real and submits a new configuration.
    const formFields = await evaluate(
      cdp,
      `(() => ['review-targets','review-schedule-kind','review-schedule','review-expert-agent','review-expert-device','review-evidence']
        .every((name) => document.querySelector('[data-starhive-card="review"] [data-starhive-field="' + name + '"]') !== null))()`,
    )
    assert('W2 review target/schedule/expert form fields render', formFields === true, String(formFields))
    await evaluate(cdp, fill('[data-starhive-field="review-targets"]', 'repo:/tmp/m4-web-repo'))
    await evaluate(cdp, fill('[data-starhive-field="review-schedule"]', '3600000'))
    await evaluate(cdp, fill('[data-starhive-field="review-expert-agent"]', seeded.expertAgentDefId))
    await evaluate(cdp, fill('[data-starhive-field="review-expert-device"]', seeded.expertDeviceId))
    await evaluate(cdp, fill('[data-starhive-field="review-evidence"]', 'logs:/tmp/m4-web-evidence'))
    const clickedReview = await evaluate(cdp, click('[data-starhive-action="review-configure"]'))
    assert('W2 review configure button is wired', clickedReview === true, String(clickedReview))
    await waitForExpression(
      cdp,
      `(() => {
        const notice = document.querySelector('[data-starhive-notice="ok"]');
        const rows = [...document.querySelectorAll('[data-starhive-card="review"] [data-starhive-review]')];
        return rows.some((row) => row.textContent.includes('/tmp/m4-web-repo')) ||
          (notice !== null && notice.textContent.includes('Review 配置已发布'));
      })()`,
      15_000,
      'review configure flow',
    )
    const reviewRowsAfter = await evaluate(
      cdp,
      `document.querySelectorAll('[data-starhive-card="review"] [data-starhive-review]').length`,
    )
    assert('W2 a new review configuration appears after submit', reviewRowsAfter >= 2, `rows=${reviewRowsAfter}`)

    // W3: memory confirm flow + index rebuild.
    const confirmClicked = await evaluate(
      cdp,
      click('[data-starhive-card="memory"] [data-starhive-action="memory-confirm"]'),
    )
    assert('W3 memory confirm button is wired', confirmClicked === true, String(confirmClicked))
    await waitForExpression(
      cdp,
      `document.querySelectorAll('[data-starhive-card="memory"] [data-starhive-candidate]').length === 0`,
      15_000,
      'memory candidate confirm',
    )
    const confirmNotice = await evaluate(
      cdp,
      `document.querySelector('[data-starhive-notice="ok"]')?.textContent ?? ''`,
    )
    assert('W3 confirm removes the pending candidate and reports success', confirmNotice.includes('已确认'), confirmNotice)
    await evaluate(cdp, click('[data-starhive-action="memory-index-rebuild"]'))
    await waitForExpression(
      cdp,
      `(document.querySelector('[data-starhive-notice="ok"]')?.textContent ?? '').includes('索引已重建')`,
      15_000,
      'memory index rebuild',
    )
    assert(
      'W3 index rebuild flow reports the rebuilt entry count',
      (await evaluate(cdp, `document.querySelector('[data-starhive-notice="ok"]')?.textContent ?? ''`)).includes('记忆索引已重建'),
      'rebuilt',
    )

    // W4: vault unlock → credential/Grant metadata → lock.
    const lockedBefore = await evaluate(
      cdp,
      `document.querySelector('[data-starhive-card="vault"]')?.getAttribute('data-unlocked')`,
    )
    assert('W4 vault starts locked', lockedBefore === 'false', String(lockedBefore))
    const filledPassphrase = await evaluate(cdp, fill('[data-starhive-field="vault-passphrase"]', PASSPHRASE))
    assert('W4 vault passphrase field is writable', filledPassphrase === true, String(filledPassphrase))
    await evaluate(cdp, click('[data-starhive-action="vault-unlock"]'))
    await waitForExpression(
      cdp,
      `document.querySelector('[data-starhive-card="vault"]')?.getAttribute('data-unlocked') === 'true'`,
      20_000,
      'vault unlock',
    )
    const unlocked = await evaluate(
      cdp,
      `(() => ({
        status: document.querySelector('[data-starhive-vault-status]')?.getAttribute('data-starhive-vault-status'),
        credentials: document.querySelectorAll('[data-starhive-card="vault"] [data-starhive-credential]').length,
        grants: document.querySelectorAll('[data-starhive-card="vault"] [data-starhive-grant]').length,
        text: document.querySelector('[data-starhive-card="vault"]')?.textContent ?? '',
      }))()`,
    )
    assert('W4 unlock flips the status to unlocked', unlocked.status === 'unlocked', JSON.stringify(unlocked.status))
    assert('W4 the credential metadata list renders after unlock', unlocked.credentials >= 1, `credentials=${unlocked.credentials}`)
    assert('W4 the Grant list renders after unlock', unlocked.grants >= 1, `grants=${unlocked.grants}`)
    assert('W4 the credential label is visible and the secret is not', unlocked.text.includes('M4 web upstream') && !unlocked.text.includes(VAULT_SECRET), 'label-only')
    await evaluate(cdp, click('[data-starhive-action="vault-lock"]'))
    await waitForExpression(
      cdp,
      `document.querySelector('[data-starhive-card="vault"]')?.getAttribute('data-unlocked') === 'false'`,
      10_000,
      'vault lock',
    )
    assert('W4 lock flips the status back to locked', true)

    const html = await evaluate(cdp, `document.body.outerHTML`)
    writeFileSync(join(DOM_DIR, 'admin.html'), `${html}\n`)
    assert('console has no errors', cdp.consoleErrors.length === 0, JSON.stringify(cdp.consoleErrors.slice(0, 5)))
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    assertions.push({ name: 'harness', pass: false, detail: String(error?.stack ?? error) })
    exitCode = 1
  } finally {
    if (cdp !== undefined) cdp.close()
    if (chrome !== undefined) {
      chrome.child.kill('SIGKILL')
      rmSync(chrome.userDataDir, { recursive: true, force: true })
    }
    if (dsh !== undefined) await dsh.dispose()
    rmSync(home, { recursive: true, force: true })
  }

  if (exitCode === 0 && assertions.some((entry) => !entry.pass)) exitCode = 1
  const failed = assertions.filter((entry) => !entry.pass)
  const results = {
    runAt: new Date().toISOString(),
    status: exitCode === 0 ? 'PASS' : 'FAIL',
    assertions,
    summary: {
      total: assertions.length,
      pass: assertions.filter((entry) => entry.pass).length,
      fail: failed.length,
    },
  }
  writeFileSync(join(ARTIFACTS, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
  writeFileSync(join(LOGS, 'run.log'), `${logLines.join('\n')}\n`)
  writeFileSync(
    join(LOGS, 'dsh.log'),
    `${dsh === undefined ? '' : dsh.output.join('')}\n`,
  )
  const summary = [
    `M4 web assertion ${results.runAt}`,
    `status: ${results.status} (${results.summary.pass}/${results.summary.total})`,
    `evidence: ${ARTIFACTS}`,
    ...assertions.map(
      (entry) => `${entry.pass ? 'PASS' : 'FAIL'} ${entry.name}${entry.detail === '' ? '' : `: ${entry.detail}`}`,
    ),
  ].join('\n')
  writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summary}\n`)
  log('')
  log(summary)
  process.exitCode = exitCode
}

await main()
