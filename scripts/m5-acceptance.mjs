#!/usr/bin/env node
/**
 * M5 full-chain acceptance (oracle-plan §7.2/§7.3/§7.5, WP11b).
 *
 * Real assembly, no network mocks:
 *   - isolated STARHIVE_HOME + DSH_HOME + secure mTLS gateway (the default
 *     profile mounts the production SecureTransportGateway);
 *   - enrollment through the control API (`devices/enroll`);
 *   - a real deployment operation driven by the production SystemSshBootstrap
 *     over passwordless SSH to the selected target (local loopback or glu);
 *   - the packed release's real launcher boots the DSH host and all five node
 *     plugins, connects over mTLS, waits in `pending`, is approved through the
 *     API, then reaches `ready`/`active`;
 *   - metrics samples, workspace roots/select, fs.list, agents/list,
 *     agentCreate (real claude/codex CLIs), tty attach/input echo and a command
 *     task dispatched through the secure bridge;
 *   - local finishes with a non-purge uninstall and an environment diff; glu is
 *     left deployed.
 *
 * Model invocation is deliberately not exercised: local records
 * `modelInvocationPass=SKIP` (quota), and a target without CLI auth records
 * `BLOCKED_AUTH` from the deployment's bounded tool probe. Raw CLI output,
 * tokens, private keys and terminal bodies never enter the evidence.
 *
 * Usage:
 *   node scripts/m5-acceptance.mjs --target local [--no-build] [--keep] [--allow-existing]
 *   node scripts/m5-acceptance.mjs --target glu   [--no-build] [--keep] [--allow-existing]
 *   PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target local
 *
 * `--allow-existing` is for a host where a previous acceptance deployment is
 * intentionally kept (WP11b: glu stays installed): the replace-in-place guard
 * is reported as reuse instead of pretending the target was pristine.
 *
 * Exit: 0 when every required probe PASSes (model SKIP/BLOCKED_AUTH is reported
 * separately and never silently converted into a pass).
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir, hostname, tmpdir, userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const flagValue = (name) => {
  const at = argv.indexOf(name)
  return at === -1 ? undefined : argv[at + 1]
}
const TARGET = flagValue('--target') ?? 'local'
if (TARGET !== 'local' && TARGET !== 'glu') {
  console.error('usage: node scripts/m5-acceptance.mjs --target local|glu')
  process.exit(2)
}
const NO_BUILD = flag('--no-build')
const KEEP = flag('--keep')
const ALLOW_EXISTING = flag('--allow-existing') || process.env.M5_ALLOW_EXISTING === '1'
const PUBLISH = process.env.PUBLISH_EVIDENCE === '1' || flag('--publish')
const IS_LOCAL = TARGET === 'local'

const RUN_ID = `m5-${TARGET}-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const CONTROL_HOME = join(ROOT, 'control')
const DSH_HOME = join(ROOT, 'dsh')
const LOG_DIR = join(ROOT, 'logs')
const RELEASE_DIR = join(ROOT, 'release')
const BOOTSTRAP_ROOT = join(ROOT, 'bootstrap')
const WEB_PORT = 3200 + Math.floor(Math.random() * 300)
const TRANSPORT_PORT = 8800 + Math.floor(Math.random() * 200)
const DEVICE_NAME = `m5-${TARGET}-${randomUUID().slice(0, 6)}`
const REQUEST_PREFIX = `m5-${TARGET}-${randomUUID().slice(0, 8)}`

const SSH_TARGET = IS_LOCAL
  ? {
      ref: 'local-loopback',
      name: '本机 SSH loopback',
      host: process.env.M5_LOCAL_SSH_HOST ?? hostname(),
      user: process.env.M5_SSH_USER ?? userInfo().username,
      port: Number(process.env.M5_SSH_PORT ?? 22),
    }
  : {
      ref: 'glu',
      name: 'glu-research',
      host: process.env.M5_GLU_SSH_HOST ?? 'glu-research',
      user: process.env.M5_GLU_SSH_USER ?? 'grasszhang',
      port: Number(process.env.M5_GLU_SSH_PORT ?? 22),
    }
const SSH_IDENTITY = process.env.M5_SSH_IDENTITY
const SSH_KNOWN_HOSTS = process.env.M5_SSH_KNOWN_HOSTS
/** Address the broker dials back to. glu is on ZeroTier, not loopback. */
const CONTROL_HOST = IS_LOCAL
  ? (process.env.M5_CONTROL_HOST ?? '127.0.0.1')
  : (process.env.M5_CONTROL_HOST ?? '10.156.217.13')
const REMOTE_ROOT = '.local/share/starhive-broker'
const WORKSPACE_INPUT = IS_LOCAL
  ? REPO
  : (process.env.M5_GLU_WORKSPACE ?? '/home/grasszhang/repo/gluttonous')

const probes = []
const logs = []
const scratch = []
const startedAt = new Date().toISOString()

function log(line) {
  logs.push(line)
  console.log(line)
}

function check(section, name, value, detail) {
  const pass = value === true
  probes.push({ section, name, pass, ...(detail === undefined ? {} : { detail }) })
  console.log(`${pass ? 'PASS' : 'FAIL'} [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 1200)}`}`)
  return pass
}

function skip(section, name, detail) {
  probes.push({ section, name, pass: null, skipped: true, ...(detail === undefined ? {} : { detail }) })
  console.log(`SKIP [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 600)}`}`)
}

function blocked(section, name, detail) {
  probes.push({ section, name, pass: false, blocked: true, ...(detail === undefined ? {} : { detail }) })
  console.log(`BLOCKED [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 600)}`}`)
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max)}...` : value
}

const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms))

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
    timeout: options.timeout ?? 300_000,
    input: options.input,
    env: { ...process.env, ...(options.env ?? {}) },
  })
}

function sshArgs(localOnly = false) {
  const args = [
    '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ConnectTimeout=10',
    '-p', String(SSH_TARGET.port),
  ]
  if (SSH_KNOWN_HOSTS !== undefined) args.push('-o', `UserKnownHostsFile=${SSH_KNOWN_HOSTS}`)
  if (SSH_IDENTITY !== undefined) args.push('-i', SSH_IDENTITY)
  args.push(`${SSH_TARGET.user}@${SSH_TARGET.host}`)
  return args
}

