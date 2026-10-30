/**
 * tmux socket allowlist and agent discovery (oracle-plan §2.7, §5.3 / WP07).
 *
 * Sockets are never accepted from the browser. Each configured socket has a
 * stable `socketId`, a name/absolute-path selector, a mode and an explicit tmux
 * binary. The managed socket is the broker's private server; every other socket
 * is external-observe (read-only list queries only).
 *
 * Discovery issues exactly two fixed CLI shapes:
 *
 * - `list-panes -a -F <fixed format>` for panes, session paths and server ids;
 * - `-V` for the client version.
 *
 * It never sends keys, resizes, renames, kills or executes a user-supplied tmux
 * command. Agent identity is derived from `/proc/<pane_pid>` descendants, never
 * from the full command line: `node`/`bash` are not agents, and an ambiguous
 * process tree becomes `unknown` instead of a guess.
 *
 * @module @starhive/node/agentd/tmux-discovery
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'

export type TmuxSocketMode = 'managed' | 'external-observe'

export type TmuxSocketSelector =
  | { kind: 'name'; value: string }
  | { kind: 'path'; value: string }

export interface WorkspaceTmuxSocket {
  socketId: string
  mode: TmuxSocketMode
  selector: TmuxSocketSelector
  /** Absolute tmux client path; external sockets must use their own version. */
  binary: string
}

export interface CommandResult {
  status: number | null
  stdout: string
  stderr: string
}

export type CommandRunner = (
  binary: string,
  args: readonly string[],
  timeoutMs?: number,
) => CommandResult

export interface DiscoveryWarning {
  code: string
  socketId?: string
}

/** One observed pane, addressed by the socket-aware identity tuple. */
export interface ObservedAgentPane {
  socketId: string
  socketMode: TmuxSocketMode
  binary: string
  sessionName: string
  sessionId: string
  paneId: string
  sessionPath: string
  paneCurrentPath: string
  panePid?: number
  paneCurrentCommand: string
  serverPid: string
  serverVersion: string
  clientVersion: string
}

export interface ObserveResult {
  panes: ObservedAgentPane[]
  warnings: DiscoveryWarning[]
  /** Server pid/version per socket that responded; absent when no server. */
  servers: Map<string, { pid: string; version: string; clientVersion: string }>
}

const FORMAT = [
  '#{session_name}',
  '#{session_id}',
  '#{session_path}',
  '#{pane_id}',
  '#{pane_current_path}',
  '#{pane_pid}',
  '#{pane_current_command}',
  '#{pid}',
  '#{version}',
].join('\t')

const FIELD_COUNT = 9
const DEFAULT_TIMEOUT_MS = 5_000
const SOCKET_SELECTOR_NAME = /^[A-Za-z0-9._-]{1,64}$/

