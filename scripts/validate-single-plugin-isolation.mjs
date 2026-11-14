/**
 * DSH smoke test for the single starhive plugin (docs/21 §1.4).
 *
 * Boots a shadow copy of the default profile through the real `dsh` launcher
 * (isolated STARHIVE_HOME and free ports) and checks:
 *   1. the Plugins page shows one `@starhive/dsh` card with one live row and no
 *      per-domain starhive rows/bundles;
 *   2. the browser half is served from that package: one client row in the boot
 *      graph, shell + icons registrations, lazy terminal chunk at the row rev;
 *   3. `!!js` stays verbatim — no token is written back into the profile tree;
 *   4. with HMR off a config edit does not hot-apply, and a restart brings the
 *      row back with no failed row. The transport listeners belong to the
 *      host-side composition (unexercised in the child realm, see below) and
 *      are asserted by `packages/dsh/src/apply.test.ts` instead.
 *
 * Why this stops at smoke: when this script preloads other starhive libs into
 * its own process, the booted child is a second Cordis realm; observed there,
 * starhive's host-side sub-plugins mount but do not activate. The one-realm
 * composition (every sub-module ACTIVE) is covered by
 * `packages/dsh/src/apply.test.ts`.
 *
 *   node scripts/validate-single-plugin-isolation.mjs [--keep]
 */
import { execSync, spawn } from 'node:child_process'
import { cpSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORK = '/tmp/starhive-isolation'
const PROFILE = join(WORK, 'profile')
const HOME = join(WORK, 'home')
const WEB_PORT = 3079
const MTLS_PORT = 18791
const BOOTSTRAP_PORT = 18792
const KEEP = process.argv.includes('--keep')

const checks = []
const check = (name, ok, detail) => {
  checks.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : `  ${JSON.stringify(detail)}`}`)
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

let child
const output = []
function start() {
  const envFile = readFileSync(join(process.env.HOME, '.config/starhive/control.env'), 'utf8')
  const env = { ...process.env, STARHIVE_HOME: HOME, STARHIVE_TRANSPORT_PORT: String(MTLS_PORT), STARHIVE_ARTIFACT_RELEASES: '' }
  for (const line of envFile.split('\n')) {
    if (line === '' || /^(STARHIVE_HOME|STARHIVE_TRANSPORT_PORT)=/.test(line)) continue
    env[line.slice(0, line.indexOf('='))] = line.slice(line.indexOf('=') + 1)
  }
  child = spawn('dsh', ['--profile', 'default', '--port', String(WEB_PORT), '--host', '127.0.0.1', '--no-open'], {
    cwd: WORK,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (chunk) => output.push(chunk))
  child.stderr.on('data', (chunk) => output.push(chunk))
}
const bootText = () => Buffer.concat(output).toString('utf8')
async function stop() {
  if (child === undefined || child.exitCode !== null) return
  child.kill('SIGTERM')
  await new Promise((resolve) => child.once('exit', resolve))
}
async function waitFor(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await Promise.resolve().then(predicate).catch(() => undefined)
    if (value) return value
    await sleep(200)
  }
  throw new Error(`timed out waiting for ${label}\n${bootText().slice(-3000)}`)
}

/**
 * Use the token the web server logs, retrying while it settles, and carry the
 * rotated session cookie into the page request.
 */
async function login() {
  const token = /token=([A-Za-z0-9_-]+)/.exec(bootText())?.[1]
  if (token === undefined) throw new Error('no launcher token in boot output')
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const exchange = await fetch(`http://127.0.0.1:${WEB_PORT}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' })
    if (exchange.status !== 401) {
      const setCookie = exchange.headers.getSetCookie?.() ?? [exchange.headers.get('set-cookie') ?? '']
      const cookie = setCookie.map((value) => value.split(';')[0]).filter((value) => value !== '').join('; ')
      if (cookie !== '') {
        const page = await fetch(`http://127.0.0.1:${WEB_PORT}/`, { headers: { cookie } })
        const pageCookie = (page.headers.getSetCookie?.() ?? []).map((value) => value.split(';')[0]).filter(Boolean)
        const boot = await page.text()
        if (boot.includes('__DSH_BOOT__')) {
          const merged = [...new Set([...cookie.split('; '), ...pageCookie])].filter(Boolean).join('; ')
          return { cookie: merged, boot }
        }
      }
    }
    await sleep(250)
  }
  throw new Error('launcher token was not accepted')
}

