/**
 * Independent supervisor handover (gateway-plan §7.4/§13, oracle major-2).
 *
 * The running supervisor must not replace itself in-process: the stable
 * `boot.sh` reads `launch-state` and starts the selected release. A supervisor
 * upgrade therefore stages a new `supervisor/releases/<digest>` tree, writes a
 * durable handover journal, and starts a short-lived, fixed helper. The helper
 * (never accepting arbitrary commands) switches `launch-state`, restarts only
 * the main user unit, waits for the new supervisor to confirm from the same
 * journal, and restores the old release exactly once on failure.
 *
 * The business broker/tmux unit is never touched here.
 *
 * @module @starhive/node/supervisor/handover
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  atomicWriteTextFile,
  isSafeOperationId,
  isSha256Hex,
  writeLaunchState,
  type LaunchState,
} from './launch-state.js'

export const HANDOVER_JOURNAL_SCHEMA_VERSION = 1 as const
export const HANDOVER_JOURNAL_FILE = 'handover.json'
export const HANDOVER_HELPER_FILE = 'handover-helper.mjs'
export const DEFAULT_SUPERVISOR_UNIT = 'starhive-broker.service'
export const DEFAULT_HANDOVER_TIMEOUT_MS = 60_000
export const HANDOVER_POLL_INTERVAL_MS = 200

export const HANDOVER_PHASES = [
  'prepared',
  'switched',
  'confirmed',
  'rolled-back',
  'failed',
] as const
export type HandoverPhase = (typeof HANDOVER_PHASES)[number]

export interface HandoverJournal {
  readonly schemaVersion: typeof HANDOVER_JOURNAL_SCHEMA_VERSION
  readonly operationId: string
  readonly oldDigest: string
  readonly newDigest: string
  readonly startTimeoutMs: number
  readonly phase: HandoverPhase
  readonly createdAt: string
  readonly updatedAt: string
  readonly confirmedAt?: string
  readonly failure?: string
}

const JOURNAL_KEYS = new Set([
  'schemaVersion',
  'operationId',
  'oldDigest',
  'newDigest',
  'startTimeoutMs',
  'phase',
  'createdAt',
  'updatedAt',
  'confirmedAt',
  'failure',
])

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value))
}

/** Strict parser; unknown fields and loose values are rejected. */
export function parseHandoverJournal(value: unknown): HandoverJournal {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('handover journal is not an object')
  }
  const record = value as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!JOURNAL_KEYS.has(key)) throw new Error(`handover journal has unknown field ${key}`)
  }
  if (
    record.schemaVersion !== HANDOVER_JOURNAL_SCHEMA_VERSION ||
    !isSafeOperationId(record.operationId) ||
    !isSha256Hex(record.oldDigest) ||
    !isSha256Hex(record.newDigest) ||
    !Number.isInteger(record.startTimeoutMs) ||
    (record.startTimeoutMs as number) <= 0 ||
    (record.startTimeoutMs as number) > 15 * 60 * 1_000 ||
    !(HANDOVER_PHASES as readonly unknown[]).includes(record.phase) ||
    !isTimestamp(record.createdAt) ||
    !isTimestamp(record.updatedAt)
  ) {
    throw new Error('handover journal is malformed')
  }
  if (record.confirmedAt !== undefined && !isTimestamp(record.confirmedAt)) {
    throw new Error('handover confirmedAt is malformed')
  }
  if (
    record.failure !== undefined &&
    (typeof record.failure !== 'string' || record.failure.length > 512)
  ) {
    throw new Error('handover failure is malformed')
  }
  return record as unknown as HandoverJournal
}

export function handoverJournalPath(supervisorRoot: string): string {
  return join(supervisorRoot, HANDOVER_JOURNAL_FILE)
}

export function readHandoverJournal(
  supervisorRoot: string,
): HandoverJournal | undefined {
  const path = handoverJournalPath(supervisorRoot)
  if (!existsSync(path)) return undefined
  const text = readFileSync(path, 'utf8')
  if (Buffer.byteLength(text, 'utf8') > 16 * 1024) {
    throw new Error('handover journal exceeds its size limit')
  }
  return parseHandoverJournal(JSON.parse(text))
}

