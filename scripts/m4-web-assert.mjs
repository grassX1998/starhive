#!/usr/bin/env node
/**
 * M4 web assertion: v3 Device placeholder + API-reachable review/memory/vault.
 *
 * The script seeds an isolated STARHIVE_HOME through the built control services
 * (review config + one result/Todo, a pending memory preference with a
 * watermark, and a locked vault holding one credential +Grant), boots
 * `dsh --profile default` against that home, drives headless Chromium over CDP,
 * and asserts:
 *   W1 #/device is the v3 "待与用户讨论后设计" placeholder (Admin view retired);
 *   W2 review/list still returns the seeded configuration;
 *   W3 the memory queue confirm flow and index rebuild remain API-reachable;
 *   W4 the vault unlock → credential/Grant list → lock flow remains API-reachable.
 *
 * The v3 design defers Device management UI to a later discussion; the domain
 * APIs are unchanged and stay covered here plus m4-acceptance.
 *
 * Evidence: .tmp/evidence/m4-web/ by default; PUBLISH_EVIDENCE=1 publishes to
 *           docs/evidence/m4-web/ (results.json, summary.txt, logs/run.log, dom/).
 * Run:      node scripts/m4-web-assert.mjs [--no-build] [--chrome path]
 */
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm4-web')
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

