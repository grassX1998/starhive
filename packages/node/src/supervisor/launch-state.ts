/**
 * Stable boot/handover state and startup handshake (gateway-plan §7.4/§13).
 *
 * `supervisor/launch-state` is a **fixed four-line plain-text** file so the
 * stable `boot.sh` can parse it with `IFS= read -r` and coreutils only:
 *
 *   1. schemaVersion   (fixed `1`)
 *   2. candidateDigest (64 lowercase hex)
 *   3. lastGoodDigest  (64 lowercase hex)
 *   4. operationId     (safe token, no path separators)
 *
 * It is written by boot/handover alone (atomic rename + fsync); the supervisor
 * never writes it and never parses SQLite from shell. The startup handshake is
 * a separate three-line file (`run/handshake`: pid, /proc starttime, nonce) and
 * is what makes a leftover ready marker untrustworthy: verification re-reads
 * `/proc/<pid>/stat` field 22 and requires the nonce generated for this boot.
 * A broker-written ready marker may append a fourth line with the schema
 * version it actually runs (max applied migration); that runtime fact is the
 * only source of the rollback compatibility baseline.
 *
 * @module @starhive/node/supervisor/launch-state
 */
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

/** Schema version of the four-line launch-state file. */
export const LAUNCH_STATE_SCHEMA_VERSION = '1' as const
export const LAUNCH_STATE_LINE_COUNT = 4
export const LAUNCH_STATE_MAX_BYTES = 512

export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/
/** operationId is contract-opaque (1..128); this is the safe subset boot.sh accepts. */
export const OPERATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
export const BOOT_NONCE_PATTERN = /^[0-9a-f]{32}$/

export class LaunchStateError extends Error {
  readonly code: string

  constructor(code: string, message = code) {
    super(message)
    this.name = 'LaunchStateError'
    this.code = code
  }
}

export interface LaunchState {
  readonly schemaVersion: typeof LAUNCH_STATE_SCHEMA_VERSION
  readonly candidateDigest: string
  readonly lastGoodDigest: string
  readonly operationId: string
}

export function isSha256Hex(value: unknown): value is string {
  return typeof value === 'string' && SHA256_HEX_PATTERN.test(value)
}

export function isSafeOperationId(value: unknown): value is string {
  return typeof value === 'string' && OPERATION_ID_PATTERN.test(value)
}

export function isBootNonce(value: unknown): value is string {
  return typeof value === 'string' && BOOT_NONCE_PATTERN.test(value)
}

/** Strictly validate the four decoded lines; no trimming, no tolerance. */
export function validateLaunchStateLines(
  lines: readonly string[],
): LaunchState {
  if (lines.length !== LAUNCH_STATE_LINE_COUNT) {
    throw new LaunchStateError(
      'LAUNCH_STATE_LINE_COUNT',
      `launch-state must have exactly ${LAUNCH_STATE_LINE_COUNT} lines`,
    )
  }
  const [schemaVersion, candidateDigest, lastGoodDigest, operationId] = lines
  if (schemaVersion !== LAUNCH_STATE_SCHEMA_VERSION) {
    throw new LaunchStateError(
      'LAUNCH_STATE_SCHEMA_VERSION',
      `unsupported launch-state schemaVersion: ${String(schemaVersion)}`,
    )
  }
  if (!isSha256Hex(candidateDigest)) {
    throw new LaunchStateError('LAUNCH_STATE_CANDIDATE', 'candidateDigest must be 64 lowercase hex')
  }
  if (!isSha256Hex(lastGoodDigest)) {
    throw new LaunchStateError('LAUNCH_STATE_LAST_GOOD', 'lastGoodDigest must be 64 lowercase hex')
  }
  if (!isSafeOperationId(operationId)) {
    throw new LaunchStateError('LAUNCH_STATE_OPERATION_ID', 'operationId is not in the safe whitelist')
  }
  return {
    schemaVersion: LAUNCH_STATE_SCHEMA_VERSION,
    candidateDigest,
    lastGoodDigest,
    operationId,
  }
}

/** Parse the on-disk text. A trailing newline is allowed; anything else is not. */
export function parseLaunchState(text: string): LaunchState {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return validateLaunchStateLines(lines)
}

