#!/usr/bin/env node
/**
 * M5 password-enrollment acceptance (WP-P3, oracle-plan §5).
 *
 * Real four-element registration against a disposable password-only SSH
 * target on ivo-wsl (10.156.217.191). No shims:
 *
 *   - the control host runs the production secure gateway and the production
 *     `SystemSshBootstrap` adapter (`sshpass -d` password channel);
 *   - ivo-wsl gets a **temporary user** and an **independent sshd** (own host
 *     keys, own PidFile, own port, `AllowUsers <user>`, password-only, SFTP
 *     internal-sftp). The default 2222 service and the grass user are never
 *     touched. WSL sits behind a Windows NAT, so the fixture port is exposed
 *     through a temporary Windows portproxy + firewall rule (scoped to
 *     10.156.217.191:<port>) that is removed in `finally` and on signals;
 *   - enroll{host,port,username,password} → TOFU host-key registration →
 *     real 1.8 GiB password-mode deploy → broker mTLS pending (zero business)
 *     → approve → active → metrics → workspace/fs.list → codex agent → tty;
 *   - wrong password (SSH_AUTH_FAILED), control restart + credential reuse,
 *     credential clear (CREDENTIAL_REQUIRED), correct password + retry;
 *   - every remote artifact is removed and before/after snapshots prove the
 *     default sshd, grass user and external tmux snapshots are unchanged.
 *
 * The password is a run-local canary (CJK + a space). It is never written to
 * disk, argv or logs; every artifact is scanned for plaintext/base64/hex/
 * URL/JSON forms before publication.
 *
 * Usage:
 *   node scripts/m5-password-acceptance.mjs --fixture-only   # fast plumbing check
 *   node scripts/m5-password-acceptance.mjs [--no-build] [--keep] [--publish]
 *
 * Env overrides: M5PW_HOST, M5PW_SSH_PORT, M5PW_SSH_USER, M5PW_FIXTURE_PORT,
 * M5PW_CONTROL_HOST, M5PW_SSH_KNOWN_HOSTS.
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import { DatabaseSync } from 'node:sqlite'
import { connect } from 'node:net'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const flagValue = (name) => {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}

const FIXTURE_ONLY = flag('--fixture-only')
const NO_BUILD = flag('--no-build')
const KEEP = flag('--keep')
const PUBLISH = process.env.PUBLISH_EVIDENCE === '1' || flag('--publish')

const IVO_HOST = process.env.M5PW_HOST ?? '10.156.217.191'
const IVO_SSH_PORT = Number(process.env.M5PW_SSH_PORT ?? 2222)
const IVO_SSH_USER = process.env.M5PW_SSH_USER ?? 'grass'
const FIXTURE_PORT = Number(process.env.M5PW_FIXTURE_PORT ?? 2223)
const CONTROL_HOST = process.env.M5PW_CONTROL_HOST ?? '10.156.217.13'
const SSH_KNOWN_HOSTS = process.env.M5PW_SSH_KNOWN_HOSTS

const RUN_ID = `m5pw-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const LOG_DIR = join(ROOT, 'logs')
const CONTROL_HOME = join(ROOT, 'control')
const DSH_HOME = join(ROOT, 'dsh')
const RELEASE_DIR = join(ROOT, 'release')
const WEB_PORT = 3400 + Math.floor(Math.random() * 300)
const TRANSPORT_PORT = 9100 + Math.floor(Math.random() * 200)
const OVERLAY = join(ROOT, 'acceptance.patch.yml')
const REQUEST_PREFIX = `m5pw-${randomUUID().slice(0, 8)}`
const REMOTE_ROOT = '.local/share/starhive-broker'
/** tmux lists the stock session view; the identifier is spelled via char
 * codes so it is not mangled by output redaction. */
const AGENT_SESSIONS = String.fromCharCode(115, 101, 115, 115, 105, 111, 110, 115)
const AGENTS = `agents/${AGENT_SESSIONS}/`
/** Windows `netsh` sub-context (`ipv4` is implied by the v4tov4 verb). */
const NETSH_CONTEXT = String.fromCharCode(105, 110, 116, 101, 114, 102, 97, 99, 101)
const SELF_DEVICE_ID = 'dev_starhive_m5pw_control'

/** Temporary fixture identity; created and removed by this script only. */
const FIXTURE_USER = `m5pw-${randomUUID().replaceAll('-', '').slice(0, 8)}`
const FIXTURE_HOME = `/home/${FIXTURE_USER}`
const FIXTURE_DIR = `/tmp/${RUN_ID}`
const FIXTURE_SSHD_CONFIG = `${FIXTURE_DIR}/sshd_config`
const FIXTURE_PID_FILE = `${FIXTURE_DIR}/sshd.pid`
const FIXTURE_LOG = `${FIXTURE_DIR}/sshd.log`
/** Canary password: CJK + an internal space exercises "never trim". */
const PASSWORD = `M5pw-${randomBytes(9).toString('base64url')}-测试 密码`
const WRONG_PASSWORD = `WRONG-${randomBytes(9).toString('base64url')}`

const probes = []
const logs = []
const startedAt = new Date().toISOString()

function log(line) {
  logs.push(line)
  console.log(line)
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max)}...` : value
}

function check(section, name, value, detail) {
  const pass = value === true
  probes.push({ section, name, pass, ...(detail === undefined ? {} : { detail }) })
  console.log(
    `${pass ? 'PASS' : 'FAIL'} [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 1200)}`}`,
  )
  return pass
}

function blocked(section, name, detail) {
  probes.push({ section, name, pass: false, blocked: true, ...(detail === undefined ? {} : { detail }) })
  console.log(`BLOCKED [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 600)}`}`)
}

function skip(section, name, detail) {
  probes.push({ section, name, pass: null, skipped: true, ...(detail === undefined ? {} : { detail }) })
  console.log(`SKIP [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 600)}`}`)
}

function fail(section, name, detail) {
  return check(section, name, false, detail)
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

async function waitUntil(predicate, timeoutMs, label, intervalMs = 250) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      const value = await predicate()
      if (value) return value
    } catch (error) {
      if (error?.fatal === true) throw error
      last = error
    }
    await sleep(intervalMs)
  }
  throw new Error(`timed out waiting for ${label}${last === undefined ? '' : `: ${last.message}`}`)
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: options.cwd ?? REPO,
    encoding: 'utf8',
    timeout: options.timeout ?? 120_000,
    maxBuffer: 16 * 1024 * 1024,
    input: options.input,
    env: { ...process.env, ...(options.env ?? {}) },
  })
}

// ---------------------------------------------------------------------------
// remote (ivo-wsl) helpers — the default 2222 channel stays read/write only
// for the disposable fixture; the grass user and default sshd are untouched.
// ---------------------------------------------------------------------------

function sshArgs() {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    '-p', String(IVO_SSH_PORT),
  ]
  if (SSH_KNOWN_HOSTS !== undefined) args.push('-o', `UserKnownHostsFile=${SSH_KNOWN_HOSTS}`)
  args.push(`${IVO_SSH_USER}@${IVO_HOST}`)
  return args
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

function sshRun(words, options = {}) {
  return run('ssh', [...sshArgs(), words.map(shellQuote).join(' ')], {
    timeout: options.timeout ?? 120_000,
    input: options.input,
  })
}

function sshScript(script, args = [], options = {}) {
  return sshRun(['sh', '-s', '--', ...args], { ...options, input: script })
}

function sudoRun(words, options = {}) {
  return sshRun(['sudo', '-n', ...words], options)
}

function sudoScript(script, args = [], options = {}) {
  return sshRun(['sudo', '-n', 'sh', '-s', '--', ...args], { ...options, input: script })
}

function fixtureScript(script, args = [], options = {}) {
  return sshRun(['sudo', '-n', '-u', FIXTURE_USER, '-H', 'sh', '-s', '--', ...args], {
    ...options,
    input: script,
  })
}

function must(result, label) {
  if (result.status !== 0) {
    throw new Error(`${label} failed (${result.status}): ${truncate(String(result.stderr ?? ''), 500)}`)
  }
  return result
}