export const defaultCommandRunner: CommandRunner = (binary, args, timeoutMs) => {
  const result = spawnSync(binary, [...args], {
    encoding: 'utf8',
    timeout: timeoutMs ?? DEFAULT_TIMEOUT_MS,
  })
  return {
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/** Locate an executable on PATH (used for the system tmux absolute path). */
export function findExecutableOnPath(
  name: string,
  pathValue = process.env.PATH ?? '',
): string | undefined {
  for (const directory of pathValue.split(':')) {
    if (directory.length === 0) continue
    const candidate = `${directory}/${name}`
    try {
      const stat = statSync(candidate)
      if (stat.isFile()) return candidate
    } catch {
      // keep looking
    }
  }
  return undefined
}

function selectorArgs(socket: WorkspaceTmuxSocket): string[] {
  return socket.selector.kind === 'name'
    ? ['-L', socket.selector.value]
    : ['-S', socket.selector.value]
}

function isAbsentServer(result: CommandResult): boolean {
  if (result.status === 0) return false
  return /no server running|no such file|error connecting to|can't find session/i.test(
    result.stderr,
  )
}

function majorMinor(version: string): string | undefined {
  const match = /(\d+)\.(\d+)/.exec(version)
  return match === null ? undefined : `${match[1]}.${match[2]}`
}

/** Validate the allowlist shape before any socket is contacted. */
export function validateTmuxSockets(
  sockets: readonly WorkspaceTmuxSocket[],
): WorkspaceTmuxSocket[] {
  if (sockets.length === 0) throw new Error('at least one tmux socket is required')
  if (sockets.length > 8) throw new Error('at most 8 tmux sockets may be configured')
  const ids = new Set<string>()
  for (const socket of sockets) {
    if (socket.socketId.length === 0 || socket.socketId.length > 128) {
      throw new Error('tmux socketId must be 1..128 characters')
    }
    if (ids.has(socket.socketId)) {
      throw new Error(`duplicate tmux socketId ${socket.socketId}`)
    }
    ids.add(socket.socketId)
    if (socket.selector.kind === 'name' && !SOCKET_SELECTOR_NAME.test(socket.selector.value)) {
      throw new Error(`invalid tmux socket name ${socket.selector.value}`)
    }
    if (socket.selector.kind === 'path') {
      if (!isAbsolute(socket.selector.value)) {
        throw new Error(`tmux socket path must be absolute: ${socket.selector.value}`)
      }
      try {
        const stat = statSync(socket.selector.value)
        const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
        if (uid !== undefined && stat.uid !== uid) {
          throw new Error(`tmux socket is not owned by the login uid: ${socket.socketId}`)
        }
        if (!stat.isSocket()) {
          throw new Error(`configured tmux path is not a socket: ${socket.socketId}`)
        }
      } catch (error) {
        if (
          error instanceof Error &&
          (error.message.includes('not owned') || error.message.includes('not a socket'))
        ) {
          throw error
        }
        // An unused socket path may simply not exist yet; observation reports it.
      }
    }
    if (!isAbsolute(socket.binary) && socket.binary.includes('/')) {
      throw new Error(`tmux binary must be absolute or a bare command: ${socket.binary}`)
    }
  }
  return [...sockets]
}

/**
 * Observe every configured socket. A missing/unstarted socket is an empty
 * observation (per plan); permission/version problems become warnings rather
 * than being rendered as "no sessions".
 */
export function observeSockets(
  sockets: readonly WorkspaceTmuxSocket[],
  run: CommandRunner = defaultCommandRunner,
): ObserveResult {
  const panes: ObservedAgentPane[] = []
  const warnings: DiscoveryWarning[] = []
  const servers = new Map<string, { pid: string; version: string; clientVersion: string }>()

  for (const socket of sockets) {
    const clientResult = run(socket.binary, ['-V'])
    const clientVersion =
      clientResult.status === 0 ? clientResult.stdout.trim().split('\n')[0] ?? '' : ''
    if (clientVersion === '') {
      warnings.push({ code: 'tmux_client_unavailable', socketId: socket.socketId })
      continue
    }

    const result = run(socket.binary, [
      ...selectorArgs(socket),
      '-f',
      '/dev/null',
      'list-panes',
      '-a',
      '-F',
      FORMAT,
    ])
    if (result.status !== 0) {
      if (!isAbsentServer(result)) {
        warnings.push({ code: 'socket_unavailable', socketId: socket.socketId })
      }
      continue
    }

    let serverPid = ''
    let serverVersion = ''
    for (const line of result.stdout.split('\n')) {
      if (line.length === 0) continue
      const fields = line.split('\t')
      if (fields.length !== FIELD_COUNT) {
        warnings.push({ code: 'pane_parse_failed', socketId: socket.socketId })
        continue
      }
      const [
        sessionName,
        sessionId,
        sessionPath,
        paneId,
        paneCurrentPath,
        panePidRaw,
        paneCurrentCommand,
        pid,
        version,
      ] = fields as [
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
        string,
      ]
      if (
        sessionName === '' ||
        sessionId === '' ||
        paneId === '' ||
        sessionPath === ''
      ) {
        warnings.push({ code: 'pane_identity_unavailable', socketId: socket.socketId })
        continue
      }
      if (serverPid === '') serverPid = pid
      if (serverVersion === '') serverVersion = version
      const parsedPid = Number.parseInt(panePidRaw, 10)
      panes.push({
        socketId: socket.socketId,
        socketMode: socket.mode,
        binary: socket.binary,
        sessionName,
        sessionId,
        paneId,
        sessionPath,
        paneCurrentPath,
        ...(Number.isSafeInteger(parsedPid) && parsedPid > 0 ? { panePid: parsedPid } : {}),
        paneCurrentCommand,
        serverPid,
        serverVersion,
        clientVersion,
      })
    }

    if (serverPid !== '') {
      servers.set(socket.socketId, {
        pid: serverPid,
        version: serverVersion,
        clientVersion,
      })
      const client = majorMinor(clientVersion)
      const server = majorMinor(serverVersion)
      if (client !== undefined && server !== undefined && client !== server) {
        warnings.push({ code: 'version_mismatch', socketId: socket.socketId })
      }
    }
  }

  // Stamp server identity on every pane now that the first pane supplied it.
  for (const pane of panes) {
    const server = servers.get(pane.socketId)
    if (server === undefined) continue
    pane.serverPid = server.pid
    pane.serverVersion = server.version
  }

  return { panes, warnings, servers }
}

/** Read the executable/comm identity of one pid; never the command line. */
function processIdentity(pid: number): { comm: string; exe: string } {
  let comm = ''
  let exe = ''
  try {
    comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
  } catch {
    // process gone
  }
  try {
    exe = basename(readlinkSync(`/proc/${pid}/exe`))
  } catch {
    // permission or process gone
  }
  return { comm, exe }
}

function childPids(pid: number): number[] {
  try {
    const raw = readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').trim()
    if (raw === '') return []
    return raw
      .split(/\s+/)
      .map((value) => Number.parseInt(value, 10))
      .filter((value) => Number.isSafeInteger(value) && value > 0)
  } catch {
    return []
  }
}

/**
 * Classify a pane by its process subtree. Exact `claude`/`codex` executable or
 * comm names win; anything else (including `node`, `bash`, both kinds or an
 * unreadable tree) is `unknown`.
 */
export function detectAgentKind(panePid: number | undefined): 'claude' | 'codex' | 'unknown' {
  if (panePid === undefined) return 'unknown'
  const found = new Set<string>()
  const queue: { pid: number; depth: number }[] = [{ pid: panePid, depth: 0 }]
  const seen = new Set<number>()
  while (queue.length > 0 && seen.size < 64) {
    const entry = queue.shift()
    if (entry === undefined) break
    if (seen.has(entry.pid)) continue
    seen.add(entry.pid)
    const identity = processIdentity(entry.pid)
    for (const value of [identity.comm, identity.exe]) {
      if (value === 'claude' || value === 'codex') found.add(value)
    }
    if (found.size > 1) return 'unknown'
    if (entry.depth >= 4) continue
    for (const child of childPids(entry.pid)) {
      queue.push({ pid: child, depth: entry.depth + 1 })
    }
  }
  if (found.size === 1) return [...found][0] as 'claude' | 'codex'
  return 'unknown'
}

/** True when a binary is an executable file; used before creating a session. */
export function isExecutableFile(path: string): boolean {
  if (!existsSync(path)) return false
  try {
    const stat = statSync(path)
    return stat.isFile()
  } catch {
    return false
  }
}
