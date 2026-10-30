#!/usr/bin/env node
/**
 * WP07 workspace/agentd acceptance (oracle-plan §6, WP07 row).
 *
 * Uses a real tmux server on isolated `starhive-m5-ws-*` sockets and a real
 * filesystem fixture. It never contacts a user socket: external observation is
 * exercised with two throwaway sockets, and every server it starts is killed at
 * the end.
 *
 * Covered:
 *  - fs.list direct dirs, hidden default, credential/private exclusions,
 *    symlink escape, prefix-collision roots, spaces/unicode, 200/64KiB paging;
 *  - workspace.resolve realpath + dev/ino + rootId;
 *  - cross-socket same session name, opaque ids and generation changes after a
 *    tmux server restart;
 *  - external/isolated permissions and zero mutation of external sessions;
 *  - tools.status versions/auth without raw output;
 *  - managed creation template + cwd, requestKey idempotency, SIGKILL recovery
 *    (after intent / after create) with no duplicate session, terminate guard.
 *
 * Prerequisites: `pnpm --filter @starhive/contracts build` and
 * `pnpm --filter @starhive/node build`.
 *
 * Usage: node scripts/m5-workspace-assert.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomUUID } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)

const contracts = await load('packages/contracts/lib/index.js')
const agentdModule = await load('packages/node/lib/agentd/index.js')

const runId = randomUUID().slice(0, 8)
const SOCK_MANAGED = `starhive-m5-ws-${runId}`
const SOCK_A = `starhive-m5-ws-a-${runId}`
const SOCK_B = `starhive-m5-ws-b-${runId}`
mkdirSync(join(REPO, '.tmp'), { recursive: true })
const base = mkdtempSync(join(REPO, '.tmp', 'wp07-'))
const home = join(base, 'home')
const workspace = join(home, 'ws main')
const outside = join(base, 'outside')
const sibling = join(base, 'home-extra')
const bin = join(base, 'toolchain')
const dbPath = join(base, 'agentd.db')
const deviceId = contracts.newDeviceId()
const silent = { info: () => {}, warn: () => {}, error: () => {} }
const systemTmux = process.env.STARHIVE_TMUX_BINARY ?? findTmux()

let checks = 0
const failures = []

function findTmux() {
  const result = spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' })
  return result.status === 0 ? result.stdout.trim() : '/usr/bin/tmux'
}

function check(name, condition, detail) {
  checks += 1
  if (condition) {
    console.log(`PASS ${name}`)
    return
  }
  failures.push({ name, detail })
  console.log(`FAIL ${name}${detail === undefined ? '' : ` :: ${detail}`}`)
}

function tmux(socket, args) {
  return spawnSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  })
}

function tmuxOut(socket, args) {
  const result = tmux(socket, args)
  return result.status === 0 ? result.stdout.trim() : ''
}

function managedSessions() {
  const out = tmuxOut(SOCK_MANAGED, [
    'list-panes',
    '-a',
    '-F',
    '#{session_name}\t#{session_id}\t#{pane_id}\t#{session_path}\t#{pane_current_path}',
  ])
  return out === ''
    ? []
    : out.split('\n').map((line) => {
        const [name, sessionId, paneId, sessionPath, paneCurrentPath] = line.split('\t')
        return { name, sessionId, paneId, sessionPath, paneCurrentPath }
      })
}

function externalSnapshot() {
  const snapshot = {}
  for (const socket of [SOCK_A, SOCK_B]) {
    const sessions = tmuxOut(socket, [
      'list-sessions',
      '-F',
      '#{session_id}\t#{session_name}\t#{session_created}\t#{session_path}',
    ])
    const panes = tmuxOut(socket, [
      'list-panes',
      '-a',
      '-F',
      '#{session_name}\t#{session_id}\t#{pane_id}\t#{pane_pid}\t#{window_width}x#{window_height}\t#{pane_current_path}',
    ])
    const clients = tmuxOut(socket, ['list-clients', '-F', '#{client_pid}\t#{client_session}'])
    snapshot[socket] = {
      sessions: sessions.split('\n').filter(Boolean).sort(),
      panes: panes.split('\n').filter(Boolean).sort(),
      clients: clients.split('\n').filter(Boolean).sort(),
    }
  }
  return JSON.stringify(snapshot)
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
}

function killServer(socket) {
  try {
    tmux(socket, ['kill-server'])
  } catch {
    // already gone
  }
  // tmux may leave an empty socket file behind after a killed server.
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0
    rmSync(join('/tmp', `tmux-${uid}`, socket), { force: true })
  } catch {
    // no socket directory (non-Linux default paths)
  }
}

function cleanup() {
  for (const socket of [SOCK_MANAGED, SOCK_A, SOCK_B]) killServer(socket)
  try {
    agentd?.close()
  } catch {
    // ignore
  }
  rmSync(base, { recursive: true, force: true })
}

function assertionError(name, detail) {
  failures.push({ name, detail })
  checks += 1
  console.log(`FAIL ${name} :: ${detail}`)
}

async function query(service, payload) {
  return service.handleQuery(payload)
}

function serviceSockets() {
  return [
    {
      socketId: 'managed',
      mode: 'managed',
      selector: { kind: 'name', value: SOCK_MANAGED },
      binary: 'tmux',
    },
    {
      socketId: 'ext-a',
      mode: 'external-observe',
      selector: { kind: 'name', value: SOCK_A },
      binary: systemTmux,
    },
    {
      socketId: 'ext-b',
      mode: 'external-observe',
      selector: { kind: 'name', value: SOCK_B },
      binary: systemTmux,
    },
  ]
}

function parseEnvelopeCommand(kind, payload) {
  return kind === 'create'
    ? contracts.agentCreateCommandSchema.parse(payload)
    : contracts.agentTerminateCommandSchema.parse(payload)
}

let agentd
try {
  // -------------------------------------------------------------------------
  // fixture
  // -------------------------------------------------------------------------
  mkdirSync(join(workspace, 'dir with space'), { recursive: true })
  mkdirSync(join(workspace, '目录 中文'), { recursive: true })
  mkdirSync(join(workspace, 'plain'), { recursive: true })
  mkdirSync(join(home, '.hidden'), { recursive: true })
  mkdirSync(join(home, '.ssh'), { recursive: true })
  mkdirSync(join(home, '.starhive-node', 'pki'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(sibling, { recursive: true })
  mkdirSync(join(home, 'plain home'), { recursive: true })
  mkdirSync(join(workspace, 'many'), { recursive: true })
  for (let index = 0; index < 205; index += 1) {
    mkdirSync(join(workspace, 'many', `d-${String(index).padStart(3, '0')}`))
  }
  mkdirSync(join(workspace, 'longnames'), { recursive: true })
  for (let index = 0; index < 200; index += 1) {
    mkdirSync(
      join(workspace, 'longnames', `${String(index).padStart(3, '0')}-${'x'.repeat(220)}`),
    )
  }
  symlinkSync(outside, join(home, 'escape-link'))
  symlinkSync(workspace, join(home, 'inside-link'))
  symlinkSync('/nonexistent/starhive', join(home, 'broken-link'))
  mkdirSync(bin, { recursive: true })
  writeExecutable(
    join(bin, 'claude'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "claude 1.2.3"; exit 0; fi
if [ "$1" = "auth" ]; then echo '{"loggedIn":true,"email":"m5@example.invalid"}'; exit 0; fi
sleep 60
`,
  )
  writeExecutable(
    join(bin, 'codex'),
    `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.9.0"; exit 0; fi
if [ "$1" = "login" ]; then echo "Not logged in"; exit 1; fi
sleep 60
`,
  )

  agentd = new agentdModule.NodeAgentdService({
    socket: SOCK_MANAGED,
    home: base,
    databasePath: dbPath,
    logger: silent,
  })
  const service = new agentdModule.WorkspaceService({
    deviceId,
    homeDir: home,
    allowedRoots: [
      { id: 'home', path: home },
      { id: 'ws', path: workspace },
    ],
    excludedPaths: [join(home, '.starhive-node')],
    tmuxSockets: [
      {
        socketId: 'managed',
        mode: 'managed',
        selector: { kind: 'name', value: SOCK_MANAGED },
        binary: 'tmux',
      },
      {
        socketId: 'ext-a',
        mode: 'external-observe',
        selector: { kind: 'name', value: SOCK_A },
        binary: systemTmux,
      },
      {
        socketId: 'ext-b',
        mode: 'external-observe',
        selector: { kind: 'name', value: SOCK_B },
        binary: systemTmux,
      },
    ],
    toolchain: { dir: bin, releaseDigest: 'a'.repeat(64) },
    agentd,
    logger: silent,
  })

  // External sessions: same name on two sockets, different agents.
  const createdA = tmux(SOCK_A, [
    'new-session',
    '-d',
    '-s',
    'same',
    '-c',
    workspace,
    join(bin, 'claude'),
  ])
  const createdB = tmux(SOCK_B, [
    'new-session',
    '-d',
    '-s',
    'same',
    '-c',
    workspace,
    join(bin, 'codex'),
  ])
  // A foreign starhive-* session must be isolated, never claimed by name.
  const isolatedName = `starhive-unknown-${runId}`
  const createdIsolated = tmux(SOCK_A, [
    'new-session',
    '-d',
    '-s',
    isolatedName,
    '-c',
    workspace,
    join(bin, 'claude'),
  ])
  check('external fixtures start',
    createdA.status === 0 && createdB.status === 0 && createdIsolated.status === 0,
    `${createdA.stderr}${createdB.stderr}${createdIsolated.stderr}`)

  // -------------------------------------------------------------------------
  // fs.list / workspace.resolve
  // -------------------------------------------------------------------------
  const homeList = await query(service, {
    requestId: 'q-home',
    op: 'fs.list',
    path: '~',
    showHidden: false,
    limit: 200,
  })
  if (!homeList.ok || homeList.op !== 'fs.list') {
    assertionError('fs.list home ok', JSON.stringify(homeList))
  } else {
    const names = homeList.entries.map((entry) => entry.name)
    check('fs.list direct dirs only', names.includes('plain home') && names.includes('ws main'),
      names.join(','))
    check('fs.list hides dotfiles by default', !names.includes('.hidden'), names.join(','))
    check('fs.list omits escaping/broken symlinks',
      !names.includes('escape-link') && !names.includes('broken-link'), names.join(','))
    check('fs.list includes in-root symlink',
      names.includes('inside-link') &&
        homeList.entries.find((entry) => entry.name === 'inside-link')?.isSymlink === true,
      names.join(','))
  }

  const hiddenList = await query(service, {
    requestId: 'q-hidden',
    op: 'fs.list',
    path: home,
    showHidden: true,
    limit: 200,
  })
  if (!hiddenList.ok || hiddenList.op !== 'fs.list') {
    assertionError('fs.list hidden ok', JSON.stringify(hiddenList))
  } else {
    const names = hiddenList.entries.map((entry) => entry.name)
    check('fs.list shows non-credential hidden dirs', names.includes('.hidden'), names.join(','))
    check('credential dirs stay excluded with showHidden',
      !names.includes('.ssh') && !names.includes('.starhive-node'), names.join(','))
  }

  const sshDenied = await query(service, {
    requestId: 'q-ssh',
    op: 'fs.list',
    path: join(home, '.ssh'),
    showHidden: true,
    limit: 20,
  })
  check('explicit credential path denied',
    sshDenied.ok === false && sshDenied.error.code === 'PATH_DENIED', JSON.stringify(sshDenied))

  const prefixDenied = await query(service, {
    requestId: 'q-prefix',
    op: 'workspace.resolve',
    path: sibling,
  })
  check('root prefix collision denied (home vs home-extra)',
    prefixDenied.ok === false && prefixDenied.error.code === 'PATH_DENIED',
    JSON.stringify(prefixDenied))

  const escapeDenied = await query(service, {
    requestId: 'q-escape',
    op: 'workspace.resolve',
    path: join(home, 'escape-link'),
  })
  check('symlink escape denied',
    escapeDenied.ok === false && escapeDenied.error.code === 'PATH_DENIED',
    JSON.stringify(escapeDenied))

  const insideResolved = await query(service, {
    requestId: 'q-inside',
    op: 'workspace.resolve',
    path: join(home, 'inside-link'),
  })
  check('in-root symlink resolves to canonical target',
    insideResolved.ok === true && insideResolved.canonicalPath === workspace,
    JSON.stringify(insideResolved))

  const wsResolved = await query(service, {
    requestId: 'q-ws',
    op: 'workspace.resolve',
    path: workspace,
  })
  if (!wsResolved.ok || wsResolved.op !== 'workspace.resolve') {
    assertionError('workspace.resolve ok', JSON.stringify(wsResolved))
    throw new Error('workspace.resolve failed; cannot continue')
  }
  check('workspace.resolve rootId picks the deepest root', wsResolved.rootId === 'ws',
    wsResolved.rootId)
  check('workspace.resolve returns dev/ino decimals',
    /^[0-9]+$/.test(wsResolved.fsIdentity.dev) && /^[0-9]+$/.test(wsResolved.fsIdentity.ino))

  const page1 = await query(service, {
    requestId: 'q-page1',
    op: 'fs.list',
    path: join(workspace, 'many'),
    showHidden: false,
    limit: 200,
  })
  if (!page1.ok || page1.op !== 'fs.list' || page1.nextCursor === undefined) {
    assertionError('fs.list page1 (200 + cursor)', JSON.stringify(page1))
  } else {
    check('fs.list caps one page at 200', page1.entries.length === 200,
      String(page1.entries.length))
    const page2 = await query(service, {
      requestId: 'q-page2',
      op: 'fs.list',
      path: join(workspace, 'many'),
      showHidden: false,
      limit: 200,
      cursor: page1.nextCursor,
    })
    if (!page2.ok || page2.op !== 'fs.list') {
      assertionError('fs.list page2 ok', JSON.stringify(page2))
    } else {
      check('cursor returns the remaining 5 entries',
        page2.entries.length === 5 && page2.nextCursor === undefined,
        String(page2.entries.length))
      const overlap = page2.entries.filter((entry) =>
        page1.entries.some((prior) => prior.name === entry.name),
      )
      check('cursor pages do not overlap', overlap.length === 0, overlap.map((e) => e.name).join(','))
    }
  }

  const longPage = await query(service, {
    requestId: 'q-long',
    op: 'fs.list',
    path: join(workspace, 'longnames'),
    showHidden: false,
    limit: 200,
  })
  if (!longPage.ok || longPage.op !== 'fs.list') {
    assertionError('fs.list long names ok', JSON.stringify(longPage))
  } else {
    const bytes = Buffer.byteLength(JSON.stringify(longPage), 'utf8')
    check('fs.list response stays <= 64KiB',
      bytes <= 64 * 1024 && longPage.entries.length < 200,
      `entries=${longPage.entries.length} bytes=${bytes}`)
  }

  // -------------------------------------------------------------------------
  // external discovery
  // -------------------------------------------------------------------------
  const agentsQuery = {
    requestId: 'q-agents',
    op: 'agents.list',
    workspaceId: 'wsp_assert',
    canonicalPath: workspace,
    fsIdentity: wsResolved.fsIdentity,
  }
  const externalList = await query(service, agentsQuery)
  let externalEntries = []
  if (!externalList.ok || externalList.op !== 'agents.list') {
    assertionError('agents.list external ok', JSON.stringify(externalList))
  } else {
    externalEntries = externalList.sessions.filter((entry) => entry.ownership === 'external')
    check('external list has both same-named sessions',
      externalEntries.length === 2, String(externalEntries.length))
    check('socket ids distinguish same session name',
      new Set(externalEntries.map((entry) => entry.socketId)).size === 2,
      JSON.stringify(externalEntries.map((entry) => entry.socketId)))
    check('opaque ids differ across sockets',
      new Set(externalEntries.map((entry) => entry.id)).size === 2,
      JSON.stringify(externalEntries.map((entry) => entry.id)))
    check('streamId includes socketId',
      externalEntries.every((entry) => entry.streamId.startsWith(`tty:ext-`)),
      JSON.stringify(externalEntries.map((entry) => entry.streamId)))
    const a = externalEntries.find((entry) => entry.socketId === 'ext-a')
    const b = externalEntries.find((entry) => entry.socketId === 'ext-b')
    check('agentKind from /proc subtree', a?.agentKind === 'claude' && b?.agentKind === 'codex',
      `${a?.agentKind}/${b?.agentKind}`)
    check('external permissions are view-only',
      externalEntries.every(
        (entry) =>
          entry.permissions.view === true &&
          entry.permissions.input === false &&
          entry.permissions.resize === false &&
          entry.permissions.terminate === false &&
          entry.permissions.rename === false,
      ),
      JSON.stringify(externalEntries.map((entry) => entry.permissions)))
    check('external sessionPath equals canonical workspace',
      externalEntries.every((entry) => entry.sessionPath === workspace))
    const isolatedEntry = externalList.sessions.find(
      (entry) => entry.displayName === isolatedName,
    )
    check('unknown starhive-* is isolated and never claimed',
      isolatedEntry?.ownership === 'isolated' &&
        isolatedEntry.instanceId === undefined &&
        isolatedEntry.permissions.input === false,
      JSON.stringify(isolatedEntry))
  }

  // Session outside the workspace must not be listed (subdirectories do not auto-include).
  const otherDir = join(workspace, 'plain')
  tmux(SOCK_A, ['new-session', '-d', '-s', 'other-cwd', '-c', otherDir, join(bin, 'claude')])
  const listAfterOther = await query(service, agentsQuery)
  if (!listAfterOther.ok || listAfterOther.op !== 'agents.list') {
    assertionError('agents.list after other cwd ok', JSON.stringify(listAfterOther))
  } else {
    const names = listAfterOther.sessions.map((entry) => entry.displayName)
    check('subdirectory session is not included', !names.includes('other-cwd'), names.join(','))

  const externalBaseline = externalSnapshot()

  // tools.status
  const tools = await query(service, { requestId: 'q-tools', op: 'tools.status' })
  if (!tools.ok || tools.op !== 'tools.status') {
    assertionError('tools.status ok', JSON.stringify(tools))
  } else {
    const claude = tools.tools.find((tool) => tool.kind === 'claude')
    const codex = tools.tools.find((tool) => tool.kind === 'codex')
    check('tools.status versions',
      claude?.installed === true && claude.version === '1.2.3' &&
        codex?.installed === true && codex.version === '0.9.0',
      JSON.stringify(tools.tools))
    check('tools.status auth enums',
      claude?.authState === 'configured' && codex?.authState === 'login_required',
      `${claude?.authState}/${codex?.authState}`)
    check('tools.status releaseDigest', tools.releaseDigest === 'a'.repeat(64))
    check('tools.status never returns raw auth output',
      !JSON.stringify(tools).includes('m5@example.invalid') &&
        !JSON.stringify(tools).includes('Not logged in'))
    check('tools.status probes the broker tmux', service.tmuxVersion !== undefined,
      String(service.tmuxVersion))
  }

  const noToolService = new agentdModule.WorkspaceService({
    deviceId,
    homeDir: home,
    allowedRoots: [{ id: 'home', path: home }],
    tmuxSockets: serviceSockets(),
    logger: silent,
  })
  const noTools = await query(noToolService, { requestId: 'q-notools', op: 'tools.status' })
  check('tools.status reports not installed instead of throwing',
    noTools.ok === true &&
      noTools.tools.every((tool) => tool.installed === false && tool.authState === 'unknown'),
    JSON.stringify(noTools))

  // -------------------------------------------------------------------------
  // managed create / idempotency / crash recovery / terminate
  // -------------------------------------------------------------------------
  const makeCreate = (suffix) =>
    parseEnvelopeCommand('create', {
      operationId: `op_m5ws_${suffix}`,
      requestKey: `req_m5ws_${suffix}`,
      requestHash: 'b'.repeat(64),
      action: 'create',
      instanceId: `ins_m5ws_${suffix}`,
      agentDefinitionId: contracts.newAgentId(),
      definitionRevision: 'rev-1',
      workspaceId: 'wsp_assert',
      canonicalPath: workspace,
      fsIdentity: wsResolved.fsIdentity,
      agentKind: 'claude',
      templateVersion: 'tpl-1',
      releaseDigest: 'c'.repeat(64),
    })

  const create1 = makeCreate('create1')
  const result1 = await service.executeAgentCommand(create1)
  check('managed create succeeded', result1.status === 'succeeded', JSON.stringify(result1))
  const session1 = result1.session
  check('managed session has managed ownership/permissions',
    session1?.ownership === 'managed' && session1.permissions.terminate === true,
    JSON.stringify(session1?.permissions))

  const observedManaged = managedSessions()
  const createdSession = observedManaged.find(
    (session) => session.name === `starhive-${create1.instanceId}`,
  )
  check('managed create cwd=session_path',
    createdSession?.sessionPath === workspace && createdSession?.paneCurrentPath === workspace,
    JSON.stringify(createdSession))

  const replay = await service.executeAgentCommand(create1)
  const afterReplay = managedSessions().filter(
    (session) => session.name === `starhive-${create1.instanceId}`,
  )
  check('same requestKey replays without a second session',
    replay.status === 'succeeded' &&
      replay.session?.sessionId === session1?.sessionId &&
      afterReplay.length === 1,
    `count=${afterReplay.length}`)

  const conflicting = await service.executeAgentCommand({
    ...create1,
    requestHash: '9'.repeat(64),
  })
  check('same requestKey with a different hash is rejected',
    conflicting.status === 'failed' && conflicting.error?.code === 'REQUEST_KEY_CONFLICT',
    JSON.stringify(conflicting))

  const managedList = await query(service, agentsQuery)
  if (!managedList.ok || managedList.op !== 'agents.list') {
    assertionError('agents.list managed ok', JSON.stringify(managedList))
  } else {
    const managedEntry = managedList.sessions.find(
      (entry) => entry.ownership === 'managed' && entry.instanceId === create1.instanceId,
    )
    check('managed session listed with frozen workspace', managedEntry?.sessionPath === workspace,
      JSON.stringify(managedEntry))
    check('managed entry keeps instance/definition identity',
      managedEntry?.agentDefinitionId === create1.agentDefinitionId &&
        managedEntry?.definitionRevision === 'rev-1',
      JSON.stringify(managedEntry))
  }

  // SIGKILL after intent write: replay must create exactly one session.
  const childConfigPath = join(base, 'crash-intent.json')
  const crashIntent = makeCreate('crashintent')
  writeFileSync(
    childConfigPath,
    JSON.stringify({
      mode: 'crash-after-intent',
      socket: SOCK_MANAGED,
      home: base,
      dbPath,
      deviceId,
      homeDir: home,
      toolchainDir: bin,
      releaseDigest: 'c'.repeat(64),
      tmuxBinary: 'tmux',
      command: crashIntent,
    }),
  )
  const crashIntentRun = spawnSync(process.execPath, [join(HERE, 'm5-workspace-child.mjs'), childConfigPath], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  check('child SIGKILL after intent',
    crashIntentRun.signal === 'SIGKILL', `${crashIntentRun.signal} ${crashIntentRun.stderr}`)
  const recoveredIntent = await service.executeAgentCommand(crashIntent)
  const intentSessions = managedSessions().filter(
    (session) => session.name === `starhive-${crashIntent.instanceId}`,
  )
  check('recovery after intent creates exactly one session',
    recoveredIntent.status === 'succeeded' && intentSessions.length === 1,
    `status=${recoveredIntent.status} count=${intentSessions.length}`)

  // SIGKILL after new-session: replay must adopt, never create a second session.
  const childConfigPath2 = join(base, 'crash-create.json')
  const crashCreate = makeCreate('crashcreate')
  writeFileSync(
    childConfigPath2,
    JSON.stringify({
      mode: 'crash-after-create',
      socket: SOCK_MANAGED,
      home: base,
      dbPath,
      deviceId,
      homeDir: home,
      toolchainDir: bin,
      releaseDigest: 'c'.repeat(64),
      tmuxBinary: 'tmux',
      command: crashCreate,
    }),
  )
  const crashCreateRun = spawnSync(process.execPath, [join(HERE, 'm5-workspace-child.mjs'), childConfigPath2], {
    encoding: 'utf8',
    timeout: 30_000,
  })
  check('child SIGKILL after create',
    crashCreateRun.signal === 'SIGKILL', `${crashCreateRun.signal} ${crashCreateRun.stderr}`)
  const recoveredCreate = await service.executeAgentCommand(crashCreate)
  const createSessions = managedSessions().filter(
    (session) => session.name === `starhive-${crashCreate.instanceId}`,
  )
  check('recovery after create adopts one leftover session',
    recoveredCreate.status === 'succeeded' && createSessions.length === 1,
    `status=${recoveredCreate.status} count=${createSessions.length}`)

  // External terminate must be refused.
  const externalTerminate = parseEnvelopeCommand('terminate', {
    operationId: 'op_m5ws_ext',
    requestKey: 'req_m5ws_ext',
    requestHash: 'd'.repeat(64),
    action: 'terminate',
    instanceId: 'ins_external_fake',
    expectedGeneration: 1,
    reason: 'must be rejected',
  })
  const externalTerminateResult = await service.executeAgentCommand(externalTerminate)
  check('external terminate rejected',
    externalTerminateResult.status === 'failed' &&
      externalTerminateResult.error?.code === 'NOT_MANAGED',
    JSON.stringify(externalTerminateResult))

  // Stale generation is rejected before any kill.
  const staleTerminate = parseEnvelopeCommand('terminate', {
    operationId: 'op_m5ws_stale',
    requestKey: 'req_m5ws_stale',
    requestHash: 'e'.repeat(64),
    action: 'terminate',
    instanceId: create1.instanceId,
    expectedGeneration: (session1?.generation ?? 1) + 5,
  })
  const staleResult = await service.executeAgentCommand(staleTerminate)
  check('stale generation rejected',
    staleResult.status === 'failed' && staleResult.error?.code === 'GENERATION_STALE',
    JSON.stringify(staleResult))
  check('stale generation leaves the session running',
    managedSessions().some((session) => session.name === `starhive-${create1.instanceId}`))

  // Managed terminate succeeds only after the session is observed gone.
  const terminate = parseEnvelopeCommand('terminate', {
    operationId: 'op_m5ws_term1',
    requestKey: 'req_m5ws_term1',
    requestHash: 'f'.repeat(64),
    action: 'terminate',
    instanceId: create1.instanceId,
    expectedGeneration: session1?.generation ?? 1,
  })
  const terminated = await service.executeAgentCommand(terminate)
  const remaining = managedSessions().filter(
    (session) => session.name === `starhive-${create1.instanceId}`,
  )
  check('managed terminate succeeded and session is gone',
    terminated.status === 'succeeded' && remaining.length === 0,
    `status=${terminated.status} remaining=${remaining.length}`)
  const terminateReplay = await service.executeAgentCommand(terminate)
  check('terminate replay is idempotent (no second kill)',
    terminateReplay.status === 'succeeded' &&
      terminateReplay.session?.state === 'exited',
    JSON.stringify(terminateReplay.status))

  // -------------------------------------------------------------------------
  // external sessions must be byte-for-byte unchanged by discovery
  // -------------------------------------------------------------------------
  const externalAfter = externalSnapshot()
  check('external sessions unchanged by listing', externalBaseline === externalAfter,
    externalBaseline === externalAfter ? '' : 'snapshot differs')

  // -------------------------------------------------------------------------
  // tmux server restart: generation/opaque id must change
  // -------------------------------------------------------------------------
  const beforeRestartEntry = externalEntries.find((entry) => entry.socketId === 'ext-a')
  tmux(SOCK_A, ['kill-server'])
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
  const restartSession = tmux(SOCK_A, [
    'new-session',
    '-d',
    '-s',
    'same',
    '-c',
    workspace,
    join(bin, 'claude'),
  ])
  check('external socket restarts cleanly', restartSession.status === 0, restartSession.stderr)
  const afterRestart = await query(service, agentsQuery)
  if (!afterRestart.ok || afterRestart.op !== 'agents.list') {
    assertionError('agents.list after server restart ok', JSON.stringify(afterRestart))
  } else {
    const restarted = afterRestart.sessions.find(
      (entry) => entry.socketId === 'ext-a' && entry.displayName === 'same',
    )
    check('server restart invalidates the opaque id',
      restarted !== undefined && beforeRestartEntry !== undefined &&
        restarted.id !== beforeRestartEntry.id,
      `${beforeRestartEntry?.id} -> ${restarted?.id}`)
    check('server restart advances the generation',
      restarted !== undefined && beforeRestartEntry !== undefined &&
        restarted.generation > beforeRestartEntry.generation,
      `${beforeRestartEntry?.generation} -> ${restarted?.generation}`)
  }
  }
} catch (error) {
  failures.push({ name: 'uncaught', detail: error?.stack ?? String(error) })
  console.log(`FAIL uncaught :: ${error?.stack ?? error}`)
} finally {
  cleanup()
}

if (failures.length > 0) {
  console.log(`\nWP07 WORKSPACE ASSERT FAIL (${failures.length} failed / ${checks} checks)`)
  for (const failure of failures) {
    console.log(` - ${failure.name}${failure.detail === undefined ? '' : ` :: ${failure.detail}`}`)
  }
  process.exit(1)
}
console.log(`\nWP07 WORKSPACE ASSERT PASS (${checks} checks)`)