export function writeHandoverJournal(
  supervisorRoot: string,
  journal: HandoverJournal,
): void {
  atomicWriteTextFile(handoverJournalPath(supervisorRoot), `${JSON.stringify(journal)}\n`)
}

export function removeHandoverJournal(supervisorRoot: string): void {
  rmSync(handoverJournalPath(supervisorRoot), { force: true })
}

export function handoverLaunchState(journal: HandoverJournal): LaunchState {
  return {
    schemaVersion: '1',
    candidateDigest: journal.newDigest,
    lastGoodDigest: journal.oldDigest,
    operationId: journal.operationId,
  }
}

export function rollbackLaunchState(journal: HandoverJournal): LaunchState {
  return {
    schemaVersion: '1',
    candidateDigest: journal.oldDigest,
    lastGoodDigest: journal.oldDigest,
    operationId: journal.operationId,
  }
}

/** Side effects the handover state machine drives; injected in tests. */
export interface HandoverHost {
  now(): Date
  readJournal(): HandoverJournal | undefined
  writeJournal(journal: HandoverJournal): void
  switchCurrent(journal: HandoverJournal): void
  restoreCurrent(journal: HandoverJournal): void
  restartMainUnit(): Promise<{ readonly ok: boolean; readonly error?: string }>
  waitForConfirmation(timeoutMs: number): Promise<'confirmed' | 'timeout' | 'failed'>
}

export interface HandoverOutcome {
  readonly phase: HandoverPhase
  readonly reason?: string
}

function advance(
  host: HandoverHost,
  journal: HandoverJournal,
  changes: Partial<HandoverJournal>,
): HandoverJournal {
  const next: HandoverJournal = {
    ...journal,
    ...changes,
    updatedAt: host.now().toISOString(),
  }
  host.writeJournal(next)
  return next
}

async function rollbackOnce(
  host: HandoverHost,
  journal: HandoverJournal,
  reason: string,
): Promise<HandoverOutcome> {
  const rolledBack = advance(host, journal, {
    phase: 'rolled-back',
    failure: reason.slice(0, 512),
  })
  host.restoreCurrent(rolledBack)
  const restart = await host.restartMainUnit()
  return {
    phase: 'rolled-back',
    ...(restart.ok ? {} : { reason: restart.error ?? 'old supervisor could not be restarted' }),
  }
}

/**
 * Drive the handover exactly once. Rerunning after `confirmed`/`rolled-back`
 * is a no-op, which is what makes a killed helper safe to resume.
 */
export async function runHandover(host: HandoverHost): Promise<HandoverOutcome> {
  let journal = host.readJournal()
  if (journal === undefined) return { phase: 'failed', reason: 'handover journal is missing' }
  if (journal.phase === 'confirmed') return { phase: 'confirmed' }
  if (journal.phase === 'rolled-back' || journal.phase === 'failed') {
    return { phase: journal.phase }
  }

  if (journal.phase === 'prepared') {
    host.switchCurrent(journal)
    journal = advance(host, journal, { phase: 'switched' })
  }

  const restart = await host.restartMainUnit()
  if (!restart.ok) {
    return rollbackOnce(host, journal, restart.error ?? 'main unit restart failed')
  }
  const wait = await host.waitForConfirmation(journal.startTimeoutMs)
  const latest = host.readJournal() ?? journal
  if (wait === 'confirmed' || latest.phase === 'confirmed') {
    return { phase: 'confirmed' }
  }
  if (latest.phase === 'rolled-back') return { phase: 'rolled-back' }
  return rollbackOnce(host, journal, `new supervisor did not confirm within ${journal.startTimeoutMs}ms`)
}