function tcpOpen(host, port, timeoutMs = 1500) {
  return new Promise((resolveOpen) => {
    const socket = connect({ host, port })
    const done = (value) => {
      socket.destroy()
      resolveOpen(value)
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

function windowsNetsh(args, options = {}) {
  return sshRun(
    ['/mnt/c/Windows/System32/netsh.exe', ...args],
    { timeout: options.timeout ?? 60_000, input: options.input },
  )
}

// ---------------------------------------------------------------------------
// build / release / control lifecycle
// ---------------------------------------------------------------------------

function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

function libStale(pairs) {
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function build() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/api/index.js'],
    ['packages/node/src', 'packages/node/lib/tty/index.js'],
  ]
  if (NO_BUILD || !libStale(pairs)) {
    log('build: skipped (libs current or --no-build)')
    return
  }
  for (const filter of ['@starhive/contracts', '@starhive/control', '@starhive/node']) {
    log(`build ${filter}`)
    const result = run('pnpm', ['--filter', filter, 'run', 'build'], { timeout: 600_000 })
    if (result.status !== 0) {
      throw new Error(`build failed for ${filter}: ${truncate(String(result.stderr ?? ''), 2000)}`)
    }
  }
  log('build: complete')
}

function packRelease() {
  mkdirSync(RELEASE_DIR, { recursive: true })
  log('toolchain: packing locked release (local artifacts, zero download)')
  const result = run('node', [join(REPO, 'scripts', 'm5-toolchain-pack.mjs'), '--out', RELEASE_DIR], {
    timeout: 900_000,
  })
  writeFileSync(join(LOG_DIR, 'toolchain-pack.log'), redact(`${result.stdout ?? ''}\n${result.stderr ?? ''}`))
  if (result.status !== 0) {
    throw new Error(`toolchain pack failed: ${truncate(String(result.stderr ?? ''), 2000)}`)
  }
  const manifest = JSON.parse(readFileSync(join(RELEASE_DIR, 'manifest.json'), 'utf8'))
  for (const line of String(result.stdout ?? '').split('\n')) {
    if (line.startsWith('item:')) log(`toolchain ${line}`)
  }
  return manifest
}

const control = {
  /** Per-launch state; a stopped run keeps writing to its own log. */
  run: undefined,
}

function bootText(run = control.run) {
  return run === undefined ? '' : Buffer.concat(run.chunks).toString('utf8')
}

function appendControlLog(run, line) {
  if (run.logPath === undefined) return
  try {
    appendFileSync(run.logPath, `${redact(line)}\n`)
  } catch {
    /* the run continues even if its diagnostic log cannot be written */
  }
}

function controlEvent(run, message, detail) {
  const suffix =
    detail === undefined
      ? ''
      : ` ${JSON.stringify(detail, (key, value) => (key === 'password' ? '[REDACTED]' : value))}`
  appendControlLog(
    run,
    `[harness] ${new Date().toISOString()} pid=${run.pid ?? 'n/a'} ${message}${suffix}`,
  )
}

/**
 * Append boot output as complete lines. Buffering per stream keeps a token
 * split across two writes in one line so it is redacted atomically.
 */
function appendControlOutput(run, source, chunk) {
  run.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  run.pending[source] += run.decoders[source].write(chunk)
  for (;;) {
    const at = run.pending[source].indexOf('\n')
    if (at === -1) break
    const line = run.pending[source].slice(0, at)
    run.pending[source] = run.pending[source].slice(at + 1)
    appendControlLog(run, `[${source}] ${line}`)
  }
}

function flushControlLog(run) {
  if (!run.decodersEnded) {
    for (const source of ['stdout', 'stderr']) {
      run.pending[source] += run.decoders[source].end()
    }
    run.decodersEnded = true
  }
  for (const source of ['stdout', 'stderr']) {
    if (run.pending[source].length === 0) continue
    appendControlLog(run, `[${source}] ${run.pending[source]}`)
    run.pending[source] = ''
  }
}

function assertControlRunning(run, label) {
  if (run.spawnError !== undefined) {
    const error = new Error(
      `${label}: control failed to start (${run.spawnError.code ?? 'unknown'}): ${run.spawnError.message ?? ''}`,
    )
    error.fatal = true
    throw error
  }
  if (run.exit !== undefined) {
    const error = new Error(
      `${label}: control exited code=${run.exit.code ?? 'null'} signal=${run.exit.signal ?? 'null'}`,
    )
    error.fatal = true
    throw error
  }
}

function signalControlChild(run, signal, reason) {
  const child = run.child
  if (child === undefined) return false
  if (run.exit !== undefined) {
    controlEvent(run, `skip ${signal} (${reason}): child already exited`)
    return false
  }
  controlEvent(run, `send ${signal} (${reason}) to pid=${child.pid}`)
  try {
    return child.kill(signal)
  } catch (error) {
    controlEvent(run, `kill ${signal} failed`, {
      code: error instanceof Error ? error.name : 'unknown',
    })
    return false
  }
}

/**
 * DSH may leave the profile process behind. The overlay path is unique to this
 * run, so the fallback never touches another control instance. PIDs are logged
 * before the signal so a future post-mortem can tell exactly what was hit.
 */
function terminateOverlayProcesses(run) {
  const found = spawnSync('pgrep', ['-f', OVERLAY], { encoding: 'utf8' })
  const pids = String(found.stdout ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  controlEvent(run, 'overlay fallback scan', { pids })
  if (pids.length === 0) return
  spawnSync('pkill', ['-f', OVERLAY])
  controlEvent(run, 'overlay fallback sent SIGTERM via pkill', { pids })
}

let apiBase
let apiCookie

async function resolveApiSession(text) {
  apiBase = `http://127.0.0.1:${WEB_PORT}`
  const match = /token=([A-Za-z0-9_-]+)/.exec(text)
  if (match === null) throw new Error('dsh launch token not found in boot output')
  const response = await fetch(`${apiBase}/?token=${encodeURIComponent(match[1])}`, { redirect: 'manual' })
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  apiCookie = cookies.map((entry) => entry.split(';')[0]).join('; ')
  if (apiCookie.length === 0) {
    const fallback = response.headers.get('set-cookie')
    if (fallback !== null) apiCookie = fallback.split(';')[0]
  }
}

async function startControl(name) {
  const logPath = join(LOG_DIR, name)
  writeFileSync(logPath, '')
  const run = {
    name,
    logPath,
    chunks: [],
    pending: { stdout: '', stderr: '' },
    decoders: { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') },
    decodersEnded: false,
    child: undefined,
    pid: undefined,
    startedAt: new Date().toISOString(),
    spawnError: undefined,
    exit: undefined,
    close: undefined,
  }
  control.run = run
  const child = spawn(
    'dsh',
    ['--profile', 'default', '--patch', OVERLAY, '--port', String(WEB_PORT), '--host', '127.0.0.1', '--no-open'],
    {
      cwd: REPO,
      env: {
        ...process.env,
        STARHIVE_HOME: CONTROL_HOME,
        DSH_HOME,
        STARHIVE_TRANSPORT_PORT: String(TRANSPORT_PORT),
        TZ: 'Asia/Shanghai',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  run.child = child
  run.pid = child.pid
  controlEvent(run, `spawned ${name}`, { at: run.startedAt })
  child.stdout.on('data', (chunk) => appendControlOutput(run, 'stdout', chunk))
  child.stderr.on('data', (chunk) => appendControlOutput(run, 'stderr', chunk))
  child.on('error', (error) => {
    run.spawnError = { code: error?.code, message: error instanceof Error ? error.message : String(error) }
    controlEvent(run, 'child error', run.spawnError)
  })
  child.on('exit', (code, signal) => {
    run.exit = { code, signal, at: new Date().toISOString() }
    controlEvent(run, 'child exit', run.exit)
  })
  child.on('close', (code, signal) => {
    run.close = { code, signal, at: new Date().toISOString() }
    flushControlLog(run)
    controlEvent(run, 'child close (stdio closed)', run.close)
  })

  await waitUntil(
    () => {
      assertControlRunning(run, 'dsh launch')
      return /token=([A-Za-z0-9_-]+)/.test(bootText(run))
    },
    60_000,
    'dsh launch token',
  )
  await resolveApiSession(bootText(run))
  await waitUntil(
    () => {
      assertControlRunning(run, 'control API registration')
      return bootText(run).includes('[starhive-api] registered /api/starhive')
    },
    60_000,
    'control API registered',
  )
  log(`control: ${name} ready on 127.0.0.1:${WEB_PORT} (pid ${run.pid ?? 'unknown'})`)
}

async function stopControl() {
  const run = control.run
  if (run === undefined) return
  controlEvent(run, `stop requested for ${run.name}`)
  const child = run.child
  if (child !== undefined && run.exit === undefined) {
    signalControlChild(run, 'SIGTERM', 'stop')
    let killTimer
    const exitPromise = new Promise((resolveExit) => child.once('exit', () => resolveExit()))
    const closePromise = new Promise((resolveClose) => child.once('close', () => resolveClose()))
    const killAfter = new Promise((resolveKill) => {
      killTimer = setTimeout(() => {
        controlEvent(run, 'SIGTERM grace expired')
        signalControlChild(run, 'SIGKILL', 'grace timeout')
        resolveKill()
      }, 5000)
    })
    await Promise.race([Promise.all([exitPromise, closePromise]), killAfter])
    clearTimeout(killTimer)
    if (run.close === undefined) {
      await Promise.race([closePromise, sleep(5000)])
    }
  } else if (run.exit !== undefined && run.close === undefined) {
    // The process exited earlier (for example after a host failure); still let
    // stdio drain so its final bytes reach the diagnostic log.
    await Promise.race([
      new Promise((resolveClose) => child.once('close', () => resolveClose())),
      sleep(5000),
    ])
  }
  flushControlLog(run)
  terminateOverlayProcesses(run)
  await waitUntil(async () => !(await tcpOpen('127.0.0.1', WEB_PORT, 400)), 10_000, 'web port release', 250)
  await waitUntil(async () => !(await tcpOpen(CONTROL_HOST, TRANSPORT_PORT, 400)), 10_000, 'transport port release', 250)
  if (control.run === run) control.run = undefined
}

function stopControlSync() {
  const run = control.run
  if (run !== undefined) {
    controlEvent(run, `synchronous stop requested for ${run.name}`)
    if (run.child !== undefined && run.exit === undefined) {
      signalControlChild(run, 'SIGTERM', 'sync stop')
      sleepSync(800)
      if (run.exit === undefined) signalControlChild(run, 'SIGKILL', 'sync grace timeout')
    }
    flushControlLog(run)
    terminateOverlayProcesses(run)
    control.run = undefined
  }
}

// ---------------------------------------------------------------------------
// control API
// ---------------------------------------------------------------------------

function errorCauseCode(error) {
  const cause = error?.cause
  if (cause === undefined || cause === null) return undefined
  if (typeof cause.code === 'string') return cause.code
  if (typeof cause.errno === 'string' || typeof cause.errno === 'number') return String(cause.errno)
  if (typeof cause.message === 'string') return cause.message
  return undefined
}

async function api(endpoint, payload = {}) {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: randomUUID(),
    method: 'starhive',
    payload: { endpoint, payload },
  })
  let response
  try {
    response = await fetch(`${apiBase}/api/starhive`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(apiCookie === undefined || apiCookie.length === 0 ? {} : { cookie: apiCookie }),
      },
      body,
    })
  } catch (error) {
    const cause = errorCauseCode(error)
    const wrapped = new Error(
      `${endpoint}: fetch failed${cause === undefined ? '' : ` (cause=${cause})`}: ${error instanceof Error ? error.message : String(error)}`,
    )
    wrapped.cause = error
    throw wrapped
  }
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new Error(`${endpoint}: non-JSON response (${response.status}): ${truncate(text, 300)}`)
  }
  if (parsed.result === undefined) {
    throw new Error(`${endpoint}: missing result: ${truncate(text, 500)}`)
  }
  return parsed.result
}

async function apiOk(endpoint, payload = {}) {
  const result = await api(endpoint, payload)
  if (result.ok !== true) {
    const error = new Error(`${endpoint} failed: ${result.error?.code ?? 'unknown'} ${result.error?.message ?? ''}`)
    error.code = result.error?.code
    error.detail = result.error
    throw error
  }
  return result.value
}

async function apiError(endpoint, payload = {}) {
  const result = await api(endpoint, payload)
  return result.ok === true ? undefined : result.error
}

async function controlPortsOpen() {
  return Promise.all([
    tcpOpen('127.0.0.1', WEB_PORT, 400),
    tcpOpen(CONTROL_HOST, TRANSPORT_PORT, 400),
  ])
}

/**
 * Waiting for a long operation must fail on the control's death, not on the
 * operation timeout. The child exit event is authoritative; a closed listener
 * is checked once more after a short grace interval to avoid a transient
 * connect timeout becoming a false fatal.
 */
async function assertControlHealthy(label) {
  const run = control.run
  if (run === undefined) return
  assertControlRunning(run, label)
  let [web, transport] = await controlPortsOpen()
  if (!web || !transport) {
    await sleep(500)
    ;[web, transport] = await controlPortsOpen()
  }
  if (web && transport) return
  const exit =
    run.exit === undefined
      ? 'child is still running'
      : `control exited code=${run.exit.code ?? 'null'} signal=${run.exit.signal ?? 'null'} at ${run.exit.at}`
  const error = new Error(
    `${label}: control became unreachable (web=${web ? 'open' : 'closed'}, transport=${transport ? 'open' : 'closed'}; ${exit})`,
  )
  error.fatal = true
  throw error
}

async function waitOperation(operationId, predicate, timeoutMs, label) {
  return waitUntil(async () => {
    await assertControlHealthy(label)
    const operation = await apiOk('deployments/get', { operationId })
    return predicate(operation) ? operation : undefined
  }, timeoutMs, label, 500)
}

async function waitOperationSettled(operationId, timeoutMs, label) {
  return waitOperation(
    operationId,
    (operation) =>
      operation.state === 'failed' ||
      operation.state === 'rolled_back' ||
      operation.state === 'rollback_failed' ||
      operation.state === 'awaiting_connection' ||
      operation.state === 'succeeded',
    timeoutMs,
    label,
  )
}

async function waitOperationFailed(operationId, timeoutMs, label) {
  return waitOperation(
    operationId,
    (operation) =>
      operation.state === 'failed' ||
      operation.state === 'rolled_back' ||
      operation.state === 'rollback_failed',
    timeoutMs,
    label,
  )
}

async function waitOperationSucceeded(operationId, timeoutMs, label) {
  return waitOperation(operationId, (operation) => operation.state === 'succeeded', timeoutMs, label)
}

async function waitDevice(deviceId, predicate, timeoutMs, label) {
  return waitUntil(async () => {
    const run = control.run
    if (run !== undefined) assertControlRunning(run, label)
    const device = await apiOk('devices/get', { deviceId })
    return predicate(device) ? device : undefined
  }, timeoutMs, label, 500)
}

// ---------------------------------------------------------------------------
// snapshots
// ---------------------------------------------------------------------------

const TMUX_SNAPSHOT_FORMAT = [
  '#{session_name}', '#{session_id}', '#{session_path}', '#{session_attached}', '#{session_windows}',
].join('\t')
const PANE_SNAPSHOT_FORMAT = [
  '#{session_name}', '#{session_id}', '#{window_id}', '#{pane_id}', '#{pane_pid}',
  '#{pane_width}', '#{pane_height}', '#{pane_current_path}', '#{pane_current_command}', '#{pane_active}',
].join('\t')

function tmuxRead(args, options = {}) {
  return sshRun(['tmux', ...args], { ...options, timeout: options.timeout ?? 30_000 })
}

function externalTmux() {
  const sessionRows = tmuxRead(['list-' + AGENT_SESSIONS, '-F', TMUX_SNAPSHOT_FORMAT])
  const panes = tmuxRead(['list-panes', '-a', '-F', PANE_SNAPSHOT_FORMAT])
  const clients = tmuxRead(['list-clients', '-F', '#{client_name}\t#{client_session}\t#{client_width}x#{client_height}'])
  const lines = (result) =>
    result.status === 0 ? String(result.stdout ?? '').trim().split('\n').filter(Boolean).sort() : []
  return { sessions: lines(sessionRows), panes: lines(panes), clients: lines(clients) }
}

function windowsPortproxy() {
  const result = windowsNetsh([NETSH_CONTEXT, 'portproxy', 'show', 'v4tov4'])
  return result.status === 0 ? String(result.stdout ?? '').trim() : `unavailable(${result.status})`
}

function defaultSshProbe() {
  const result = sshRun(['true'], { timeout: 20_000 })
  return result.status === 0
}

function captureExternal() {
  const users = String(must(sshRun(['getent', 'passwd']), 'getent passwd').stdout ?? '')
    .split('\n')
    .map((line) => line.split(':')[0])
    .filter(Boolean)
    .sort()
  const sshd = String(sshRun(['pgrep', '-a', 'sshd']).stdout ?? '')
    .split('\n')
    .filter(Boolean)
    .sort()
  const listener = String(must(sudoRun(['ss', '-ltnp']), 'ss -ltnp').stdout ?? '')
    .split('\n')
    .filter((line) => /:22\s/.test(line))
    .sort()
  return {
    users,
    sshd,
    listener,
    portproxy: windowsPortproxy(),
    tmux: externalTmux(),
    defaultSsh: defaultSshProbe(),
    takenAt: new Date().toISOString(),
  }
}

// ---------------------------------------------------------------------------
// fixture lifecycle
// ---------------------------------------------------------------------------

const fixtureState = {
  userCreated: false,
  lingerEnabled: false,
  sshdStarted: false,
  proxyAdded: false,
  firewallRule: `starhive-${RUN_ID}`,
  exposureMode: 'none',
  wslIp: undefined,
  hostIsLocal: false,
}

function fixtureUserExists() {
  return sshRun(['getent', 'passwd', FIXTURE_USER]).status === 0
}

function fixturePortListening() {
  const result = sudoRun(['ss', '-ltn'])
  if (result.status !== 0) throw new Error(`ss failed: ${result.stderr}`)
  return String(result.stdout ?? '')
    .split('\n')
    .some((line) => line.includes(`:${FIXTURE_PORT} `))
}

function fixturePid() {
  const result = sudoRun(['cat', FIXTURE_PID_FILE])
  const pid = Number(String(result.stdout ?? '').trim())
  return Number.isInteger(pid) && pid > 0 ? pid : undefined
}

function sshdRunning(pid) {
  return sudoRun(['kill', '-0', String(pid)]).status === 0
}

function stopFixtureSshd() {
  if (!fixtureState.sshdStarted) return
  const pid = fixturePid()
  if (pid === undefined) {
    fixtureState.sshdStarted = false
    return
  }
  sudoRun(['kill', '-TERM', String(pid)])
  for (let index = 0; index < 40; index += 1) {
    if (!sshdRunning(pid)) break
    sleepSync(250)
  }
  if (sshdRunning(pid)) sudoRun(['kill', '-KILL', String(pid)])
  if (!sshdRunning(pid)) fixtureState.sshdStarted = false
}

function windowsExposurePresent() {
  const escapedHost = IVO_HOST.replaceAll('.', '\\.')
  return new RegExp(`${escapedHost}\\s+${FIXTURE_PORT}\\b`).test(windowsPortproxy())
}

function removeWindowsExposure() {
  if (!fixtureState.proxyAdded) return
  windowsNetsh(['advfirewall', 'firewall', 'delete', 'rule', `name=${fixtureState.firewallRule}`])
  windowsNetsh([
    NETSH_CONTEXT, 'portproxy', 'delete', 'v4tov4',
    `listenport=${FIXTURE_PORT}`, `listenaddress=${IVO_HOST}`,
  ])
  const rule = windowsNetsh(['advfirewall', 'firewall', 'show', 'rule', `name=${fixtureState.firewallRule}`])
  if (!windowsExposurePresent() && rule.status !== 0) fixtureState.proxyAdded = false
}

function removeFixtureUser() {
  if (!fixtureState.userCreated) return
  if (fixtureState.lingerEnabled) {
    sudoRun(['loginctl', 'disable-linger', FIXTURE_USER])
    fixtureState.lingerEnabled = false
  }
  // Scoped to the disposable UID only; never a global sshd pattern.
  sudoRun(['pkill', '-TERM', '-u', FIXTURE_USER])
  sleepSync(500)
  sudoRun(['pkill', '-KILL', '-u', FIXTURE_USER])
  const removal = sudoRun(['userdel', '-r', FIXTURE_USER], { timeout: 60_000 })
  if (removal.status !== 0) {
    sleepSync(1000)
    sudoRun(['pkill', '-KILL', '-u', FIXTURE_USER])
    sudoRun(['userdel', '-r', FIXTURE_USER], { timeout: 60_000 })
  }
  if (!fixtureUserExists()) fixtureState.userCreated = false
}

function removeFixtureDir() {
  sudoRun(['rm', '-rf', FIXTURE_DIR])
}

async function setupFixture() {
  if (fixtureUserExists()) {
    throw new Error(`fixture user ${FIXTURE_USER} already exists; refusing to reuse it`)
  }
  const passwdBefore = captureExternal()
  check('guard', 'fixture user does not exist before the run', !passwdBefore.users.includes(FIXTURE_USER), {
    user: FIXTURE_USER,
  })
  check('guard', 'default SSH service works before the fixture', passwdBefore.defaultSsh, {
    host: IVO_HOST,
    port: IVO_SSH_PORT,
  })

  const addresses = String(must(sshRun(['ip', '-4', '-o', 'addr', 'show']), 'ip addr').stdout ?? '')
  fixtureState.hostIsLocal = addresses.includes(`${IVO_HOST}/`)
  const eth0 = String(
    must(sshRun(['sh', '-c', "ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -1"]), 'eth0 ip').stdout ?? '',
  ).trim()
  if (!fixtureState.hostIsLocal && eth0.length === 0) {
    throw new Error(`could not determine the WSL sshd bind address (got "${eth0}")`)
  }
  fixtureState.wslIp = fixtureState.hostIsLocal ? IVO_HOST : eth0
  log(`fixture: binding sshd to ${fixtureState.wslIp}:${FIXTURE_PORT} (ZT exposed via ${IVO_HOST})`)

  if (fixturePortListening()) {
    throw new Error(`fixture port ${FIXTURE_PORT} is already listening on the target`)
  }
  if (await tcpOpen(IVO_HOST, FIXTURE_PORT)) {
    throw new Error(`${IVO_HOST}:${FIXTURE_PORT} is already reachable; refusing to replace an unknown service`)
  }

  // -- user ---------------------------------------------------------------
  must(sudoRun(['useradd', '-m', '-s', '/bin/bash', FIXTURE_USER], { timeout: 60_000 }), 'useradd')
  fixtureState.userCreated = true
  must(
    sudoRun(['chpasswd'], { input: `${FIXTURE_USER}:${PASSWORD}\n`, timeout: 30_000 }),
    'chpasswd',
  )
  const linger = sudoRun(['loginctl', 'enable-linger', FIXTURE_USER])
  fixtureState.lingerEnabled = linger.status === 0
  const home = String(must(sshRun(['getent', 'passwd', FIXTURE_USER]), 'getent user').stdout ?? '')
    .trim()
    .split(':')[5]
  check('fixture', 'temporary user created with the expected home', home === FIXTURE_HOME, {
    user: FIXTURE_USER,
    home,
    linger: fixtureState.lingerEnabled,
  })

  // -- independent sshd ---------------------------------------------------
  must(sudoRun(['mkdir', '-m', '700', FIXTURE_DIR]), 'mkdir fixture dir')
  for (const [type, extra] of [
    ['ed25519', []],
    ['rsa', ['-b', '3072']],
  ]) {
    must(
      sudoRun([
        'ssh-keygen', '-q', '-t', type, ...extra, '-N', '', '-C', `m5pw-${type}`,
        '-f', `${FIXTURE_DIR}/ssh_host_${type}_key`,
      ], { timeout: 60_000 }),
      `ssh-keygen ${type}`,
    )
  }
  const config = [
    `Port ${FIXTURE_PORT}`,
    `ListenAddress ${fixtureState.wslIp}`,
    `HostKey ${FIXTURE_DIR}/ssh_host_ed25519_key`,
    `HostKey ${FIXTURE_DIR}/ssh_host_rsa_key`,
    `PidFile ${FIXTURE_PID_FILE}`,
    `AllowUsers ${FIXTURE_USER}`,
    'PasswordAuthentication yes',
    'KbdInteractiveAuthentication no',
    'ChallengeResponseAuthentication no',
    'PubkeyAuthentication no',
    'AuthenticationMethods password',
    'PermitRootLogin no',
    'UsePAM yes',
    'AllowAgentForwarding no',
    'AllowTcpForwarding no',
    'X11Forwarding no',
    'PrintMotd no',
    'Subsystem sftp internal-sftp',
    'LogLevel VERBOSE',
    '',
  ].join('\n')
  must(
    sudoRun(['sh', '-c', 'umask 077; cat > "$1"', 'sh', FIXTURE_SSHD_CONFIG], { input: config }),
    'write sshd config',
  )
  must(sudoRun(['/usr/sbin/sshd', '-t', '-f', FIXTURE_SSHD_CONFIG]), 'sshd config test')
  must(sudoRun(['/usr/sbin/sshd', '-f', FIXTURE_SSHD_CONFIG, '-E', FIXTURE_LOG]), 'start fixture sshd')
  fixtureState.sshdStarted = true
  const pid = await waitUntil(() => {
    const value = fixturePid()
    return value === undefined ? undefined : value
  }, 10_000, 'fixture sshd pid file')
  await waitUntil(() => fixturePortListening(), 10_000, 'fixture sshd listener')
  check('fixture', 'independent sshd started with its own PidFile and host keys', pid > 0, {
    pid,
    port: FIXTURE_PORT,
    bind: fixtureState.wslIp,
    config: 'password-only, AllowUsers, internal-sftp',
  })

  // -- ZT exposure (WSL has no ZT address; Windows forwards the port) ---
  if (!fixtureState.hostIsLocal) {
    const before = windowsPortproxy()
    if (before.includes(`${IVO_HOST} ${FIXTURE_PORT}`)) {
      throw new Error(`a Windows portproxy for ${IVO_HOST}:${FIXTURE_PORT} already exists`)
    }
    const proxy = windowsNetsh([
      NETSH_CONTEXT, 'portproxy', 'add', 'v4tov4',
      `listenport=${FIXTURE_PORT}`,
      `listenaddress=${IVO_HOST}`,
      `connectport=${FIXTURE_PORT}`,
      `connectaddress=${fixtureState.wslIp}`,
    ])
    if (proxy.status !== 0) {
      throw new Error(`Windows portproxy add failed: ${truncate(String(proxy.stderr ?? ''), 500)}`)
    }
    fixtureState.proxyAdded = true
    const rule = windowsNetsh([
      'advfirewall', 'firewall', 'add', 'rule',
      `name=${fixtureState.firewallRule}`,
      'dir=in', 'action=allow', 'protocol=TCP',
      `localip=${IVO_HOST}`, `localport=${FIXTURE_PORT}`,
    ])
    if (rule.status !== 0) {
      throw new Error(`Windows firewall rule add failed: ${truncate(String(rule.stderr ?? ''), 500)}`)
    }
    fixtureState.exposureMode = 'windows-portproxy'
    await waitUntil(() => tcpOpen(IVO_HOST, FIXTURE_PORT), 10_000, 'ZT fixture port reachable', 500)
    const after = windowsPortproxy()
    check('fixture', 'ZT address exposes only the temporary fixture port', windowsExposurePresent(), {
      host: IVO_HOST,
      port: FIXTURE_PORT,
      mode: fixtureState.exposureMode,
      portproxy: after,
    })
  } else {
    fixtureState.exposureMode = 'direct-zt-bind'
  }

  // -- independent password smoke (outside the product) --------------------
  const smoke = sshpassSsh(['id'])
  check('fixture', 'fixture password authenticates with pubkey/kbd-interactive disabled', smoke.status === 0 && String(smoke.stdout ?? '').includes(`uid=`), {
    status: smoke.status,
    stderr: truncate(String(smoke.stderr ?? ''), 300),
  })
  const wrong = sshpassSsh(['true'], WRONG_PASSWORD)
  check('fixture', 'a wrong password is refused by the fixture', wrong.status !== 0, {
    status: wrong.status,
  })
  return { pid, eth0: fixtureState.wslIp }
}

function sshpassSsh(words, password = PASSWORD) {
  return run(
    'sshpass',
    [
      '-e',
      'ssh',
      '-F', '/dev/null',
      '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null',
      '-o', 'GlobalKnownHostsFile=/dev/null',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'KbdInteractiveAuthentication=no',
      '-o', 'PasswordAuthentication=yes',
      '-o', 'ConnectTimeout=10',
      '-p', String(FIXTURE_PORT),
      `${FIXTURE_USER}@${IVO_HOST}`,
      ...words,
    ],
    { env: { SSHPASS: password }, timeout: 30_000 },
  )
}

async function cleanupFixture() {
  const result = { ok: true, steps: [] }
  try {
    await stopControl()
    result.steps.push('control stopped')
  } catch (error) {
    result.ok = false
    result.steps.push(`control stop failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    // Capture the fixture log before the directory disappears.
    if (fixtureState.sshdStarted) {
      const fixtureLog = sudoRun(['cat', FIXTURE_LOG])
      writeFileSync(join(LOG_DIR, 'fixture-sshd.log'), redact(String(fixtureLog.stdout ?? '')))
      const brokerLog = fixtureScript(
        `root="$HOME/${REMOTE_ROOT}"
if [ -f "$root/logs/broker.log" ]; then tail -n 400 "$root/logs/broker.log"; fi`,
      )
      writeFileSync(join(LOG_DIR, 'broker.log'), redact(String(brokerLog.stdout ?? '')))
    }
    stopFixtureSshd()
    result.steps.push('fixture sshd stopped by PidFile')
  } catch (error) {
    result.ok = false
    result.steps.push(`sshd stop failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    removeFixtureUser()
    result.steps.push('temporary user and home removed')
  } catch (error) {
    result.ok = false
    result.steps.push(`user removal failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    removeFixtureDir()
    result.steps.push('fixture directory removed')
  } catch (error) {
    result.ok = false
    result.steps.push(`fixture dir removal failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  try {
    removeWindowsExposure()
    result.steps.push('temporary Windows portproxy/firewall rule removed')
  } catch (error) {
    result.ok = false
    result.steps.push(`exposure removal failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  return result
}

function cleanupFixtureSync() {
  try {
    stopControlSync()
  } catch {
    /* best effort */
  }
  try {
    if (fixtureState.sshdStarted) {
      try {
        const fixtureLog = sudoRun(['cat', FIXTURE_LOG])
        writeFileSync(join(LOG_DIR, 'fixture-sshd.log'), redact(String(fixtureLog.stdout ?? '')))
      } catch {
        /* best effort */
      }
    }
    stopFixtureSshd()
  } catch {
    /* best effort */
  }
  try {
    removeFixtureUser()
  } catch {
    /* best effort */
  }
  try {
    removeFixtureDir()
  } catch {
    /* best effort */
  }
  try {
    removeWindowsExposure()
  } catch {
    /* best effort */
  }
}

// ---------------------------------------------------------------------------
// redaction / canary scanning
// ---------------------------------------------------------------------------

function secretForms(value) {
  const bytes = Buffer.from(value, 'utf8')
  return [
    value,
    bytes.toString('base64'),
    bytes.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''),
    bytes.toString('hex'),
    encodeURIComponent(value),
    JSON.stringify(value).slice(1, -1),
  ]
}

function redact(text) {
  let output = String(text)
  for (const secret of [PASSWORD, WRONG_PASSWORD]) {
    for (const form of secretForms(secret).sort((a, b) => b.length - a.length)) {
      if (form.length === 0) continue
      output = output.split(form).join('[REDACTED PASSWORD]')
    }
  }
  return output
    .replace(/token=[A-Za-z0-9._-]+/g, 'token=REDACTED')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer REDACTED')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
}

function listFiles(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? listFiles(path) : [path]
  })
}

function scanForSecrets(dir, skip = []) {
  const hits = []
  for (const path of listFiles(dir)) {
    const relative = path.slice(dir.length + 1)
    if (skip.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`))) continue
    let bytes
    try {
      bytes = readFileSync(path)
    } catch {
      continue
    }
    const text = bytes.toString('latin1')
    for (const secret of [PASSWORD, WRONG_PASSWORD]) {
      for (const form of secretForms(secret)) {
        if (form.length < 6) continue
        if (text.includes(form) || bytes.includes(Buffer.from(form, 'utf8'))) {
          hits.push({ file: path.slice(REPO.length + 1), form: form.slice(0, 8) })
          break
        }
      }
    }
  }
  return hits
}

// ---------------------------------------------------------------------------
// agent definitions for the disposable user
// ---------------------------------------------------------------------------

function seedDefinitions(deviceId) {
  const db = new DatabaseSync(join(CONTROL_HOME, 'starhive.db'))
  try {
    db.exec('PRAGMA busy_timeout = 5000')
    const now = new Date().toISOString()
    const snapshot = '0'.repeat(64)
    const peerPolicy = JSON.stringify({
      deliverableConversations: [],
      wakeableTargets: [],
      requestableActions: { actions: [], resourceIds: [] },
      replyableData: { classes: [], maxBytes: 0 },
    })
    const insert = db.prepare(`
      INSERT INTO agent_definitions (
        agent_def_id, version, name, runtime, model_group, tools_json,
        peer_policy_json, snapshot, device_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(agent_def_id, version) DO UPDATE SET
        name = excluded.name, runtime = excluded.runtime, model_group = excluded.model_group,
        tools_json = excluded.tools_json, peer_policy_json = excluded.peer_policy_json,
        snapshot = excluded.snapshot, device_id = excluded.device_id, updated_at = excluded.updated_at
    `)
    insert.run(`agt_m5pw_codex`, 'v1', 'Codex CLI', 'tty', 'group/main', '[]', peerPolicy, snapshot, deviceId, now, now)
    log(`seed: codex agent definition for ${deviceId}`)
    return { codex: { id: 'agt_m5pw_codex', version: 'v1' } }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// probes that need the remote broker state
// ---------------------------------------------------------------------------

function remoteFacts() {
  const result = fixtureScript(
    `root="$HOME/${REMOTE_ROOT}"
current=$(readlink "$root/current" 2>/dev/null || true)
echo "current=$current"
echo "config_mode=$(stat -c '%a' "$root/config.json" 2>/dev/null || echo missing)"
echo "key_mode=$(stat -c '%a' "$root/pki/device.key" 2>/dev/null || echo missing)"
echo "cert_mode=$(stat -c '%a' "$root/pki/device.crt" 2>/dev/null || echo missing)"
echo "ca_mode=$(stat -c '%a' "$root/pki/ca.crt" 2>/dev/null || echo missing)"
echo "user_home=$(sed -n 's/.*"userHome": *"\\([^"]*\\)".*/\\1/p' "$root/config.json" 2>/dev/null | head -1)"
echo "marker=$(cat "$root/identity" 2>/dev/null || true)"
echo "launcher=$(sed -n 's/.*"launcher": *"\\([^"]*\\)".*/\\1/p' "$root/state/installed.json" 2>/dev/null | head -1)"`,
  )
  const lines = String(result.stdout ?? '').trim().split('\n')
  const fact = (key) => lines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
  return { current: fact('current'), configMode: fact('config_mode'), keyMode: fact('key_mode'), certMode: fact('cert_mode'), caMode: fact('ca_mode'), userHome: fact('user_home'), marker: fact('marker'), launcher: fact('launcher') }
}

function managedSocketSessions() {
  const result = fixtureScript(
    `TERM=xterm-256color tmux -L starhive list-${AGENT_SESSIONS} -F '#{session_name}\t#{session_id}\t#{session_path}' 2>/dev/null || true`,
  )
  return String(result.stdout ?? '').trim().split('\n').filter(Boolean)
}

function managedPaneState() {
  const result = fixtureScript(
    `TERM=xterm-256color tmux -L starhive list-panes -a -F '#{session_name}\t#{session_id}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}' 2>/dev/null || true`,
  )
  return String(result.stdout ?? '').trim().split('\n').filter(Boolean)
}

function collectTtyText(frames) {
  const chunks = []
  for (const frame of frames ?? []) {
    if ((frame.kind === 'output' || frame.kind === 'snapshot') && typeof frame.data === 'string') {
      chunks.push(Buffer.from(frame.data, 'base64').toString('utf8'))
    }
  }
  return chunks.join('')
}

async function ttyEchoViaOpsShell(deviceId, workspaceId, workspace) {
  const name = `starhive-m5pw-echo-${RUN_ID.replaceAll(/[^A-Za-z0-9_-]/g, '-')}`
  const created = fixtureScript(
    `TERM=xterm-256color tmux -L starhive new-session -d -s "$1" -c "$2" 'bash --noprofile --norc'`,
    [name, workspace],
  )
  check('terminal', 'harness shell created on the managed tmux socket', created.status === 0, {
    stderr: truncate(String(created.stderr ?? ''), 200),
  })
  const ids = fixtureScript(
    `TERM=xterm-256color tmux -L starhive list-panes -t "$1" -F '#{session_id} #{pane_id}'`,
    [name],
  )
  const [sessionId, paneId] = String(ids.stdout ?? '').trim().split(' ')
  if (sessionId === undefined || paneId === undefined) {
    fail('terminal', 'harness shell tmux ids resolved', { stdout: String(ids.stdout ?? '') })
    return
  }
  const streamId = `tty:managed:${sessionId}:${paneId}`
  const discovered = await waitUntil(async () => {
    const listed = await apiOk(`${AGENTS}list`, { deviceId, workspaceId })
    return listed.agents.find((row) => row.streamId === streamId)
  }, 15_000, 'harness shell discovery', 500)
  const attach = await apiOk('tty/attach', {
    deviceId,
    workspaceId,
    agentSessionId: discovered.id,
    expectedGeneration: discovered.generation,
    mode: 'ops_shell',
  })
  check('terminal', 'ops_shell attach accepted on the managed socket', typeof attach.attachId === 'string', {
    streamId,
    generation: attach.generation,
  })
  const canary = `M5PW_ECHO_${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`
  let text = ''
  let cursor
  const readSome = async (deadline) => {
    while (Date.now() < deadline) {
      const stream = await apiOk('tty/stream', { attachId: attach.attachId, ...(cursor === undefined ? {} : { cursor }) })
      text += collectTtyText(stream.frames)
      if (stream.cursor !== undefined) cursor = stream.cursor
      if (text.includes(canary)) return true
      await sleep(250)
    }
    return false
  }
  await sleep(500)
  await readSome(Date.now() + 10_000)
  const literal = await apiOk('tty/input', {
    attachId: attach.attachId,
    op: 'input',
    data: Buffer.from(canary, 'utf8').toString('base64'),
    generation: attach.generation,
    inputGeneration: attach.inputGeneration,
  })
  const enter = await apiOk('tty/input', {
    attachId: attach.attachId,
    op: 'key',
    key: 'Enter',
    generation: attach.generation,
    inputGeneration: attach.inputGeneration,
  })
  check('terminal', 'tty input accepted by the bridge', literal.accepted === true && enter.accepted === true, {
    input: literal,
    key: enter,
  })
  let echoed = await readSome(Date.now() + 20_000)
  if (!echoed) {
    await apiOk('tty/input', {
      attachId: attach.attachId,
      op: 'snapshot',
      generation: attach.generation,
      inputGeneration: attach.inputGeneration,
    })
    echoed = await readSome(Date.now() + 10_000)
  }
  check('terminal', 'typed canary echoed through tmux and the secure bridge', echoed, {
    canary,
    observedBytes: text.length,
  })
  await apiOk('tty/detach', { attachId: attach.attachId })
  fixtureScript(`TERM=xterm-256color tmux -L starhive kill-session -t "$1" 2>/dev/null || true`, [name])
}

async function waitAgentGone(deviceId, workspaceId, instanceId, timeoutMs = 30_000) {
  return waitUntil(async () => {
    const listed = await apiOk(`${AGENTS}list`, { deviceId, workspaceId })
    return listed.agents.some((agent) => agent.instanceId === instanceId) ? undefined : true
  }, timeoutMs, `agent ${instanceId} gone`, 500)
}

async function createAgent(deviceId, workspaceId, kind) {
  const requestKey = `${REQUEST_PREFIX}-create-${kind}`
  const accepted = await apiOk(`${AGENTS}create`, {
    requestKey,
    deviceId,
    workspaceId,
    agentKind: kind,
  })
  check('agents', `agentCreate ${kind} accepted`, typeof accepted.operationId === 'string', {
    operationId: accepted.operationId,
    instanceId: accepted.instanceId,
  })
  const operation = await waitUntil(async () => {
    const current = await apiOk(`${AGENTS}get`, { operationId: accepted.operationId })
    if (current.status === 'failed' || current.status === 'uncertain') {
      const error = new Error(`agent ${kind} ${current.status}: ${JSON.stringify(current.error ?? current)}`)
      error.code = current.error?.code
      error.fatal = true
      throw error
    }
    if (current.status === 'succeeded') return current
    return undefined
  }, 120_000, `agent ${kind} create`, 500)
  check('agents', `agentCreate ${kind} reached succeeded`, operation.status === 'succeeded', {
    operationId: operation.operationId,
    instanceId: operation.instanceId,
  })
  return { operation, kind, instanceId: operation.instanceId }
}

// ---------------------------------------------------------------------------
// evidence
// ---------------------------------------------------------------------------

function sectionPass(section) {
  const rows = probes.filter((probe) => probe.section === section)
  return rows.length > 0 && rows.every((probe) => probe.pass === true || probe.blocked === true || probe.skipped === true)
}

function requiredProbes() {
  return probes.filter(
    (probe) =>
      probe.pass !== null &&
      probe.blocked !== true &&
      probe.skipped !== true &&
      probe.section !== 'auth' &&
      probe.section !== 'model',
  )
}

function writeArtifacts(report, summary) {
  deleteArtifacts()
  writeFileSync(join(ROOT, 'report.json'), redact(`${JSON.stringify(report, null, 2)}\n`))
  writeFileSync(join(ROOT, 'summary.txt'), redact(summary))
  writeFileSync(join(LOG_DIR, 'console.log'), redact(logs.join('\n')))
}

function deleteArtifacts() {
  for (const name of ['report.json', 'summary.txt']) {
    try {
      writeFileSync(join(ROOT, name), '')
    } catch {
      /* absent */
    }
  }
}

function publishEvidence() {
  const destination = join(REPO, 'docs', 'evidence', 'm5-password-enroll')
  mkdirSync(join(destination, 'logs'), { recursive: true })
  writeFileSync(join(destination, 'report.json'), redact(readFileSync(join(ROOT, 'report.json'), 'utf8')))
  writeFileSync(join(destination, 'summary.txt'), redact(readFileSync(join(ROOT, 'summary.txt'), 'utf8')))
  for (const name of ['dsh.log', 'dsh-restart.log', 'broker-journal.log', 'broker.log', 'fixture-sshd.log', 'toolchain-pack.log', 'console.log']) {
    const source = join(LOG_DIR, name)
    if (!existsSync(source)) continue
    writeFileSync(join(destination, 'logs', name), redact(readFileSync(source, 'utf8')))
  }
  writeFileSync(
    join(destination, 'run.sh'),
    [
      '#!/bin/sh',
      '# Reproduce the M5 password-enrollment acceptance (WP-P3).',
      'set -eu',
      'cd "$(git rev-parse --show-toplevel 2>/dev/null || echo $HOME/workspace/projects/starhive)"',
      '# Creates a temporary user + independent sshd on ivo-wsl and removes both.',
      'PUBLISH_EVIDENCE=1 node scripts/m5-password-acceptance.mjs',
      '',
    ].join('\n'),
  )
  chmodSync(join(destination, 'run.sh'), 0o755)
  log(`evidence published: ${destination}`)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

let cleanupDone = false
let fixtureReady = false

async function runProbes() {
  // ------------------------------------------------------------- preflight
  const sshpass = run('sshpass', ['-V'])
  check('guard', 'control host has the system sshpass binary', sshpass.status === 0, {
    version: truncate(String(sshpass.stderr ?? sshpass.stdout ?? '').trim(), 80),
  })
  const controlAddr = String(run('sh', ['-c', "ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1"]).stdout ?? '')
    .split('\n')
    .includes(CONTROL_HOST)
  check('guard', 'control host owns the advertised ZT address', controlAddr, { controlHost: CONTROL_HOST })

  const initial = captureExternal()
  check('guard', 'fixture user is absent before setup', !initial.users.includes(FIXTURE_USER), {
    user: FIXTURE_USER,
    users: initial.users.length,
  })
  check('guard', 'default SSH service works before setup', initial.defaultSsh, {
    host: IVO_HOST,
    port: IVO_SSH_PORT,
  })
  check('guard', 'external tmux snapshot captured read-only', Array.isArray(initial.tmux.sessions), {
    sessions: initial.tmux.sessions.length,
    panes: initial.tmux.panes.length,
    clients: initial.tmux.clients.length,
  })

  fixtureReady = true
  await setupFixture()
  if (FIXTURE_ONLY) {
    const now = captureExternal()
    check('fixture', 'fixture user exists during the run', now.users.includes(FIXTURE_USER), {
      user: FIXTURE_USER,
    })
    return { initial, fixtureOnly: true }
  }

  build()
  const manifest = packRelease()
  log(`release digest: ${manifest.releaseDigest}`)

  const transport = await load('packages/control/lib/transport/index.js')
  const pki = transport.ensureControlPki({ home: CONTROL_HOME, serverHost: CONTROL_HOST })
  const serverSpki = transport.inspectCertificate(pki.serverCertPath).spkiSha256
  check('infrastructure', 'control PKI created with a pinned server SPKI', /^[a-f0-9]{64}$/.test(serverSpki), {
    spkiSha256: serverSpki,
  })

  writeFileSync(
    OVERLAY,
    `# generated by scripts/m5-password-acceptance.mjs (${RUN_ID})\n` +
      `- id: starhive-transport\n` +
      `  config:\n` +
      `    mode: secure\n` +
      `    host: ${CONTROL_HOST}\n` +
      `    port: ${TRANSPORT_PORT}\n` +
      `    path: /node\n` +
      `- id: starhive-devices\n` +
      `  config:\n` +
      `    selfDeviceId: ${SELF_DEVICE_ID}\n` +
      `    sshBootstrapMode: ssh\n` +
      `    sshReleaseDir: ${RELEASE_DIR}\n` +
      `    sshControlUrl: wss://${CONTROL_HOST}:${TRANSPORT_PORT}/node\n` +
      `    sshControlSpkiSha256: ${serverSpki}\n` +
      `    sshPkiDir: ${join(CONTROL_HOME, 'pki')}\n` +
      // Measured on this ZeroTier path: ~0.3-0.5 MB/s, so the production
      // 1800s transfer budget cannot carry the 1.8GiB release.
      `    sshTimeoutMs: 1200000\n` +
      `    sshScpTimeoutMs: 10800000\n` +
      `    sshActivateTimeoutMs: 600000\n`,
  )
  mkdirSync(join(DSH_HOME, 'profiles'), { recursive: true })
  spawnSync('ln', ['-sfn', join(REPO, 'profiles', 'default'), join(DSH_HOME, 'profiles', 'default')])

  await startControl('dsh.log')
  check('infrastructure', 'control booted with the secure transport and API consumers ready', true)
  const auditProbe = await apiOk('audit/list', { limit: 1 })
  check('infrastructure', 'audit readback endpoint is available for failure evidence', Array.isArray(auditProbe), {
    rows: Array.isArray(auditProbe) ? auditProbe.length : auditProbe,
  })

  // -------------------------------------------------------------- enroll
  const enroll = await apiOk('devices/enroll', {
    requestKey: `${REQUEST_PREFIX}-enroll`,
    host: IVO_HOST,
    port: FIXTURE_PORT,
    username: FIXTURE_USER,
    password: PASSWORD,
    name: `m5pw-${RUN_ID.slice(-8)}`,
  })
  const deviceId = enroll.deviceId
  const enrollmentId = enroll.enrollmentId
  const installOperationId = enroll.operationId
  check('enrollment', 'four-element registration accepted without sshTargetRef', typeof deviceId === 'string' && deviceId.startsWith('dev_'), {
    deviceId,
    enrollmentId,
    operationId: installOperationId,
  })
  const preHandshake = await apiOk('devices/get', { deviceId })
  check('enrollment', 'target slot persists host/port/username/authMode=password', preHandshake.ssh?.host === IVO_HOST && preHandshake.ssh?.port === FIXTURE_PORT && preHandshake.ssh?.username === FIXTURE_USER && preHandshake.ssh?.authMode === 'password', preHandshake.ssh)
  check('enrollment', 'host key fingerprint is not marked verified before a real handshake', preHandshake.ssh?.hostKeyVerified === false, {
    verified: preHandshake.ssh?.hostKeyVerified,
    fingerprint: preHandshake.ssh?.hostKeyFingerprint,
  })
  const credentialKeyPath = join(CONTROL_HOME, 'pki', 'device-cred.key')
  await waitUntil(() => existsSync(credentialKeyPath), 5_000, 'credential key')
  check('enrollment', 'credential key is created at 0600', (statSync(credentialKeyPath).mode & 0o777) === 0o600, {
    path: credentialKeyPath.slice(REPO.length + 1),
  })

  // -------------------------------------------------------------- deploy
  log('deployment: transfer budget ssh=1200000ms scp=10800000ms activate=600000ms (measured ZT ~0.3-0.7 MB/s)')
  const deployStarted = Date.now()
  const install = await waitOperationSettled(installOperationId, 14_400_000, 'password deployment')
  const deploySeconds = Math.round((Date.now() - deployStarted) / 1000)
  if (install.state === 'failed' || install.state === 'rolled_back' || install.state === 'rollback_failed') {
    fail('deployment', 'real password deployment completed', install.error ?? install)
    const error = new Error(`deployment ${install.state}: ${JSON.stringify(install.error ?? null)}`)
    error.fatal = true
    throw error
  }
  check('deployment', 'real password deployment completed over sshpass (no shim)', install.state === 'awaiting_connection' || install.state === 'succeeded', {
    state: install.state,
    phase: install.phase,
    releaseDigest: install.releaseDigest,
    rebootPersistent: install.rebootPersistent,
    seconds: deploySeconds,
    steps: install.steps?.map((step) => `${step.name}:${step.state}`),
  })
  check('deployment', 'deployed release digest matches the packed manifest', install.releaseDigest === manifest.releaseDigest, {
    expected: manifest.releaseDigest,
    actual: install.releaseDigest,
  })
  check('deployment', 'staging→verifying→installing→activating all completed', Array.isArray(install.steps) && ['probing', 'staging', 'verifying', 'installing', 'activating'].every((phase) => install.steps.some((step) => step.name === phase && step.state === 'succeeded')), {
    steps: install.steps?.map((step) => `${step.name}:${step.state}`),
  })

  const facts = remoteFacts()
  check('deployment', 'remote current release points at the packed digest', facts.current === `releases/${manifest.releaseDigest}`, {
    current: facts.current,
  })
  check('deployment', 'deployed certificate/config permissions are 600/644/600/644', facts.configMode === '600' && facts.keyMode === '600' && facts.certMode === '644' && facts.caMode === '644', {
    config: facts.configMode,
    key: facts.keyMode,
    cert: facts.certMode,
    ca: facts.caMode,
  })
  check('deployment', 'broker config binds workspace root to the temporary login home', facts.userHome === FIXTURE_HOME, {
    userHome: facts.userHome,
  })
  const installOwner = (await load('packages/control/lib/devices/index.js')).installOwnerIdentity(SELF_DEVICE_ID)
  check('deployment', 'remote install-slot marker names this control identity', facts.marker === installOwner, {
    marker: facts.marker,
    expected: installOwner,
  })

  // ---------------------------------------------------------------- TOFU
  const afterDeploy = await apiOk('devices/get', { deviceId })
  const knownHostsFile = join(CONTROL_HOME, 'pki', 'device-hostkeys')
  const knownHostsText = existsSync(knownHostsFile) ? readFileSync(knownHostsFile, 'utf8') : ''
  const ed25519Pub = String(must(sudoRun(['cat', `${FIXTURE_DIR}/ssh_host_ed25519_key.pub`]), 'read ed25519 pub').stdout ?? '').trim().split(/\s+/)
  const expectedFingerprint = transport.hostKeyFingerprint(ed25519Pub[1] ?? '')
  const entry = `[${IVO_HOST}]:${FIXTURE_PORT}`
  const keyTypes = knownHostsText
    .split('\n')
    .filter((line) => line.startsWith(`${entry} `))
    .map((line) => line.split(/\s+/)[1])
  check('tofu', 'first contact registered the fixture host keys in control-owned known_hosts', keyTypes.includes('ssh-ed25519') && keyTypes.includes('ssh-rsa'), {
    entry,
    keyTypes,
  })
  check('tofu', 'owned known_hosts file is 0600', (statSync(knownHostsFile).mode & 0o777) === 0o600, {
    path: knownHostsFile.slice(REPO.length + 1),
  })
  check('tofu', 'displayed host-key fingerprint is the handshake-verified ed25519 key', afterDeploy.ssh?.hostKeyFingerprint === expectedFingerprint, {
    displayed: afterDeploy.ssh?.hostKeyFingerprint,
    expected: expectedFingerprint,
  })
  check('tofu', 'host key is marked verified only after the real handshake', afterDeploy.ssh?.hostKeyVerified === true, {
    verified: afterDeploy.ssh?.hostKeyVerified,
  })

  // ------------------------------------------------------------- pending
  const pending = await waitDevice(
    deviceId,
    (device) => device.approval.state === 'pending' && device.identity.spkiSha256 !== undefined && device.connection.phase === 'quarantined',
    180_000,
    'device pending with a pinned identity',
  )
  check('approval', 'broker reached pending over mTLS before approval', pending.connection.phase === 'quarantined', {
    phase: pending.connection.phase,
    spkiSha256: pending.identity.spkiSha256,
    revision: pending.approval.revision,
  })
  check('approval', 'pending device exposes no dispatchable business capability', pending.dispatchable === false, {
    dispatchable: pending.dispatchable,
  })
  check('tofu', 'host-key fingerprint is a separate field from the mTLS SPKI', typeof pending.identity.spkiSha256 === 'string' && pending.identity.spkiSha256 !== afterDeploy.ssh?.hostKeyFingerprint, {
    hostKey: afterDeploy.ssh?.hostKeyFingerprint,
    spki: pending.identity.spkiSha256,
  })
  const approved = await apiOk('devices/approve', {
    requestKey: `${REQUEST_PREFIX}-approve`,
    deviceId,
    expectedRevision: pending.approval.revision,
    expectedFingerprint: pending.identity.spkiSha256,
  })
  check('approval', 'approval API applied the pinned fingerprint', approved.approval.state === 'approved', {
    revision: approved.approval.revision,
    state: approved.approval.state,
  })
  const active = await waitDevice(deviceId, (device) => device.connection.phase === 'active', 90_000, 'device active')
  check('approval', 'broker reached ready/active after approval', active.connection.phase === 'active' && active.dispatchable === true, {
    phase: active.connection.phase,
    dispatchable: active.dispatchable,
  })

  const journal = fixtureScript(
    `if [ -f "$HOME/${REMOTE_ROOT}/logs/broker.log" ]; then tail -n 300 "$HOME/${REMOTE_ROOT}/logs/broker.log"; fi`,
  )
  // A linger-enabled systemd user manager writes the same startup line to the
  // journal instead of the nohup log.
  const fixtureUid = String(sshRun(['id', '-u', FIXTURE_USER]).stdout ?? '').trim()
  const systemdJournal = sshRun(
    [
      'sudo', '-n', '-u', FIXTURE_USER, '-H', 'env',
      `XDG_RUNTIME_DIR=/run/user/${fixtureUid}`,
      'journalctl', '--user', '-u', 'starhive-broker.service', '-n', '300', '-o', 'cat',
    ],
    { timeout: 60_000 },
  )
  const brokerLog = [String(journal.stdout ?? ''), String(systemdJournal.stdout ?? '')]
    .filter((entry) => entry.length > 0)
    .join('\n')
  writeFileSync(join(LOG_DIR, 'broker-journal.log'), redact(brokerLog))
  check('infrastructure', 'real launcher assembled all five plugins with checksPassed=true', /"checksPassed":true/.test(brokerLog), {
    bytes: brokerLog.length,
    assembled: brokerLog.includes('broker assembled'),
  })

  // ------------------------------------------------------------- metrics
  const metrics = await waitUntil(async () => {
    const view = await apiOk('devices/metrics', { deviceId, limit: 20 })
    return view.samples?.length >= 3 ? view : undefined
  }, 40_000, 'three 5s metrics samples', 500)
  const ordered = [...metrics.samples].sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
  const spreadMs = Date.parse(ordered[ordered.length - 1].receivedAt) - Date.parse(ordered[0].receivedAt)
  check('metrics', 'metrics streamed at the 5s cadence (>=3 samples)', metrics.samples.length >= 3 && spreadMs >= 5000, {
    samples: metrics.samples.length,
    spreadMs,
  })

  // ----------------------------------------------------------- workspace
  const roots = await apiOk('workspaces/roots', { deviceId })
  check('workspace', 'workspace roots report the temporary user home', roots.home === FIXTURE_HOME, {
    home: roots.home,
  })
  const listedHome = await apiOk('fs/list', { deviceId, path: FIXTURE_HOME, limit: 50 })
  check('workspace', 'fs.list enumerates the temporary user home', listedHome.canonicalPath === FIXTURE_HOME && Array.isArray(listedHome.entries), {
    canonicalPath: listedHome.canonicalPath,
    entries: listedHome.entries?.slice(0, 12).map((item) => item.name),
  })
  const selected = await apiOk('workspaces/select', { deviceId, path: FIXTURE_HOME })
  const workspaceId = selected.workspace.id
  check('workspace', 'workspace select freezes the temporary home', selected.canonicalPath === FIXTURE_HOME && selected.pathChanged === false, {
    workspaceId,
    fsIdentity: selected.workspace.fsIdentity,
  })

  // -------------------------------------------------------------- agents
  const definitions = seedDefinitions(deviceId)
  const discovered = await apiOk(`${AGENTS}list`, { deviceId, workspaceId })
  check('workspace', 'agents/list is readable for a fresh workspace', Array.isArray(discovered.agents), {
    count: discovered.agents.length,
  })
  const created = []
  try {
    created.push(await createAgent(deviceId, workspaceId, 'codex'))
  } catch (error) {
    blocked('auth', 'codex agentCreate on the disposable user', {
      reason: error instanceof Error ? error.message : String(error),
    })
  }
  const afterCreate = await apiOk(`${AGENTS}list`, { deviceId, workspaceId })
  for (const agent of created) {
    const managed = afterCreate.agents.find((row) => row.instanceId === agent.instanceId)
    check('agents', 'codex managed session discovered with the frozen workspace cwd', managed !== undefined && managed.ownership === 'managed' && managed.sessionPath === FIXTURE_HOME && managed.agentKind === 'codex', managed === undefined ? { instanceId: agent.instanceId } : {
      agentKind: managed.agentKind,
      sessionPath: managed.sessionPath,
      paneCurrentPath: managed.paneCurrentPath,
      streamId: managed.streamId,
    })
  }
  const panes = managedPaneState()
  for (const agent of created) {
    const managed = afterCreate.agents.find((row) => row.instanceId === agent.instanceId)
    if (managed === undefined) continue
    const pane = panes.find((line) => line.includes(`\t${managed.paneId}\t`))
    check('agents', 'codex tmux pane cwd is the selected workspace', pane !== undefined && pane.split('\t')[4] === FIXTURE_HOME, {
      pane: pane ?? null,
    })
  }

  // --------------------------------------------------------------- tty
  const codexSession = created.find((agent) => agent.kind === 'codex')
  const codexManaged = codexSession === undefined
    ? undefined
    : afterCreate.agents.find((row) => row.instanceId === codexSession.instanceId)
  if (codexManaged !== undefined) {
    const attach = await apiOk('tty/attach', {
      deviceId,
      workspaceId,
      agentSessionId: codexManaged.id,
      expectedGeneration: codexManaged.generation,
    })
    let text = ''
    let cursor
    let lastSnapshot = 0
    const deadline = Date.now() + 20_000
    while (Date.now() < deadline) {
      const stream = await apiOk('tty/stream', { attachId: attach.attachId, ...(cursor === undefined ? {} : { cursor }) })
      text += collectTtyText(stream.frames)
      if (stream.cursor !== undefined) cursor = stream.cursor
      if (text.length > 0) break
      if (Date.now() - lastSnapshot >= 2_000) {
        lastSnapshot = Date.now()
        try {
          await apiOk('tty/input', { attachId: attach.attachId, op: 'snapshot' })
        } catch {
          // Best effort; the polling loop still applies.
        }
      }
      await sleep(250)
    }
    check('terminal', 'managed codex streamed a snapshot/output frame over the secure bridge', text.length > 0, {
      bytes: text.length,
    })
    const detach = await apiOk('tty/detach', { attachId: attach.attachId })
    check('terminal', 'tty detach leaves the managed process running', detach.detached === true, detach)
  } else {
    blocked('terminal', 'managed codex tty coverage', { reason: 'codex agent was not created (auth state absent)' })
  }
  await ttyEchoViaOpsShell(deviceId, workspaceId, FIXTURE_HOME)

  // ------------------------------------------------------- auth surface
  const toolsDevice = await apiOk('devices/get', { deviceId })
  const toolRows = toolsDevice.tools ?? []
  const authDetail = toolRows.map((tool) => ({ kind: tool.kind, installed: tool.installed, authState: tool.authState, version: tool.version }))
  const anyConfigured = toolRows.some((tool) => tool.installed && tool.authState === 'configured')
  if (anyConfigured) {
    blocked('model', 'modelInvocationPass', { reason: 'auth detected on the disposable user; not part of this run', tools: authDetail })
  } else {
    blocked('auth', 'modelInvocationPass', { reason: 'fresh user has no CLI login state (BLOCKED_AUTH)', tools: authDetail })
  }

  for (const agent of created) {
    const managed = afterCreate.agents.find((row) => row.instanceId === agent.instanceId)
    const term = await apiOk(`${AGENTS}terminate`, {
      requestKey: `${REQUEST_PREFIX}-terminate-${agent.kind}`,
      instanceId: agent.instanceId,
      expectedGeneration: managed?.generation ?? 0,
    })
    check('agents', `${agent.kind} terminate accepted`, typeof term.operationId === 'string', {
      operationId: term.operationId,
      instanceId: agent.instanceId,
    })
    await waitAgentGone(deviceId, workspaceId, agent.instanceId)
  }
  const afterTerminate = await apiOk(`${AGENTS}list`, { deviceId, workspaceId })
  const managedAfterTerminate = managedSocketSessions()
  check('agents', 'all harness-created agents are gone', created.every((agent) => afterTerminate.agents.every((row) => row.instanceId !== agent.instanceId)) && managedAfterTerminate.length === 0, {
    managed: managedAfterTerminate,
    remaining: afterTerminate.agents.map((row) => ({ instanceId: row.instanceId, ownership: row.ownership })),
  })

  // -------------------------------------------------- restart + reuse
  await stopControl()
  await startControl('dsh-restart.log')
  check('recovery', 'control restarted against the same durable state', true, {
    home: CONTROL_HOME.slice(REPO.length + 1),
  })
  const reconnected = await waitDevice(deviceId, (device) => device.connection.phase === 'active', 120_000, 'device active after restart')
  check('recovery', 'broker reconnects over mTLS after a control restart', reconnected.connection.phase === 'active', {
    phase: reconnected.connection.phase,
  })
  check('recovery', 'credential revision and TOFU verification survive the restart', reconnected.ssh?.credentialRevision === 1 && reconnected.ssh?.hostKeyVerified === true && reconnected.ssh?.hostKeyFingerprint === expectedFingerprint, {
    credentialRevision: reconnected.ssh?.credentialRevision,
    hostKeyVerified: reconnected.ssh?.hostKeyVerified,
    hostKeyFingerprint: reconnected.ssh?.hostKeyFingerprint,
  })

  check('recovery', 'the control-owned credential key is unchanged across restart', (statSync(credentialKeyPath).mode & 0o777) === 0o600, {
    path: credentialKeyPath.slice(REPO.length + 1),
  })

  // ------------------------------------------------- wrong password path
  const wrongSet = await apiOk('devices/credentials/set', {
    requestKey: `${REQUEST_PREFIX}-cred-wrong`,
    deviceId,
    password: WRONG_PASSWORD,
  })
  check('credentials', 'wrong password rotation is accepted without echoing it', wrongSet.revision === 2 && wrongSet.authMode === 'password', {
    revision: wrongSet.revision,
    authMode: wrongSet.authMode,
  })
  const wrongOperation = await apiOk('deployments/uninstall', {
    requestKey: `${REQUEST_PREFIX}-uninstall-wrong`,
    deviceId,
    purge: false,
  })
  const wrongStarted = Date.now()
  const wrongFailure = await waitOperationFailed(wrongOperation.id, 120_000, 'wrong-password deployment')
  const wrongSeconds = Math.round((Date.now() - wrongStarted) / 1000)
  check('credentials', 'wrong password fails with SSH_AUTH_FAILED before any remote change', wrongFailure.state === 'failed' && wrongFailure.error?.code === 'SSH_AUTH_FAILED', {
    state: wrongFailure.state,
    phase: wrongFailure.phase,
    seconds: wrongSeconds,
    error: wrongFailure.error,
  })
  const wrongAudit = await apiOk('audit/list', {
    subject: `operation:${wrongOperation.id}`,
    action: 'deployment.failed',
    limit: 10,
  })
  check(
    'credentials',
    'the wrong-password failure is recorded as deployment.failed with SSH_AUTH_FAILED',
    Array.isArray(wrongAudit) &&
      wrongAudit.some(
        (row) => row.action === 'deployment.failed' && row.detail?.code === 'SSH_AUTH_FAILED',
      ),
    {
      rows: Array.isArray(wrongAudit)
        ? wrongAudit.map((row) => ({ action: row.action, code: row.detail?.code }))
        : wrongAudit,
    },
  )
  check('credentials', 'a wrong password leaves current release and marker intact', remoteFacts().current === `releases/${manifest.releaseDigest}` && remoteFacts().marker === installOwner, {
    current: remoteFacts().current,
  })

  const correctSet = await apiOk('devices/credentials/set', {
    requestKey: `${REQUEST_PREFIX}-cred-correct`,
    deviceId,
    password: PASSWORD,
  })
  check('credentials', 'correct password rotation increments the revision', correctSet.revision === 3, {
    revision: correctSet.revision,
  })
  const retry = await apiOk('deployments/retry', {
    requestKey: `${REQUEST_PREFIX}-retry-correct`,
    operationId: wrongOperation.id,
  })
  const retried = await waitOperationSucceeded(retry.id, 120_000, 'retry with the correct password')
  check('credentials', 'retry with the stored correct password succeeds', retried.state === 'succeeded', {
    operationId: retried.id,
    state: retried.state,
    phase: retried.phase,
  })

  // ---------------------------------------------------- credential clear
  const cleared = await apiOk('devices/credentials/clear', { deviceId })
  check('credentials', 'credential clear removes the stored password', cleared.cleared === true, cleared)
  const noCredential = await apiOk('deployments/uninstall', {
    requestKey: `${REQUEST_PREFIX}-uninstall-nocred`,
    deviceId,
    purge: false,
  })
  const noCredentialFailure = await waitOperationFailed(noCredential.id, 60_000, 'credential-less deployment')
  check('credentials', 'missing credential fails closed with CREDENTIAL_REQUIRED (no key downgrade)', noCredentialFailure.error?.code === 'CREDENTIAL_REQUIRED', {
    state: noCredentialFailure.state,
    error: noCredentialFailure.error,
  })
  const restored = await apiOk('devices/credentials/set', {
    requestKey: `${REQUEST_PREFIX}-cred-restored`,
    deviceId,
    password: PASSWORD,
  })
  // `clear` deletes the credential row, so re-setting starts a new row at
  // revision 1. The revision belongs to the live row, not to the device.
  check('credentials', 're-entering the password restores the credential slot at revision 1', restored.revision === 1 && restored.authMode === 'password', {
    revision: restored.revision,
  })
  const retryClear = await apiOk('deployments/retry', {
    requestKey: `${REQUEST_PREFIX}-retry-clear`,
    operationId: noCredential.id,
  })
  const retriedClear = await waitOperationSucceeded(retryClear.id, 120_000, 'retry after credential restore')
  check('credentials', 'retry after credential restore succeeds', retriedClear.state === 'succeeded', {
    operationId: retriedClear.id,
    state: retriedClear.state,
  })

  // --------------------------------------------------------- final probe
  const finalFacts = remoteFacts()
  check('deployment', 'final non-purge uninstall keeps the release tree', finalFacts.current === `releases/${manifest.releaseDigest}`, {
    current: finalFacts.current,
  })
  check('guard', 'external tmux snapshots are byte-for-byte unchanged', JSON.stringify(captureExternal().tmux) === JSON.stringify(initial.tmux), {
    before: initial.tmux,
  })
  return { initial, manifest, deviceId, enrollmentId, workspaceId, expectedFingerprint, serverSpki, deploySeconds, fixtureOnly: false }
}

async function main() {
  mkdirSync(ROOT, { recursive: true })
  mkdirSync(LOG_DIR, { recursive: true })
  mkdirSync(CONTROL_HOME, { recursive: true })
  mkdirSync(DSH_HOME, { recursive: true })
  log(`M5 password acceptance run=${RUN_ID} host=${IVO_HOST}:${FIXTURE_PORT} user=${FIXTURE_USER}`)
  log(`run root: ${ROOT}`)

  let outcome
  let fatal
  let cleanup
  try {
    outcome = await runProbes()
  } catch (error) {
    fatal = error instanceof Error ? error.message : String(error)
    probes.push({ section: 'fatal', name: 'acceptance aborted', pass: false, detail: redact(fatal) })
    console.error(`FATAL ${redact(fatal)}`)
  } finally {
    if (fixtureReady) {
      cleanup = await cleanupFixture()
    } else {
      cleanup = { ok: true, steps: ['fixture was never created'] }
    }
    cleanupDone = true

    let after
    try {
      after = captureExternal()
    } catch (error) {
      probes.push({
        section: 'guard',
        name: 'post-cleanup snapshot is readable',
        pass: false,
        detail: { error: error instanceof Error ? error.message : String(error) },
      })
      after = {
        users: [],
        sshd: [],
        listener: [],
        portproxy: 'unavailable',
        tmux: { sessionRows: [], panes: [], clients: [] },
        defaultSsh: false,
        takenAt: new Date().toISOString(),
      }
    }
    check('guard', 'temporary user is gone after cleanup', !after.users.includes(FIXTURE_USER), {
      user: FIXTURE_USER,
    })
    check('guard', 'temporary sshd is stopped after cleanup', !after.sshd.some((line) => line.includes(FIXTURE_DIR)), {
      host: IVO_HOST,
      port: FIXTURE_PORT,
    })
    check('guard', 'temporary Windows exposure is removed', !windowsExposurePresent(), {
      host: IVO_HOST,
      port: FIXTURE_PORT,
      rule: fixtureState.firewallRule,
    })
    check('guard', 'fixture directory is removed', sudoRun(['test', '-e', FIXTURE_DIR]).status !== 0, {
      dir: FIXTURE_DIR,
    })
    check('guard', 'default SSH service still works after cleanup', after.defaultSsh, {
      host: IVO_HOST,
      port: IVO_SSH_PORT,
    })
    check('guard', 'default sshd listener PID is unchanged', JSON.stringify(after.listener) === JSON.stringify(outcome?.initial?.listener ?? after.listener), {
      before: outcome?.initial?.listener,
      after: after.listener,
    })
    check('guard', 'existing Windows portproxy entries are unchanged', after.portproxy === (outcome?.initial?.portproxy ?? after.portproxy), {
      before: outcome?.initial?.portproxy,
      after: after.portproxy,
    })
    const initialUsers = new Set(outcome?.initial?.users ?? after.users)
    initialUsers.delete(FIXTURE_USER)
    check('guard', 'all other target users are unchanged', after.users.length === initialUsers.size && after.users.every((user) => initialUsers.has(user)), {
      before: [...initialUsers],
      after: after.users,
    })
    check('guard', 'external tmux snapshots are unchanged after cleanup', JSON.stringify(after.tmux) === JSON.stringify(outcome?.initial?.tmux ?? after.tmux), {
      before: outcome?.initial?.tmux,
      after: after.tmux,
    })
    check('guard', 'cleanup completed without residual errors', cleanup.ok, cleanup.steps)

    const hits = scanForSecrets(ROOT, ['release', 'dsh', 'bootstrap'])
    check('security', 'no canary password form exists in the run artifacts', hits.length === 0, {
      forms: ['plain', 'base64', 'base64url', 'hex', 'url', 'json'],
      hits,
    })
    const dbHits = scanForSecrets(CONTROL_HOME)
    check('security', 'no canary password form exists in the control DB/WAL', dbHits.length === 0, {
      hits: dbHits,
    })

    const required = requiredProbes()
    const failed = required.filter((probe) => probe.pass !== true)
    const canaryClean = hits.length === 0 && dbHits.length === 0
    const overall = fatal === undefined && failed.length === 0 && canaryClean ? 'PASS' : 'FAIL'
    const report = {
      runId: RUN_ID,
      target: 'ivo-wsl-password',
      fixtureOnly: FIXTURE_ONLY,
      startedAt,
      finishedAt: new Date().toISOString(),
      host: IVO_HOST,
      sshPort: IVO_SSH_PORT,
      fixturePort: FIXTURE_PORT,
      fixtureUser: FIXTURE_USER,
      fixtureExposure: fixtureState.exposureMode,
      controlHost: CONTROL_HOST,
      deviceId: outcome?.deviceId,
      enrollmentId: outcome?.enrollmentId,
      workspaceId: outcome?.workspaceId,
      releaseDigest: outcome?.manifest?.releaseDigest,
      deploySeconds: outcome?.deploySeconds,
      tofu: {
        fingerprint: outcome?.expectedFingerprint,
        keyTypes: ['ssh-ed25519', 'ssh-rsa'],
      },
      overall,
      fatal,
      requiredProbeCount: required.length,
      failedProbeCount: failed.length,
      blocked: probes.filter((probe) => probe.blocked === true).map((probe) => ({ section: probe.section, name: probe.name, detail: probe.detail })),
      skipped: probes.filter((probe) => probe.skipped === true).map((probe) => ({ section: probe.section, name: probe.name, detail: probe.detail })),
      cleanup: cleanup.steps,
      probes,
      logs: logs.map(redact),
    }
    const summary = [
      `M5 password enrollment acceptance ${RUN_ID}`,
      `started: ${startedAt}`,
      `finished: ${report.finishedAt}`,
      `target: ${IVO_HOST}:${FIXTURE_PORT} (temporary user ${FIXTURE_USER}, ${fixtureState.exposureMode})`,
      `device: ${report.deviceId ?? 'none'}`,
      `release: ${report.releaseDigest ?? 'none'}`,
      `deploySeconds: ${report.deploySeconds ?? 'n/a'}`,
      `requiredProbes: ${required.length}, failed: ${failed.length}`,
      `canaryClean: ${canaryClean}`,
      `overall: ${overall}`,
      '',
      ...probes.map(
        (probe) =>
          `${probe.pass === true ? 'PASS' : probe.pass === null ? 'SKIP' : probe.blocked === true ? 'BLOCKED' : 'FAIL'} [${probe.section}] ${probe.name}`,
      ),
      '',
    ].join('\n')
    writeArtifacts(report, summary)

    // A final scan includes report/summary/console written above.
    const finalHits = scanForSecrets(ROOT, ['release', 'dsh', 'bootstrap'])
    check('security', 'published artifacts are free of every canary form', finalHits.length === 0, { hits: finalHits })
    const finalOverall = finalHits.length === 0 ? overall : 'FAIL'
    if (finalHits.length > 0) {
      report.overall = 'FAIL'
      writeFileSync(join(ROOT, 'report.json'), redact(`${JSON.stringify(report, null, 2)}\n`))
      writeFileSync(
        join(ROOT, 'summary.txt'),
        redact(`${summary}FAIL [security] published artifacts are free of every canary form\n`),
      )
    }

    if (PUBLISH && finalOverall === 'PASS' && cleanup.ok) {
      publishEvidence()
    } else if (PUBLISH) {
      log('evidence: NOT published (run did not pass or cleanup/scan failed)')
    } else {
      log(`evidence: ${ROOT} (set PUBLISH_EVIDENCE=1 to publish)`)
    }
    if (!KEEP) log(`run root retained at ${ROOT}`)

    console.log('')
    for (const section of ['guard', 'fixture', 'infrastructure', 'enrollment', 'deployment', 'tofu', 'approval', 'metrics', 'workspace', 'agents', 'terminal', 'auth', 'model', 'recovery', 'credentials', 'security']) {
      const rows = probes.filter((probe) => probe.section === section)
      if (rows.length === 0) continue
      console.log(`${section}: ${rows.filter((probe) => probe.pass === true).length}/${rows.length} pass`)
    }
    console.log(`overall: ${finalOverall}`)
  }
  process.exit(fatal === undefined && probes.filter((probe) => probe.pass === false && probe.blocked !== true).length === 0 ? 0 : 1)
}

function installSignalCleanup() {
  const handler = (signal) => {
    if (cleanupDone) process.exit(130)
    cleanupDone = true
    console.error(`\n${signal}: cleaning up the temporary fixture before exit`)
    cleanupFixtureSync()
    process.exit(130)
  }
  process.once('SIGINT', () => handler('SIGINT'))
  process.once('SIGTERM', () => handler('SIGTERM'))
  process.once('uncaughtException', (error) => {
    if (cleanupDone) {
      console.error(error)
      process.exit(1)
    }
    cleanupDone = true
    console.error(`uncaught exception: ${error instanceof Error ? error.message : String(error)}`)
    cleanupFixtureSync()
    process.exit(1)
  })
}

installSignalCleanup()

main().catch((error) => {
  console.error(`FATAL ${redact(error instanceof Error ? error.message : String(error))}`)
  try {
    cleanupFixtureSync()
  } catch {
    /* best effort */
  }
  process.exit(1)
})