function startDsh(home, webPort, transportPort, dshHome) {
  const output = []
  const child = spawn(
    process.env.DSH_BIN ?? 'dsh',
    ['--profile', 'default', '--port', String(webPort), '--host', '127.0.0.1', '--no-open'],
    {
      cwd: REPO,
      env: {
        ...process.env,
        STARHIVE_HOME: home,
        DSH_HOME: dshHome,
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

async function main() {
  prepareEvidence(ARTIFACTS, ['logs', 'dom', 'results.json', 'summary.txt'])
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
  // Isolated DSH home: assert against the repository build, not the operator's
  // installed profile (same pattern as the v3 runner).
  const dshHome = mkdtempSync(join(tmpdir(), 'starhive-m4-web-dsh-'))
  mkdirSync(join(dshHome, 'profiles'), { recursive: true })
  spawnSync('ln', ['-sfn', join(REPO, 'profiles', 'default'), join(dshHome, 'profiles', 'default')])
  let dsh
  let chrome
  let cdp
  let exitCode = 0
  try {
    const seeded = await seed(runtime, home)
    log(`seed: review=${seeded.reviewDefinitionId} result=${seeded.reviewResultId} credential=${seeded.credentialId} grant=${seeded.grantId}`)

    const webPort = 15_300 + Math.floor(Math.random() * 300)
    const transportPort = 19_300 + Math.floor(Math.random() * 400)
    dsh = startDsh(home, webPort, transportPort, dshHome)
    const url = await dsh.ready
    log(`dsh ready: ${url}`)
    const deviceUrl = `${url.split('#')[0]}#/device`
    const apiCall = async (endpoint, payload = {}) => {
      const body = JSON.stringify({
        type: 'client-request',
        rpcId: `${Date.now()}-${Math.random()}`,
        method: 'starhive',
        payload: { endpoint, payload },
      })
      return evaluate(
        cdp,
        `fetch('/api/starhive', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: ${JSON.stringify(body)},
        }).then((response) => response.json()).then((value) => value.result)`,
      )
    }

    chrome = await launchChrome()
    cdp = await connectCdp(chrome.wsUrl)
    await cdp.send('Page.enable')
    await cdp.send('Runtime.enable')
    await cdp.send('Log.enable')
    await cdp.send('Page.navigate', { url: deviceUrl })
    await waitForExpression(
      cdp,
      `document.readyState === 'complete'
        && document.querySelector('[data-starhive-panel="starhive"][data-starhive-route="device"] [data-device-region]') !== null`,
      30_000,
      'device workspace mount',
    )

    // WP10 replaced the v3 placeholder with the real three-area device view.
    assert(
      'W1 Device mounts the three-area workspace',
      await evaluate(
        cdp,
        `(() => {
          const node = document.querySelector('[data-starhive-route="device"]')
          return node !== null && node.querySelector('.sh-device') !== null
            && node.querySelector('.sh-device-main') !== null
            && node.querySelector('.sh-device-column') !== null
            && !(node.textContent ?? '').includes('待与用户讨论后设计')
        })()`,
      ),
      'device workspace',
    )
    assert(
      'W1 the retired review/memory/vault admin cards are gone',
      await evaluate(cdp, `document.querySelector('[data-starhive-card]') === null`),
      'no admin cards',
    )
    assert(
      'W1 v3 chrome (rail + four tabs + chat column) is present',
      await evaluate(
        cdp,
        `Boolean(document.querySelector('[data-starhive-rail]')
          && document.querySelector('[data-starhive-chat]')
          && document.querySelectorAll('[data-starhive-tab]').length === 4)`,
      ),
      'chrome',
    )

    // M4 capabilities remain API-reachable although the UI is deferred.
    const reviewList = await apiCall('review/list')
    assert(
      'W1 review/list still returns the seeded configuration',
      reviewList?.ok === true && Array.isArray(reviewList.value) && reviewList.value.length >= 1,
      JSON.stringify(reviewList?.value?.length ?? reviewList),
    )
    const queueBefore = await apiCall('memory/queue/list', { status: 'pending' })
    const candidate = queueBefore?.ok === true ? queueBefore.value?.[0] : null
    assert(
      'W1 memory candidate queue still returns the seeded candidate',
      candidate !== null && candidate !== undefined,
      JSON.stringify(queueBefore?.value?.length ?? queueBefore),
    )
    const confirmResult = await apiCall('memory/facts/confirm', { candidateId: candidate?.id })
    assert('W3 memory confirm remains API-reachable', confirmResult?.ok === true, JSON.stringify(confirmResult))
    const queueAfter = await apiCall('memory/queue/list', { status: 'pending' })
    assert(
      'W3 confirming removes the pending candidate',
      queueAfter?.ok === true && queueAfter.value.length === 0,
      JSON.stringify(queueAfter?.value?.length ?? queueAfter),
    )
    const rebuild = await apiCall('memory/index/rebuild')
    assert('W3 memory index rebuild remains API-reachable', rebuild?.ok === true, JSON.stringify(rebuild))

    const vaultBefore = await apiCall('vault/status')
    assert(
      'W4 vault starts locked',
      vaultBefore?.ok === true && vaultBefore.value?.unlocked === false,
      JSON.stringify(vaultBefore),
    )
    const unlock = await apiCall('vault/unlock', { passphrase: PASSPHRASE })
    assert('W4 vault unlock remains API-reachable', unlock?.ok === true, JSON.stringify(unlock))
    const vaultAfter = await apiCall('vault/status')
    assert(
      'W4 unlock flips the status to unlocked',
      vaultAfter?.ok === true && vaultAfter.value?.unlocked === true,
      JSON.stringify(vaultAfter),
    )
    const credentials = await apiCall('vault/list')
    const grants = await apiCall('vault/grants')
    assert(
      'W4 credential metadata is returned without plaintext',
      credentials?.ok === true
        && credentials.value.credentials.length >= 1
        && !JSON.stringify(credentials.value).includes(VAULT_SECRET),
      JSON.stringify(credentials?.value?.credentials?.length ?? credentials),
    )
    assert(
      'W4 the Grant list is returned',
      grants?.ok === true && grants.value.grants.length >= 1,
      JSON.stringify(grants?.value?.grants?.length ?? grants),
    )
    const lock = await apiCall('vault/lock')
    assert('W4 vault lock remains API-reachable', lock?.ok === true, JSON.stringify(lock))
    const vaultLocked = await apiCall('vault/status')
    assert(
      'W4 lock flips the status back to locked',
      vaultLocked?.ok === true && vaultLocked.value?.unlocked === false,
      JSON.stringify(vaultLocked),
    )

    const html = await evaluate(cdp, `document.body.outerHTML`)
    writeFileSync(join(DOM_DIR, 'admin.html'), `${html}\n`)
    assert('console has no errors', cdp.consoleErrors.length === 0, JSON.stringify(cdp.consoleErrors.slice(0, 5)))
  } catch (error) {
    if (cdp !== undefined) {
      try {
        const html = await evaluate(cdp, `document.body.outerHTML`)
        writeFileSync(join(DOM_DIR, 'failure.html'), `${html}\n`)
      } catch {
        // page may already be gone
      }
    }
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
    rmSync(dshHome, { recursive: true, force: true })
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
  reportEvidence(REPO, ARTIFACTS)
  process.exitCode = exitCode
}

await main()