/** Production host over fixed files plus `systemctl --user`. */
export function createFileHandoverHost(options: {
  readonly supervisorRoot: string
  readonly launchStatePath: string
  readonly unitName?: string
  readonly now?: () => Date
  readonly sleep?: (ms: number) => Promise<void>
}): HandoverHost {
  const now = options.now ?? (() => new Date())
  const unitName = options.unitName ?? DEFAULT_SUPERVISOR_UNIT
  const sleep =
    options.sleep ??
    ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  return {
    now,
    readJournal: () => readHandoverJournal(options.supervisorRoot),
    writeJournal: (journal) => writeHandoverJournal(options.supervisorRoot, journal),
    switchCurrent: (journal) => writeLaunchState(options.launchStatePath, handoverLaunchState(journal)),
    restoreCurrent: (journal) => writeLaunchState(options.launchStatePath, rollbackLaunchState(journal)),
    restartMainUnit: () =>
      new Promise((resolve) => {
        const child = spawn('systemctl', ['--user', 'restart', unitName], {
          stdio: 'ignore',
        })
        child.on('error', (error) => resolve({ ok: false, error: error.message }))
        child.on('exit', (code) =>
          resolve(
            code === 0
              ? { ok: true }
              : { ok: false, error: `systemctl exited with ${String(code)}` },
          ),
        )
      }),
    async waitForConfirmation(timeoutMs) {
      const deadline = now().getTime() + timeoutMs
      for (;;) {
        const journal = readHandoverJournal(options.supervisorRoot)
        if (journal?.phase === 'confirmed') return 'confirmed'
        if (journal?.phase === 'rolled-back' || journal?.phase === 'failed') return 'failed'
        if (now().getTime() > deadline) return 'timeout'
        await sleep(HANDOVER_POLL_INTERVAL_MS)
      }
    },
  }
}

/**
 * The new supervisor confirms from the journal at startup (before/while the
 * maintenance channel dials). A crash after the switch is therefore completed
 * by the next boot, not replayed from a remote command.
 */
export type StartupHandoverAction = 'none' | 'confirmed' | 'rolled-back'

export function reconcileHandoverOnStartup(options: {
  readonly supervisorRoot: string
  readonly launchStatePath: string
  readonly runningDigest: string
  readonly now?: () => Date
}): StartupHandoverAction {
  let journal: HandoverJournal | undefined
  try {
    journal = readHandoverJournal(options.supervisorRoot)
  } catch {
    // A corrupt journal must never stop the stable boot path. Leave it for
    // manual review; boot.sh's own launch-state fallback still applies.
    return 'none'
  }
  if (journal === undefined) return 'none'
  const now = (options.now ?? (() => new Date()))().toISOString()
  if (journal.newDigest === options.runningDigest) {
    if (journal.phase !== 'confirmed' && journal.phase !== 'rolled-back') {
      writeHandoverJournal(options.supervisorRoot, {
        ...journal,
        phase: 'confirmed',
        confirmedAt: now,
        updatedAt: now,
      })
    }
    return 'confirmed'
  }
  if (journal.oldDigest === options.runningDigest) {
    writeLaunchState(options.launchStatePath, rollbackLaunchState(journal))
    if (journal.phase !== 'rolled-back') {
      writeHandoverJournal(options.supervisorRoot, {
        ...journal,
        phase: 'rolled-back',
        failure: journal.failure ?? 'new supervisor did not start; old release restored',
        updatedAt: now,
      })
    }
    return 'rolled-back'
  }
  return 'none'
}

/** Fixed helper source; no argv, environment command or dynamic path input. */
export function renderHandoverHelperScript(options: {
  readonly journalPath: string
  readonly launchStatePath: string
  readonly unitName: string
}): string {
  return `// Generated fixed supervisor handover helper (no arbitrary commands).
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname } from 'node:path'
const JOURNAL = ${JSON.stringify(options.journalPath)}
const LAUNCH_STATE = ${JSON.stringify(options.launchStatePath)}
const UNIT = ${JSON.stringify(options.unitName)}
const POLL_MS = ${HANDOVER_POLL_INTERVAL_MS}
function readJournal() {
  try { return JSON.parse(readFileSync(JOURNAL, 'utf8')) } catch { return undefined }
}
function writeJournal(journal) {
  const text = JSON.stringify({ ...journal, updatedAt: new Date().toISOString() }) + '\\n'
  const temp = JOURNAL + '.tmp-' + process.pid
  const fd = openSync(temp, 'wx', 0o600)
  try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temp, JOURNAL)
  const dirFd = openSync(dirname(JOURNAL), 'r')
  try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
}
function writeLaunchState(journal, candidate, lastGood) {
  const text = '1\\n' + candidate + '\\n' + lastGood + '\\n' + journal.operationId + '\\n'
  const temp = LAUNCH_STATE + '.tmp-' + process.pid
  const fd = openSync(temp, 'wx', 0o600)
  try { writeFileSync(fd, text); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(temp, LAUNCH_STATE)
  const dirFd = openSync(dirname(LAUNCH_STATE), 'r')
  try { fsyncSync(dirFd) } finally { closeSync(dirFd) }
}
function restart() {
  const result = spawnSync('systemctl', ['--user', 'restart', UNIT], { stdio: 'ignore', timeout: 30000 })
  return result.status === 0
}
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
function rollback(journal, reason) {
  const next = { ...journal, phase: 'rolled-back', failure: String(reason).slice(0, 512) }
  writeLaunchState(journal, journal.oldDigest, journal.oldDigest)
  writeJournal(next)
  restart()
  process.exit(0)
}
let journal = readJournal()
if (!journal || journal.phase === 'confirmed' || journal.phase === 'rolled-back') process.exit(0)
if (journal.phase === 'prepared') {
  writeLaunchState(journal, journal.newDigest, journal.oldDigest)
  journal = { ...journal, phase: 'switched' }
  writeJournal(journal)
}
if (!restart()) rollback(journal, 'main unit restart failed')
const deadline = Date.now() + Number(journal.startTimeoutMs)
while (Date.now() < deadline) {
  const current = readJournal()
  if (current && current.phase === 'confirmed') process.exit(0)
  if (current && (current.phase === 'rolled-back' || current.phase === 'failed')) process.exit(0)
  sleep(POLL_MS)
}
rollback(journal, 'new supervisor did not confirm in time')
`
}