/** Host RPC over Connection's `/api` channel (Typert gateway envelope). */
let rpcSeq = 0
async function remote(cookie, method, args) {
  const rpcId = `iso-${++rpcSeq}`
  const response = await fetch(`http://127.0.0.1:${WEB_PORT}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: args ?? {} } }),
  })
  const parsed = JSON.parse(await response.text())
  return parsed.result ?? { ok: false, error: { code: `http_${response.status}` } }
}

async function inventory(cookie) {
  const list = await remote(cookie, 'pluginInventory/list', {})
  if (!list.ok) throw new Error(`pluginInventory/list failed: ${JSON.stringify(list.error ?? list)}`)
  const rows = list.value?.entries ?? []
  return { rows, row: rows.find((entry) => entry.moduleName === '@starhive/dsh') }
}

function scanForSecret(root, secret) {
  if (secret === undefined) return []
  const hits = []
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.git') continue
      const full = join(dir, name)
      const stats = statSync(full)
      if (stats.isDirectory()) walk(full)
      else if (stats.isFile() && stats.size < 5_000_000 && readFileSync(full, 'latin1').includes(secret)) hits.push(relative(root, full))
    }
  }
  walk(root)
  return hits
}

const listeners = (port) => Number(execSync(`ss -ltn 2>/dev/null | grep -c ':${port} ' || true`).toString().trim() || 0)

function bootPayload(boot) {
  const objectStart = boot.indexOf('{', boot.indexOf('globalThis["__DSH_BOOT__"] = '))
  let depth = 0
  for (let index = objectStart; index < boot.length; index += 1) {
    if (boot[index] === '{') depth += 1
    else if (boot[index] === '}' && (depth -= 1) === 0) return JSON.parse(boot.slice(objectStart, index + 1))
  }
  throw new Error('boot payload not terminated')
}

async function main() {
  rmSync(WORK, { recursive: true, force: true })
  mkdirSync(HOME, { recursive: true })
  cpSync(join(REPO, 'profiles/default'), PROFILE, { recursive: true, filter: (src) => !src.includes('node_modules') })
  const token = process.env.STARHIVE_WEB_TOKEN
  start()
  await waitFor(() => /token=([A-Za-z0-9_-]+)/.test(bootText()), 120_000, 'launcher token')
  const session = await login()

  // 1. One card, one row.
  await waitFor(async () => (await inventory(session.cookie)).row?.fiberPhase === 'active', 120_000, 'starhive row active')
  const first = await inventory(session.cookie)
  const starhiveRows = first.rows.filter((entry) => entry.moduleName.startsWith('@starhive/'))
  check('inventory has exactly one starhive row', starhiveRows.length === 1, { rows: starhiveRows.map((row) => row.entryId) })
  check('host half is active', first.row?.fiberPhase === 'active', { phase: first.row?.fiberPhase })
  const bundles = await remote(session.cookie, 'pluginManager/listBundles', {})
  const bundleList = Array.isArray(bundles.value) ? bundles.value : []
  const card = bundleList.find((bundle) => bundle.name === '@starhive/dsh')
  check('Plugins page shows the @starhive/dsh card', card !== undefined && card.rows.length === 1, {
    enabled: card?.enabled,
    title: card?.meta?.title?.zh,
    rows: card?.rows?.map((row) => row.rowId),
  })
  check('no per-domain starhive bundles remain', !bundleList.some((bundle) => bundle.name.startsWith('@starhive/') && bundle.name !== '@starhive/dsh'))

  // 2. Browser half from the same package.
  const boot = bootPayload(session.boot)
  const clientRow = boot.entries.find((entry) => entry.id === '@starhive/dsh')
  check('boot graph carries only the @starhive/dsh client row', clientRow !== undefined && !boot.entries.some((entry) => entry.id === '@starhive/web'), { rev: clientRow?.rev })
  const asset = await fetch(new URL(clientRow.url, `http://127.0.0.1:${WEB_PORT}/`), { headers: { cookie: session.cookie } })
  const assetText = await asset.text()
  check('client bundle registers the shell + icons', asset.ok && assetText.includes('"@starhive/dsh"') && assetText.includes('"@starhive/web-icons"'), {
    status: asset.status,
    bytes: assetText.length,
  })
  const term = await fetch(new URL(`plugins/@starhive/dsh/client.term.js?rev=${clientRow.rev}`, `http://127.0.0.1:${WEB_PORT}/`), { headers: { cookie: session.cookie } })
  check('lazy terminal chunk served at the row rev', term.ok, { status: term.status })

  // 3. No secret write-back; !!js verbatim.
  check('token never written back into the profile tree', scanForSecret(PROFILE, token).length === 0)
  check('profile cordis.yml stayed the empty root', readFileSync(join(PROFILE, 'cordis.yml'), 'utf8').includes('[]'))
  check('profile patch keeps !!js verbatim', readFileSync(join(PROFILE, 'cordis.patch.yml'), 'utf8').includes('!!js process.env.STARHIVE_WEB_TOKEN'))

  // 4. HMR off: edits wait for restart; restart restores the row.
  const patchPath = join(PROFILE, 'cordis.patch.yml')
  const patch = readFileSync(patchPath, 'utf8')
  const changed = patch.replace('tickIntervalMs: 30000', 'tickIntervalMs: 31000')
  if (changed === patch) throw new Error('profile patch has no sessions.tickIntervalMs')
  writeFileSync(patchPath, changed)
  await sleep(1500)
  check('config edit does not hot-apply while HMR is off', (await inventory(session.cookie)).row?.fiberPhase === 'active')
  await stop()
  output.length = 0
  start()
  await waitFor(() => /token=([A-Za-z0-9_-]+)/.test(bootText()), 120_000, 'token after restart')
  const session2 = await login()
  const after = await waitFor(async () => {
    const { row } = await inventory(session2.cookie)
    return row?.fiberPhase === 'active' ? row : undefined
  }, 120_000, 'row active after restart')
  check('restart brings the row back active', after?.fiberPhase === 'active', { entryId: after?.entryId })
  const webAlive = await waitFor(() => (listeners(WEB_PORT) > 0 ? true : undefined), 60_000, 'web server after restart').catch(() => false)
  check('web server is listening after restart', webAlive === true, { web: listeners(WEB_PORT) })
  const failures = (await inventory(session2.cookie)).rows.filter((entry) => entry.fiberPhase === 'failed')
  check('no plugin row failed after restart', failures.length === 0, { failed: failures.map((entry) => entry.entryId) })

  await stop()
  const bad = checks.filter((item) => !item.ok)
  console.log(`\n${bad.length === 0 ? 'OK' : 'FAILED'}: single-plugin DSH smoke ${checks.length - bad.length}/${checks.length}`)
  if (!KEEP) rmSync(WORK, { recursive: true, force: true })
  process.exit(bad.length === 0 ? 0 : 1)
}

main().catch(async (error) => {
  console.error(error)
  writeFileSync('/tmp/iso-fail.log', bootText())
  await stop()
  process.exit(1)
})