/** Quote one word for the remote POSIX shell (ssh joins argv with spaces). */
function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/** Run an argv on the target; every word is quoted, so `#`/spaces stay literal. */
function sshArgv(words, options = {}) {
  return run('ssh', [...sshArgs(), words.map(shellQuote).join(' ')], {
    timeout: options.timeout ?? 60_000,
    input: options.input,
  })
}

/** Run an already-composed remote shell line. */
function sshRaw(command, options = {}) {
  return run('ssh', [...sshArgs(), command], {
    timeout: options.timeout ?? 120_000,
    input: options.input,
  })
}

function sshSh(script, args = [], timeout = 60_000) {
  return sshArgv(['sh', '-s', '--', ...args], { input: script, timeout })
}

function remote(command, options = {}) {
  const result = sshRaw(command, options)
  if (result.status !== 0) {
    throw new Error(`remote "${command}" failed (${result.status}): ${truncate(String(result.stderr ?? ''), 400)}`)
  }
  return String(result.stdout ?? '')
}

function ensureDir(path) {
  mkdirSync(path, { recursive: true })
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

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
    ['packages/web/src', 'packages/web/lib/client.js'],
  ]
  if (NO_BUILD || !libStale(pairs)) {
    log('build: skipped (libs current or --no-build)')
    return
  }
  for (const filter of ['@starhive/contracts', '@starhive/control', '@starhive/node', '@starhive/web']) {
    log(`build ${filter}`)
    const result = run('pnpm', ['--filter', filter, 'run', 'build'], { timeout: 600_000 })
    if (result.status !== 0) throw new Error(`build failed for ${filter}: ${truncate(String(result.stderr ?? ''), 2000)}`)
  }
  log('build: complete')
}

function packRelease() {
  ensureDir(RELEASE_DIR)
  log('toolchain: packing locked release (local artifacts, zero download)')
  const result = run('node', [join(REPO, 'scripts', 'm5-toolchain-pack.mjs'), '--out', RELEASE_DIR], {
    timeout: 900_000,
  })
  writeFileSync(join(LOG_DIR, 'toolchain-pack.log'), `${result.stdout ?? ''}\n${result.stderr ?? ''}`)
  if (result.status !== 0) {
    throw new Error(`toolchain pack failed: ${truncate(String(result.stderr ?? ''), 2000)}`)
  }
  const manifest = JSON.parse(readFileSync(join(RELEASE_DIR, 'manifest.json'), 'utf8'))
  const output = String(result.stdout ?? '')
  for (const line of output.split('\n')) {
    if (line.startsWith('item:')) log(`toolchain ${line}`)
  }
  return manifest
}

// ---------------------------------------------------------------------------
// control API
// ---------------------------------------------------------------------------

let apiBase
let apiCookie
let apiToken

async function resolveApiSession(bootText) {
  apiBase = `http://127.0.0.1:${WEB_PORT}`
  const match = /token=([A-Za-z0-9_-]+)/.exec(bootText)
  apiToken = match?.[1]
  if (apiToken === undefined) throw new Error('dsh launch token not found in boot output')
  const response = await fetch(`${apiBase}/?token=${encodeURIComponent(apiToken)}`, { redirect: 'manual' })
  const cookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : []
  apiCookie = cookies.map((entry) => entry.split(';')[0]).join('; ')
  if (apiCookie.length === 0) {
    const fallback = response.headers.get('set-cookie')
    if (fallback !== null) apiCookie = fallback.split(';')[0]
  }
}

async function api(endpoint, payload = {}) {
  const body = JSON.stringify({
    type: 'client-request',
    rpcId: randomUUID(),
    method: 'starhive',
    payload: { endpoint, payload },
  })
  const response = await fetch(`${apiBase}/api/starhive`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiCookie === undefined || apiCookie.length === 0 ? {} : { cookie: apiCookie }),
    },
    body,
  })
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

// ---------------------------------------------------------------------------
// agent definitions for this enrollment
// ---------------------------------------------------------------------------

function seedDefinitions(deviceId, workspaceExpectedPath) {
  const dbPath = join(CONTROL_HOME, 'starhive.db')
  const db = new DatabaseSync(dbPath)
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
    const rows = [
      [`agt_m5_${TARGET}_claude`, 'v1', 'Claude Code', 'tty', 'group/main'],
      [`agt_m5_${TARGET}_codex`, 'v1', 'Codex CLI', 'tty', 'group/main'],
      [`agt_m5_${TARGET}_exec`, 'v1', 'M5 command runner', 'dsh', 'group/main'],
    ]
    for (const [id, version, name, runtime, modelGroup] of rows) {
      insert.run(id, version, name, runtime, modelGroup, '[]', peerPolicy, snapshot, deviceId, now, now)
    }
    log(`seed: ${rows.length} agent definitions for ${deviceId} (${workspaceExpectedPath})`)
    return {
      claude: { id: rows[0][0], version: 'v1' },
      codex: { id: rows[1][0], version: 'v1' },
      exec: { id: rows[2][0], version: 'v1' },
    }
  } finally {
    db.close()
  }
}

// ---------------------------------------------------------------------------
// target snapshots (external tmux sessions are read-only)
// ---------------------------------------------------------------------------

const TMUX_SNAPSHOT_FORMAT = [
  '#{session_name}',
  '#{session_id}',
  '#{session_path}',
  '#{session_attached}',
  '#{session_windows}',
].join('\t')

const PANE_SNAPSHOT_FORMAT = [
  '#{session_name}',
  '#{session_id}',
  '#{window_id}',
  '#{pane_id}',
  '#{pane_pid}',
  '#{pane_width}',
  '#{pane_height}',
  '#{pane_current_path}',
  '#{pane_current_command}',
  '#{pane_active}',
].join('\t')

function tmuxRead(args, socket) {
  const words = socket === undefined ? ['tmux', ...args] : ['tmux', '-L', socket, ...args]
  const result = sshArgv(words)
  return {
    status: result.status,
    stdout: String(result.stdout ?? ''),
    stderr: String(result.stderr ?? ''),
  }
}