/**
 * Start the fixed helper detached. The journal path/unit are embedded in the
 * generated script; no caller input becomes a command.
 */
export function spawnHandoverHelper(options: {
  readonly supervisorRoot: string
  readonly journalPath?: string
  readonly launchStatePath?: string
  readonly unitName?: string
  readonly nodePath?: string
}): { readonly ok: true; readonly pid?: number } | { readonly ok: false; readonly error: string } {
  try {
    const journalPath = options.journalPath ?? handoverJournalPath(options.supervisorRoot)
    const launchStatePath =
      options.launchStatePath ?? join(options.supervisorRoot, 'launch-state')
    const scriptPath = join(options.supervisorRoot, 'run', HANDOVER_HELPER_FILE)
    const script = renderHandoverHelperScript({
      journalPath,
      launchStatePath,
      unitName: options.unitName ?? DEFAULT_SUPERVISOR_UNIT,
    })
    atomicWriteTextFile(scriptPath, script, 0o600)
    const child = spawn(options.nodePath ?? process.execPath, [scriptPath], {
      stdio: 'ignore',
      detached: true,
      env: { ...process.env },
    })
    child.unref()
    return { ok: true, ...(child.pid === undefined ? {} : { pid: child.pid }) }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : 'helper spawn failed' }
  }
}

/** Handover seam used by the supervisor-upgrade executor in tests. */
export interface SupervisorHandoverPort {
  read(): HandoverJournal | undefined
  write(journal: HandoverJournal): void
  startHelper(journal: HandoverJournal): { readonly ok: boolean; readonly error?: string }
  reconcileOnStartup(runningDigest: string): StartupHandoverAction
  remove(): void
}

export function createSupervisorHandoverPort(options: {
  readonly supervisorRoot: string
  readonly launchStatePath: string
  readonly unitName?: string
  readonly now?: () => Date
  readonly startHelper?: typeof spawnHandoverHelper
}): SupervisorHandoverPort {
  const startHelper = options.startHelper ?? spawnHandoverHelper
  return {
    read: () => readHandoverJournal(options.supervisorRoot),
    write: (journal) => writeHandoverJournal(options.supervisorRoot, journal),
    startHelper: (journal) =>
      startHelper({
        supervisorRoot: options.supervisorRoot,
        journalPath: handoverJournalPath(options.supervisorRoot),
        launchStatePath: options.launchStatePath,
        ...(options.unitName === undefined ? {} : { unitName: options.unitName }),
      }),
    reconcileOnStartup: (runningDigest) =>
      reconcileHandoverOnStartup({
        supervisorRoot: options.supervisorRoot,
        launchStatePath: options.launchStatePath,
        runningDigest,
        ...(options.now === undefined ? {} : { now: options.now }),
      }),
    remove: () => removeHandoverJournal(options.supervisorRoot),
  }
}
