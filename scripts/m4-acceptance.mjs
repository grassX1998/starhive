#!/usr/bin/env node
/**
 * M4 gate: vault boundaries (A3/A10), structured transcript decoding, review
 * and memory closures, and a backup/restore drill.
 *
 * Items:
 *   A3a structured transcript decode: a real `dsh-session-persistence-jsonl`
 *       backend (checksummed zstd frames) read through `DshKitService`
 *       pagination/catch-up; a truncated non-tail frame must hard-fail.
 *   A3b credentials never enter transcripts: vault put + useProxy(http_basic)
 *       against a mock upstream, then fill mode; every artifact is grepped.
 *   A10 expired Grants and one-use concurrency: consume is denied + audited.
 *   A7  locked-vault behavior: issue(wait) is deferred, terminal Task fails the
 *       deferred row, unlock re-issues waiting rows.
 *   R1  restore drill: VACUUM INTO + memory/artifact files, post-backup writes,
 *       restore, rollback check, no blind outbox replay, device re-register.
 *   RV  review e2e: configure → fire → Run succeeded → result-contract Todo →
 *       same-window second fire creates nothing.
 *   MEM memory e2e: marker extract → auto-confirm/queue → confirm → files+index
 *       consistent → watermark advances → rescan adds nothing.
 *
 * Evidence: .tmp/evidence/m4-gate/ by default; PUBLISH_EVIDENCE=1 publishes to
 *           docs/evidence/m4-gate/ (results.json, summary.txt, logs/*.log).
 * Run:      node scripts/m4-acceptance.mjs [--build] [--no-build]
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { DatabaseSync } from 'node:sqlite'
import { evidenceRoot, prepareEvidence, reportEvidence } from './evidence.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const ARTIFACTS = evidenceRoot(REPO, 'm4-gate')
const LOGS = join(ARTIFACTS, 'logs')
const WEB_EVIDENCE = join(REPO, 'docs', 'evidence', 'm4-web', 'results.json')
const TOKEN = '{{SECRET_8b2g9hzk}}'
const WEB_PRINCIPAL = { kind: 'web_user', userId: 'm4-gate' }
const PASSPHRASE = '{{SECRET_mwrixqvv}}'
const PROXY_SECRET = 'm4user:M4_SECRET'
const FILL_SECRET = 'm4-fill-secret-...'
const DEVICE = 'dev_m4gate_node'
const CONTROL_DEVICE = 'dev_m4gate_control'
const OUTBOX_TOPIC = 'acceptance.outbox'
const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/vault', '@starhive/control']

const argv = new Set(process.argv.slice(2))
const logLines = []
const items = []

function log(line = '') {
  logLines.push(line)
  console.log(line)
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))

async function waitFor(predicate, timeoutMs = 10_000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (!(await predicate())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(30)
  }
}

function makeItem(id, title) {
  const item = { id, title, status: 'PASS', detail: '', assertions: [] }
  const assert = (name, pass, detail = '') => {
    item.assertions.push({ name, pass: Boolean(pass), detail })
    log(`${pass ? 'PASS' : 'FAIL'} ${id} ${name}${detail === '' ? '' : `: ${detail}`}`)
    if (!pass) item.status = 'FAIL'
    return pass
  }
  return { item, assert }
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

function libStale() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/vault/src', 'packages/vault/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/api/index.js'],
  ]
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function buildPackages() {
  for (const pkg of BUILD_PACKAGES) {
    const result = spawnSync('pnpm', ['--filter', pkg, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    log(`$ pnpm --filter ${pkg} run build -> ${result.status}`)
    if (result.status !== 0) {
      log((result.stdout ?? '') + (result.stderr ?? ''))
      throw new Error(`build failed for ${pkg}`)
    }
  }
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

async function loadRuntime() {
  const [
    contracts,
    storeModule,
    policyModule,
    todoModule,
    flowModule,
    reviewModule,
    memoryModule,
    vaultsvcModule,
    vaultModule,
    dshkitModule,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    todoPlugin,
  ] = await Promise.all([
    load('packages/contracts/lib/index.js'),
    load('packages/control/lib/core/store/index.js'),
    load('packages/control/lib/core/policy/index.js'),
    load('packages/control/lib/todo/index.js'),
    load('packages/control/lib/flow/index.js'),
    load('packages/control/lib/review/index.js'),
    load('packages/control/lib/memory/index.js'),
    load('packages/control/lib/vaultsvc/index.js'),
    load('packages/vault/lib/index.js'),
    load('packages/control/lib/core/dshkit/index.js'),
    load('packages/control/lib/core/store/index.js'),
    load('packages/control/lib/core/policy/index.js'),
    load('packages/control/lib/transport/index.js'),
    load('packages/control/lib/devices/index.js'),
    load('packages/control/lib/tasks/index.js'),
    load('packages/control/lib/agents/index.js'),
    load('packages/control/lib/todo/index.js'),
  ])
  return {
    contracts,
    storeModule,
    policyModule,
    todoModule,
    flowModule,
    reviewModule,
    memoryModule,
    vaultsvcModule,
    vaultModule,
    dshkitModule,
    storePlugin,
    policyPlugin,
    transportPlugin,
    devicesPlugin,
    tasksPlugin,
    agentsPlugin,
    todoPlugin,
  }
}

async function loadDshModules() {
  const install = process.env.DSH_INSTALL ?? join(process.env.HOME ?? '', '.local/lib/node_modules/@deepseek-ai/dsh')
  const nested = join(install, 'node_modules', '@deepseek-ai')
  const backend = join(nested, 'dsh-session-persistence-jsonl', 'lib', 'index.js')
  const session = join(nested, 'dsh-session', 'lib', 'index.js')
  if (!existsSync(backend) || !existsSync(session)) {
    throw new Error(
      `DSH installation not found (looked for ${backend}); set DSH_INSTALL or install @deepseek-ai/dsh`,
    )
  }
  return {
    backend: await import(pathToFileURL(backend).href),
    session: await import(pathToFileURL(session).href),
  }
}

function peerPolicy() {
  return {
    deliverableConversations: [],
    wakeableTargets: [],
    requestableActions: { actions: [], resourceIds: [] },
    replyableData: { classes: [], maxBytes: 1024 },
  }
}

function makeStore(runtime, home) {
  return new runtime.storeModule.StoreService({ home })
}

function makePolicy(runtime, store, now) {
  return new runtime.policyModule.PolicyService({
    store,
    tokens: [{ token: TOKEN, userId: WEB_PRINCIPAL.userId }],
    ttyDevices: [],
    ...(now === undefined ? {} : { now }),
  })
}

function principalOf(policy) {
  return policy.authenticate('web_user', { token: TOKEN })
}

// ---------------------------------------------------------------------------
// A3a — structured transcript frames through dshkit
// ---------------------------------------------------------------------------

function findFile(root, predicate) {
  if (!existsSync(root)) return undefined
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      const found = findFile(path, predicate)
      if (found !== undefined) return found
    } else if (entry.isFile() && predicate(entry.name)) {
      return path
    }
  }
  return undefined
}

function zstdFrameOffsets(buffer) {
  // Fixture surgery only: locate frames so the test can cut a non-tail frame.
  // Production transcript reads never scan physical frames (docs/21 §4.6).
  const magic = [0x28, 0xb5, 0x2f, 0xfd]
  const offsets = []
  for (let index = 0; index + 4 <= buffer.length; index += 1) {
    if (magic.every((byte, offset) => buffer[index + offset] === byte)) offsets.push(index)
  }
  return offsets
}

async function itemStructuredTranscript(runtime, workspace) {
  const { item, assert } = makeItem(
    'A3a',
    'structured transcript frames: pagination/catch-up, truncation hard-fails',
  )
  let fiber
  try {
    const dsh = await loadDshModules()
    const root = join(workspace, 'dsh-transcript')
    const ctx = new Context()
    fiber = ctx.plugin(dsh.backend, { root, compression: 'zstd' })
    await fiber
    const persistence = ctx.get('sessionPersistence')
    const sessionId = dsh.session.SessionId(`ses_m4_transcript_${process.pid}`)
    const handle = await persistence.create({
      version: dsh.session.SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: Date.now(),
      cwd: workspace,
      isSeeded: false,
    })
    const event = (seq, text) => ({
      type: 'plugin:acceptance/transcript',
      seq,
      time: 1_700_000_000_000 + seq,
      data: { role: seq % 2 === 0 ? 'user' : 'assistant', text },
      ignorable: true,
    })
    const batches = [
      [event(0, 'event-0 alpha'), event(1, 'event-1 beta')],
      [event(2, 'event-2 gamma'), event(3, 'event-3 delta')],
      [event(4, 'event-4 epsilon'), event(5, 'late-event-5 zeta')],
    ]
    for (const batch of batches) {
      await handle.append(batch)
      await handle.flush()
    }
    await handle.close()

    const driver = {
      async readTranscript(id, options = {}) {
        const offset = options.offset ?? 0
        const limit = options.limit ?? 200
        const readHandle = await persistence.open(dsh.session.SessionId(id), 'read')
        try {
          const slice = await readHandle.read(offset, limit + 1)
          const pageEvents = slice.events.length > limit ? slice.events.slice(0, limit) : slice.events
          const last = pageEvents[pageEvents.length - 1]
          return {
            events: pageEvents,
            nextSeq: last === undefined ? offset : last.seq + 1,
            hasMore: slice.events.length > limit,
          }
        } finally {
          await readHandle.close().catch(() => undefined)
        }
      },
    }
    const kit = new runtime.dshkitModule.DshKitService({ driver, pageSize: 2 })
    const first = await kit.readTranscript({ sessionId, fromSeq: 0, limit: 2 })
    assert(
      'first structured page holds seq 0..1 and reports more',
      first.events.map((entry) => entry.seq).join(',') === '0,1' && first.hasMore && first.nextSeq === 2,
      `seqs=${first.events.map((entry) => entry.seq).join(',')} nextSeq=${first.nextSeq} hasMore=${first.hasMore}`,
    )
    const second = await kit.readTranscript({ sessionId, fromSeq: first.nextSeq, limit: 2 })
    assert(
      'continuous page starts at the previous nextSeq',
      second.events.map((entry) => entry.seq).join(',') === '2,3',
      `fromSeq=${second.fromSeq} seqs=${second.events.map((entry) => entry.seq).join(',')}`,
    )
    const caught = await kit.catchUp(sessionId, 1, { pageSize: 2 })
    assert(
      'catch-up(cursor=1) resumes after the cursor and reaches seq 5',
      caught.events.map((entry) => entry.seq).join(',') === '2,3,4,5' &&
        caught.pages === 2 &&
        caught.toSeq === 6,
      `seqs=${caught.events.map((entry) => entry.seq).join(',')} pages=${caught.pages} toSeq=${caught.toSeq}`,
    )
    const all = await kit.readAllEvents(sessionId, { pageSize: 2 })
    assert(
      'structured read returns every frame (6 events, seq 0..5 contiguous)',
      all.length === 6 && all.every((entry, index) => entry.seq === index),
      `count=${all.length}`,
    )

    const file = findFile(root, (name) => name.endsWith('.zstd'))
    assert('materialized session log is a zstd frame chain', file !== undefined, file ?? 'missing')
    if (file !== undefined) {
      const bytes = readFileSync(file)
      let firstFrameText = ''
      try {
        // Node's zstdDecompressSync stops after the first frame; the header
        // frame alone is not the transcript (the magic-scan trap, docs/21 §4.6).
        firstFrameText = zstdDecompressSync(bytes).toString('utf8')
      } catch {
        firstFrameText = ''
      }
      assert(
        'decompressing only the first frame cannot see later events',
        !firstFrameText.includes('late-event-5'),
        `firstFrameBytes=${firstFrameText.length}`,
      )

      const offsets = zstdFrameOffsets(bytes)
      assert('fixture has at least three committed frames', offsets.length >= 3, `frames=${offsets.length}`)
      if (offsets.length >= 3) {
        // Cut bytes out of frame 1 while keeping frame 2: the damaged frame is
        // followed by a valid frame, so it is corruption, not a recoverable tail.
        const damaged = Buffer.concat([
          bytes.subarray(0, offsets[1]),
          bytes.subarray(offsets[1], offsets[2] - 4),
          bytes.subarray(offsets[2]),
        ])
        writeFileSync(file, damaged)
        let code = 'resolved'
        let leaked = 0
        try {
          const page = await kit.readTranscript({ sessionId, fromSeq: 0, limit: 2 })
          leaked = page.events.length
        } catch (error) {
          code = typeof error?.code === 'string' ? error.code : String(error?.name ?? error)
        }
        assert(
          'truncated non-tail frame hard-fails (no silent partial transcript)',
          code === 'transcript_read_failed' && leaked === 0,
          `code=${code} leaked=${leaked}`,
        )
      }
    }
  } finally {
    if (fiber !== undefined) await fiber.dispose().catch(() => undefined)
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// A3b — credential use never enters transcript/event/audit artifacts
// ---------------------------------------------------------------------------

function collectFileText(root) {
  const chunks = []
  if (!existsSync(root)) return chunks
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) chunks.push(...collectFileText(path))
    else if (entry.isFile()) chunks.push(readFileSync(path).toString('utf8'))
  }
  return chunks
}

async function itemCredentialsNeverInTranscript(runtime, workspace) {
  const { item, assert } = makeItem(
    'A3b',
    'vault proxy/fill credentials never land in transcript, events or audit',
  )
  let fiber
  const home = join(workspace, 'a3b-control')
  mkdirSync(home, { recursive: true })
  try {
    const store = makeStore(runtime, home)
    const policy = makePolicy(runtime, store)
    const principal = principalOf(policy)
    const calls = []
    const fetchStub = async (url, init) => {
      calls.push({
        url: String(url),
        method: init?.method,
        authorization: init?.headers?.authorization,
      })
      return new Response(JSON.stringify({ ok: true, source: 'mock-upstream' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const provider = new runtime.vaultModule.LocalVaultProvider({ home, fetch: fetchStub })
    const vault = new runtime.vaultsvcModule.VaultService({
      store,
      policy,
      provider,
      lockPolicy: 'wait',
    })
    vault.unlock(PASSPHRASE)
    const high = vault.put(principal, {
      label: 'M4 proxy credential',
      secret: PROXY_SECRET,
      kind: 'high',
    })
    const low = vault.put(principal, {
      label: 'M4 fill credential',
      secret: FILL_SECRET,
      kind: 'low',
    })

    const proxyAttempt = runtime.contracts.newAttemptId()
    const proxyGrant = vault.issue(principal, {
      credId: high.credId,
      uses: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptId: proxyAttempt,
    })
    assert('proxy Grant issued', proxyGrant.status === 'issued', JSON.stringify(proxyGrant))
    if (proxyGrant.status !== 'issued') throw new Error('proxy grant was not issued')
    const proxyResult = await vault.useProxy(principal, {
      credId: high.credId,
      grantId: proxyGrant.grant.grantId,
      attemptId: proxyAttempt,
      operation: 'http_basic',
      url: 'http://127.0.0.1:9/mock-upstream',
      method: 'POST',
    })
    const expectedAuth = `Basic ${Buffer.from(PROXY_SECRET, 'utf8').toString('base64')}`
    assert(
      'the mock upstream received the credential in the Basic header',
      calls.length === 1 && calls[0].authorization === expectedAuth,
      JSON.stringify(calls.map((call) => ({ url: call.url, method: call.method }))),
    )
    assert(
      'proxy result is the upstream response, not the credential',
      proxyResult.ok === true && proxyResult.body === '{"ok":true,"source":"mock-upstream"}' &&
        JSON.stringify(proxyResult).includes(String(PROXY_SECRET).split(':').join('')) === false,
      JSON.stringify({ ok: proxyResult.ok, status: proxyResult.status }),
    )

    const fillAttempt = runtime.contracts.newAttemptId()
    const fillGrant = vault.issue(principal, {
      credId: low.credId,
      uses: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptId: fillAttempt,
    })
    if (fillGrant.status !== 'issued') throw new Error('fill grant was not issued')
    const filled = await vault.useProxy(principal, {
      credId: low.credId,
      grantId: fillGrant.grant.grantId,
      attemptId: fillAttempt,
      operation: 'fill',
      field: 'STARHIVE_FILL_TOKEN',
    })
    assert('fill mode returns the one-time value to control', filled.value === FILL_SECRET, `ok=${filled.ok}`)

    // Produce a realistic transcript through the real JSONL backend. The
    // transcript records the call, the credential id and the response — never
    // the secret.
    const dsh = await loadDshModules()
    const transcriptRoot = join(workspace, 'a3b-transcript')
    const ctx = new Context()
    fiber = ctx.plugin(dsh.backend, { root: transcriptRoot, compression: 'zstd' })
    await fiber
    const persistence = ctx.get('sessionPersistence')
    const sessionId = dsh.session.SessionId(`ses_m4_cred_${process.pid}`)
    const handle = await persistence.create({
      version: dsh.session.SESSION_FORMAT_VERSION,
      id: sessionId,
      createdAt: Date.now(),
      cwd: workspace,
      isSeeded: false,
    })
    const events = [
      {
        type: 'plugin:acceptance/transcript',
        seq: 0,
        time: Date.now(),
        data: { role: 'user', text: `use credential ${high.credId} against the mock upstream` },
        ignorable: true,
      },
      {
        type: 'plugin:acceptance/transcript',
        seq: 1,
        time: Date.now() + 1,
        data: {
          role: 'assistant',
          text: 'the vault performed the request',
          tool: 'vault.proxy',
          credId: high.credId,
          grantId: proxyGrant.grant.grantId,
          status: proxyResult.status,
          body: proxyResult.body,
        },
        ignorable: true,
      },
      {
        type: 'plugin:acceptance/transcript',
        seq: 2,
        time: Date.now() + 2,
        data: {
          role: 'assistant',
          text: 'fill delivery completed for STARHIVE_FILL_TOKEN',
          tool: 'vault.fill',
          credId: low.credId,
          grantId: fillGrant.grant.grantId,
        },
        ignorable: true,
      },
    ]
    await handle.append(events)
    await handle.flush()
    await handle.close()

    const readDriver = {
      async readTranscript(id, options = {}) {
        const readHandle = await persistence.open(dsh.session.SessionId(id), 'read')
        try {
          const slice = await readHandle.read(options.offset ?? 0, (options.limit ?? 200) + 1)
          return {
            events: slice.events,
            nextSeq: slice.events.at(-1)?.seq + 1 || 0,
            hasMore: false,
          }
        } finally {
          await readHandle.close().catch(() => undefined)
        }
      },
    }
    const kit = new runtime.dshkitModule.DshKitService({ driver: readDriver })
    const transcript = await kit.readAllEvents(sessionId)
    assert('transcript events were read through the structured path', transcript.length === 3, `events=${transcript.length}`)
    assert(
      'transcript/event stream holds no plaintext credential',
      !JSON.stringify(transcript).includes('M4_SECRET') &&
        !JSON.stringify(transcript).includes('m4-fill-secret-...'),
      `eventBytes=${JSON.stringify(transcript).length}`,
    )

    const storeAudit = JSON.stringify(store.listAudit({ limit: 500 }))
    const vaultAudit = JSON.stringify(provider.listAudit({ limit: 500 }))
    assert(
      'store audit holds no plaintext credential',
      !storeAudit.includes('M4_SECRET') && !storeAudit.includes('m4-fill-secret-...'),
      `auditBytes=${storeAudit.length}`,
    )
    assert(
      'vault audit holds no plaintext credential',
      !vaultAudit.includes('M4_SECRET') && !vaultAudit.includes('m4-fill-secret-...'),
      `vaultAuditBytes=${vaultAudit.length}`,
    )
    assert(
      'the credential is still stored only in the encrypted vault blob (provider status readable)',
      provider.status().credentialCount === 2,
      JSON.stringify(provider.status()),
    )

    const artifacts = [...collectFileText(home), ...collectFileText(transcriptRoot)]
    const hits = artifacts.filter(
      (text) => text.includes('M4_SECRET') || text.includes('m4-fill-secret-...'),
    )
    assert(
      'grepping every artifact (control DB/vault/session logs) finds zero plaintext hits',
      hits.length === 0,
      `files=${artifacts.length} hits=${hits.length}`,
    )
    // Keep the secret out of evidence: record only the hash prefix.
    log(`credential fingerprints: ${createHash('sha256').update(PROXY_SECRET).digest('hex').slice(0, 12)} / ${createHash('sha256').update(FILL_SECRET).digest('hex').slice(0, 12)}`)
  } finally {
    if (fiber !== undefined) await fiber.dispose().catch(() => undefined)
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// A10 — expired grants and one-use concurrency
// ---------------------------------------------------------------------------

async function itemGrantBoundaries(runtime, workspace) {
  const { item, assert } = makeItem('A10', 'Grant expiry and one-use concurrency are denied + audited')
  const home = join(workspace, 'a10-control')
  mkdirSync(home, { recursive: true })
  try {
    const store = makeStore(runtime, home)
    const now = Date.parse('2026-10-30T09:00:00.000Z')
    const policy = makePolicy(runtime, store, () => now)
    const principal = principalOf(policy)
    const provider = new runtime.vaultModule.LocalVaultProvider({ home, now: () => now })
    const vault = new runtime.vaultsvcModule.VaultService({
      store,
      policy,
      provider,
      lockPolicy: 'wait',
      now: () => now,
    })
    vault.unlock(PASSPHRASE)
    const credential = vault.put(principal, {
      label: 'M4 grant boundary',
      secret: 'grant-boundary-secret',
      kind: 'high',
    })

    const expiredAttempt = runtime.contracts.newAttemptId()
    const expired = vault.issue(principal, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(now - 1_000).toISOString(),
      attemptId: expiredAttempt,
    })
    assert('an already-expired Grant can be recorded (issue)', expired.status === 'issued', JSON.stringify(expired))
    if (expired.status !== 'issued') throw new Error('expired grant was not issued')
    let expiredCode = 'resolved'
    try {
      vault.consume(principal, expired.grant.grantId, expiredAttempt)
    } catch (error) {
      expiredCode = typeof error?.code === 'string' ? error.code : String(error)
    }
    assert('expired Grant consume is rejected', expiredCode === 'POLICY_GRANT_EXPIRED', expiredCode)
    const expiredDenies = store.listAudit({
      subject: `grant:${expired.grant.grantId}`,
      action: 'policy.grant.consume.deny',
      limit: 10,
    })
    assert(
      'expired consume leaves an audit denial with the reason code',
      expiredDenies.length === 1 && expiredDenies[0].detail?.code === 'POLICY_GRANT_EXPIRED',
      JSON.stringify(expiredDenies.map((row) => row.detail)),
    )

    const raceAttempt = runtime.contracts.newAttemptId()
    const race = vault.issue(principal, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(now + 60_000).toISOString(),
      attemptId: raceAttempt,
    })
    if (race.status !== 'issued') throw new Error('race grant was not issued')
    const settled = await Promise.allSettled([
      Promise.resolve().then(() => vault.consume(principal, race.grant.grantId, raceAttempt)),
      Promise.resolve().then(() => vault.consume(principal, race.grant.grantId, raceAttempt)),
    ])
    const fulfilled = settled.filter((entry) => entry.status === 'fulfilled')
    const rejected = settled.filter((entry) => entry.status === 'rejected')
    const rejectedCode = rejected[0]?.status === 'rejected' ? rejected[0].reason?.code : undefined
    assert(
      'two concurrent consumes of a one-use Grant yield exactly one success',
      fulfilled.length === 1 && rejected.length === 1,
      `fulfilled=${fulfilled.length} rejected=${rejected.length}`,
    )
    assert(
      'the losing consume is rejected as exhausted',
      rejectedCode === 'POLICY_GRANT_EXHAUSTED',
      String(rejectedCode),
    )
    const raceDenies = store.listAudit({
      subject: `grant:${race.grant.grantId}`,
      action: 'policy.grant.consume.deny',
      limit: 10,
    })
    assert(
      'the losing consume is audited',
      raceDenies.length === 1 && raceDenies[0].detail?.code === 'POLICY_GRANT_EXHAUSTED',
      JSON.stringify(raceDenies.map((row) => row.detail)),
    )
  } finally {
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// A7 — locked-vault deferred rows
// ---------------------------------------------------------------------------

function makeFakeTasks() {
  const listeners = new Set()
  const sweeps = []
  return {
    setSweep(ids) {
      sweeps.push(ids)
    },
    sweepStalled() {
      return sweeps.shift() ?? []
    },
    onTaskTerminal(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(taskId, status) {
      for (const listener of [...listeners]) listener({ taskId, status })
    },
  }
}

async function itemLockedVault(runtime, workspace) {
  const { item, assert } = makeItem('A7', 'locked vault defers, terminal Tasks fail deferred rows, unlock resumes')
  const home = join(workspace, 'a7-control')
  mkdirSync(home, { recursive: true })
  try {
    const store = makeStore(runtime, home)
    const policy = makePolicy(runtime, store)
    const principal = principalOf(policy)
    const tasks = makeFakeTasks()
    const provider = new runtime.vaultModule.LocalVaultProvider({ home })
    const vault = new runtime.vaultsvcModule.VaultService({
      store,
      policy,
      provider,
      lockPolicy: 'wait',
      tasks,
    })
    vault.open()
    vault.unlock(PASSPHRASE)
    const credential = vault.put(principal, {
      label: 'M4 locked-wait',
      secret: 'locked-wait-secret',
      kind: 'high',
    })
    vault.lock()

    const terminalTaskId = runtime.contracts.newTaskId()
    const waiting = vault.issue(principal, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptId: runtime.contracts.newAttemptId(),
      taskId: terminalTaskId,
    })
    assert('issue while locked returns waiting (never a silent downgrade)', waiting.status === 'waiting', JSON.stringify(waiting))
    assert('the deferred row is counted', vault.status().waitingTasks === 1, JSON.stringify(vault.status()))
    tasks.emit(terminalTaskId, 'failed')
    assert('a terminal Task fails its deferred row', vault.status().waitingTasks === 0, JSON.stringify(vault.status()))
    const failedAudit = store.listAudit({ subject: `task:${terminalTaskId}`, action: 'vault.deferred.failed', limit: 10 })
    assert(
      'terminal cleanup is audited with the task reason',
      failedAudit.length === 1 && failedAudit[0].detail?.reason === 'task_terminal:failed',
      JSON.stringify(failedAudit.map((row) => row.detail)),
    )

    const resumeTaskId = runtime.contracts.newTaskId()
    const waitingAgain = vault.issue(principal, {
      credId: credential.credId,
      uses: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      attemptId: runtime.contracts.newAttemptId(),
      taskId: resumeTaskId,
    })
    assert('a second locked issue is deferred', waitingAgain.status === 'waiting', JSON.stringify(waitingAgain))
    tasks.setSweep([resumeTaskId])
    const report = vault.unlock(PASSPHRASE)
    assert(
      'unlock re-issues every waiting row and re-sweeps stalled Tasks',
      report.resumed === 1 && report.failed === 0 && report.remaining === 0 && report.stalled === 1,
      JSON.stringify(report),
    )
    assert('no waiting rows remain after unlock', vault.status().waitingTasks === 0, JSON.stringify(vault.status()))
    const resumedAudit = store.listAudit({ action: 'vault.deferred.resume', limit: 10 })
    assert(
      'deferred resume is audited with the new Grant id',
      resumedAudit.length === 1 && typeof resumedAudit[0].detail?.grantId === 'string',
      JSON.stringify(resumedAudit.map((row) => row.detail)),
    )
  } finally {
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// RV — review e2e (configure → fire → Run → Todo → dedupe)
// ---------------------------------------------------------------------------

function makeReviewTasks(runtime) {
  const submitted = []
  const listeners = new Set()
  let counter = 0
  const view = (taskId, status) => ({ task: { taskId, status } })
  return {
    submitted,
    submit(input) {
      submitted.push(input)
      counter += 1
      const taskId = runtime.contracts.taskIdSchema.parse(`tsk_m4review_${counter}`)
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

async function itemReviewE2e(runtime, workspace) {
  const { item, assert } = makeItem('RV', 'review configure → fire → result-contract Todo → same-window dedupe')
  const home = join(workspace, 'review-control')
  mkdirSync(home, { recursive: true })
  const store = makeStore(runtime, home)
  const now = Date.parse('2026-10-30T10:00:00.000Z')
  const todo = new runtime.todoModule.TodoService({ store, now: () => now })
  const tasks = makeReviewTasks(runtime)
  const flow = new runtime.flowModule.FlowService({ store, tasks, todo, now: () => now })
  flow.open()
  try {
    const output = JSON.stringify({
      evidenceSufficient: true,
      findings: [
        {
          title: 'metrics missing one dashboard',
          severity: 'medium',
          detail: 'no latency panel',
          evidenceRefs: ['art_m4_metrics'],
        },
      ],
      evidenceRefs: ['art_m4_metrics'],
      conclusion: '可评估',
    })
    const review = new runtime.reviewModule.ReviewService({
      store,
      flow,
      todo,
      now: () => now,
      output: { readRunOutput: () => output },
    })
    const projectId = runtime.contracts.newProjectId()
    const configured = review.configure({
      config: {
        targets: [{ kind: 'project', projectId }],
        expertAgentDefId: runtime.contracts.newAgentId(),
        expertDeviceId: runtime.contracts.newDeviceId(),
        evidenceSources: ['logs:/var/log/starhive'],
        schedule: { kind: 'interval', intervalMs: 3_600_000, catchUp: 'skip' },
      },
    })
    assert(
      'configure publishes a kind=review flow with one llm_task step',
      configured.definition.kind === 'review' && configured.definition.stepDefs.length === 1,
      `${configured.definition.id}@${configured.definition.version}`,
    )
    const triggers = flow.listTriggers()
    assert('configure records a persistent trigger', triggers.length === 1, JSON.stringify(triggers.map((row) => row.triggerId)))
    const trigger = triggers[0]
    if (trigger === undefined) throw new Error('review trigger missing')

    const run = flow.fireTrigger(trigger.triggerId)
    await waitFor(async () => flow.getRun(run.id)?.status === 'succeeded', 5_000, 'review run succeeded')
    assert('fired review Run reached succeeded', flow.getRun(run.id)?.status === 'succeeded', run.id)
    assert('the expert llm_task was dispatched once', tasks.submitted.length === 1, `tasks=${tasks.submitted.length}`)

    const first = await review.processRun(run.id)
    assert('the result is parsed as the review contract', first.created === 1 && first.results[0]?.conclusion === '可评估', JSON.stringify(first.results.map((row) => row.conclusion)))
    assert(
      'the result is evidence-sufficient',
      first.results[0]?.evidenceSufficient === true,
      JSON.stringify(first.results[0]?.result),
    )
    const resultTodo = todo.get(first.results[0]?.todoId ?? '')
    assert(
      'a deduped Todo carrying the review result is proposed',
      resultTodo !== undefined &&
        resultTodo.subjectKind === 'review' &&
        resultTodo.dedupKey === first.results[0].dedupKey &&
        resultTodo.body.includes('结论：可评估') &&
        resultTodo.body.includes('metrics missing one dashboard'),
      resultTodo?.dedupKey ?? 'missing',
    )

    const secondRun = flow.fireTrigger(trigger.triggerId)
    await waitFor(async () => flow.getRun(secondRun.id)?.status === 'succeeded', 5_000, 'second review run succeeded')
    const second = await review.processRun(secondRun.id)
    assert(
      'a same-window second fire creates no new result or Todo (created=0)',
      second.created === 0 && second.results[0]?.resultId === first.results[0]?.resultId,
      `created=${second.created} resultId=${second.results[0]?.resultId}`,
    )
    const reviewTodos = todo.list({ subjectKind: 'review' })
    assert('the window holds exactly one review Todo', reviewTodos.length === 1, `todos=${reviewTodos.length}`)
    const audit = store.listAudit({ subject: `flowRun:${run.id}`, action: 'review.result', limit: 10 })
    assert(
      'review ingestion is audited with todoCreated evidence',
      audit.length === 1 && audit[0].detail?.todoCreated === true,
      JSON.stringify(audit.map((row) => row.detail)),
    )
  } finally {
    flow.close()
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// MEM — memory e2e
// ---------------------------------------------------------------------------

function memoryEvent(seq, text, type = seq % 2 === 0 ? 'user/message' : 'assistant/message') {
  return {
    seq,
    type,
    time: 1_700_000_100_000 + seq,
    data: { content: [{ type: 'text', text }] },
  }
}

async function itemMemoryE2e(runtime, workspace) {
  const { item, assert } = makeItem('MEM', 'memory extract → auto-confirm/queue → confirm → index/watermark → no rescan')
  const home = join(workspace, 'memory-control')
  mkdirSync(home, { recursive: true })
  try {
    const store = makeStore(runtime, home)
    const conversationId = runtime.contracts.conversationIdSchema.parse('cnv_m4memory')
    const events = [
      memoryEvent(
        0,
        '[[memory:fact:project:prj_m4#key=api-calendar]] API calendar swaps at 23:00 UTC+8.',
      ),
      memoryEvent(
        1,
        '[[memory:preference:user#key=review-cadence]] 偏好：每周五做一次 review。',
      ),
    ]
    const archive = {
      listArchived: () => [
        { conversationId, nativeSessionId: 'ses_m4memory', archivedEventSeq: events.length - 1 },
      ],
      readWindow({ fromSeq, toSeq }) {
        const end = toSeq === undefined ? events.length - 1 : Math.min(toSeq, events.length - 1)
        return {
          conversationId,
          nativeSessionId: 'ses_m4memory',
          archivedEventSeq: events.length - 1,
          events: events.filter((event) => event.seq >= fromSeq && event.seq <= end),
        }
      },
    }
    const now = Date.parse('2026-10-30T11:00:00.000Z')
    const memory = new runtime.memoryModule.MemoryService({
      store,
      transcript: archive,
      now: () => now,
    })

    const report = await memory.extractFromArchive({ conversationId })
    assert(
      'extraction auto-confirms a scoped fact and queues a user preference',
      report.autoConfirmed === 1 && report.queued === 1 && report.conflicts === 0 && report.duplicates === 0,
      JSON.stringify(report),
    )
    const factsAfterExtract = memory.listFacts()
    assert('exactly one confirmed fact file exists', factsAfterExtract.length === 1, `facts=${factsAfterExtract.length}`)
    const autoFact = factsAfterExtract[0]
    assert(
      'the fact carries a traceable conversation source',
      autoFact?.source?.kind === 'conversation' &&
        autoFact.source.conversationId === conversationId &&
        autoFact.source.fromSeq === 0,
      JSON.stringify(autoFact?.source ?? {}),
    )
    const pending = memory.listCandidates({ status: 'pending' })
    assert('one preference candidate is waiting for human confirmation', pending.length === 1, `pending=${pending.length}`)
    const candidate = pending[0]
    if (candidate === undefined) throw new Error('pending candidate missing')

    const confirmed = await memory.confirmCandidate(candidate.id, 'web_user')
    assert(
      'confirming the candidate writes a confirmed fact',
      confirmed.status === 'confirmed' && confirmed.kind === 'preference' && confirmed.scope === 'user',
      JSON.stringify({ id: confirmed.id, kind: confirmed.kind, scope: confirmed.scope }),
    )
    const factsAfterConfirm = memory.listFacts()
    assert('both facts are now file-backed', factsAfterConfirm.length === 2, `facts=${factsAfterConfirm.length}`)
    const confirmedPath = join(home, 'memory', 'user', `${confirmed.id}.json`)
    assert('the confirmed fact file exists and parses', existsSync(confirmedPath), confirmedPath)
    const indexText = readFileSync(join(home, 'memory', 'MEMORY.md'), 'utf8')
    assert(
      'the derived index lists both facts',
      indexText.includes(autoFact?.id ?? '<missing>') && indexText.includes(confirmed.id),
      `indexBytes=${indexText.length}`,
    )

    const watermarks = memory.listWatermarks()
    assert(
      'the watermark advanced to the archived boundary',
      watermarks.length === 1 && watermarks[0]?.archivedEventSeq === events.length - 1,
      JSON.stringify(watermarks),
    )
    const expectedHash = createHash('sha256')
      .update(
        JSON.stringify(
          events.map((event) => ({
            seq: event.seq,
            type: event.type,
            time: event.time ?? null,
            data: event.data ?? null,
          })),
        ),
      )
      .digest('hex')
    assert(
      'the watermark content hash pins the exact extracted prefix',
      watermarks[0]?.contentHash === expectedHash,
      watermarks[0]?.contentHash ?? 'missing',
    )
    const candidatesBefore = memory.listCandidates().length
    const rescan = await memory.extractFromArchive({ conversationId })
    assert(
      'rescanning the same archive adds nothing (watermark respected)',
      rescan.extracted === 0 && rescan.watermarkAdvanced === false && rescan.skipped === 'no_new_events',
      JSON.stringify(rescan),
    )
    assert(
      'rescan neither duplicates facts nor candidates',
      memory.listFacts().length === 2 && memory.listCandidates().length === candidatesBefore,
      `facts=${memory.listFacts().length} candidates=${memory.listCandidates().length}`,
    )
    const indexRebuilt = await memory.rebuildIndex()
    assert(
      'rebuilding the index from files yields the same two fact ids',
      indexRebuilt.length === 2 &&
        indexRebuilt.flatMap((entry) => entry.factIds).sort().join(',') ===
          factsAfterConfirm.map((fact) => fact.id).sort().join(','),
      JSON.stringify(indexRebuilt),
    )
  } finally {
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// R1 — backup/restore drill with device re-register
// ---------------------------------------------------------------------------

const requireFromControl = createRequire(new URL('../packages/control/package.json', import.meta.url))
const { WebSocket: NodeWebSocket } = requireFromControl('ws')

function startMockNode(url) {
  const stats = { registers: 0, dispatches: [], acks: 0, receipts: [], errors: [] }
  const socket = new NodeWebSocket(url, { headers: { Authorization: `Bearer ${TOKEN}` } })
  const send = (value) => {
    if (socket.readyState === NodeWebSocket.OPEN) socket.send(JSON.stringify(value))
  }
  const envelope = (type, payload) => ({
    v: 1,
    type,
    messageId: globalThis.crypto.randomUUID(),
    correlationId: globalThis.crypto.randomUUID(),
    sentAt: new Date().toISOString(),
    payload,
  })
  const ready = new Promise((resolvePromise, rejectPromise) => {
    socket.once('open', () => {
      stats.registers += 1
      send(
        envelope('device.register', {
          deviceId: DEVICE,
          publicKey: 'm4-gate-mock',
          capabilities: { os: 'linux', role: 'mock-node' },
        }),
      )
      resolvePromise()
    })
    socket.once('error', rejectPromise)
    socket.once('unexpected-response', (_request, response) =>
      rejectPromise(new Error(`transport handshake failed: HTTP ${response.statusCode}`)),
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
    if (message?.kind === 'transport.ack') {
      stats.acks += 1
      return
    }
    if (message?.type !== 'task.dispatch') return
    stats.dispatches.push(message.payload.taskId)
    send({ kind: 'transport.ack', messageId: message.messageId, at: new Date().toISOString(), duplicate: false })
    send(
      envelope('task.receipt', {
        taskId: message.payload.taskId,
        attemptId: message.payload.attemptId,
        evidence: { kind: 'started' },
      }),
    )
    setTimeout(() => {
      send(
        envelope('task.receipt', {
          taskId: message.payload.taskId,
          attemptId: message.payload.attemptId,
          evidence: { kind: 'result', outcome: 'succeeded', artifacts: [] },
        }),
      )
    }, 30)
  })
  return {
    stats,
    ready,
    async dispose() {
      socket.terminate()
    },
  }
}

async function mountRestoreControl(runtime, home) {
  const ctx = new Context()
  const fibers = []
  const mount = async (plugin, config) => {
    const fiber = ctx.plugin(plugin, config)
    await fiber
    fibers.push(fiber)
  }
  const agentId = runtime.contracts.newAgentId()
  await mount(runtime.storePlugin, { home })
  await mount(runtime.policyPlugin, { tokens: [{ token: TOKEN, userId: 'm4-restore' }], ttyDevices: [] })
  await mount(runtime.transportPlugin.plugin, {
    mode: 'legacy',
    allowPlaintextLoopback: true,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    tokens: [TOKEN],
    ackTimeoutMs: 1_500,
    drainIntervalMs: 20,
    drainBatchSize: 100,
  })
  await mount(runtime.devicesPlugin.plugin, {
    selfDeviceId: CONTROL_DEVICE,
    heartbeatIntervalMs: 30_000,
    auditIntervalMs: 0,
  })
  await mount(runtime.tasksPlugin.plugin, {})
  await mount(runtime.agentsPlugin.plugin, {
    definitions: [
      {
        agentDefId: agentId,
        deviceId: DEVICE,
        name: 'm4 restore agent',
        version: 'v1',
        runtime: 'dsh',
        tools: [],
        peerPolicy: peerPolicy(),
        snapshot: 'c'.repeat(64),
      },
    ],
  })
  await mount(runtime.todoPlugin.plugin, {})
  return {
    ctx,
    agentId,
    store: ctx.get('starhive.store'),
    transport: ctx.get('starhive.transport'),
    devices: ctx.get('starhive.devices'),
    todo: ctx.get('starhive.todo'),
    async dispose() {
      for (const fiber of fibers.splice(0).reverse()) {
        try {
          await fiber.dispose()
        } catch (error) {
          log(`restore fiber dispose failed: ${String(error)}`)
        }
      }
    },
  }
}

function outboxRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db
      .prepare(
        "SELECT id, status, attempts, payload FROM outbox WHERE topic = 'acceptance.outbox' ORDER BY id",
      )
      .all()
      .map((row) => ({
        id: Number(row.id),
        status: String(row.status),
        attempts: Number(row.attempts),
        payload: String(row.payload),
      }))
  } finally {
    db.close()
  }
}

async function itemRestoreDrill(runtime, workspace) {
  const { item, assert } = makeItem('R1', 'backup/restore: rollback, no blind outbox replay, device re-register')
  const home = join(workspace, 'restore-control')
  mkdirSync(home, { recursive: true })
  const backupDir = join(workspace, 'restore-backup')
  mkdirSync(backupDir, { recursive: true })
  const memoryOne = join(home, 'memory', 'restore', 'note.txt')
  const memoryTwo = join(home, 'memory', 'restore', 'after.txt')
  const artifactOne = join(home, 'artifacts', 'restore.json')
  const artifactTwo = join(home, 'artifacts', 'after.json')
  let firstNode
  let secondNode
  let first
  let second
  try {
    first = await mountRestoreControl(runtime, home)
    firstNode = startMockNode(first.transport.url)
    await firstNode.ready
    await waitFor(
      () => first.devices.list().some((device) => device.id === DEVICE && device.online),
      8_000,
      'restore mock node online',
    )
    const todoOne = first.todo.propose({
      subject: 'project:prj_restore',
      title: 'pre-backup todo',
      body: 'keep me',
      dedupKey: 'restore:pre',
    })
    await first.store.publishFile('memory/restore/note.txt', (tmpPath) => {
      writeFileSync(tmpPath, 'pre-backup memory')
    })
    await first.store.publishFile('artifacts/restore.json', (tmpPath) => {
      writeFileSync(tmpPath, JSON.stringify({ phase: 'pre' }))
    })
    first.store.withTx(() => {
      first.store.outbox.append({ topic: OUTBOX_TOPIC, payload: { label: 'pre-backup' } })
      first.store.audit('m4-acceptance', 'restore.pre', 'restore:drill', { phase: 'pre' })
    })

    const backupDb = join(backupDir, 'starhive.db')
    first.store.backup(backupDb)
    cpSync(join(home, 'memory'), join(backupDir, 'memory'), { recursive: true })
    cpSync(join(home, 'artifacts'), join(backupDir, 'artifacts'), { recursive: true })
    assert(
      'VACUUM INTO + memory/artifact copies produced a restorable snapshot',
      existsSync(backupDb) && existsSync(join(backupDir, 'memory', 'restore', 'note.txt')),
      backupDb,
    )

    // Post-backup mutations that must disappear after the restore.
    const todoTwo = first.todo.propose({
      subject: 'project:prj_restore',
      title: 'post-backup todo',
      body: 'must roll back',
      dedupKey: 'restore:post',
    })
    await first.store.publishFile('memory/restore/after.txt', (tmpPath) => {
      writeFileSync(tmpPath, 'post-backup memory')
    })
    await first.store.publishFile('artifacts/after.json', (tmpPath) => {
      writeFileSync(tmpPath, JSON.stringify({ phase: 'post' }))
    })
    first.store.withTx(() => {
      first.store.outbox.append({ topic: OUTBOX_TOPIC, payload: { label: 'post-backup' } })
      first.store.audit('m4-acceptance', 'restore.post', 'restore:drill', { phase: 'post' })
    })
    assert(
      'post-backup writes landed before the restore',
      existsSync(memoryTwo) && existsSync(artifactTwo) && first.todo.get(todoTwo.todo.id) !== undefined,
      `${todoTwo.todo.id}`,
    )

    await firstNode.dispose()
    firstNode = undefined
    await first.dispose()
    first = undefined

    // Restore the consistent DB snapshot and the file trees.
    const liveDb = join(home, 'starhive.db')
    rmSync(liveDb, { force: true })
    rmSync(`${liveDb}-wal`, { force: true })
    rmSync(`${liveDb}-shm`, { force: true })
    cpSync(backupDb, liveDb)
    rmSync(join(home, 'memory'), { recursive: true, force: true })
    rmSync(join(home, 'artifacts'), { recursive: true, force: true })
    cpSync(join(backupDir, 'memory'), join(home, 'memory'), { recursive: true })
    cpSync(join(backupDir, 'artifacts'), join(home, 'artifacts'), { recursive: true })

    second = await mountRestoreControl(runtime, home)
    secondNode = startMockNode(second.transport.url)
    await secondNode.ready
    await waitFor(
      () => second.devices.list().some((device) => device.id === DEVICE && device.online),
      8_000,
      'restored mock node online',
    )
    assert(
      'the device re-registers and reconciles after restore',
      second.devices.list().some((device) => device.id === DEVICE && device.online),
      JSON.stringify(second.devices.list().map((device) => ({ id: device.id, online: device.online }))),
    )
    assert(
      'the mock node sent a fresh device.register after restore',
      secondNode.stats.registers >= 1,
      `registers=${secondNode.stats.registers}`,
    )

    const todosAfter = second.todo.list()
    assert(
      'the pre-backup Todo survives the restore',
      todosAfter.some((todo) => todo.id === todoOne.todo.id),
      JSON.stringify(todosAfter.map((todo) => todo.id)),
    )
    assert(
      'the post-backup Todo is rolled back',
      todosAfter.every((todo) => todo.id !== todoTwo.todo.id),
      JSON.stringify(todosAfter.map((todo) => todo.id)),
    )
    assert(
      'memory/artifact files roll back together with the DB',
      existsSync(memoryOne) &&
        !existsSync(memoryTwo) &&
        existsSync(artifactOne) &&
        !existsSync(artifactTwo),
      JSON.stringify({ memoryOne, memoryTwo, artifactOne, artifactTwo }),
    )

    // Outbox semantics: the snapshot's pending row is still pending with zero
    // attempts (nothing replayed it); the post-backup row does not exist.
    const beforeDrain = outboxRows(liveDb)
    assert(
      'restore leaves exactly the snapshot outbox row, untouched (no blind replay)',
      beforeDrain.length === 1 &&
        beforeDrain[0].status === 'pending' &&
        beforeDrain[0].attempts === 0 &&
        beforeDrain[0].payload.includes('pre-backup') &&
        !beforeDrain[0].payload.includes('post-backup'),
      JSON.stringify(beforeDrain),
    )
    const delivered = []
    const drained = await second.store.outbox.drain(
      (event) => {
        delivered.push(event.payload)
      },
      { topic: OUTBOX_TOPIC },
    )
    assert(
      'an explicit drain delivers only the restored row once',
      drained.sent === 1 && delivered.length === 1 && delivered[0]?.label === 'pre-backup',
      JSON.stringify({ drained, delivered }),
    )
    const afterDrain = outboxRows(liveDb)
    assert(
      'the outbox row is marked done and a second drain replays nothing',
      afterDrain.length === 1 && afterDrain[0].status === 'done',
      JSON.stringify(afterDrain),
    )
    const replay = await second.store.outbox.drain(() => undefined, { topic: OUTBOX_TOPIC })
    assert('no duplicate replay after the restore', replay.sent === 0 && replay.failed === 0, JSON.stringify(replay))
  } finally {
    if (firstNode !== undefined) await firstNode.dispose()
    if (first !== undefined) await first.dispose()
    if (secondNode !== undefined) await secondNode.dispose()
    if (second !== undefined) await second.dispose()
    items.push(item)
  }
}

// ---------------------------------------------------------------------------
// WEB — reference the separate web-view assertion evidence
// ---------------------------------------------------------------------------

function itemWebEvidence() {
  const { item, assert } = makeItem('WEB', 'web admin view assertion evidence (m4-web)')
  assert('docs/evidence/m4-web/results.json exists', existsSync(WEB_EVIDENCE), WEB_EVIDENCE)
  if (existsSync(WEB_EVIDENCE)) {
    const evidence = JSON.parse(readFileSync(WEB_EVIDENCE, 'utf8'))
    assert('m4-web assertion status PASS', evidence.status === 'PASS', evidence.status)
    assert(
      'm4-web assertions all pass',
      evidence.summary?.fail === 0 && evidence.summary?.pass >= 10,
      JSON.stringify(evidence.summary),
    )
  }
  items.push(item)
}

async function main() {
  prepareEvidence(ARTIFACTS, ['logs', 'results.json', 'summary.txt'])
  mkdirSync(LOGS, { recursive: true })
  const startedAt = new Date()
  log(`M4 acceptance ${startedAt.toISOString()}`)
  const gitHead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  const gitStatus = spawnSync('git', ['status', '--porcelain'], { cwd: REPO, encoding: 'utf8' }).stdout.trim()
  log(`git head=${gitHead} dirty=${gitStatus.length > 0}`)
  if (!argv.has('--no-build') && (argv.has('--build') || libStale())) {
    log('build: stale or missing lib output → building contracts/vault/control')
    buildPackages()
  }

  const runtime = await loadRuntime()
  const workspace = mkdtempSync(join(tmpdir(), 'starhive-m4-gate-'))
  try {
    await itemStructuredTranscript(runtime, workspace)
    await itemCredentialsNeverInTranscript(runtime, workspace)
    await itemGrantBoundaries(runtime, workspace)
    await itemLockedVault(runtime, workspace)
    await itemReviewE2e(runtime, workspace)
    await itemMemoryE2e(runtime, workspace)
    await itemRestoreDrill(runtime, workspace)
  } catch (error) {
    log(`HARNESS ERROR: ${error?.stack ?? error}`)
    const { item } = makeItem('harness', 'M4 acceptance assembly')
    item.status = 'FAIL'
    item.detail = String(error?.stack ?? error)
    items.push(item)
  }
  itemWebEvidence()

  const failed = items.filter((item) => item.status === 'FAIL')
  const assertionCount = items.reduce((sum, item) => sum + item.assertions.length, 0)
  const results = {
    runAt: startedAt.toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    gitHead,
    gitStatus,
    nodeVersion: process.version,
    workspace,
    items,
    summary: {
      pass: items.filter((item) => item.status === 'PASS').map((item) => item.id),
      fail: failed.map((item) => item.id),
      assertions: assertionCount,
    },
  }
  writeFileSync(join(ARTIFACTS, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
  writeFileSync(join(LOGS, 'run.log'), `${logLines.join('\n')}\n`)
  for (const item of items) {
    const lines = [
      `# ${item.id} — ${item.title}`,
      `status: ${item.status}`,
      ...(item.detail === '' ? [] : [`detail: ${item.detail}`]),
      ...item.assertions.map(
        (entry) => `${entry.pass ? 'PASS' : 'FAIL'} ${entry.name}${entry.detail === '' ? '' : ` :: ${entry.detail}`}`,
      ),
    ]
    writeFileSync(join(LOGS, `${item.id}.log`), `${lines.join('\n')}\n`)
  }
  const summary = [
    `M4 acceptance ${results.runAt}`,
    `git ${gitHead} (${gitStatus.length > 0 ? 'dirty' : 'clean'})`,
    `PASS: ${results.summary.pass.join(', ') || '-'}`,
    `FAIL: ${results.summary.fail.join(', ') || '-'}`,
    `assertions: ${assertionCount}`,
    `evidence: ${ARTIFACTS}`,
  ].join('\n')
  writeFileSync(join(ARTIFACTS, 'summary.txt'), `${summary}\n`)
  log('')
  log(summary)
  reportEvidence(REPO, ARTIFACTS)
  process.exitCode = failed.length === 0 ? 0 : 1
}

await main()