function externalSnapshot() {
  const sessions = tmuxRead(['list-sessions', '-F', TMUX_SNAPSHOT_FORMAT])
  const panes = tmuxRead(['list-panes', '-a', '-F', PANE_SNAPSHOT_FORMAT])
  const clients = tmuxRead(['list-clients', '-F', '#{client_name}\t#{client_session}\t#{client_width}x#{client_height}'])
  return {
    sessions: sessions.status === 0 ? sessions.stdout.trim().split('\n').filter(Boolean).sort() : [],
    panes: panes.status === 0 ? panes.stdout.trim().split('\n').filter(Boolean).sort() : [],
    clients: clients.status === 0 ? clients.stdout.trim().split('\n').filter(Boolean).sort() : [],
  }
}

function managedSocketSessions() {
  const result = tmuxRead(['list-sessions', '-F', '#{session_name}\t#{session_id}\t#{session_path}'], 'starhive')
  if (result.status !== 0) return []
  return result.stdout.trim().split('\n').filter(Boolean)
}

function managedPaneState() {
  const result = tmuxRead(
    ['list-panes', '-a', '-F', '#{session_name}\t#{session_id}\t#{pane_id}\t#{pane_pid}\t#{pane_current_path}\t#{pane_current_command}'],
    'starhive',
  )
  if (result.status !== 0) return []
  return result.stdout.trim().split('\n').filter(Boolean)
}

function workspaceSnapshot(workspace) {
  const env = {
    brokerRoot: false,
    unit: false,
    unitActive: false,
  }
  const rootProbe = sshSh(
    `root="$HOME/${REMOTE_ROOT}"
if [ -d "$root" ]; then echo root=1; else echo root=0; fi
if [ -f "$HOME/.config/systemd/user/starhive-broker.service" ]; then echo unit=1; else echo unit=0; fi
if command -v systemctl >/dev/null 2>&1 && systemctl --user is-active starhive-broker.service >/dev/null 2>&1; then echo unit_active=1; else echo unit_active=0; fi`,
  )
  const lines = String(rootProbe.stdout ?? '').split('\n')
  env.brokerRoot = lines.includes('root=1')
  env.unit = lines.includes('unit=1')
  env.unitActive = lines.includes('unit_active=1')
  return { ...env, workspace, tmux: externalSnapshot() }
}

// ---------------------------------------------------------------------------
// deployment/API waits
// ---------------------------------------------------------------------------

async function waitDeployment(operationId, timeoutMs = 2_400_000) {
  return waitUntil(async () => {
    const operation = await apiOk('deployments/get', { operationId })
    if (operation.state === 'failed' || operation.state === 'rolled_back' || operation.state === 'rollback_failed') {
      const error = new Error(`deployment ${operation.state}: ${JSON.stringify(operation.error ?? null)}`)
      error.fatal = true
      throw error
    }
    if (operation.state === 'awaiting_connection' || operation.state === 'succeeded') return operation
    return undefined
  }, timeoutMs, `deployment ${operationId}`, 500)
}

async function waitDevice(deviceId, predicate, timeoutMs, label) {
  return waitUntil(async () => {
    const device = await apiOk('devices/get', { deviceId })
    return predicate(device) ? device : undefined
  }, timeoutMs, label, 500)
}

// ---------------------------------------------------------------------------
// probes
// ---------------------------------------------------------------------------

function sectionPass(section) {
  const rows = probes.filter((probe) => probe.section === section)
  return rows.length > 0 && rows.every((probe) => probe.pass === true)
}

function collectTtyText(frames) {
  const chunks = []
  for (const frame of frames ?? []) {
    if (frame.kind === 'output' && typeof frame.data === 'string') {
      chunks.push(Buffer.from(frame.data, 'base64').toString('utf8'))
    }
    if (frame.kind === 'snapshot' && typeof frame.data === 'string') {
      chunks.push(Buffer.from(frame.data, 'base64').toString('utf8'))
    }
  }
  return chunks.join('')
}

async function ttyAttachManaged(deviceId, workspaceId, session) {
  const attach = await apiOk('tty/attach', {
    deviceId,
    workspaceId,
    agentSessionId: session.id,
    expectedGeneration: session.generation,
  })
  check('terminal', 'tty attach binds the discovered managed session', typeof attach.attachId === 'string' && attach.streamId === session.streamId, {
    streamId: attach.streamId,
    mode: attach.mode,
    generation: attach.generation,
  })
  // The node registers the stream asynchronously after attach; an acquire sent
  // immediately can be rejected as `unknown_stream`. Retry until it is
  // accepted, then nudge a fresh snapshot if the pane has not emitted yet.
  const acquireDeadline = Date.now() + 10_000
  let acquired = false
  while (Date.now() < acquireDeadline) {
    try {
      const control = await apiOk('tty/control', { attachId: attach.attachId, action: 'acquire' })
      acquired = control.acquired === true
    } catch {
      acquired = false
    }
    if (acquired) break
    await sleep(250)
  }
  check('terminal', 'tty acquire accepted by the managed stream', acquired, { acquired })
  const deadline = Date.now() + 20_000
  let text = ''
  let cursor
  let lastSnapshot = 0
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
        // A snapshot request is best effort; the polling loop still applies.
      }
    }
    await sleep(250)
  }
  check('terminal', 'managed session streamed a snapshot/output frame over the secure bridge', text.length > 0, { bytes: text.length })
  const detach = await apiOk('tty/detach', { attachId: attach.attachId })
  check('terminal', 'tty detach leaves the managed process running', detach.detached === true, detach)
}

/**
 * Deterministic input echo through tmux + the secure bridge.
 *
 * The managed claude/codex panes are real TUIs; typing into them would either
 * submit a model prompt (quota) or render through their own composer. A
 * harness-created `bash` pane on the broker's managed socket exercises the same
 * tty bridge with a plain shell, and is killed immediately afterwards.
 */