/** Serialize exactly four lines, newline-terminated. */
export function serializeLaunchState(state: LaunchState): string {
  const validated = validateLaunchStateLines([
    state.schemaVersion,
    state.candidateDigest,
    state.lastGoodDigest,
    state.operationId,
  ])
  return `${validated.schemaVersion}\n${validated.candidateDigest}\n${validated.lastGoodDigest}\n${validated.operationId}\n`
}

/** Atomic file replace: same-directory temp, fsync file, rename, fsync dir. */
export function atomicWriteTextFile(
  path: string,
  contents: string,
  mode = 0o600,
): void {
  const directory = dirname(path)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${path}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`
  const fd = openSync(temporary, 'wx', mode)
  try {
    writeSync(fd, contents)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try {
    renameSync(temporary, path)
  } catch (error) {
    rmSync(temporary, { force: true })
    throw error
  }
  // Persist the rename itself; directory fsync is what makes it crash-safe.
  const directoryFd = openSync(directory, 'r')
  try {
    fsyncSync(directoryFd)
  } finally {
    closeSync(directoryFd)
  }
}

export function readLaunchState(path: string): LaunchState {
  const text = readFileSync(path, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > LAUNCH_STATE_MAX_BYTES) {
    throw new LaunchStateError('LAUNCH_STATE_TOO_LARGE', 'launch-state exceeds size limit')
  }
  return parseLaunchState(text)
}

export function writeLaunchState(path: string, state: LaunchState): void {
  atomicWriteTextFile(path, serializeLaunchState(state))
}

/** Resolve `releases/<digest>` and assert the real path stays inside `releases/`. */
export function resolveReleasePath(releasesRoot: string, digest: string): string {
  if (!isSha256Hex(digest)) {
    throw new LaunchStateError('RELEASE_DIGEST', 'release digest must be 64 lowercase hex')
  }
  if (!isAbsolute(releasesRoot)) {
    throw new LaunchStateError('RELEASE_ROOT', 'releases root must be absolute')
  }
  const release = resolve(releasesRoot, digest)
  const prefix = `${resolve(releasesRoot)}${sep}`
  if (!release.startsWith(prefix)) {
    throw new LaunchStateError('RELEASE_ESCAPE', 'release path escapes releases/')
  }
  return release
}

// ---------------------------------------------------------------------------
// Startup handshake (PID + /proc starttime + per-boot nonce)
// ---------------------------------------------------------------------------

/** Base pid/starttime/nonce lines; a ready broker appends its schema version. */
export const HANDSHAKE_LINE_COUNT = 3
export const HANDSHAKE_MAX_LINE_COUNT = 4

export interface SupervisorHandshake {
  readonly pid: number
  readonly startTime: number
  readonly nonce: string
  /**
   * Runtime schema fact reported by the broker itself (max applied migration).
   * Absent when the marker comes from a broker that cannot (or did not) report
   * it; consumers must then keep compatibility gates closed.
   */
  readonly stateVersion?: number
}

/** Parse `/proc/<pid>/stat` field 22 (starttime, clock ticks since boot). */
export function parseProcStartTime(stat: string): number {
  // Field 2 (comm) may contain spaces/parentheses; the fixed layout is
  // `pid (comm) state ...`. Start counting fields after the last ')'.
  const close = stat.lastIndexOf(')')
  if (close < 0) throw new LaunchStateError('PROC_STAT_INVALID', 'missing comm terminator')
  const rest = stat.slice(close + 1).trim()
  if (rest.length === 0) throw new LaunchStateError('PROC_STAT_INVALID', 'empty stat tail')
  // `rest[0]` is field 3 (state); starttime is field 22 → index 19 in `rest`.
  const fields = rest.split(/\s+/)
  const startTime = Number(fields[19])
  if (!Number.isSafeInteger(startTime) || startTime < 0) {
    throw new LaunchStateError('PROC_STAT_INVALID', 'starttime is not a non-negative integer')
  }
  return startTime
}

export function readProcessStartTime(
  pid: number,
  procRoot = '/proc',
): number | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    return parseProcStartTime(readFileSync(`${procRoot}/${pid}/stat`, 'utf8'))
  } catch {
    return undefined
  }
}

export function serializeHandshake(handshake: SupervisorHandshake): string {
  validateHandshake(handshake)
  const base = `${handshake.pid}\n${handshake.startTime}\n${handshake.nonce}\n`
  return handshake.stateVersion === undefined ? base : `${base}${handshake.stateVersion}\n`
}

export function validateHandshake(handshake: SupervisorHandshake): void {
  if (!Number.isSafeInteger(handshake.pid) || handshake.pid <= 0) {
    throw new LaunchStateError('HANDSHAKE_PID', 'handshake pid must be positive')
  }
  if (!Number.isSafeInteger(handshake.startTime) || handshake.startTime < 0) {
    throw new LaunchStateError('HANDSHAKE_START_TIME', 'handshake startTime must be non-negative')
  }
  if (!isBootNonce(handshake.nonce)) {
    throw new LaunchStateError('HANDSHAKE_NONCE', 'handshake nonce must be 32 lowercase hex')
  }
  if (
    handshake.stateVersion !== undefined &&
    (!Number.isSafeInteger(handshake.stateVersion) || handshake.stateVersion < 0)
  ) {
    throw new LaunchStateError(
      'HANDSHAKE_STATE_VERSION',
      'handshake stateVersion must be a non-negative integer',
    )
  }
}

export function parseHandshake(text: string): SupervisorHandshake {
  const lines = text.split('\n')
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  if (lines.length < HANDSHAKE_LINE_COUNT || lines.length > HANDSHAKE_MAX_LINE_COUNT) {
    throw new LaunchStateError(
      'HANDSHAKE_LINE_COUNT',
      'handshake must have 3 or 4 lines',
    )
  }
  const pid = Number(lines[0])
  const startTime = Number(lines[1])
  let stateVersion: number | undefined
  if (lines.length === HANDSHAKE_MAX_LINE_COUNT) {
    const raw = lines[3]
    if (raw === undefined || !/^\d+$/.test(raw)) {
      throw new LaunchStateError(
        'HANDSHAKE_STATE_VERSION',
        'handshake stateVersion must be a non-negative integer',
      )
    }
    stateVersion = Number(raw)
  }
  const handshake: SupervisorHandshake = {
    pid,
    startTime,
    nonce: String(lines[2]),
    ...(stateVersion === undefined ? {} : { stateVersion }),
  }
  validateHandshake(handshake)
  return handshake
}

export function writeHandshake(path: string, handshake: SupervisorHandshake): void {
  atomicWriteTextFile(path, serializeHandshake(handshake))
}

export function readHandshake(path: string): SupervisorHandshake {
  return parseHandshake(readFileSync(path, 'utf8'))
}

/** A new per-process handshake; callers must ensure /proc starttime is readable. */
export function createHandshake(options: {
  readonly pid: number
  readonly procRoot?: string
  readonly nonce?: string
}): SupervisorHandshake {
  const startTime = readProcessStartTime(options.pid, options.procRoot)
  if (startTime === undefined) {
    throw new LaunchStateError(
      'PROC_STAT_UNAVAILABLE',
      `cannot read /proc/${options.pid}/stat starttime`,
    )
  }
  return {
    pid: options.pid,
    startTime,
    nonce: options.nonce ?? randomBytes(16).toString('hex'),
  }
}

export type HandshakeVerdict =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string }

/**
 * Health check for a handshake file. A stale/leftover marker fails closed:
 * wrong nonce, dead PID, or a PID reused with a different starttime.
 */
export function verifyHandshake(options: {
  readonly handshake: SupervisorHandshake
  readonly expectedNonce: string
  readonly expectedPid?: number
  readonly procRoot?: string
  readonly readStartTime?: (pid: number) => number | undefined
}): HandshakeVerdict {
  const { handshake } = options
  try {
    validateHandshake(handshake)
  } catch (error) {
    return {
      ok: false,
      code: error instanceof LaunchStateError ? error.code : 'HANDSHAKE_INVALID',
    }
  }
  if (!isBootNonce(options.expectedNonce) || handshake.nonce !== options.expectedNonce) {
    return { ok: false, code: 'HANDSHAKE_NONCE_MISMATCH' }
  }
  if (options.expectedPid !== undefined && handshake.pid !== options.expectedPid) {
    return { ok: false, code: 'HANDSHAKE_PID_MISMATCH' }
  }
  const readStartTime =
    options.readStartTime ??
    ((pid: number) => readProcessStartTime(pid, options.procRoot))
  const actual = readStartTime(handshake.pid)
  if (actual === undefined) return { ok: false, code: 'HANDSHAKE_PROCESS_GONE' }
  if (actual !== handshake.startTime) return { ok: false, code: 'HANDSHAKE_START_TIME_MISMATCH' }
  return { ok: true }
}