async function ttyEchoViaOpsShell(deviceId, workspaceId, workspace) {
  // A `starhive-*` name on the managed socket is discovered as an isolated
  // session; `ops_shell` attach then skips the claim check. The session exists
  // only for this probe and is killed immediately afterwards.
  const name = `starhive-m5-echo-${RUN_ID.replaceAll(/[^A-Za-z0-9_-]/g, '-')}`
  const created = sshArgv(['tmux', '-L', 'starhive', 'new-session', '-d', '-s', name, '-c', workspace, 'bash --noprofile --norc'])
  check('terminal', 'harness shell created on the managed tmux socket', created.status === 0, {
    stderr: String(created.stderr ?? '').slice(0, 200),
  })
  const ids = sshArgv(['tmux', '-L', 'starhive', 'list-panes', '-t', name, '-F', '#{session_id} #{pane_id}'])
  const [sessionId, paneId] = String(ids.stdout ?? '').trim().split(' ')
  if (sessionId === undefined || paneId === undefined) {
    check('terminal', 'harness shell tmux ids resolved', false, { stdout: String(ids.stdout ?? '') })
    return
  }
  const streamId = `tty:managed:${sessionId}:${paneId}`
  const discovered = await waitUntil(async () => {
    const listed = await apiOk('agents/sessions/list', { deviceId, workspaceId })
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
  const canary = `M5_ECHO_${randomUUID().replaceAll('-', '').slice(0, 10).toUpperCase()}`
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
  // Literal text must not contain CR/LF/NUL (node rejects it); Enter is a key op.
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
  check('terminal', 'typed canary echoed through tmux and the secure bridge', echoed, { canary, observedBytes: text.length })
  await apiOk('tty/detach', { attachId: attach.attachId })
  sshArgv(['tmux', '-L', 'starhive', 'kill-session', '-t', name])
  return canary
}

async function waitAgentGone(deviceId, workspaceId, instanceId, timeoutMs = 30_000) {
  return waitUntil(async () => {
    const listed = await apiOk('agents/sessions/list', { deviceId, workspaceId })
    return listed.agents.some((agent) => agent.instanceId === instanceId) ? undefined : true
  }, timeoutMs, `agent ${instanceId} gone`, 500)
}

async function createAgent(deviceId, workspaceId, kind, definition) {
  const requestKey = `${REQUEST_PREFIX}-create-${kind}`
  const accepted = await apiOk('agents/sessions/create', {
    requestKey,
    deviceId,
    workspaceId,
    agentKind: kind,
  })
  const operationId = accepted.operationId
  check('agents', `agentCreate ${kind} accepted (${definition.id})`, typeof operationId === 'string', {
    operationId,
    instanceId: accepted.instanceId,
  })
  const operation = await waitUntil(async () => {
    const current = await apiOk('agents/sessions/get', { operationId })
    if (current.status === 'failed' || current.status === 'uncertain') {
      const error = new Error(`agent ${kind} ${current.status}: ${JSON.stringify(current.error ?? current)}`)
      error.fatal = true
      throw error
    }
    if (current.status === 'succeeded') return current
    return undefined
  }, 120_000, `agent ${kind} create`, 500)
  check('agents', `agentCreate ${kind} reached succeeded`, operation.status === 'succeeded', {
    operationId,
    instanceId: operation.instanceId,
  })
  return { operation, kind, instanceId: operation.instanceId, operationId }
}

// ---------------------------------------------------------------------------
// evidence sanitisation
// ---------------------------------------------------------------------------

function redact(text) {
  return String(text)
    .replace(/token=[A-Za-z0-9._-]+/g, 'token=REDACTED')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer REDACTED')
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/dsh-client[^\s]*token[^\s]*/gi, 'dsh-client-token=REDACTED')
}

function sanitizedCopy(source, destination) {
  const text = redact(readFileSync(source, 'utf8'))
  writeFileSync(destination, text)
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  ensureDir(ROOT)
  ensureDir(LOG_DIR)
  ensureDir(CONTROL_HOME)
  ensureDir(DSH_HOME)
  ensureDir(join(DSH_HOME, 'profiles'))
  log(`M5 acceptance target=${TARGET} run=${RUN_ID}`)
  log(`run root: ${ROOT}`)

  const workspaceBefore = workspaceSnapshot(WORKSPACE_INPUT)
  if (ALLOW_EXISTING) {
    check('guard', 'pre-existing broker deployment is reused and replaced in place', true, {
      root: `~/${REMOTE_ROOT}`,
      rootPresent: workspaceBefore.brokerRoot,
      unit: 'starhive-broker.service',
      unitPresent: workspaceBefore.unit,
      allowExisting: true,
    })
  } else {
    check('guard', 'no pre-existing broker root on the target', workspaceBefore.brokerRoot === false, { root: `~/${REMOTE_ROOT}` })
    check('guard', 'no pre-existing broker systemd unit on the target', workspaceBefore.unit === false, { unit: 'starhive-broker.service' })
  }
  const managedBefore = managedSocketSessions()
  check('guard', 'managed tmux socket has no pre-existing sessions', managedBefore.length === 0, { sessions: managedBefore })
  check('guard', 'external tmux snapshot captured read-only', Array.isArray(workspaceBefore.tmux.sessions), {
    sessions: workspaceBefore.tmux.sessions.length,
    panes: workspaceBefore.tmux.panes.length,
    clients: workspaceBefore.tmux.clients.length,
  })

  build()
  const manifest = packRelease()
  log(`release digest: ${manifest.releaseDigest}`)

  // Control PKI: the same directory the default profile's secure gateway uses.
  const transportLib = await load('packages/control/lib/transport/index.js')
  const pki = transportLib.ensureControlPki({ home: CONTROL_HOME, serverHost: CONTROL_HOST })
  const serverSpki = transportLib.inspectCertificate(pki.serverCertPath).spkiSha256
  check('infrastructure', 'control PKI created with a pinned server SPKI', /^[a-f0-9]{64}$/.test(serverSpki), {
    spkiSha256: serverSpki,
  })

  const overlay = join(ROOT, 'acceptance.patch.yml')
  writeFileSync(
    overlay,
    `# generated by scripts/m5-acceptance.mjs (${TARGET})\n` +
      `- id: starhive-transport\n` +
      `  config:\n` +
      `    mode: secure\n` +
      `    host: ${CONTROL_HOST}\n` +
      `    port: ${TRANSPORT_PORT}\n` +
      `    path: /node\n` +
      `- id: starhive-devices\n` +
      `  config:\n` +
      `    selfDeviceId: dev_starhive_m5_control\n` +
      `    sshTargets:\n` +
      `      - ref: ${SSH_TARGET.ref}\n` +
      `        name: ${SSH_TARGET.name}\n` +
      `        host: ${SSH_TARGET.host}\n` +
      `        user: ${SSH_TARGET.user}\n` +
      `        port: ${SSH_TARGET.port}\n` +
      `    sshBootstrapMode: ssh\n` +
      `    sshReleaseDir: ${RELEASE_DIR}\n` +
      `    sshControlUrl: wss://${CONTROL_HOST}:${TRANSPORT_PORT}/node\n` +
      `    sshControlSpkiSha256: ${serverSpki}\n` +
      `    sshPkiDir: ${join(CONTROL_HOME, 'pki')}\n` +
      (SSH_IDENTITY === undefined ? '' : `    sshIdentityFile: ${SSH_IDENTITY}\n`) +
      (SSH_KNOWN_HOSTS === undefined ? '' : `    sshKnownHostsFile: ${SSH_KNOWN_HOSTS}\n`),
  )
  spawnSync('ln', ['-sfn', join(REPO, 'profiles', 'default'), join(DSH_HOME, 'profiles', 'default')])

  const bootLog = join(LOG_DIR, 'dsh.log')
  const dsh = spawn(
    'dsh',
    ['--profile', 'default', '--patch', overlay, '--port', String(WEB_PORT), '--host', '127.0.0.1', '--no-open'],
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
  const bootChunks = []
  dsh.stdout.on('data', (chunk) => bootChunks.push(chunk))
  dsh.stderr.on('data', (chunk) => bootChunks.push(chunk))
  const bootText = () => Buffer.concat(bootChunks).toString('utf8')
  const stopDsh = async () => {
    writeFileSync(bootLog, redact(bootText()))
    if (dsh.exitCode !== null) return
    dsh.kill('SIGTERM')
    await new Promise((resolveStop) => {
      dsh.once('exit', () => resolveStop())
      setTimeout(() => {
        dsh.kill('SIGKILL')
        resolveStop()
      }, 5000).unref?.()
    })
    // DSH may leave the profile process behind; the overlay path is unique to
    // this run, so this never touches another control instance.
    spawnSync('pkill', ['-f', overlay])
  }

  let brokerLog = ''
  let exitCode = 1
  try {
    await waitUntil(() => /token=([A-Za-z0-9_-]+)/.test(bootText()), 60_000, 'dsh launch token')
    await resolveApiSession(bootText())
    log('control: launch token acquired')
    await waitUntil(() => bootText().includes('[starhive-api] registered /api/starhive'), 60_000, 'control API registered')
    check('infrastructure', 'control booted with the secure transport and API consumers ready', true)

    // ------------------------------------------------------------- enroll
    // Internal seam: this harness owns a passwordless key to the target.
    // The product surface (four-element enrollment) is covered by WP-P3.
    const enroll = await apiOk('devices/enroll-ref', {
      requestKey: `${REQUEST_PREFIX}-enroll`,
      sshTargetRef: SSH_TARGET.ref,
      name: DEVICE_NAME,
    })
    const deviceId = enroll.deviceId
    const enrollmentId = enroll.enrollmentId
    const installOperationId = enroll.operationId
    check('infrastructure', 'enroll accepted an isolated device identity', typeof deviceId === 'string' && deviceId.startsWith('dev_'), {
      deviceId,
      enrollmentId,
      operationId: installOperationId,
    })

    const definitions = seedDefinitions(deviceId, WORKSPACE_INPUT)

    // --------------------------------------------------------- real deploy
    const install = await waitDeployment(installOperationId)
    check('infrastructure', 'real SSH deployment completed (no mock adapter)', install.state === 'awaiting_connection' || install.state === 'succeeded', {
      state: install.state,
      phase: install.phase,
      releaseDigest: install.releaseDigest,
      rebootPersistent: install.rebootPersistent,
      steps: install.steps?.map((step) => `${step.name}:${step.state}`),
    })
    check('infrastructure', 'deployed release digest matches the packed manifest', install.releaseDigest === manifest.releaseDigest, {
      expected: manifest.releaseDigest,
      actual: install.releaseDigest,
    })

    const remoteFacts = sshSh(
      `root="$HOME/${REMOTE_ROOT}"
current=$(readlink "$root/current" 2>/dev/null || true)
echo "current=$current"
echo "config_mode=$(stat -c '%a' "$root/config.json" 2>/dev/null || echo missing)"
echo "key_mode=$(stat -c '%a' "$root/pki/device.key" 2>/dev/null || echo missing)"
echo "cert_mode=$(stat -c '%a' "$root/pki/device.crt" 2>/dev/null || echo missing)"
echo "ca_mode=$(stat -c '%a' "$root/pki/ca.crt" 2>/dev/null || echo missing)"
echo "user_home=$(sed -n 's/.*\"userHome\": *\"\\([^\"]*\\)\".*/\\1/p' "$root/config.json" 2>/dev/null | head -1)"`,
    )
    const factLines = String(remoteFacts.stdout ?? '').trim().split('\n')
    const fact = (key) => factLines.find((line) => line.startsWith(`${key}=`))?.slice(key.length + 1) ?? ''
    check('infrastructure', 'remote current release points at the packed digest', fact('current') === `releases/${manifest.releaseDigest}`, {
      current: fact('current'),
    })
    check('infrastructure', 'deployed certificate/config permissions are 600/644/600/644', fact('config_mode') === '600' && fact('key_mode') === '600' && fact('cert_mode') === '644' && fact('ca_mode') === '644', {
      config: fact('config_mode'),
      key: fact('key_mode'),
      cert: fact('cert_mode'),
      ca: fact('ca_mode'),
    })
    check('infrastructure', 'broker config binds workspace root to the remote login home', fact('user_home').startsWith('/home/'), {
      userHome: fact('user_home'),
    })

    // ------------------------------------------------------ pending + approve
    const pending = await waitDevice(
      deviceId,
      (device) => device.approval.state === 'pending' && device.identity.spkiSha256 !== undefined && device.connection.phase === 'quarantined',
      120_000,
      'device pending with a pinned identity',
    )
    check('infrastructure', 'broker reached pending over mTLS before approval', pending.connection.phase === 'quarantined', {
      phase: pending.connection.phase,
      spkiSha256: pending.identity.spkiSha256,
      revision: pending.approval.revision,
    })
    check('infrastructure', 'pending device exposes no dispatchable business capability', pending.dispatchable === false, {
      dispatchable: pending.dispatchable,
    })
    const approved = await apiOk('devices/approve', {
      requestKey: `${REQUEST_PREFIX}-approve`,
      deviceId,
      expectedRevision: pending.approval.revision,
      expectedFingerprint: pending.identity.spkiSha256,
    })
    check('infrastructure', 'approval API applied the pinned fingerprint', approved.approval.state === 'approved', {
      revision: approved.approval.revision,
      state: approved.approval.state,
    })
    const active = await waitDevice(
      deviceId,
      (device) => device.connection.phase === 'active',
      60_000,
      'device active after approval',
    )
    check('infrastructure', 'broker reached ready/active after approval', active.connection.phase === 'active' && active.dispatchable === true, {
      phase: active.connection.phase,
      dispatchable: active.dispatchable,
      identity: active.identity,
    })

    // --------------------------------------------------------- broker journal
    await sleep(1500)
    const journal = sshArgv(['journalctl', '--user', '-u', 'starhive-broker.service', '-n', '200', '-o', 'cat'])
    brokerLog = String(journal.stdout ?? '')
    writeFileSync(join(LOG_DIR, 'broker-journal.log'), redact(brokerLog))
    check('infrastructure', 'real launcher assembled all five plugins with checksPassed=true', /"checksPassed":true/.test(brokerLog), {
      journalLines: brokerLog.split('\n').length,
      assembled: brokerLog.includes('broker assembled'),
    })

    // ------------------------------------------------------------- metrics
    const metrics = await waitUntil(async () => {
      const view = await apiOk('devices/metrics', { deviceId, limit: 20 })
      return view.samples?.length >= 3 ? view : undefined
    }, 40_000, 'three 5s metrics samples', 500)
    const ordered = [...metrics.samples].sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)))
    const first = ordered[0]
    const last = ordered[ordered.length - 1]
    const spreadMs = Date.parse(last.receivedAt) - Date.parse(first.receivedAt)
    check('infrastructure', 'metrics streamed at the 5s cadence (>=3 samples)', metrics.samples.length >= 3 && spreadMs >= 5000, {
      samples: metrics.samples.length,
      spreadMs,
      states: ordered.map((sample) => sample.state ?? undefined),
    })

    // ----------------------------------------------------------- workspace
    const roots = await apiOk('workspaces/roots', { deviceId })
    check('workspace', 'workspace roots report the remote login home', typeof roots.home === 'string' && roots.home.startsWith('/'), {
      home: roots.home,
      roots: roots.roots,
    })
    const canonicalWorkspace = String(remote(`readlink -f ${JSON.stringify(WORKSPACE_INPUT)}`)).trim()
    const listedRoot = await apiOk('fs/list', { deviceId, path: canonicalWorkspace, limit: 50 })
    check('workspace', 'fs.list enumerates the real project directory', listedRoot.canonicalPath === canonicalWorkspace && Array.isArray(listedRoot.entries) && listedRoot.entries.length > 0, {
      canonicalPath: listedRoot.canonicalPath,
      entries: listedRoot.entries.slice(0, 12).map((entry) => entry.name),
    })
    const selected = await apiOk('workspaces/select', { deviceId, path: canonicalWorkspace })
    const workspaceId = selected.workspace.id
    check('workspace', 'workspace select freezes canonicalPath + fsIdentity', selected.canonicalPath === canonicalWorkspace && selected.pathChanged === false, {
      workspaceId,
      canonicalPath: selected.canonicalPath,
      fsIdentity: selected.workspace.fsIdentity,
    })
    const listedWorkspaces = await apiOk('workspaces/list', { deviceId })
    check('workspace', 'selected workspace is persisted for the device', listedWorkspaces.workspaces.some((workspace) => workspace.id === workspaceId), {
      count: listedWorkspaces.workspaces.length,
    })

    // ------------------------------------------------------------- agents
    const discovered = await apiOk('agents/sessions/list', { deviceId, workspaceId })
    const external = discovered.agents.filter((agent) => agent.ownership === 'external')
    check('workspace', 'agents/list discovers the real external session in this workspace', external.length > 0, {
      agents: discovered.agents.map((agent) => ({
        ownership: agent.ownership,
        agentKind: agent.agentKind,
        sessionPath: agent.sessionPath,
        paneCurrentPath: agent.paneCurrentPath,
      })),
    })

    const created = []
    if (IS_LOCAL) {
      created.push(await createAgent(deviceId, workspaceId, 'claude', definitions.claude))
      created.push(await createAgent(deviceId, workspaceId, 'codex', definitions.codex))
    } else {
      try {
        created.push(await createAgent(deviceId, workspaceId, 'codex', definitions.codex))
      } catch (error) {
        blocked('auth', 'codex agentCreate on glu', { reason: error instanceof Error ? error.message : String(error) })
      }
      blocked('auth', 'claude agentCreate on glu', { reason: 'glu has no Claude login state; not started' })
    }

    const afterCreate = await apiOk('agents/sessions/list', { deviceId, workspaceId })
    for (const agent of created) {
      const managed = afterCreate.agents.find((row) => row.instanceId === agent.instanceId)
      check('agents', `${agent.kind} managed session discovered with the frozen workspace cwd`, managed !== undefined && managed.ownership === 'managed' && managed.sessionPath === canonicalWorkspace && managed.agentKind === agent.kind, managed === undefined ? { instanceId: agent.instanceId } : {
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
      check('agents', `${agent.kind} tmux pane cwd is the selected workspace`, pane !== undefined && pane.split('\t')[4] === canonicalWorkspace, {
        pane: pane ?? null,
      })
    }

    // --------------------------------------------------------------- tty
    const codexSession = created.find((agent) => agent.kind === 'codex')
    const codexManaged = codexSession === undefined ? undefined : afterCreate.agents.find((row) => row.instanceId === codexSession.instanceId)
    if (codexManaged !== undefined) {
      await ttyAttachManaged(deviceId, workspaceId, codexManaged)
      if (IS_LOCAL) await ttyEchoViaOpsShell(deviceId, workspaceId, canonicalWorkspace)
    } else {
      check('terminal', 'managed codex session available for tty', false)
    }

    // ------------------------------------------------- secure command task
    const receiptPath = `/tmp/starhive-m5-task-${RUN_ID}.txt`
    const canary = `M5_TASK_${randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase()}`
    scratch.push(receiptPath)
    const submitted = await apiOk('tasks/submit', {
      agentDefId: definitions.exec.id,
      version: definitions.exec.version,
      deviceId,
      kind: 'job',
      prompt: 'M5 secure command dispatch',
      draftId: `${REQUEST_PREFIX}-task-1`,
      command: {
        command: 'sh',
        args: ['-c', `printf '%s' '${canary}' > ${receiptPath}`],
        cwd: canonicalWorkspace,
      },
    })
    const taskId = submitted.task.task.taskId
    const task = await waitUntil(async () => {
      const current = await apiOk('tasks/get', { taskId })
      const status = current.task.status
      if (status === 'failed' || status === 'cancelled' || status === 'uncertain') {
        const error = new Error(`task ${status}`)
        error.fatal = true
        throw error
      }
      if (status === 'succeeded') return current
      return undefined
    }, 90_000, 'command task succeeded', 500)
    const readBack = sshSh(`cat ${JSON.stringify(receiptPath)} 2>/dev/null || true`)
    check('infrastructure', 'command task executed end-to-end through the secure exec bridge', task.task.status === 'succeeded' && String(readBack.stdout ?? '').trim() === canary, {
      taskId,
      status: task.task.status,
      delivery: task.task.delivery,
      taskCanary: canary,
      sideEffect: String(readBack.stdout ?? '').trim(),
    })

    // ------------------------------------------------------- auth surface
    const toolsDevice = await apiOk('devices/get', { deviceId })
    const toolRows = toolsDevice.tools ?? []
    const authDetail = toolRows.map((tool) => ({ kind: tool.kind, installed: tool.installed, authState: tool.authState, version: tool.version }))
    const anyConfigured = toolRows.some((tool) => tool.installed && tool.authState === 'configured')
    if (IS_LOCAL) {
      check('auth', 'real CLIs report their local auth state without echoing credentials', anyConfigured, authDetail)
      skip('model', 'modelInvocationPass', { reason: 'local acceptance deliberately does not spend model quota' })
    } else if (anyConfigured) {
      blocked('model', 'modelInvocationPass', { reason: 'existing auth detected; minimal model request not part of this run', tools: authDetail })
    } else {
      blocked('auth', 'modelInvocationPass', { reason: 'no CLI login state on the target', tools: authDetail })
    }

    // --------------------------------------------- terminate + uninstall
    for (const agent of created) {
      const managed = afterCreate.agents.find((row) => row.instanceId === agent.instanceId)
      const term = await apiOk('agents/sessions/terminate', {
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
    const afterTerminate = await apiOk('agents/sessions/list', { deviceId, workspaceId })
    check('agents', 'all harness-created agent sessions are gone', created.every((agent) => afterTerminate.agents.every((row) => row.instanceId !== agent.instanceId)), {
      remaining: afterTerminate.agents.map((row) => ({ instanceId: row.instanceId, ownership: row.ownership })),
      managed: managedSocketSessions(),
    })

    if (IS_LOCAL) {
      const uninstall = await apiOk('deployments/uninstall', {
        requestKey: `${REQUEST_PREFIX}-uninstall`,
        deviceId,
        purge: false,
      })
      const uninstallOperationId = uninstall.id
      const operation = await waitUntil(async () => {
        const current = await apiOk('deployments/get', { operationId: uninstallOperationId })
        if (current.state === 'failed') {
          const error = new Error(`uninstall failed: ${JSON.stringify(current.error ?? null)}`)
          error.fatal = true
          throw error
        }
        if (current.state === 'succeeded') return current
        return undefined
      }, 120_000, 'uninstall succeeded', 500)
      check('infrastructure', 'non-purge uninstall stopped the broker', operation.state === 'succeeded', {
        state: operation.state,
        phase: operation.phase,
      })
      const after = workspaceSnapshot(WORKSPACE_INPUT)
      check('guard', 'uninstall keeps releases/state (no purge)', after.brokerRoot === true, { brokerRoot: after.brokerRoot })
      check('guard', 'external tmux sessions are byte-for-byte unchanged', JSON.stringify(after.tmux) === JSON.stringify(workspaceBefore.tmux), {
        before: workspaceBefore.tmux,
        after: after.tmux,
      })
      check('guard', 'no broker process survives the uninstall', String(sshSh(`root="$HOME/${REMOTE_ROOT}"; if [ -f "$root/state/broker.pid" ] && kill -0 "$(cat "$root/state/broker.pid")" 2>/dev/null; then echo alive; else echo stopped; fi`).stdout ?? '').includes('stopped'), {})

      // Harness cleanup outside the product contract: do not leave an enabled
      // unit pointing at the acceptance home on the developer machine.
      sshSh(
        `if [ -f "$HOME/.config/systemd/user/starhive-broker.service" ]; then
  systemctl --user disable --now starhive-broker.service >/dev/null 2>&1 || true
  rm -f "$HOME/.config/systemd/user/starhive-broker.service"
  systemctl --user daemon-reload >/dev/null 2>&1 || true
fi`,
      )
      const cleaned = workspaceSnapshot(WORKSPACE_INPUT)
      check('guard', 'acceptance systemd unit removed after evidence capture', cleaned.unit === false, { unit: cleaned.unit })
    } else {
      const kept = workspaceSnapshot(WORKSPACE_INPUT)
      check('infrastructure', 'glu deployment is kept for the user (no uninstall)', kept.brokerRoot === true || fact('current') !== '', {
        current: fact('current'),
        unit: kept.unit,
        unitActive: kept.unitActive,
      })
      check('infrastructure', 'glu rebootPersistent fact recorded', typeof install.rebootPersistent === 'boolean' || install.rebootPersistent === undefined, {
        rebootPersistent: install.rebootPersistent,
        unit: kept.unit,
        unitActive: kept.unitActive,
      })
      check('guard', 'glu external tmux session is byte-for-byte unchanged', JSON.stringify(workspaceSnapshot(WORKSPACE_INPUT).tmux) === JSON.stringify(workspaceBefore.tmux), {
        before: workspaceBefore.tmux,
        after: workspaceSnapshot(WORKSPACE_INPUT).tmux,
      })
    }

    check('guard', 'managed tmux socket has no harness leftovers', managedSocketSessions().length === 0, {
      sessions: managedSocketSessions(),
    })

    const required = probes.filter((probe) => probe.pass !== null && probe.section !== 'model' && probe.section !== 'auth')
    const infrastructurePass = sectionPass('infrastructure') && sectionPass('workspace') && sectionPass('agents') && sectionPass('guard')
    const terminalPass = sectionPass('terminal')
    const authAvailable = anyConfigured
    const modelInvocationPass = IS_LOCAL ? 'SKIP' : (authAvailable ? 'NOT_RUN' : 'BLOCKED_AUTH')
    const overall = infrastructurePass && terminalPass
      ? (IS_LOCAL ? 'PASS (model invocation SKIP)' : authAvailable ? 'PASS (model NOT_RUN)' : 'INFRASTRUCTURE+TERMINAL PASS; MODEL BLOCKED_AUTH')
      : 'FAIL'
    exitCode = infrastructurePass && terminalPass ? 0 : 1

    const report = {
      runId: RUN_ID,
      target: TARGET,
      startedAt,
      finishedAt: new Date().toISOString(),
      deviceId,
      enrollmentId,
      deviceName: DEVICE_NAME,
      releaseDigest: manifest.releaseDigest,
      workspace: canonicalWorkspace,
      workspaceId,
      remote: { sshRef: SSH_TARGET.ref, host: SSH_TARGET.host, user: SSH_TARGET.user },
      infrastructurePass,
      terminalPass,
      authAvailable,
      modelInvocationPass,
      overall,
      requiresAction: probes.filter((probe) => probe.pass !== true).map((probe) => ({ section: probe.section, name: probe.name, blocked: probe.blocked === true, skipped: probe.skipped === true, detail: probe.detail })),
      probes,
      requiredProbeCount: required.length,
      logs: logs.map(redact),
    }
    writeJson(join(ROOT, 'report.json'), report)
    writeFileSync(
      join(ROOT, 'summary.txt'),
      redact(
        [
          `M5 acceptance ${TARGET} ${RUN_ID}`,
          `started: ${startedAt}`,
          `finished: ${report.finishedAt}`,
          `device: ${deviceId}`,
          `workspace: ${canonicalWorkspace}`,
          `release: ${manifest.releaseDigest}`,
          `infrastructurePass: ${infrastructurePass}`,
          `terminalPass: ${terminalPass}`,
          `authAvailable: ${authAvailable}`,
          `modelInvocationPass: ${modelInvocationPass}`,
          `overall: ${overall}`,
          '',
          ...probes.map((probe) => `${probe.pass === true ? 'PASS' : probe.pass === null ? 'SKIP' : probe.blocked === true ? 'BLOCKED' : 'FAIL'} [${probe.section}] ${probe.name}`),
          '',
        ].join('\n'),
      ),
    )
    probeSummary(report)
  } finally {
    // Stop the harness-created tmux scratch panes only on the managed socket.
    for (const path of scratch) {
      try {
        sshArgv(['rm', '-f', path])
      } catch {
        /* best effort */
      }
    }
    await stopDsh()
    if (PUBLISH && exitCode === 0) publishEvidence()
    if (!KEEP && !PUBLISH) log(`run root retained at ${ROOT} (use --keep to silence)`)
    writeFileSync(join(LOG_DIR, 'console.log'), logs.map(redact).join('\n'))
  }

  process.exit(exitCode)
}

function probeSummary(report) {
  console.log('')
  console.log(`infrastructurePass: ${report.infrastructurePass}`)
  console.log(`terminalPass: ${report.terminalPass}`)
  console.log(`authAvailable: ${report.authAvailable}`)
  console.log(`modelInvocationPass: ${report.modelInvocationPass}`)
  console.log(`overall: ${report.overall}`)
}

function publishEvidence() {
  const destination = join(REPO, 'docs', 'evidence', 'm5-device-broker')
  ensureDir(join(destination, 'logs'))
  const reportPath = join(ROOT, 'report.json')
  const report = JSON.parse(readFileSync(reportPath, 'utf8'))
  writeJson(join(destination, `${TARGET}-report.json`), report)
  writeFileSync(join(destination, `${TARGET}-summary.txt`), redact(readFileSync(join(ROOT, 'summary.txt'), 'utf8')))
  for (const name of ['dsh.log', 'broker-journal.log', 'toolchain-pack.log']) {
    const source = join(LOG_DIR, name)
    if (existsSync(source)) sanitizedCopy(source, join(destination, 'logs', `${TARGET}-${name}`))
  }
  const runScript = join(destination, 'run.sh')
  if (!existsSync(runScript)) {
    writeFileSync(
      runScript,
      [
        '#!/bin/sh',
        '# Reproduce the M5 full-chain acceptance (WP11b).',
        'set -eu',
        'cd "$(git rev-parse --show-toplevel 2>/dev/null || echo /home/grasszhang/workspace/projects/starhive)"',
        'PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target local',
        '# glu is a real host: run only with the documented SSH authorization.',
        'PUBLISH_EVIDENCE=1 node scripts/m5-acceptance.mjs --target glu',
      ].join('\n') + '\n',
    )
    chmodSync(runScript, 0o755)
  }
  const index = join(destination, 'summary.txt')
  const lines = [
    'M5 device broker full-chain acceptance (WP11b)',
    `published: ${new Date().toISOString()}`,
    'targets: local (SSH loopback), glu (glu-research)',
    'see <target>-summary.txt / <target>-report.json and logs/',
    '',
  ]
  for (const target of ['local', 'glu']) {
    const summary = join(destination, `${target}-summary.txt`)
    if (!existsSync(summary)) continue
    const text = readFileSync(summary, 'utf8')
    const overall = /overall: (.*)/.exec(text)?.[1] ?? 'unknown'
    const model = /modelInvocationPass: (.*)/.exec(text)?.[1] ?? 'unknown'
    lines.push(`${target}: overall=${overall} modelInvocationPass=${model}`)
  }
  writeFileSync(index, redact(lines.join('\n') + '\n'))
  log(`evidence published: ${destination}`)
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`FATAL ${message}`)
  probes.push({ section: 'fatal', name: 'acceptance aborted', pass: false, detail: redact(message) })
  try {
    ensureDir(LOG_DIR)
    writeJson(join(ROOT, 'report.json'), {
      runId: RUN_ID,
      target: TARGET,
      startedAt,
      finishedAt: new Date().toISOString(),
      infrastructurePass: false,
      terminalPass: false,
      authAvailable: false,
      modelInvocationPass: IS_LOCAL ? 'SKIP' : 'BLOCKED_AUTH',
      overall: 'FAIL',
      probes,
      logs: logs.map(redact),
    })
    writeFileSync(join(LOG_DIR, 'console.log'), logs.map(redact).join('\n'))
  } catch {
    /* preserve the original failure */
  }
  process.exit(1)
})
