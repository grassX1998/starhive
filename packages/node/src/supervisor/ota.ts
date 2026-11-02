/**
 * Device-side OTA upgrade/rollback executors (gateway-plan §7.3, §7.7, §11.1).
 *
 * The executor is deliberately a *thin* state machine over durable facts:
 *
 *   probing → staging → verifying → installing → activating → awaiting_connection
 *
 * Every phase transition is written to the local intent (`supervisor.db`) and
 * reported as a durable `maintenance.event`. Only control may project an
 * operation to `succeeded`; this module reports `awaiting_connection` once the
 * candidate broker is locally healthy.
 *
 * Recovery rules implemented here:
 *   - the activation journal (`oldDigest/newDigest/oldConfig/newConfig/
 *     stateVersion`) is committed with `PRAGMA wal_checkpoint(FULL)` **before**
 *     `launch-state` changes;
 *   - a candidate that does not become locally healthy is rolled back to
 *     last-good **once** (`rolling_back`/`rolled_back`), never in a loop;
 *   - once a candidate has been observed healthy, a later crash is not treated
 *     as "software broken" and is never auto-rolled-back (it may have run work);
 *   - a network-wide outage leaves a locally healthy candidate in
 *     `awaiting_connection`; nothing is switched or rolled back;
 *   - a busy broker stops the operation at `OPERATION_BUSY` unless `force` was
 *     explicit; forced stops mark affected tasks `uncertain` and never replay.
 *
 * Activation path chosen for WP08: the supervisor hot-starts the candidate
 * broker itself and rewrites `supervisor/launch-state` in the same step. A hard
 * reboot therefore boots the candidate supervisor runtime; `boot.sh` falls back
 * to `lastGood` once if it cannot produce a handshake.
 *
 * @module @starhive/node/supervisor/ota
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  statfsSync,
} from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  bootstrapClaimResultSchema,
  type BootstrapClaimResult,
  type BootstrapPublicDescriptor,
  type GatewayErrorCode,
  type MaintenanceOperationKind,
  type MaintenanceProgressPayload,
  type MaintenanceReconcilePayload,
  type OtaOperationState,
} from '@starhive/contracts'
import { BootstrapClientError } from '../bootstrap/errors.js'
import {
  MAX_MANIFEST_BYTES,
  computeReleaseDigest,
  parseReleaseManifest,
  type ReleaseManifest,
} from '../bootstrap/manifest.js'
import type {
  FetchedRelease,
  ReleaseFetchInput,
} from '../bootstrap/release-types.js'
import {
  installRelease,
  installSupervisorRelease,
  readInstalledReleaseManifest,
  restoreRuntimeMutableFiles,
  verifyReleaseTree,
  type MutableFileRestore,
} from '../bootstrap/install.js'
import { atomicWriteJson, readClaimCache, type ClaimCache } from '../bootstrap/state.js'
import {
  BrokerProcess,
  readBootId,
  type BrokerInspection,
  type BrokerOwnershipFacts,
  type BrokerScanResult,
  type BrokerStopOwnedResult,
} from './broker-process.js'
import {
  DEFAULT_HANDOVER_TIMEOUT_MS,
  HANDOVER_JOURNAL_SCHEMA_VERSION,
  createSupervisorHandoverPort,
  type HandoverJournal,
  type SupervisorHandoverPort,
} from './handover.js'
import {
  isSha256Hex,
  parseHandshake,
  readLaunchState,
  readProcessStartTime,
  verifyHandshake,
  writeLaunchState,
  type LaunchState,
} from './launch-state.js'
import { MtlsReleaseFetcher } from './downloads.js'
import {
  OperationRegistry,
  type OperationCommand,
  type OperationEvent,
  type OperationExecutionContext,
  type OperationExecutor,
  type OperationReconcileContext,
  type OperationResult,
} from './operations.js'
import { buildMaintenanceEnvelope } from './maintenance-envelope.js'
import {
  SupervisorStore,
  TERMINAL_INTENT_STATES,
  type SupervisorIntent,
} from './state-store.js'
import { assertTmuxOutsideBrokerCgroup } from './tmux.js'

const ZERO_DIGEST = '0'.repeat(64)
/** v2 adds the durable `rolling_back` sub-step facts; v1 stays readable. */
const JOURNAL_SCHEMA_VERSION = 2
const LEGACY_JOURNAL_SCHEMA_VERSION = 1
export const ROLLBACK_STEPS = [
  'stop_candidate',
  'checkpoint',
  'switch_target',
  'start_last_good',
  'confirm_health',
  'finalize',
] as const
export type RollbackStep = (typeof ROLLBACK_STEPS)[number]
const ROLLBACK_STEP_SET: ReadonlySet<string> = new Set(ROLLBACK_STEPS)
const DISK_MARGIN_BYTES = 256 * 1024 * 1024
export const DEFAULT_BROKER_READY_TIMEOUT_MS = 15_000
export const DEFAULT_QUIESCE_TIMEOUT_MS = 10_000
export const DEFAULT_OTA_STOP_TIMEOUT_MS = 10_000

const NOOP_LOGGER = {
  info: (_message: string, _meta?: unknown) => {},
  warn: (_message: string, _meta?: unknown) => {},
  error: (_message: string, _meta?: unknown) => {},
}
type OtaLogger = typeof NOOP_LOGGER
type OtaCommit = (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void
type OtaEmit = (
  phase: OtaOperationState,
  detail?: string,
  errorCode?: GatewayErrorCode,
  currentDigest?: string | null,
  phaseSeqOverride?: number,
) => void

/** Test/repair hook: facts the OTA executor is allowed to trust locally. */
export interface OtaProbeFacts {
  readonly currentDigest: string | null
  readonly stateVersion: number
  readonly identityGeneration: number
}

/** A broker quiesce either drained or reported why it could not. */
export type QuiesceResult =
  | {
      readonly ok: true
      readonly drained: boolean
      readonly uncertainTaskIds: readonly string[]
      readonly reason?: string
    }
  | { readonly ok: false; readonly busy: boolean; readonly reason: string }

/** Process/DB side effects the executor drives; injected in tests. */
export interface OtaBrokerPort {
  start(
    digest: string,
    nonce: string,
  ): Promise<
    | {
        readonly ok: true
        readonly pid: number
        /** `/proc` starttime and boot id captured right after spawn. */
        readonly startTime?: number
        readonly bootId?: string
      }
    | { readonly ok: false; readonly error: string }
  >
  awaitReady(
    pid: number,
    nonce: string,
    timeoutMs: number,
  ): Promise<
    | { readonly ok: true; readonly stateVersion?: number }
    | { readonly ok: false; readonly code: string }
  >
  quiesce(timeoutMs: number): Promise<QuiesceResult>
  stop(options: {
    readonly force: boolean
    readonly timeoutMs?: number
  }): Promise<{ readonly stopped: boolean; readonly forced: boolean }>
  checkpoint(): Promise<void>
  markUncertain(taskIds: readonly string[]): Promise<void>
  running(): boolean
  pid(): number | undefined
  /** P2: prove a broker from a previous supervisor run is still ours. */
  inspectOwned?(facts: BrokerOwnershipFacts): Promise<BrokerInspection>
  /** P2: bounded nonce scan when the crash preceded the PID commit. */
  scanOwned?(options: {
    readonly nonce: string
    readonly digest: string
    readonly bootId?: string
  }): Promise<BrokerScanResult>
  /** P2: stop only an owned process; never signal an unproven PID. */
  stopOwned?(
    facts: BrokerOwnershipFacts,
    options: { readonly force?: boolean; readonly timeoutMs?: number },
  ): Promise<BrokerStopOwnedResult>
}

/** Persisted activation journal (lives in `supervisor_intent.journal`). */
export interface ActivationJournal {
  schemaVersion: number
  [key: string]: unknown
  phase: string
  /** Identity of the operation this journal belongs to (v2). */
  operationId?: string
  requestHash?: string
  deviceId?: string
  enrollmentId?: string
  deadline?: string
  force?: boolean
  probe?: Record<string, unknown>
  oldDigest?: string
  newDigest?: string
  oldConfig?: Record<string, unknown>
  newConfig?: Record<string, unknown>
  stateVersion?: number
  stagingRoot?: string
  manifestDigest?: string
  quiesced?: boolean
  switched?: boolean
  switchedAt?: string
  /**
   * Candidate start intent is durable *before* the spawn. These fields make a
   * crash between spawn and the PID commit recoverable by nonce.
   */
  candidateStartNonce?: string
  candidateStartBootId?: string
  candidateStartAttemptAt?: string
  candidateStarted?: boolean
  candidatePid?: number
  candidateNonce?: string
  candidateStartTime?: number
  candidateBootId?: string
  candidateActivated?: boolean
  candidateReadyAt?: string
  /**
   * Health criterion actually used for the candidate, with its positive
   * source probe. Only a release whose launcher source verifiably lacks the
   * ready-marker capability is accepted on the legacy criterion.
   */
  candidateHealth?: Record<string, unknown>
  /** Health criterion used when re-confirming last-good during rolling_back. */
  rollbackHealth?: Record<string, unknown>
  /** Durable `rolling_back` sub-step machine (v2). */
  rollbackAttempted?: boolean
  rollbackReason?: string
  rollbackStep?: RollbackStep
  rollbackTargetDigest?: string
  rollbackTargetManifestDigest?: string
  candidateStoppedAt?: string
  checkpointedAt?: string
  rollbackNonce?: string
  rollbackBootId?: string
  rollbackPid?: number
  rollbackStartTime?: number
  rollbackStartedAt?: string
  rollbackHealthyAt?: string
  rolledBack?: boolean
  rolledBackAt?: string
  busy?: boolean
  busyReason?: string
  uncertainTasks?: boolean
  uncertainTaskIds?: readonly string[]
  handoverPhase?: string
  helperStarted?: boolean
  helperPid?: number
  failure?: { readonly stage: string; readonly code: string; readonly detail: string }
  result?: string
  updatedAt?: string
}

export class OtaError extends Error {
  readonly code: GatewayErrorCode
  readonly stage: string
  /** True once a local side effect exists and manual resolution may be needed. */
  readonly recovery: boolean

  constructor(
    code: GatewayErrorCode,
    stage: string,
    message: string = code,
    recovery = false,
  ) {
    super(message)
    this.name = 'OtaError'
    this.code = code
    this.stage = stage
    this.recovery = recovery
  }
}

export interface OtaLifecycleOptions {
  /** Broker root (`$HOME/.local/share/starhive-broker`). */
  readonly dataDir: string
  /** `dataDir/supervisor`; owns launch-state and run markers. */
  readonly supervisorRoot: string
  readonly store: SupervisorStore
  readonly deviceId: string
  readonly enrollmentId: string
  readonly fetcher?: (input: ReleaseFetchInput) => Promise<FetchedRelease>
  readonly broker?: OtaBrokerPort
  readonly brokerProcess?: BrokerProcess
  readonly probe?: () => OtaProbeFacts
  /** Durable event sink used for restart/reconcile paths (handler paths pass one). */
  readonly emitEvent?: (
    intent: SupervisorIntent,
    event: Parameters<OperationExecutionContext['emitEvent']>[0],
  ) => void
  /** Volatile `maintenance.progress` sink (never enters the durable inbox). */
  readonly sendProgress?: (payload: MaintenanceProgressPayload) => void
  readonly progressThrottleMs?: number
  readonly diskAvailable?: (path: string) => number
  readonly tmuxCheck?: () => { readonly ok: true } | { readonly ok: false; readonly code: string }
  readonly now?: () => Date
  readonly sleep?: (ms: number) => Promise<void>
  /** Kernel boot id used to prove a recorded broker cannot be from this boot. */
  readonly bootId?: () => string | undefined
  readonly readyTimeoutMs?: number
  readonly quiesceTimeoutMs?: number
  readonly stopTimeoutMs?: number
  readonly logger?: OtaLogger
  /** Test seam: minimum free bytes required before staging. */
  readonly diskMarginBytes?: number
  /** Independent supervisor upgrade (§7.4/§13). */
  readonly supervisorDigest?: () => string | null
  readonly handover?: SupervisorHandoverPort
  readonly handoverTimeoutMs?: number
  /** Durable terminal-result sink used by resume/reconcile paths. */
  readonly emitResult?: (
    intent: SupervisorIntent,
    result: Parameters<OperationExecutionContext['emitResult']>[0],
  ) => void
  /**
   * P2: atomically commit a terminal rollback state, its durable result
   * envelope and the mutation-lock release. Returning `false` means another
   * holder/sequence interfered, so the caller must fail closed.
   */
  readonly finalizeResult?: (args: {
    readonly operationId: string
    readonly state: string
    readonly phaseSeq: number
    readonly journal: Readonly<Record<string, unknown>>
    readonly result: OperationResult
  }) => boolean
  /**
   * P2: the same atomic close for a terminal reconcile noticed locally (the
   * target broker became active). The terminal event envelope, intent state
   * and mutation-lock release commit in one transaction; a crash can no
   * longer leave a succeeded intent that is never unlocked.
   */
  readonly finalizeEvent?: (args: {
    readonly operationId: string
    readonly state: string
    readonly phaseSeq: number
    readonly journal: Readonly<Record<string, unknown>>
    readonly event: OperationEvent
  }) => boolean
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function freshJournal(intent: SupervisorIntent): ActivationJournal {
  return { schemaVersion: JOURNAL_SCHEMA_VERSION, phase: intent.state }
}

/** A journal that cannot be read safely must fail closed, never be re-invented. */
export interface JournalReadResult {
  readonly journal: ActivationJournal
  readonly problem?: { readonly code: string; readonly detail: string }
}

function journalHasOtaFacts(raw: Readonly<Record<string, unknown>>): boolean {
  return [
    'phase',
    'oldDigest',
    'newDigest',
    'stagingRoot',
    'switched',
    'candidateStarted',
    'candidateStartNonce',
    'rollbackAttempted',
    'helperStarted',
  ].some((key) => key in raw)
}

/**
 * Read the activation journal.
 *
 * - unknown schema versions never fall back to empty defaults;
 * - v1 journals are migrated in memory; a v1 `rolling_back` journal is only
 *   recoverable when it crashed before any launch-state switch (facts uniquely
 *   identify the candidate to stop). A v1 journal that already switched has no
 *   last-good PID/nonce, so the startup window cannot be proven and it becomes
 *   `recovery_required`.
 */
export function readJournal(intent: SupervisorIntent): JournalReadResult {
  const raw = intent.journal
  const keys = Object.keys(raw)
  if (keys.length === 0) return { journal: freshJournal(intent) }
  const version = raw.schemaVersion
  if (version === undefined) {
    if (!journalHasOtaFacts(raw) && (intent.state === 'accepted' || intent.state === 'probing')) {
      return { journal: freshJournal(intent) }
    }
    return {
      journal: freshJournal(intent),
      problem: {
        code: 'JOURNAL_SCHEMA_UNKNOWN',
        detail: 'activation journal has no supported schemaVersion',
      },
    }
  }
  if (version === LEGACY_JOURNAL_SCHEMA_VERSION) {
    return migrateJournalV1(intent, raw)
  }
  if (version !== JOURNAL_SCHEMA_VERSION) {
    return {
      journal: freshJournal(intent),
      problem: {
        code: 'JOURNAL_SCHEMA_UNSUPPORTED',
        detail: `activation journal schemaVersion ${String(version)} is not supported`,
      },
    }
  }
  if (
    raw.rollbackStep !== undefined &&
    (typeof raw.rollbackStep !== 'string' || !ROLLBACK_STEP_SET.has(raw.rollbackStep))
  ) {
    return {
      journal: freshJournal(intent),
      problem: {
        code: 'JOURNAL_STEP_INVALID',
        detail: `unknown rollbackStep ${String(raw.rollbackStep)}`,
      },
    }
  }
  return { journal: { ...(raw as unknown as ActivationJournal), phase: intent.state } }
}

function migrateJournalV1(
  intent: SupervisorIntent,
  raw: Readonly<Record<string, unknown>>,
): JournalReadResult {
  const journal = {
    ...(raw as unknown as ActivationJournal),
    schemaVersion: JOURNAL_SCHEMA_VERSION,
    phase: intent.state,
  } as ActivationJournal
  if (raw.rollbackAttempted !== true) return { journal }
  const oldDigest = raw.oldDigest
  const newDigest = raw.newDigest
  if (!isSha256Hex(oldDigest) || !isSha256Hex(newDigest)) {
    return {
      journal,
      problem: {
        code: 'JOURNAL_ROLLBACK_FACTS_MISSING',
        detail: 'legacy rolling_back journal lacks old/new digests',
      },
    }
  }
  journal.rollbackTargetDigest = oldDigest
  if (raw.rolledBack === true) {
    // v1 switched launch-state and started the last-good broker without
    // persisting its nonce/PID. Whether that process is alive cannot be proven.
    return {
      journal,
      problem: {
        code: 'JOURNAL_ROLLBACK_UNRECOVERABLE',
        detail: 'legacy rolling_back journal already switched and has no last-good process facts',
      },
    }
  }
  if (raw.switched === true && raw.candidateStarted !== true) {
    // v1 committed the switch before starting the candidate but recorded no
    // spawn intent. An orphan candidate may exist; it cannot be identified.
    return {
      journal,
      problem: {
        code: 'JOURNAL_ROLLBACK_UNRECOVERABLE',
        detail: 'legacy rolling_back journal crashed in the unrecorded candidate spawn window',
      },
    }
  }
  journal.rollbackStep = 'stop_candidate'
  return { journal }
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/** Recursive regular-file listing; symlinks/special files are refused. */
function listReleaseFiles(root: string, prefix = '', out: string[] = []): string[] {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
    const full = join(root, relative)
    const stat = lstatSync(full)
    if (stat.isSymbolicLink()) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'rollback target release contains a symlink',
      )
    }
    if (stat.isDirectory()) {
      listReleaseFiles(root, relative, out)
    } else if (stat.isFile()) {
      if (relative !== 'manifest.json') out.push(relative)
    } else {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'rollback target release contains a special file',
      )
    }
  }
  return out.sort()
}

function mapErrorCode(error: unknown, stage: string): GatewayErrorCode {
  if (error instanceof OtaError) return error.code
  if (error instanceof BootstrapClientError) {
    if (error.code === 'ARTIFACT_FORBIDDEN') return 'RECOVERY_REQUIRED'
    if (error.code === 'DOWNLOAD_DEADLINE_EXCEEDED') return 'RECOVERY_REQUIRED'
    return 'INTERNAL'
  }
  void stage
  return 'INTERNAL'
}

function errorDetail(error: unknown): string {
  if (error instanceof OtaError) return error.message.slice(0, 512)
  if (error instanceof BootstrapClientError) return error.message.slice(0, 512)
  if (error instanceof Error) return error.message.slice(0, 512)
  return 'unknown error'
}

/** Event/journal summary of runtime-mutated files restored from snapshot. */
function restoreSummary(restored: readonly MutableFileRestore[]): string {
  return restored
    .map((file) => `${file.path} ${file.beforeSha256 ?? 'missing'}->${file.afterSha256}`)
    .join(', ')
}

/**
 * Wait for the broker's own ready marker (`pid/starttime/nonce`) to prove it
 * is not merely spawned but running with the nonce we handed it. This is the
 * same local health handshake OTA uses before switching releases; the service
 * uses it before recording a rollback compatibility baseline.
 *
 * A ready broker also reports the schema version of its own store as the
 * fourth marker line. Only that runtime fact may seed the compatibility
 * baseline: the supervisor never opens the broker's `node.db`.
 */
export async function awaitBrokerReady(options: {
  readonly readyPath: string
  readonly pid: number
  readonly nonce: string
  readonly timeoutMs: number
  readonly sleep?: (ms: number) => Promise<void>
}): Promise<
  | { readonly ok: true; readonly stateVersion?: number }
  | { readonly ok: false; readonly code: string }
> {
  const sleep = options.sleep ?? defaultSleep
  const deadline = Date.now() + options.timeoutMs
  for (;;) {
    try {
      const handshake = parseHandshake(readFileSync(options.readyPath, 'utf8'))
      const verdict = verifyHandshake({
        handshake,
        expectedNonce: options.nonce,
        expectedPid: options.pid,
      })
      if (verdict.ok) {
        return {
          ok: true,
          ...(handshake.stateVersion === undefined
            ? {}
            : { stateVersion: handshake.stateVersion }),
        }
      }
    } catch {
      // A missing/partial ready marker is not health yet.
    }
    if (Date.now() > deadline) return { ok: false, code: 'BROKER_NOT_READY' }
    await sleep(25)
  }
}

/**
 * Hot-start broker controller. The managed tmux unit is never touched here;
 * only the broker child process is stopped/started.
 */
export function createOtaBrokerPort(options: {
  readonly dataDir: string
  readonly supervisorRoot: string
  readonly broker?: BrokerProcess
  readonly extraEnv?: NodeJS.ProcessEnv
  readonly stopTimeoutMs?: number
  readonly sleep?: (ms: number) => Promise<void>
  readonly logger?: OtaLogger
}): OtaBrokerPort {
  const logger = options.logger ?? NOOP_LOGGER
  const sleep = options.sleep ?? defaultSleep
  const readyPath = join(options.supervisorRoot, 'run', 'broker-ready')
  const quiesceSocket = join(options.supervisorRoot, 'run', 'broker-quiesce.sock')
  let broker = options.broker
  const processFor = (): BrokerProcess => {
    broker ??= new BrokerProcess({
      command: join(options.dataDir, 'releases', ZERO_DIGEST, 'runtime', 'launcher', 'run.sh'),
      ...(options.extraEnv === undefined ? {} : { env: options.extraEnv }),
      ...(options.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: options.stopTimeoutMs }),
      logger: options.logger,
    })
    return broker
  }
  const commandFor = (digest: string): string =>
    join(options.dataDir, 'releases', digest, 'runtime', 'launcher', 'run.sh')

  return {
    async start(digest, nonce) {
      rmSync(readyPath, { force: true })
      const result = await processFor().start(commandFor(digest), {
        STARHIVE_BROKER_NONCE: nonce,
        ...(options.extraEnv ?? {}),
      })
      if (!result.ok) return result
      // Capture the process identity immediately: a later supervisor run needs
      // it to prove ownership before killing or adopting this PID.
      const startTime = readProcessStartTime(result.pid)
      const bootId = readBootId()
      return {
        ok: true,
        pid: result.pid,
        ...(startTime === undefined ? {} : { startTime }),
        ...(bootId === undefined ? {} : { bootId }),
      }
    },
    async awaitReady(pid, nonce, timeoutMs) {
      return awaitBrokerReady({ readyPath, pid, nonce, timeoutMs, sleep })
    },
    async quiesce(timeoutMs) {
      if (!processFor().running) {
        return { ok: true, drained: true, uncertainTaskIds: [] }
      }
      if (!existsSync(quiesceSocket)) {
        // Older broker: the drain request falls through to a graceful stop.
        return { ok: true, drained: true, uncertainTaskIds: [] }
      }
      return new Promise<QuiesceResult>((resolve) => {
        let buffer = ''
        const socket = connect(quiesceSocket)
        const timer = setTimeout(() => {
          socket.destroy()
          resolve({ ok: false, busy: true, reason: 'quiesce request timed out' })
        }, timeoutMs)
        timer.unref?.()
        socket.setEncoding('utf8')
        socket.on('connect', () => socket.write(`${JSON.stringify({ op: 'quiesce' })}\n`))
        socket.on('data', (chunk: string) => {
          buffer += chunk
          const newline = buffer.indexOf('\n')
          if (newline < 0) return
          clearTimeout(timer)
          socket.end()
          try {
            const reply = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>
            if (reply.ok === false) {
              resolve({
                ok: false,
                busy: reply.busy === true,
                reason: String(reply.reason ?? 'broker refused to quiesce').slice(0, 256),
              })
              return
            }
            const tasks = Array.isArray(reply.uncertainTaskIds)
              ? reply.uncertainTaskIds.filter((id): id is string => typeof id === 'string')
              : []
            resolve({
              ok: true,
              drained: reply.drained !== false,
              uncertainTaskIds: tasks,
              ...(typeof reply.reason === 'string' ? { reason: reply.reason } : {}),
            })
          } catch {
            resolve({ ok: false, busy: true, reason: 'quiesce reply is not JSON' })
          }
        })
        socket.on('error', () => {
          clearTimeout(timer)
          resolve({ ok: false, busy: true, reason: 'quiesce socket error' })
        })
      })
    },
    async stop(stopOptions) {
      const result = await processFor().stop({
        force: stopOptions.force,
        ...(stopOptions.timeoutMs === undefined ? {} : { timeoutMs: stopOptions.timeoutMs }),
      })
      return result
    },
    async checkpoint() {
      const database = join(options.dataDir, 'state', 'node.db')
      if (!existsSync(database)) return
      // The broker is stopped, so the supervisor may checkpoint its WAL without
      // becoming a second writer of a live database.
      const db = new DatabaseSync(database)
      try {
        db.exec('PRAGMA wal_checkpoint(FULL)')
      } finally {
        db.close()
      }
    },
    async markUncertain(taskIds) {
      if (taskIds.length === 0) return
      // The broker owns its task ledger; this is a best-effort notification.
      logger.warn('[starhive-supervisor] tasks marked uncertain after forced stop', {
        count: taskIds.length,
      })
    },
    async inspectOwned(facts) {
      return processFor().inspectOwned(facts)
    },
    async scanOwned(scan) {
      return processFor().scanOwned({
        nonce: scan.nonce,
        releaseDir: join(options.dataDir, 'releases', scan.digest),
        ...(scan.bootId === undefined ? {} : { bootId: scan.bootId }),
      })
    },
    async stopOwned(facts, stopOptions) {
      return processFor().stopOwned(facts, stopOptions)
    },
    running() {
      return broker?.running ?? false
    },
    pid() {
      return broker?.pid
    },
  }
}

/** Upgrade/rollback state machine. */
export class OtaLifecycle {
  readonly registry: OperationRegistry
  readonly #options: OtaLifecycleOptions
  readonly #logger: OtaLogger
  readonly #broker: OtaBrokerPort
  readonly #fetcher: (input: ReleaseFetchInput) => Promise<FetchedRelease>
  readonly #now: () => Date
  readonly #sleep: (ms: number) => Promise<void>
  readonly #launchStatePath: string
  readonly #handover: SupervisorHandoverPort
  #progressContext: { readonly operationId: string; readonly phaseSeq: number } | undefined
  #lastProgressAt: number | undefined

  constructor(options: OtaLifecycleOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#now = options.now ?? (() => new Date())
    this.#sleep = options.sleep ?? defaultSleep
    this.#launchStatePath = join(options.supervisorRoot, 'launch-state')
    this.#handover =
      options.handover ??
      createSupervisorHandoverPort({
        supervisorRoot: options.supervisorRoot,
        launchStatePath: this.#launchStatePath,
        ...(options.now === undefined ? {} : { now: options.now }),
      })
    this.#broker =
      options.broker ??
      createOtaBrokerPort({
        dataDir: options.dataDir,
        supervisorRoot: options.supervisorRoot,
        ...(options.brokerProcess === undefined ? {} : { broker: options.brokerProcess }),
        ...(options.stopTimeoutMs === undefined ? {} : { stopTimeoutMs: options.stopTimeoutMs }),
        sleep: this.#sleep,
        logger: this.#logger,
      })
    const downloader = new MtlsReleaseFetcher({
      logger: this.#logger,
      onProgress: (progress) => this.#reportProgress(progress),
    })
    this.#fetcher = options.fetcher ?? ((input) => downloader.fetch(input))
    this.registry = new OperationRegistry([
      this.#executor('upgrade'),
      this.#executor('rollback'),
      this.#executor('supervisor-upgrade'),
    ])
  }

  #executor(kind: MaintenanceOperationKind): OperationExecutor {
    return {
      kind,
      execute: (command, context) => this.#run(kind, command, context),
      resume: (intent, context) => this.#resumeIntent(intent, context),
      // One reconcile pass handles every OTA intent; registering it on both
      // kinds would run it twice for the same snapshot.
      ...(kind === 'upgrade' ? { reconcile: (context) => this.#reconcile(context) } : {}),
    }
  }

  /** Re-run a persisted, non-terminal intent after a supervisor restart. */
  async resumeIntent(intent: SupervisorIntent): Promise<void> {
    const executor = this.registry.executor(intent.kind)
    if (executor?.resume === undefined) return
    const current = this.#options.store.getIntent(intent.operationId)
    if (current === undefined || TERMINAL_INTENT_STATES.has(current.state)) return
    await executor.resume(current, this.#contextFor(current))
  }

  /** Local repair hook: continue a busy activation with an explicit force. */
  async forceOperation(operationId: string): Promise<boolean> {
    const intent = this.#options.store.getIntent(operationId)
    if (intent === undefined || TERMINAL_INTENT_STATES.has(intent.state)) return false
    const executor = this.registry.executor(intent.kind)
    if (executor?.resume === undefined) return false
    const read = readJournal(intent)
    if (read.problem !== undefined) return false
    const journal = read.journal
    journal.force = true
    this.#options.store.recordIntentPhase(intent.operationId, intent.state, intent.phaseSeq, journal)
    const refreshed = this.#options.store.getIntent(operationId)
    if (refreshed === undefined) return false
    await executor.resume(refreshed, this.#contextFor(refreshed))
    return true
  }

  async reconcile(payload: MaintenanceReconcilePayload): Promise<void> {
    await this.registry.reconcile({
      store: this.#options.store,
      payload,
      intents: this.#options.store.activeIntents(),
      emitEvent: (event, intent) => this.#emit(intent, event),
      commit: (intent, state, phaseSeq, journal, options) =>
        this.#commit(
          intent.operationId,
          state,
          phaseSeq,
          journal as unknown as ActivationJournal,
          options?.durable,
        ),
    })
  }

  // -------------------------------------------------------------------------
  // command entry
  // -------------------------------------------------------------------------

  async #resumeIntent(
    intent: SupervisorIntent,
    context: OperationExecutionContext,
  ): Promise<void> {
    const command: OperationCommand = {
      operationId: intent.operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      expectedCurrentDigest: intent.expectedCurrentDigest,
      targetDigest: intent.targetDigest,
      manifestDigest: intent.manifestDigest,
      expectedStateVersion: intent.expectedStateVersion,
      identityGeneration: intent.identityGeneration,
    }
    await this.#runResult(intent.kind, command, context)
  }

  async #run(
    kind: MaintenanceOperationKind,
    command: OperationCommand,
    context: OperationExecutionContext,
  ): Promise<void> {
    await this.#runResult(kind, command, context)
  }

  async #runResult(
    kind: MaintenanceOperationKind,
    command: OperationCommand,
    context: OperationExecutionContext,
  ): Promise<void> {
    const intent = this.#options.store.getIntent(command.operationId) ?? context.intent
    if (TERMINAL_INTENT_STATES.has(intent.state)) return
    const read = readJournal(intent)
    if (read.problem !== undefined) {
      if (intent.state === 'recovery_required') return
      this.#enterRecoveryRequiredFromJournal(command.operationId, intent, read.problem, context)
      return
    }
    // A recovery gate is explicit: restart/reconcile must never guess past it.
    if (intent.state === 'recovery_required') return
    const journal = read.journal
    if (command.deadline !== undefined) journal.deadline = command.deadline
    if (command.force === true) journal.force = true
    if (journal.deadline === undefined) {
      journal.deadline = new Date(this.#now().getTime() + 24 * 60 * 60 * 1_000).toISOString()
    }
    let phaseSeq = intent.phaseSeq
    const commit = (
      state: string,
      extra?: Partial<ActivationJournal>,
      durable = false,
    ): void => {
      if (extra !== undefined) Object.assign(journal, extra)
      journal.phase = state
      journal.updatedAt = this.#now().toISOString()
      // Direct step commits also advance the row; always derive the next
      // sequence from the store so phaseSeq stays monotonic across both paths.
      phaseSeq = (this.#options.store.getIntent(command.operationId)?.phaseSeq ?? phaseSeq) + 1
      this.#commit(command.operationId, state, phaseSeq, journal, durable)
    }
    const emit = (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
      phaseSeqOverride?: number,
    ): void => {
      context.emitEvent({
        phase,
        phaseSeq: phaseSeqOverride ?? phaseSeq,
        ...(detail === undefined ? {} : { detail: detail.slice(0, 512) }),
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(currentDigest === undefined ? {} : { currentDigest }),
        ...(journal.stateVersion === undefined ? {} : { stateVersion: journal.stateVersion }),
      })
    }

    try {
      if (intent.state === 'rolling_back') {
        await this.#resumeRollback(command, journal, commit, emit)
      } else if (kind === 'upgrade') {
        await this.#upgrade(command, journal, intent.state, commit, emit)
      } else if (kind === 'supervisor-upgrade') {
        await this.#supervisorUpgrade(command, journal, intent.state, commit, emit)
      } else {
        await this.#rollback(command, journal, intent.state, commit, emit)
      }
    } catch (error) {
      this.#handleFailure(kind, command.operationId, journal, intent.state, error, commit, emit)
    }
  }

  /** Persist an unreadable journal as a recovery gate, preserving its bytes. */
  #enterRecoveryRequiredFromJournal(
    operationId: string,
    intent: SupervisorIntent,
    problem: { readonly code: string; readonly detail: string },
    context: OperationExecutionContext,
  ): void {
    const journal = { ...intent.journal } as ActivationJournal
    if (typeof journal.schemaVersion !== 'number') {
      journal.schemaVersion = JOURNAL_SCHEMA_VERSION
    }
    journal.phase = 'recovery_required'
    journal.result = 'recovery_required'
    journal.failure = { stage: 'journal', code: problem.code, detail: problem.detail }
    journal.updatedAt = this.#now().toISOString()
    const phaseSeq = intent.phaseSeq + 1
    this.#commit(operationId, 'recovery_required', phaseSeq, journal, true)
    context.emitEvent({
      phase: 'recovery_required',
      phaseSeq,
      errorCode: 'RECOVERY_REQUIRED',
      detail: problem.detail.slice(0, 512),
    })
  }

  // -------------------------------------------------------------------------
  // upgrade
  // -------------------------------------------------------------------------

  async #upgrade(
    command: OperationCommand,
    journal: ActivationJournal,
    state: string,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
  ): Promise<void> {
    const target = command.targetDigest
    if (target === null || !isSha256Hex(target)) {
      throw new OtaError('INTERNAL', 'probing', 'upgrade command has no target digest')
    }

    if (state === 'accepted' || state === 'probing') {
      const probe = this.#probeUpgrade(command, target)
      journal.oldDigest = probe.currentDigest
      journal.newDigest = target
      journal.stateVersion = probe.stateVersion
      journal.probe = probe as unknown as Record<string, unknown>
      commit('staging', { probe: journal.probe })
      emit('staging', 'probing complete; staging release')
    }

    if (journal.phase === 'staging') {
      const fetched = await this.#stage(command, journal)
      journal.stagingRoot = fetched.rootDir
      commit('verifying', { stagingRoot: fetched.rootDir })
      emit('verifying', 'release downloaded; verifying manifest and tree')
    }

    if (journal.phase === 'verifying') {
      const manifest = this.#verifyFetched(command, target, journal)
      // `installRelease` publishes the canonical manifest atomically with the
      // tree, so a rollback never depends on a separate post-install write.
      installRelease(this.#options.dataDir, journal.stagingRoot as string, manifest)
      journal.manifestDigest = manifest.releaseDigest
      commit('installing', { manifestDigest: manifest.releaseDigest })
      emit('installing', 'release published under releases/<digest>')
    }

    if (journal.phase === 'installing' || journal.phase === 'activating') {
      if (journal.oldDigest === undefined) journal.oldDigest = this.#currentDigest() ?? ''
      if (journal.newDigest === undefined) journal.newDigest = target
      if (journal.stateVersion === undefined) {
        journal.stateVersion = this.#probeFacts().stateVersion
      }
      if (journal.oldConfig === undefined) {
        journal.oldConfig = this.#configSnapshot(journal.oldDigest)
        journal.newConfig = {
          brokerCommand: this.#brokerCommand(target),
          releaseDigest: target,
        }
      }
      if (journal.phase !== 'activating') {
        // Activation journal first, durable, then anything that changes the device.
        commit('activating', {}, true)
        emit('activating', 'activation journal committed; quiescing broker')
      }
      await this.#activate({
        kind: 'upgrade',
        command,
        journal,
        commit,
        emit,
      })
    }
  }

  // -------------------------------------------------------------------------
  // supervisor-upgrade (§7.4/§13)
  // -------------------------------------------------------------------------

  async #supervisorUpgrade(
    command: OperationCommand,
    journal: ActivationJournal,
    state: string,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
  ): Promise<void> {
    const target = command.targetDigest
    if (target === null || !isSha256Hex(target)) {
      throw new OtaError('INTERNAL', 'probing', 'supervisor-upgrade has no target digest')
    }
    let handover = this.#handover.read()
    if (handover !== undefined && handover.operationId !== command.operationId) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'probing',
        'another supervisor handover is still pending',
        true,
      )
    }

    // Restart/reconnect path: the handover journal is the local truth.
    if (handover !== undefined) {
      const running = this.#supervisorDigest()
      if (
        handover.newDigest === target &&
        (handover.phase === 'confirmed' || running === target)
      ) {
        if (handover.phase !== 'confirmed') {
          const nowIso = this.#now().toISOString()
          handover = {
            ...handover,
            phase: 'confirmed',
            confirmedAt: nowIso,
            updatedAt: nowIso,
          }
          this.#handover.write(handover)
        }
        this.#options.store.setMeta('supervisorDigest', target)
        if (state !== 'awaiting_connection') {
          journal.handoverPhase = 'confirmed'
          commit('awaiting_connection', {}, true)
          emit(
            'awaiting_connection',
            'new supervisor is locally ready; waiting for maintenance reconcile',
            undefined,
            this.#currentDigest(),
          )
        }
        return
      }
      if (handover.phase === 'rolled-back') {
        this.#options.store.setMeta('supervisorDigest', handover.oldDigest)
        journal.handoverPhase = 'rolled-back'
        journal.result = 'rolled_back'
        // Keep the intent active until the maintenance reconnect, so control
        // receives the terminal fact even when the restart lost the response.
        commit('awaiting_connection', {}, true)
        emit(
          'awaiting_connection',
          handover.failure ?? 'supervisor handover rolled back to the previous release',
          undefined,
          this.#currentDigest(),
        )
        return
      }
      if (handover.phase === 'failed') {
        this.#options.store.releaseMutationLock(command.operationId)
        throw new OtaError(
          'RECOVERY_REQUIRED',
          'activating',
          handover.failure ?? 'supervisor handover failed',
          true,
        )
      }
    }

    if (state === 'accepted' || state === 'probing') {
      const current = this.#supervisorDigest()
      if (current === null) {
        throw new OtaError(
          'RECOVERY_REQUIRED',
          'probing',
          'running supervisor digest is unknown',
          true,
        )
      }
      if (
        command.expectedCurrentDigest !== null &&
        command.expectedCurrentDigest !== current
      ) {
        throw new OtaError(
          'OPERATION_CONFLICT',
          'probing',
          'expected current supervisor digest does not match the running supervisor',
        )
      }
      if (target === current) {
        throw new OtaError(
          'OPERATION_CONFLICT',
          'probing',
          'target supervisor release is already current',
        )
      }
      journal.oldDigest = current
      journal.newDigest = target
      journal.stateVersion = this.#probeFacts().stateVersion
      journal.probe = { currentSupervisorDigest: current }
      commit('staging', { probe: journal.probe })
      emit('staging', 'probing complete; staging the supervisor release')
    }

    if (journal.phase === 'staging') {
      const fetched = await this.#stage(command, journal)
      journal.stagingRoot = fetched.rootDir
      commit('verifying', { stagingRoot: fetched.rootDir })
      emit('verifying', 'supervisor release downloaded; verifying manifest and runtime tree')
    }

    if (journal.phase === 'verifying') {
      const root = journal.stagingRoot
      if (root === undefined) {
        throw new OtaError('INTERNAL', 'verifying', 'staging root is missing')
      }
      const manifest = this.#verifyFetched(command, target, journal)
      installSupervisorRelease(this.#options.supervisorRoot, root, manifest)
      journal.manifestDigest = manifest.releaseDigest
      commit('installing', { manifestDigest: manifest.releaseDigest })
      emit('installing', 'supervisor runtime published under supervisor/releases/<digest>')
    }

    if (journal.phase === 'installing' || journal.phase === 'activating') {
      if (journal.oldDigest === undefined) {
        journal.oldDigest = this.#supervisorDigest() ?? ''
      }
      if (journal.newDigest === undefined) journal.newDigest = target
      if (journal.phase !== 'activating') {
        handover = this.#ensureHandoverJournal(command, journal, target)
        journal.handoverPhase = handover.phase
        commit('activating', {}, true)
        emit('activating', 'handover journal committed durably; starting the fixed helper')
      }
      await this.#activateSupervisor(command, journal, commit, emit)
    }
  }

  #ensureHandoverJournal(
    command: OperationCommand,
    journal: ActivationJournal,
    target: string,
  ): HandoverJournal {
    const existing = this.#handover.read()
    if (existing !== undefined) return existing
    const nowIso = this.#now().toISOString()
    const handover: HandoverJournal = {
      schemaVersion: HANDOVER_JOURNAL_SCHEMA_VERSION,
      operationId: command.operationId,
      oldDigest: journal.oldDigest as string,
      newDigest: target,
      startTimeoutMs: this.#handoverTimeout(),
      phase: 'prepared',
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.#handover.write(handover)
    return handover
  }

  async #activateSupervisor(
    command: OperationCommand,
    journal: ActivationJournal,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
  ): Promise<void> {
    const handover = this.#handover.read()
    if (handover === undefined || handover.operationId !== command.operationId) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'activating',
        'handover journal disappeared or belongs to another operation',
        true,
      )
    }
    if (handover.phase === 'switched' && journal.helperStarted === true) {
      // The helper owns the switch/restart from here. The next supervisor
      // startup reads the journal and either confirms or restores the old one.
      return
    }
    if (journal.helperStarted === true) return
    const started = this.#handover.startHelper(handover)
    if (!started.ok) {
      journal.helperStarted = false
      journal.failure = {
        stage: 'activating',
        code: 'RECOVERY_REQUIRED',
        detail: (started.error ?? 'handover helper could not start').slice(0, 512),
      }
      this.#handover.remove()
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'activating',
        journal.failure.detail,
      )
    }
    journal.helperStarted = true
    journal.helperPid = undefined
    journal.handoverPhase = handover.phase
    commit('activating', {}, true)
    emit(
      'activating',
      'fixed handover helper started; the main unit will restart into the new supervisor',
      undefined,
      this.#currentDigest(),
    )
  }

  #supervisorDigest(): string | null {
    if (this.#options.supervisorDigest !== undefined) return this.#options.supervisorDigest()
    const meta = this.#options.store.getMeta('supervisorDigest')
    return meta !== undefined && isSha256Hex(meta) ? meta : null
  }

  #handoverTimeout(): number {
    return this.#options.handoverTimeoutMs ?? DEFAULT_HANDOVER_TIMEOUT_MS
  }

  #probeUpgrade(
    command: OperationCommand,
    target: string,
  ): { currentDigest: string; stateVersion: number; identityGeneration: number } {
    const facts = this.#probeFacts()
    const config = this.#readConfig()
    if (
      config.deviceId !== undefined &&
      (config.deviceId !== this.#options.deviceId ||
        config.enrollmentId !== this.#options.enrollmentId)
    ) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'probing',
        'local config belongs to another device/enrollment',
        true,
      )
    }
    if (facts.currentDigest === null) {
      throw new OtaError('RECOVERY_REQUIRED', 'probing', 'no current release digest', true)
    }
    if (
      command.expectedCurrentDigest !== null &&
      command.expectedCurrentDigest !== facts.currentDigest
    ) {
      throw new OtaError(
        'OPERATION_CONFLICT',
        'probing',
        'expected current digest does not match the running release',
      )
    }
    if (command.expectedStateVersion !== facts.stateVersion) {
      throw new OtaError(
        'OPERATION_CONFLICT',
        'probing',
        'expected state version does not match local schema',
      )
    }
    if (target === facts.currentDigest) {
      throw new OtaError('OPERATION_CONFLICT', 'probing', 'target release is already current')
    }
    const margin = this.#options.diskMarginBytes ?? DISK_MARGIN_BYTES
    const available = (this.#options.diskAvailable ?? defaultAvailableBytes)(this.#options.dataDir)
    if (available < margin) {
      throw new OtaError('INTERNAL', 'probing', 'insufficient disk for the release download')
    }
    const tmux = (this.#options.tmuxCheck ?? (() => this.#defaultTmuxCheck()))()
    if (!tmux.ok) {
      throw new OtaError(
        'MANUAL_RECOVERY_REQUIRED',
        'probing',
        `managed sessions are not isolated from the broker (${tmux.code})`,
        true,
      )
    }
    return {
      currentDigest: facts.currentDigest,
      stateVersion: facts.stateVersion,
      identityGeneration: facts.identityGeneration,
    }
  }

  async #stage(
    command: OperationCommand,
    journal: ActivationJournal,
  ): Promise<FetchedRelease> {
    const target = command.targetDigest as string
    const intent = this.#options.store.getIntent(command.operationId)
    this.#progressContext = {
      operationId: command.operationId,
      phaseSeq: intent?.phaseSeq ?? 0,
    }
    this.#lastProgressAt = undefined
    try {
      return await this.#stageWithInput(command, target, journal)
    } finally {
      this.#progressContext = undefined
    }
  }

  #reportProgress(progress: { readonly downloadedBytes: number; readonly totalBytes: number }): void {
    const context = this.#progressContext
    if (context === undefined || this.#options.sendProgress === undefined) return
    const now = this.#now().getTime()
    const throttle = this.#options.progressThrottleMs ?? 1_000
    if (this.#lastProgressAt !== undefined && now - this.#lastProgressAt < throttle) return
    this.#lastProgressAt = now
    const payload: MaintenanceProgressPayload = {
      operationId: context.operationId,
      phase: 'staging',
      phaseSeq: context.phaseSeq,
      downloadedBytes: String(progress.downloadedBytes),
      totalBytes: String(progress.totalBytes),
      updatedAt: new Date(now).toISOString(),
    }
    try {
      this.#options.sendProgress(payload)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] progress sink failed', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  async #stageWithInput(
    command: OperationCommand,
    target: string,
    journal: ActivationJournal,
  ): Promise<FetchedRelease> {
    let input: ReleaseFetchInput
    try {
      input = this.#fetchInput(command, target, journal)
    } catch (error) {
      // An injected fetcher (tests, local fixture) is authoritative; only the
      // production downloader needs the cached claim/key material.
      if (this.#options.fetcher === undefined) throw error
      input = {
        dataDir: this.#options.dataDir,
        claim: {
          initialReleaseGrant: {
            scope: 'install',
            operationId: command.operationId,
            deviceId: this.#options.deviceId,
            enrollmentId: this.#options.enrollmentId,
            releaseDigest: target,
            expiresAt:
              journal.deadline ??
              new Date(this.#now().getTime() + 24 * 60 * 60 * 1_000).toISOString(),
          },
        },
      } as unknown as ReleaseFetchInput
    }
    return this.#fetcher(input)
  }

  #verifyFetched(
    command: OperationCommand,
    target: string,
    journal: ActivationJournal,
  ): ReleaseManifest {
    const root = journal.stagingRoot
    if (root === undefined) {
      throw new OtaError('INTERNAL', 'verifying', 'staging root is missing')
    }
    const manifestPath = join(root, 'manifest.json')
    const stat = lstatSync(manifestPath)
    if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) {
      throw new OtaError('ARTIFACT_DIGEST_MISMATCH', 'verifying', 'release manifest is invalid')
    }
    let value: unknown
    try {
      value = JSON.parse(readFileSync(manifestPath, 'utf8'))
    } catch {
      throw new OtaError('ARTIFACT_DIGEST_MISMATCH', 'verifying', 'release manifest is not JSON')
    }
    const manifest = parseReleaseManifest(value)
    if (manifest.releaseDigest !== target || computeReleaseDigest(manifest) !== target) {
      throw new OtaError(
        'ARTIFACT_DIGEST_MISMATCH',
        'verifying',
        'release manifest digest does not match the command',
      )
    }
    if (
      command.manifestDigest !== null &&
      command.manifestDigest !== target &&
      command.manifestDigest !== sha256File(manifestPath)
    ) {
      throw new OtaError(
        'ARTIFACT_DIGEST_MISMATCH',
        'verifying',
        'manifest digest does not match the command',
      )
    }
    verifyReleaseTree(root, manifest)
    return manifest
  }

  // -------------------------------------------------------------------------
  // rollback
  // -------------------------------------------------------------------------

  async #rollback(
    command: OperationCommand,
    journal: ActivationJournal,
    state: string,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
  ): Promise<void> {
    const target = command.targetDigest
    if (target === null || !isSha256Hex(target)) {
      throw new OtaError('ROLLBACK_INCOMPATIBLE', 'verifying', 'rollback target is missing')
    }
    if (state === 'accepted' || state === 'probing') {
      const facts = this.#probeFacts()
      const config = this.#readConfig()
      if (
        config.deviceId !== undefined &&
        (config.deviceId !== this.#options.deviceId ||
          config.enrollmentId !== this.#options.enrollmentId)
      ) {
        throw new OtaError(
          'RECOVERY_REQUIRED',
          'verifying',
          'local config belongs to another device/enrollment',
          true,
        )
      }
      if (facts.currentDigest === null) {
        throw new OtaError('ROLLBACK_INCOMPATIBLE', 'verifying', 'no current release digest')
      }
      if (
        command.expectedCurrentDigest !== null &&
        command.expectedCurrentDigest !== facts.currentDigest
      ) {
        throw new OtaError(
          'OPERATION_CONFLICT',
          'verifying',
          'expected current digest does not match the running release',
        )
      }
      const restored = this.#verifyRollbackTarget(target, facts.stateVersion)
      journal.oldDigest = facts.currentDigest
      journal.newDigest = target
      journal.stateVersion = facts.stateVersion
      journal.rollbackPath = 'explicit'
      if (restored.length > 0) journal.runtimeRestore = restored
      journal.oldConfig = this.#configSnapshot(facts.currentDigest)
      journal.newConfig = {
        brokerCommand: this.#brokerCommand(target),
        releaseDigest: target,
      }
      journal.probe = {
        currentDigest: facts.currentDigest,
        stateVersion: facts.stateVersion,
        identityGeneration: facts.identityGeneration,
        compatibleUpTo: this.#options.store.releaseCompatibility()[target] ?? null,
      }
      commit('verifying', {
        probe: journal.probe,
        ...(restored.length === 0 ? {} : { runtimeRestore: restored }),
      })
      emit(
        'verifying',
        'rollback target manifest and schema compatibility verified' +
          (restored.length === 0 ? '' : `; restored ${restoreSummary(restored)}`),
      )
      commit('activating', {}, true)
      emit('activating', 'activation journal committed; quiescing broker')
    }
    if (journal.phase === 'activating') {
      await this.#activate({ kind: 'rollback', command, journal, commit, emit })
    }
  }

  #verifyRollbackTarget(target: string, stateVersion: number): readonly MutableFileRestore[] {
    const releaseDir = join(this.#options.dataDir, 'releases', target)
    const manifest = this.#readInstalledManifest(releaseDir, target)
    const restored = this.#restoreRuntimeMutableFiles(releaseDir, manifest)
    verifyReleaseTree(releaseDir, manifest)
    const compatibility = this.#options.store.releaseCompatibility()[target]
    if (compatibility === undefined) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'no verified schema compatibility record for the rollback target',
      )
    }
    if (stateVersion > compatibility) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'current schema version is not covered by the rollback target',
      )
    }
    return restored
  }

  /**
   * The running broker regenerates a small allowlist of files inside its
   * release tree. Restore those from the install-time snapshot (verified
   * against the manifest) so the strict tree verification below stays
   * byte-exact. A missing/corrupt snapshot fails closed.
   */
  #restoreRuntimeMutableFiles(
    releaseDir: string,
    manifest: ReleaseManifest,
  ): readonly MutableFileRestore[] {
    let restored: readonly MutableFileRestore[]
    try {
      restored = restoreRuntimeMutableFiles(this.#options.dataDir, releaseDir, manifest)
    } catch (error) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'verifying',
        `rollback target runtime files cannot be restored: ${errorDetail(error)}`,
        true,
      )
    }
    if (restored.length > 0) {
      this.#logger.warn('[starhive-supervisor] runtime-mutated release files restored', {
        releaseDigest: manifest.releaseDigest,
        restored,
      })
    }
    return restored
  }

  /**
   * Read `releases/<digest>/manifest.json`. Bootstrap-installed releases may
   * predate the persisted manifest; rebuild it from the immutable tree and bind
   * it to the directory digest (the digest covers mode/size/sha/path).
   */
  #readInstalledManifest(releaseDir: string, digest: string): ReleaseManifest {
    const manifestPath = join(releaseDir, 'manifest.json')
    if (existsSync(manifestPath)) {
      try {
        const manifest = parseReleaseManifest(JSON.parse(readFileSync(manifestPath, 'utf8')))
        if (manifest.releaseDigest !== digest) throw new Error('digest mismatch')
        return manifest
      } catch {
        throw new OtaError(
          'ROLLBACK_INCOMPATIBLE',
          'verifying',
          'rollback target manifest is invalid',
        )
      }
    }
    if (!existsSync(releaseDir)) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'rollback target release is not present on the device',
      )
    }
    const files = listReleaseFiles(releaseDir)
    const nodeCandidates = [
      'runtime/node/node',
      files.find((path) => path.endsWith('/node')) ?? '',
    ].filter((path) => path.length > 0 && files.includes(path))
    const supervisorCandidates = [
      'runtime/supervisor/supervisor.mjs',
      files.find((path) => path.endsWith('/supervisor.mjs')) ?? '',
    ].filter((path) => path.length > 0 && files.includes(path))
    const node = nodeCandidates[0]
    const supervisor = supervisorCandidates[0]
    if (node === undefined || supervisor === undefined) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'rollback target manifest is missing and the tree has no runtime entry',
      )
    }
    const body = {
      schemaVersion: 1 as const,
      target: {
        os: 'linux' as const,
        arch: detectArch(),
        libc: 'glibc' as const,
        minimumGlibc: detectMinimumGlibc(),
      },
      entry: { node, supervisor },
      files: files.map((path) => {
        const full = join(releaseDir, path)
        const stat = lstatSync(full)
        return {
          mode: (stat.mode & 0o777).toString(8).padStart(4, '0'),
          path,
          sha256: sha256File(full),
          size: stat.size,
        }
      }),
    }
    if (computeReleaseDigest(body) !== digest) {
      throw new OtaError(
        'ROLLBACK_INCOMPATIBLE',
        'verifying',
        'rollback target tree does not match its digest',
      )
    }
    return { ...body, releaseDigest: digest }
  }

  // -------------------------------------------------------------------------
  // activation / quiesce / switch / health / rollback-once
  // -------------------------------------------------------------------------

  async #activate(args: {
    kind: MaintenanceOperationKind
    command: OperationCommand
    journal: ActivationJournal
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void
  }): Promise<void> {
    const { kind, command, journal, commit, emit } = args
    const oldDigest = journal.oldDigest as string
    const newDigest = journal.newDigest as string
    const quiesceTimeout = this.#options.quiesceTimeoutMs ?? DEFAULT_QUIESCE_TIMEOUT_MS

    if (journal.candidateActivated === true) {
      // Crash exactly between local health success and the phase commit: the
      // candidate is already trusted and may have run work. Never roll it back.
      commit('awaiting_connection', {}, true)
      emit(
        'awaiting_connection',
        'candidate broker is locally healthy; waiting for control',
        undefined,
        newDigest,
      )
      return
    }

    if (journal.quiesced !== true) {
      const quiesce = await this.#broker.quiesce(quiesceTimeout)
      if (!quiesce.ok || !quiesce.drained) {
        if (journal.force !== true) {
          journal.busy = true
          journal.busyReason = !quiesce.ok ? quiesce.reason : 'broker did not drain'
          commit('activating', {}, true)
          emit(
            'activating',
            `OPERATION_BUSY: ${journal.busyReason}`,
            'OPERATION_BUSY',
            this.#currentDigest(),
          )
          return
        }
        journal.uncertainTasks = true
        journal.uncertainTaskIds = !quiesce.ok ? [] : quiesce.uncertainTaskIds
        await this.#broker.markUncertain(journal.uncertainTaskIds ?? [])
        const forced = await this.#broker.stop({ force: true, timeoutMs: this.#stopTimeout() })
        if (!forced.stopped) {
          journal.busy = true
          journal.busyReason = 'broker could not be forced to stop'
          commit('activating', {}, true)
          emit('activating', 'OPERATION_BUSY: broker could not be stopped', 'OPERATION_BUSY')
          return
        }
      } else {
        if (quiesce.uncertainTaskIds.length > 0) {
          journal.uncertainTasks = true
          journal.uncertainTaskIds = quiesce.uncertainTaskIds
          await this.#broker.markUncertain(quiesce.uncertainTaskIds)
        }
        const stopped = await this.#broker.stop({
          force: journal.force === true,
          timeoutMs: this.#stopTimeout(),
        })
        if (!stopped.stopped) {
          journal.busy = true
          journal.busyReason = 'broker did not stop within the grace period'
          commit('activating', {}, true)
          emit(
            'activating',
            'OPERATION_BUSY: broker is still committing; explicit force is required',
            'OPERATION_BUSY',
          )
          return
        }
      }
      // The broker exited; checkpoint its WAL only now that we are the sole owner.
      await this.#broker.checkpoint()
      journal.quiesced = true
      journal.busy = false
      commit('activating', {}, true)
    }

    if (journal.switched !== true) {
      const launchState: LaunchState = {
        schemaVersion: '1',
        candidateDigest: newDigest,
        // An explicit rollback is a fixed target: the release being replaced
        // (the failed/newer one) must never become the boot fallback. The
        // automatic compensation path writes the same pairing.
        lastGoodDigest: kind === 'rollback' ? newDigest : oldDigest,
        operationId: command.operationId,
      }
      // The broker launcher reports the digest from `config.json` (older
      // releases have no path-derived fallback), so the durable device config
      // must switch with the launch intent. Both writes are idempotent; the
      // journal is only marked switched after they both landed.
      const configured = journal.newConfig?.releaseDigest
      this.#writeConfigReleaseDigest(
        typeof configured === 'string' && isSha256Hex(configured) ? configured : newDigest,
      )
      writeLaunchState(this.#launchStatePath, launchState)
      journal.switched = true
      journal.switchedAt = this.#now().toISOString()
      this.#options.store.setMeta('currentDigest', newDigest)
      this.#options.store.recordReleaseCompatibility(
        newDigest,
        journal.stateVersion ?? this.#probeFacts().stateVersion,
      )
      commit('activating', {}, true)
    }

    if (journal.candidateStarted !== true) {
      const firstAttempt = journal.candidateStartNonce === undefined
      let nonce = journal.candidateStartNonce
      if (nonce === undefined) {
        nonce = randomBytes(16).toString('hex')
        journal.candidateStartNonce = nonce
        journal.candidateStartBootId = this.#bootId()
        journal.candidateStartAttemptAt = this.#now().toISOString()
        // The spawn intent is durable *before* the process exists. A crash in
        // the spawn window is then resolved by nonce instead of a second start.
        commit('activating', {}, true)
      }
      if (!firstAttempt) {
        const scan = await this.#scanBroker(nonce, newDigest, journal.candidateStartBootId)
        if (scan.status === 'unknown') {
          await this.#rollbackOnce(
            kind,
            command,
            journal,
            commit,
            emit,
            `candidate process ownership cannot be proven: ${scan.reason}`,
          )
          return
        }
        if (scan.status === 'owned') {
          journal.candidateStarted = true
          journal.candidatePid = scan.pid
          journal.candidateNonce = nonce
          journal.candidateStartTime = scan.startTime
          journal.candidateBootId = journal.candidateStartBootId
          commit('activating', {}, true)
        }
      }
      if (journal.candidateStarted !== true) {
        const started = await this.#broker.start(newDigest, nonce)
        if (!started.ok) {
          await this.#rollbackOnce(kind, command, journal, commit, emit, started.error)
          return
        }
        journal.candidateStarted = true
        journal.candidatePid = started.pid
        journal.candidateNonce = nonce
        journal.candidateStartTime = started.startTime
        journal.candidateBootId = started.bootId ?? journal.candidateStartBootId
        commit('activating', {}, true)
      }
    }

    const pid = journal.candidatePid
    const nonce = journal.candidateNonce
    if (pid === undefined || nonce === undefined) {
      await this.#rollbackOnce(kind, command, journal, commit, emit, 'candidate process is unknown')
      return
    }
    const health = await this.#awaitBrokerHealth(newDigest, pid, nonce, {
      // Only an explicit rollback keeps control as the terminal judge of the
      // target; an upgrade candidate always needs the strict marker.
      allowLegacy: kind === 'rollback',
    })
    // Durable evidence: the criterion (and for legacy, why it was proven old)
    // must survive a crash before the phase commit.
    journal.candidateHealth = {
      level: health.level,
      digest: newDigest,
      ...(health.evidence === undefined ? {} : { evidence: health.evidence }),
    }
    if (health.ok) {
      // A healthy candidate/release is running: its marker (when it reports
      // one) is the source of truth for the schema gate that follows.
      this.#recordBrokerSchemaReport(newDigest, health.stateVersion)
    }
    if (!health.ok) {
      await this.#rollbackOnce(
        kind,
        command,
        journal,
        commit,
        emit,
        `candidate broker is not healthy (${health.code}, health=${health.level})`,
      )
      return
    }

    journal.candidateActivated = true
    journal.candidateReadyAt = this.#now().toISOString()
    commit('awaiting_connection', {}, true)
    emit(
      'awaiting_connection',
      `candidate broker is locally healthy (health=${health.level})` +
        (kind === 'rollback' ? '; rollbackPath=explicit' : '') +
        '; waiting for control',
      undefined,
      newDigest,
    )
  }

  /**
   * Enter `rolling_back` exactly once and drive the durable sub-step machine.
   * `rollbackAttempted` is written before the first external action and is
   * never cleared.
   */
  async #rollbackOnce(
    kind: MaintenanceOperationKind,
    command: OperationCommand,
    journal: ActivationJournal,
    commit: OtaCommit,
    emit: OtaEmit,
    reason: string,
  ): Promise<void> {
    if (kind === 'rollback') {
      // An explicit rollback has no older target to compensate with.
      await this.#finishRollback(
        'rollback_failed',
        command,
        journal,
        commit,
        emit,
        { code: 'RECOVERY_REQUIRED', detail: reason },
        reason,
      )
      return
    }
    if (journal.rollbackAttempted === true) {
      await this.#resumeRollback(command, journal, commit, emit)
      return
    }
    journal.rollbackAttempted = true
    journal.rollbackReason = reason
    journal.rollbackTargetDigest = journal.oldDigest
    journal.rollbackStep = 'stop_candidate'
    journal.rollbackPath = 'auto'
    journal.operationId = command.operationId
    journal.requestHash = command.requestHash
    journal.deviceId = this.#options.deviceId
    journal.enrollmentId = this.#options.enrollmentId
    commit('rolling_back', {}, true)
    emit('rolling_back', reason)
    await this.#resumeRollback(command, journal, commit, emit)
  }

  // -------------------------------------------------------------------------
  // rolling_back durable recovery (P2)
  // -------------------------------------------------------------------------

  async #resumeRollback(
    command: OperationCommand,
    journal: ActivationJournal,
    commit: OtaCommit,
    emit: OtaEmit,
  ): Promise<void> {
    // This machine is only entered by automatic compensation after a failed
    // upgrade; explicit rollbacks never degrade to it.
    journal.rollbackPath = 'auto'
    const validation = this.#validateRollbackJournal(command, journal)
    if (validation.ok === false) {
      this.#gateRollback(command, journal, commit, emit, validation.code, validation.detail)
      return
    }
    if (validation.restored.length > 0) {
      emit('rolling_back', `runtime-mutated release files restored: ${restoreSummary(validation.restored)}`)
    }
    const target = validation.target

    // 1. stop the unhealthy candidate (idempotent; `gone` is confirmed stop).
    if (journal.candidateStoppedAt === undefined) {
      const stopped = await this.#stopUnhealthyCandidate(journal)
      if (stopped.ok === false) {
        this.#gateRollback(command, journal, commit, emit, stopped.code, stopped.detail)
        return
      }
      journal.candidateStoppedAt = this.#now().toISOString()
      journal.rollbackStep = 'checkpoint'
      commit('rolling_back', {}, true)
    }

    // 2. checkpoint the broker WAL only while we are the sole owner.
    if (journal.checkpointedAt === undefined) {
      try {
        await this.#broker.checkpoint()
      } catch (error) {
        this.#gateRollback(
          command,
          journal,
          commit,
          emit,
          'ROLLBACK_CHECKPOINT_FAILED',
          `broker WAL checkpoint failed: ${errorDetail(error)}`,
        )
        return
      }
      journal.checkpointedAt = this.#now().toISOString()
      journal.rollbackStep = 'switch_target'
      commit('rolling_back', {}, true)
    }

    // 3. write the *fixed* target state; never swap current/previous pointers.
    if (journal.rolledBack !== true) {
      // Same pairing as the forward switch: the broker must report the target
      // digest through `config.json` even when the target predates the
      // path-derived launcher fallback.
      this.#writeConfigReleaseDigest(target)
      writeLaunchState(this.#launchStatePath, {
        schemaVersion: '1',
        candidateDigest: target,
        lastGoodDigest: target,
        operationId: command.operationId,
      })
      this.#options.store.setMeta('currentDigest', target)
      journal.switched = false
      journal.rolledBack = true
      journal.rolledBackAt = this.#now().toISOString()
      journal.rollbackStep = 'start_last_good'
      commit('rolling_back', {}, true)
    }

    // 4. start the fixed last-good release, reusing proven startup facts.
    let availabilityDetail: string | undefined
    if (journal.rollbackHealthyAt === undefined) {
      const started = await this.#startLastGood(command, journal, target)
      if (started.ok === false) {
        if (started.recovery === true) {
          this.#gateRollback(command, journal, commit, emit, started.code, started.detail)
        } else {
          await this.#finishRollback(
            'rollback_failed',
            command,
            journal,
            commit,
            emit,
            { code: started.code, detail: started.detail },
            started.detail,
          )
        }
        return
      }
      journal.rollbackStep = 'confirm_health'
      commit('rolling_back', {}, true)
      const health = await this.#awaitBrokerHealth(target, started.pid, started.nonce, {
        // Automatic compensation must never accept the legacy liveness proof:
        // control projects `rolled_back` as terminal without waiting for the
        // target to become active, so the downgrade would close unverified.
        allowLegacy: false,
      })
      journal.rollbackHealth = {
        level: health.level,
        digest: target,
        ...(health.evidence === undefined ? {} : { evidence: health.evidence }),
      }
      if (health.ok) {
        this.#recordBrokerSchemaReport(target, health.stateVersion)
      }
      if (!health.ok) {
        const detail = `last-good broker is not healthy (${health.code}, health=${health.level}, rollbackPath=auto)`
        if (health.code === 'LEGACY_MARKER_REQUIRED') {
          // Fail closed without finalizing: the mutation lock stays held and
          // the operation stays `recovery_required` for explicit recovery.
          this.#gateRollback(command, journal, commit, emit, 'RECOVERY_REQUIRED', detail)
          return
        }
        await this.#finishRollback(
          'rollback_failed',
          command,
          journal,
          commit,
          emit,
          {
            code: 'RECOVERY_REQUIRED',
            detail,
          },
          detail,
        )
        return
      }
      journal.rollbackHealthyAt = this.#now().toISOString()
      journal.rollbackStep = 'finalize'
      commit('rolling_back', {}, true)
    } else {
      // M2: a health fact recorded before the crash proves the release was
      // healthy *then*, not that its process survived a hard reboot. Before
      // closing the operation, make sure last-good is actually available. This
      // only tops up the process; the rollback itself is not repeated.
      const availability = await this.#ensureLastGoodAvailable(command, journal, target, commit)
      if (availability.ok === false) {
        if (availability.kind === 'unprovable') {
          // Ownership/scan window cannot be proven: the rollback must not close
          // over an unknown process state. Keep `recovery_required` and the
          // mutation lock; only evidence-backed failures may finalize below.
          this.#logger.warn(
            '[starhive-supervisor] rolled_back held: last-good state is unprovable',
            {
              operationId: command.operationId,
              detail: availability.detail,
            },
          )
          this.#gateRollback(
            command,
            journal,
            commit,
            emit,
            'RECOVERY_REQUIRED',
            `last-good broker unavailable: ${availability.detail}`,
          )
          return
        }
        // Evidence-backed startup failure: the rollback outcome stands, and
        // the missing process is reported as an availability issue.
        availabilityDetail = `last-good broker unavailable: ${availability.detail}`
        this.#logger.warn(
          '[starhive-supervisor] rolled_back without a running last-good broker',
          {
            operationId: command.operationId,
            detail: availability.detail,
          },
        )
        emit('rolling_back', availabilityDetail, 'RECOVERY_REQUIRED', target)
      }
    }

    // 5. terminal state + durable receipt + unlock in one transaction.
    await this.#finishRollback(
      'rolled_back',
      command,
      journal,
      commit,
      emit,
      undefined,
      availabilityDetail ?? journal.rollbackReason ?? 'candidate broker did not become healthy',
    )
  }

  #validateRollbackJournal(
    command: OperationCommand,
    journal: ActivationJournal,
  ):
    | {
        ok: true
        target: string
        candidate: string
        restored: readonly MutableFileRestore[]
      }
    | { ok: false; code: string; detail: string } {
    if (journal.rollbackAttempted !== true) {
      return { ok: false, code: 'ROLLBACK_JOURNAL_INVALID', detail: 'rollbackAttempted is not set' }
    }
    const target = journal.rollbackTargetDigest ?? journal.oldDigest
    const candidate = journal.newDigest
    if (!isSha256Hex(target) || !isSha256Hex(candidate)) {
      return {
        ok: false,
        code: 'ROLLBACK_JOURNAL_FACTS_MISSING',
        detail: 'rolling_back journal lacks a fixed target or candidate digest',
      }
    }
    if (target !== journal.oldDigest) {
      return {
        ok: false,
        code: 'ROLLBACK_TARGET_MOVED',
        detail: 'rollback target is not the frozen old digest',
      }
    }
    if (command.targetDigest !== candidate) {
      return {
        ok: false,
        code: 'ROLLBACK_OPERATION_CONFLICT',
        detail: 'candidate digest does not match the operation target',
      }
    }
    if (journal.operationId !== undefined && journal.operationId !== command.operationId) {
      return {
        ok: false,
        code: 'ROLLBACK_OPERATION_CONFLICT',
        detail: 'journal belongs to another operation',
      }
    }
    if (journal.requestHash !== undefined && journal.requestHash !== command.requestHash) {
      return {
        ok: false,
        code: 'ROLLBACK_OPERATION_CONFLICT',
        detail: 'journal requestHash does not match the intent',
      }
    }
    if (
      (journal.deviceId !== undefined && journal.deviceId !== this.#options.deviceId) ||
      (journal.enrollmentId !== undefined &&
        journal.enrollmentId !== this.#options.enrollmentId)
    ) {
      return {
        ok: false,
        code: 'ROLLBACK_IDENTITY_MISMATCH',
        detail: 'journal belongs to another device/enrollment',
      }
    }
    if (this.#options.store.mutationLockHolder() !== command.operationId) {
      return {
        ok: false,
        code: 'ROLLBACK_LOCK_CONFLICT',
        detail: 'mutation lock is not held by this operation',
      }
    }
    const config = this.#readConfig()
    if (
      config.deviceId !== undefined &&
      (config.deviceId !== this.#options.deviceId ||
        config.enrollmentId !== this.#options.enrollmentId)
    ) {
      return {
        ok: false,
        code: 'ROLLBACK_IDENTITY_MISMATCH',
        detail: 'local config belongs to another device/enrollment',
      }
    }
    let launch: LaunchState
    try {
      launch = readLaunchState(this.#launchStatePath)
    } catch (error) {
      return {
        ok: false,
        code: 'ROLLBACK_LAUNCH_STATE_INVALID',
        detail: `launch-state is unreadable: ${errorDetail(error)}`,
      }
    }
    const preSwitch =
      launch.candidateDigest === candidate && launch.lastGoodDigest === target
    const postSwitch =
      launch.candidateDigest === target && launch.lastGoodDigest === target
    if (!preSwitch && !postSwitch) {
      return {
        ok: false,
        code: 'ROLLBACK_POINTER_CONFLICT',
        detail: 'launch-state does not describe this operation, before or after the switch',
      }
    }
    if (launch.operationId !== command.operationId && launch.operationId !== 'initial-install') {
      return {
        ok: false,
        code: 'ROLLBACK_POINTER_CONFLICT',
        detail: 'launch-state belongs to another operation',
      }
    }
    const meta = this.#options.store.getMeta('currentDigest')
    if (meta !== undefined && meta !== candidate && meta !== target) {
      return {
        ok: false,
        code: 'ROLLBACK_POINTER_CONFLICT',
        detail: 'currentDigest meta does not match the rollback operation',
      }
    }
    let restored: readonly MutableFileRestore[] = []
    try {
      const releaseDir = join(this.#options.dataDir, 'releases', target)
      const manifest = readInstalledReleaseManifest(this.#options.dataDir, target)
      if (manifest.releaseDigest !== target) throw new Error('manifest digest mismatch')
      // The target normally ran before this upgrade: restore runtime-mutated
      // files from the install snapshot, then keep the strict tree check.
      restored = restoreRuntimeMutableFiles(this.#options.dataDir, releaseDir, manifest)
      if (restored.length > 0) {
        journal.runtimeRestore = restored
        this.#logger.warn('[starhive-supervisor] runtime-mutated release files restored', {
          releaseDigest: target,
          restored,
        })
      }
      verifyReleaseTree(releaseDir, manifest)
      journal.rollbackTargetManifestDigest = manifest.releaseDigest
    } catch (error) {
      return {
        ok: false,
        code: 'ROLLBACK_TARGET_UNVERIFIED',
        detail: `rollback target cannot be verified: ${errorDetail(error)}`,
      }
    }
    const compatibility = this.#options.store.releaseCompatibility()[target]
    const stateVersion =
      journal.stateVersion ?? this.#probeFacts().stateVersion
    if (compatibility === undefined || stateVersion > compatibility) {
      return {
        ok: false,
        code: 'ROLLBACK_INCOMPATIBLE',
        detail: 'rollback target is not proven compatible with the current schema',
      }
    }
    return { ok: true, target, candidate, restored }
  }

  /** Return `ok` once no candidate process from this operation is alive. */
  async #stopUnhealthyCandidate(
    journal: ActivationJournal,
  ): Promise<{ ok: true } | { ok: false; code: string; detail: string }> {
    const nonce = journal.candidateNonce ?? journal.candidateStartNonce
    if (journal.candidateStarted !== true && nonce === undefined) {
      // The switch happened but the candidate spawn never began; nothing to kill.
      return { ok: true }
    }
    if (nonce === undefined) {
      return {
        ok: false,
        code: 'ROLLBACK_CANDIDATE_UNKNOWN',
        detail: 'candidate process has no nonce; ownership cannot be proven',
      }
    }
    const digest = journal.newDigest as string
    let facts: BrokerOwnershipFacts | undefined =
      journal.candidatePid === undefined
        ? undefined
        : {
            pid: journal.candidatePid,
            nonce,
            releaseDir: this.#releaseDir(digest),
            startTime: journal.candidateStartTime,
            bootId: journal.candidateBootId ?? journal.candidateStartBootId,
          }
    if (facts === undefined) {
      const scan = await this.#scanBroker(nonce, digest, journal.candidateStartBootId)
      if (scan.status === 'unknown') {
        return {
          ok: false,
          code: 'ROLLBACK_CANDIDATE_UNPROVEN',
          detail: `candidate ownership cannot be proven: ${scan.reason}`,
        }
      }
      if (scan.status === 'none') return { ok: true }
      facts = {
        pid: scan.pid,
        nonce,
        releaseDir: this.#releaseDir(digest),
        startTime: scan.startTime,
        bootId: journal.candidateStartBootId,
      }
      journal.candidatePid = scan.pid
      journal.candidateStartTime = scan.startTime
      journal.candidateNonce = nonce
      journal.candidateBootId = journal.candidateStartBootId
    }
    const stopped = await this.#stopBrokerOwned(facts)
    if (stopped.status === 'unknown') {
      return {
        ok: false,
        code: 'ROLLBACK_CANDIDATE_UNPROVEN',
        detail: `candidate ownership cannot be proven: ${stopped.reason}`,
      }
    }
    if (stopped.status === 'failed') {
      return {
        ok: false,
        code: 'ROLLBACK_CANDIDATE_STOP_FAILED',
        detail: stopped.reason,
      }
    }
    return { ok: true }
  }

  async #startLastGood(
    command: OperationCommand,
    journal: ActivationJournal,
    target: string,
  ): Promise<
    | { ok: true; pid: number; nonce: string }
    | { ok: false; code: string; detail: string; recovery: boolean }
  > {
    let nonce = journal.rollbackNonce
    let pid = journal.rollbackPid
    let startTime = journal.rollbackStartTime
    if (pid !== undefined && nonce === undefined) {
      return {
        ok: false,
        code: 'ROLLBACK_LAST_GOOD_UNPROVEN',
        detail: 'last-good PID is recorded without the nonce that proves ownership',
        recovery: true,
      }
    }
    if (pid !== undefined && nonce !== undefined) {
      const facts: BrokerOwnershipFacts = {
        pid,
        nonce,
        releaseDir: this.#releaseDir(target),
        startTime,
        bootId: journal.rollbackBootId,
      }
      const inspection = await this.#inspectBroker(facts)
      if (inspection.status === 'unknown') {
        return {
          ok: false,
          code: 'ROLLBACK_LAST_GOOD_UNPROVEN',
          detail: `last-good process ownership cannot be proven: ${inspection.reason}`,
          recovery: true,
        }
      }
      if (inspection.status === 'owned') return { ok: true, pid, nonce }
      if (inspection.reason === 'pid_reused' || inspection.reason === 'nonce_mismatch') {
        // The PID is alive (or its identity moved): fail closed rather than
        // spawning a second broker next to an unproven process.
        return {
          ok: false,
          code: 'ROLLBACK_LAST_GOOD_UNPROVEN',
          detail: `last-good ownership cannot be established (${inspection.reason})`,
          recovery: true,
        }
      }
      // `exited` / `boot_changed` prove no process of ours survives. Clear the
      // stale facts and fall through: a fresh spawn is safe.
      pid = undefined
      startTime = undefined
      journal.rollbackPid = undefined
      journal.rollbackStartTime = undefined
    }
    if (nonce !== undefined) {
      // A previous run committed the nonce intent but not the PID. Adopt the
      // process if it exists; only spawn when the window is provably empty.
      const scan = await this.#scanBroker(nonce, target, journal.rollbackBootId)
      if (scan.status === 'unknown') {
        return {
          ok: false,
          code: 'ROLLBACK_LAST_GOOD_UNPROVEN',
          detail: `last-good startup window cannot be proven: ${scan.reason}`,
          recovery: true,
        }
      }
      if (scan.status === 'owned') {
        journal.rollbackPid = scan.pid
        journal.rollbackStartTime = scan.startTime
        journal.rollbackStartedAt = this.#now().toISOString()
        this.#commit(
          command.operationId,
          'rolling_back',
          this.#nextPhaseSeq(command),
          journal,
          true,
        )
        return { ok: true, pid: scan.pid, nonce }
      }
    }
    // Fresh, intent-first spawn: record nonce + boot id before the process can
    // exist, so another crash is resolved by nonce scan instead of a double start.
    nonce = randomBytes(16).toString('hex')
    journal.rollbackNonce = nonce
    journal.rollbackBootId = this.#bootId()
    journal.rollbackStep = 'start_last_good'
    this.#commit(command.operationId, 'rolling_back', this.#nextPhaseSeq(command), journal, true)
    const started = await this.#broker.start(target, nonce)
    if (!started.ok) {
      return {
        ok: false,
        code: 'RECOVERY_REQUIRED',
        detail: `last-good release did not start: ${started.error}`,
        recovery: false,
      }
    }
    journal.rollbackPid = started.pid
    journal.rollbackStartTime = started.startTime
    journal.rollbackBootId = started.bootId ?? journal.rollbackBootId
    journal.rollbackStartedAt = this.#now().toISOString()
    this.#commit(command.operationId, 'rolling_back', this.#nextPhaseSeq(command), journal, true)
    return { ok: true, pid: started.pid, nonce }
  }

  /**
   * M2: ensure `rolled_back` closes over a *running* last-good broker.
   *
   * A recorded `rollbackHealthyAt` is a historical fact: after a hard reboot
   * the process it described is gone. When ownership proves the old process is
   * gone, start last-good once (no pointer/checkpoint work). An unproven owner
   * is never raced with a second broker.
   *
   * `unprovable` (unknown kernel state, PID reuse, nonce mismatch, unreadable
   * scan window) is not evidence that it is safe to close the operation:
   * callers must keep the rollback gate and the mutation lock. Only an
   * evidence-backed failure (`start_failed`) may finalize `rolled_back` while
   * reporting the availability issue.
   */
  async #ensureLastGoodAvailable(
    command: OperationCommand,
    journal: ActivationJournal,
    target: string,
    commit: OtaCommit,
  ): Promise<
    | { ok: true }
    | { ok: false; kind: 'unprovable'; detail: string }
    | { ok: false; kind: 'start_failed'; detail: string }
  > {
    if (this.#broker.running()) return { ok: true }
    const nonce = journal.rollbackNonce
    const pid = journal.rollbackPid
    if (pid !== undefined && nonce !== undefined) {
      const inspection = await this.#inspectBroker({
        pid,
        nonce,
        releaseDir: this.#releaseDir(target),
        startTime: journal.rollbackStartTime,
        bootId: journal.rollbackBootId,
      })
      if (inspection.status === 'owned') return { ok: true }
      if (
        inspection.status === 'unknown' ||
        inspection.reason === 'pid_reused' ||
        inspection.reason === 'nonce_mismatch'
      ) {
        return {
          ok: false,
          kind: 'unprovable',
          detail: `last-good ownership cannot be proven (${inspection.reason})`,
        }
      }
      // `exited` / `boot_changed` prove the recorded process cannot survive
      // this boot; clear the stale facts and only spawn a provably safe start.
      journal.rollbackPid = undefined
      journal.rollbackStartTime = undefined
    }
    if (nonce !== undefined) {
      const scan = await this.#scanBroker(nonce, target, journal.rollbackBootId)
      if (scan.status === 'unknown') {
        return {
          ok: false,
          kind: 'unprovable',
          detail: `last-good startup window cannot be proven (${scan.reason})`,
        }
      }
      if (scan.status === 'owned') {
        journal.rollbackPid = scan.pid
        journal.rollbackStartTime = scan.startTime
        journal.rollbackStartedAt = this.#now().toISOString()
        commit('rolling_back', {}, true)
        return { ok: true }
      }
    }
    // Intent-first spawn: a crash in the window is resolved by nonce, never by
    // a blind second start.
    const freshNonce = randomBytes(16).toString('hex')
    journal.rollbackNonce = freshNonce
    journal.rollbackBootId = this.#bootId()
    journal.rollbackStep = 'start_last_good'
    commit('rolling_back', {}, true)
    const started = await this.#broker.start(target, freshNonce)
    if (!started.ok) {
      return {
        ok: false,
        kind: 'start_failed',
        detail: `last-good release did not start (${started.error})`,
      }
    }
    journal.rollbackPid = started.pid
    journal.rollbackStartTime = started.startTime
    journal.rollbackBootId = started.bootId ?? journal.rollbackBootId
    journal.rollbackStartedAt = this.#now().toISOString()
    commit('rolling_back', {}, true)
    const health = await this.#awaitBrokerHealth(target, started.pid, freshNonce, {
      allowLegacy: false,
    })
    journal.rollbackHealth = {
      level: health.level,
      digest: target,
      ...(health.evidence === undefined ? {} : { evidence: health.evidence }),
    }
    if (health.ok) {
      this.#recordBrokerSchemaReport(target, health.stateVersion)
    }
    if (!health.ok) {
      const detail = `last-good broker is not healthy (${health.code}, health=${health.level})`
      return {
        ok: false,
        // A legacy target that cannot prove the marker gate is not evidence
        // that it is safe to close: keep the rollback gate and the lock.
        kind: health.code === 'LEGACY_MARKER_REQUIRED' ? 'unprovable' : 'start_failed',
        detail,
      }
    }
    journal.rollbackHealthyAt = this.#now().toISOString()
    journal.rollbackStep = 'finalize'
    commit('rolling_back', {}, true)
    return { ok: true }
  }

  async #finishRollback(
    state: 'rolled_back' | 'rollback_failed',
    command: OperationCommand,
    journal: ActivationJournal,
    commit: OtaCommit,
    emit: OtaEmit,
    failure: { readonly code: string; readonly detail: string } | undefined,
    detail: string,
  ): Promise<void> {
    const intent = this.#options.store.getIntent(command.operationId)
    const phaseSeq = (intent?.phaseSeq ?? 0) + 1
    journal.rolledBack = state === 'rolled_back'
    journal.result = state
    journal.rollbackStep = 'finalize'
    journal.phase = state
    journal.updatedAt = this.#now().toISOString()
    if (failure !== undefined) {
      journal.failure = { stage: 'rolling_back', code: failure.code, detail: failure.detail.slice(0, 512) }
    } else {
      delete journal.failure
    }
    const result: OperationResult = {
      status: state,
      phase: state,
      phaseSeq,
      currentDigest: journal.rollbackTargetDigest ?? journal.oldDigest ?? null,
      ...(failure === undefined ? {} : { errorCode: 'RECOVERY_REQUIRED' }),
      ...(failure === undefined ? {} : { detail: failure.detail.slice(0, 512) }),
    }
    const finalize = this.#options.finalizeResult
    if (finalize !== undefined && intent !== undefined) {
      const applied = finalize({
        operationId: command.operationId,
        state,
        phaseSeq,
        journal,
        result,
      })
      if (!applied) {
        this.#gateRollback(
          command,
          journal,
          commit,
          emit,
          'ROLLBACK_FINALIZE_CONFLICT',
          'terminal commit lost the mutation lock or phase sequence',
        )
        return
      }
    } else {
      commit(state, {}, true)
      if (intent !== undefined) this.#options.emitResult?.(intent, result)
      this.#options.store.releaseMutationLock(command.operationId)
    }
    emit(state as OtaOperationState, detail, failure === undefined ? undefined : 'RECOVERY_REQUIRED', journal.rollbackTargetDigest ?? journal.oldDigest, phaseSeq)
  }

  #gateRollback(
    command: OperationCommand,
    journal: ActivationJournal,
    _commit: OtaCommit,
    emit: OtaEmit,
    code: string,
    detail: string,
  ): void {
    journal.result = 'recovery_required'
    journal.failure = { stage: 'rolling_back', code, detail: detail.slice(0, 512) }
    journal.updatedAt = this.#now().toISOString()
    const phaseSeq = this.#nextPhaseSeq(command)
    this.#commit(command.operationId, 'recovery_required', phaseSeq, journal, true)
    emit('recovery_required', detail, 'RECOVERY_REQUIRED', journal.rollbackTargetDigest ?? journal.oldDigest, phaseSeq)
  }

  #nextPhaseSeq(command: OperationCommand): number {
    return (this.#options.store.getIntent(command.operationId)?.phaseSeq ?? 0) + 1
  }

  #bootId(): string | undefined {
    return (this.#options.bootId ?? (() => readBootId()))()
  }

  #releaseDir(digest: string): string {
    return join(this.#options.dataDir, 'releases', digest)
  }

  /**
   * Positive source probe for the broker-ready capability.
   *
   * The new launcher writes `run/broker-ready` bound to
   * `STARHIVE_BROKER_NONCE`. A release whose launcher source (inside the
   * already digest-verified tree) contains neither token provably predates the
   * capability; anything ambiguous stays strict. A *missing marker at runtime*
   * is never evidence of a legacy release.
   */
  #readyCapability(digest: string):
    | { readonly level: 'ready-marker' }
    | { readonly level: 'legacy-no-marker'; readonly evidence: Record<string, unknown> }
    | { readonly level: 'unknown'; readonly evidence: Record<string, unknown> } {
    const relative = 'runtime/launcher/launcher.mjs'
    const path = join(this.#releaseDir(digest), relative)
    try {
      const stat = lstatSync(path)
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size === 0 ||
        stat.size > 1024 * 1024
      ) {
        return {
          level: 'unknown',
          evidence: { path: relative, reason: 'launcher source is not a bounded regular file' },
        }
      }
      const source = readFileSync(path, 'utf8')
      const markerPath = source.includes('broker-ready')
      const nonceBinding = source.includes('STARHIVE_BROKER_NONCE')
      if (markerPath && nonceBinding) return { level: 'ready-marker' }
      if (!markerPath && !nonceBinding) {
        return {
          level: 'legacy-no-marker',
          evidence: {
            path: relative,
            bytes: stat.size,
            probe: 'launcher source has neither broker-ready nor STARHIVE_BROKER_NONCE',
          },
        }
      }
      return {
        level: 'unknown',
        evidence: { path: relative, bytes: stat.size, reason: 'marker capability is ambiguous' },
      }
    } catch {
      return { level: 'unknown', evidence: { path: relative, reason: 'launcher source is unreadable' } }
    }
  }

  /**
   * Local health for a spawned broker. Strict (ready marker) unless the target
   * release is *proven* legacy by {@link #readyCapability}; the legacy criterion
   * is process liveness after a bounded settle, and control's target-digest
   * `/node` active remains the final success judge.
   *
   * The legacy downgrade is only sound for an *explicit* rollback, where control
   * keeps the operation open until the target is active. An automatic
   * compensation (`kind=upgrade`) has no such terminal judge: accepting
   * liveness there would finalize `rolled_back` and release the mutation lock
   * without control ever seeing the target active. That path therefore keeps
   * the strict marker gate and fails closed.
   */
  async #awaitBrokerHealth(
    digest: string,
    pid: number,
    nonce: string,
    options: { readonly allowLegacy: boolean },
  ): Promise<
    | {
        readonly ok: true
        readonly level: 'ready-marker' | 'legacy-no-marker'
        readonly evidence?: Record<string, unknown>
        readonly stateVersion?: number
      }
    | {
        readonly ok: false
        readonly level: 'ready-marker' | 'legacy-no-marker' | 'unknown'
        readonly code: string
        readonly evidence?: Record<string, unknown>
      }
  > {
    const capability = this.#readyCapability(digest)
    if (capability.level === 'legacy-no-marker') {
      if (!options.allowLegacy) {
        return {
          ok: false,
          level: 'legacy-no-marker',
          code: 'LEGACY_MARKER_REQUIRED',
          evidence: {
            ...capability.evidence,
            rollbackPath: 'auto',
            reason: 'legacy liveness downgrade is limited to an explicit rollback',
          },
        }
      }
      const deadline = Date.now() + this.#readyTimeout()
      while (Date.now() <= deadline) {
        if (this.#broker.running()) break
        await this.#sleep(25)
      }
      if (!this.#broker.running()) {
        return {
          ok: false,
          level: 'legacy-no-marker',
          code: 'BROKER_NOT_RUNNING',
          evidence: capability.evidence,
        }
      }
      // One settle window: an immediate exec failure is still unhealthy.
      await this.#sleep(250)
      if (!this.#broker.running()) {
        return {
          ok: false,
          level: 'legacy-no-marker',
          code: 'BROKER_NOT_RUNNING',
          evidence: capability.evidence,
        }
      }
      return { ok: true, level: 'legacy-no-marker', evidence: capability.evidence }
    }
    const ready = await this.#broker.awaitReady(pid, nonce, this.#readyTimeout())
    if (!ready.ok) {
      return {
        ok: false,
        level: capability.level,
        code: ready.code,
        ...(capability.level === 'unknown' ? { evidence: capability.evidence } : {}),
      }
    }
    return {
      ok: true,
      level: 'ready-marker',
      ...(ready.stateVersion === undefined ? {} : { stateVersion: ready.stateVersion }),
    }
  }

  async #inspectBroker(facts: BrokerOwnershipFacts): Promise<BrokerInspection> {
    if (this.#broker.inspectOwned === undefined) {
      return { status: 'unknown', reason: 'broker port cannot inspect ownership' }
    }
    return this.#broker.inspectOwned(facts)
  }

  async #scanBroker(
    nonce: string,
    digest: string,
    bootId: string | undefined,
  ): Promise<BrokerScanResult> {
    if (this.#broker.scanOwned === undefined) {
      return { status: 'unknown', reason: 'broker port cannot scan ownership' }
    }
    return this.#broker.scanOwned({
      nonce,
      digest,
      ...(bootId === undefined ? {} : { bootId }),
    })
  }

  async #stopBrokerOwned(facts: BrokerOwnershipFacts): Promise<BrokerStopOwnedResult> {
    if (this.#broker.stopOwned === undefined) {
      return { status: 'unknown', reason: 'broker port cannot stop an owned process' }
    }
    return this.#broker.stopOwned(facts, {
      force: true,
      timeoutMs: this.#stopTimeout(),
    })
  }

  // -------------------------------------------------------------------------
  // reconcile / failure
  // -------------------------------------------------------------------------

  async #reconcile(context: OperationReconcileContext): Promise<void> {
    const { payload } = context
    for (const intent of context.intents) {
      if (intent.kind === 'supervisor-upgrade') {
        this.#reconcileSupervisorUpgrade(intent, context)
        continue
      }
      if (intent.kind !== 'upgrade' && intent.kind !== 'rollback') continue
      // Reconcile never races the durable rolling_back machine: the rollback
      // owns the pointer and the terminal receipt until it commits.
      if (intent.state === 'rolling_back' || intent.state === 'recovery_required') continue
      const read = readJournal(intent)
      if (read.problem !== undefined) continue
      const journal = read.journal
      const remote = payload.operations.find((op) => op.operationId === intent.operationId)
      const target = intent.targetDigest
      const controlSawTarget =
        target !== null && payload.currentDigest === target &&
        journal.candidateActivated === true
      if (remote?.state === 'succeeded' || controlSawTarget) {
        const phaseSeq = intent.phaseSeq + 1
        const nextJournal: ActivationJournal = {
          ...journal,
          phase: 'succeeded',
          result: 'succeeded',
          updatedAt: this.#now().toISOString(),
        }
        const event: OperationEvent = {
          phase: 'succeeded',
          phaseSeq,
          currentDigest: target,
          detail: 'control confirmed the target release is active',
        }
        // Terminal intent + durable event receipt + unlock are one
        // transaction: a crash can never leave a succeeded intent that is
        // still holding the slot (and therefore never unlocked).
        if (!this.#finalizeReconciled(intent, phaseSeq, nextJournal, event)) {
          this.#logger.warn('[starhive-supervisor] reconcile finalize deferred', {
            operationId: intent.operationId,
          })
        }
        continue
      }
      if (
        journal.switched === true &&
        payload.currentDigest !== null &&
        target !== null &&
        payload.currentDigest !== target
      ) {
        // Remote and local disagree after a switch: never guess, never replay.
        context.commit(intent, 'recovery_required', intent.phaseSeq + 1, {
          ...journal,
          phase: 'recovery_required',
          result: 'recovery_required',
        }, { durable: true })
        context.emitEvent(
          {
            phase: 'recovery_required',
            phaseSeq: intent.phaseSeq + 1,
            errorCode: 'RECOVERY_REQUIRED',
            detail: 'control reports a different current release after the switch',
          },
          intent,
        )
      }
    }
  }

  /**
   * Close a locally noticed success atomically. Production wires
   * `finalizeEvent` (the maintenance client builds the envelope and flushes
   * the outbox); constructors without a client build the same envelope and
   * commit through the store directly. Either way the terminal state, the
   * durable receipt and the unlock share one transaction.
   */
  #finalizeReconciled(
    intent: SupervisorIntent,
    phaseSeq: number,
    journal: ActivationJournal,
    event: OperationEvent,
  ): boolean {
    const finalize = this.#options.finalizeEvent
    if (finalize !== undefined) {
      try {
        return finalize({
          operationId: intent.operationId,
          state: 'succeeded',
          phaseSeq,
          journal,
          event,
        })
      } catch (error) {
        this.#logger.warn('[starhive-supervisor] reconcile finalize failed', {
          operationId: intent.operationId,
          error: error instanceof Error ? error.name : 'unknown',
        })
        return false
      }
    }
    const facts = this.#probeFacts()
    let envelope: ReturnType<typeof buildMaintenanceEnvelope>
    try {
      envelope = buildMaintenanceEnvelope('maintenance.event', {
        operationId: intent.operationId,
        requestHash: intent.requestHash,
        kind: intent.kind,
        phase: event.phase,
        phaseSeq,
        currentDigest:
          event.currentDigest === undefined ? facts.currentDigest : event.currentDigest,
        stateVersion: event.stateVersion ?? facts.stateVersion,
        identityGeneration: event.identityGeneration ?? facts.identityGeneration,
        ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
        ...(event.detail === undefined ? {} : { detail: event.detail }),
      })
    } catch {
      return false
    }
    let applied: boolean
    try {
      applied = this.#options.store.finalizeIntentWithReceipt({
        operationId: intent.operationId,
        state: 'succeeded',
        phaseSeq,
        journal,
        envelope: envelope as never,
      })
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] reconcile finalize failed', {
        operationId: intent.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
      return false
    }
    if (applied) this.#emit(intent, event)
    return applied
  }

  /**
   * Reconnect completion for an independent supervisor upgrade. The local
   * handover journal is authoritative for the supervisor release; control only
   * needs to learn the terminal fact. A confirm that was lost before the
   * restart is therefore completed on the next maintenance reconcile.
   */
  #reconcileSupervisorUpgrade(
    intent: SupervisorIntent,
    context: OperationReconcileContext,
  ): void {
    const handover = this.#handover.read()
    if (handover === undefined || handover.operationId !== intent.operationId) return
    const running = this.#supervisorDigest()
    const read = readJournal(intent)
    if (read.problem !== undefined) return
    const journal = read.journal
    const facts = this.#probeFacts()
    if (handover.phase === 'confirmed' && running === handover.newDigest) {
      this.#options.store.setMeta('supervisorDigest', handover.newDigest)
      context.commit(
        intent,
        'succeeded',
        intent.phaseSeq + 1,
        {
          ...journal,
          phase: 'succeeded',
          handoverPhase: 'confirmed',
          result: 'succeeded',
          updatedAt: this.#now().toISOString(),
        },
        { durable: true },
      )
      context.emitEvent(
        {
          phase: 'succeeded',
          phaseSeq: intent.phaseSeq + 1,
          currentDigest: facts.currentDigest,
          detail: 'new supervisor confirmed and maintenance reconnected',
        },
        intent,
      )
      this.#options.emitResult?.(intent, {
        status: 'succeeded',
        phase: 'succeeded',
        currentDigest: facts.currentDigest,
        stateVersion: facts.stateVersion,
        identityGeneration: facts.identityGeneration,
      })
      this.#options.store.releaseMutationLock(intent.operationId)
      this.#handover.remove()
      return
    }
    if (handover.phase === 'rolled-back') {
      context.commit(
        intent,
        'rolled_back',
        intent.phaseSeq + 1,
        {
          ...journal,
          phase: 'rolled_back',
          handoverPhase: 'rolled-back',
          result: 'rolled_back',
          updatedAt: this.#now().toISOString(),
        },
        { durable: true },
      )
      context.emitEvent(
        {
          phase: 'rolled_back',
          phaseSeq: intent.phaseSeq + 1,
          currentDigest: facts.currentDigest,
          detail: handover.failure ?? 'supervisor handover rolled back to the previous release',
        },
        intent,
      )
      this.#options.emitResult?.(intent, {
        status: 'rolled_back',
        phase: 'rolled_back',
        currentDigest: facts.currentDigest,
        stateVersion: facts.stateVersion,
        identityGeneration: facts.identityGeneration,
        ...(handover.failure === undefined ? {} : { detail: handover.failure }),
      })
      this.#options.store.releaseMutationLock(intent.operationId)
      this.#handover.remove()
    }
  }

  #handleFailure(
    kind: MaintenanceOperationKind,
    operationId: string,
    journal: ActivationJournal,
    state: string,
    error: unknown,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
  ): void {
    const stage = error instanceof OtaError ? error.stage : state
    const code = mapErrorCode(error, stage)
    const detail = errorDetail(error)
    this.#logger.warn('[starhive-supervisor] ota operation failed', {
      operationId,
      kind,
      stage,
      code,
    })
    journal.failure = { stage, code, detail }
    journal.result = kind === 'rollback' ? 'rollback_failed' : 'failed'
    const switched =
      journal.switched === true ||
      journal.helperStarted === true ||
      journal.rollbackAttempted === true
    const recovery = error instanceof OtaError && error.recovery
    if (switched || recovery) {
      commit('recovery_required', {}, true)
      emit('recovery_required', detail, code, this.#currentDigest())
      return
    }
    const phase: OtaOperationState = kind === 'rollback' ? 'rollback_failed' : 'failed'
    commit(phase, {}, true)
    emit(phase, detail, code, this.#currentDigest())
    if (phase === 'failed' || phase === 'rollback_failed') {
      this.#options.store.releaseMutationLock(operationId)
    }
  }

  // -------------------------------------------------------------------------
  // local facts / config
  // -------------------------------------------------------------------------

  #probeFacts(): OtaProbeFacts {
    if (this.#options.probe !== undefined) return this.#options.probe()
    return {
      currentDigest: this.#currentDigest(),
      // Single source: the broker's latest ready-marker report.
      stateVersion: this.#options.store.brokerStateVersion() ?? 0,
      identityGeneration: Number(this.#options.store.getMeta('identityGeneration') ?? 1),
    }
  }

  /**
   * Persist one broker-ready schema report. Valid reports update both the
   * device-wide current schema version and the observed-schema record for the
   * release that reported it; an absent/invalid report writes nothing.
   */
  #recordBrokerSchemaReport(digest: string, stateVersion: number | undefined): void {
    if (stateVersion === undefined) return
    if (!this.#options.store.recordBrokerStateVersion(stateVersion)) return
    this.#options.store.recordReleaseCompatibility(digest, stateVersion)
  }

  #currentDigest(): string | null {
    const meta = this.#options.store.getMeta('currentDigest')
    if (meta !== undefined && isSha256Hex(meta)) return meta
    try {
      const text = readFileSync(this.#launchStatePath, 'utf8').trim().split('\n')
      const candidate = text[1]
      return candidate !== undefined && isSha256Hex(candidate) ? candidate : null
    } catch {
      return null
    }
  }

  #readConfig(): {
    controlInstanceId?: string
    deviceId?: string
    enrollmentId?: string
    installId?: string
    mtlsUrl?: string
    routeId?: string
    caPemSha256?: string
    bootstrapServerSpkiSha256?: string
    identityGeneration?: number
  } {
    const path = join(this.#options.dataDir, 'config.json')
    if (!existsSync(path)) return {}
    try {
      const value = JSON.parse(readFileSync(path, 'utf8')) as unknown
      if (!isRecord(value) || value.schemaVersion !== 1) {
        throw new Error('config schema mismatch')
      }
      const config: Record<string, string | number | undefined> = {}
      const keys = [
        'controlInstanceId',
        'deviceId',
        'enrollmentId',
        'installId',
        'mtlsUrl',
        'routeId',
        'caPemSha256',
        'bootstrapServerSpkiSha256',
      ] as const
      for (const key of keys) {
        if (typeof value[key] === 'string') config[key] = value[key] as string
      }
      if (typeof value.identityGeneration === 'number') {
        config.identityGeneration = value.identityGeneration
      }
      return config
    } catch (error) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'probing',
        `broker config is unreadable: ${errorDetail(error)}`,
        true,
      )
    }
  }

  /**
   * Rewrite only `releaseDigest` in the durable device config, atomically
   * (`0600`, fsync, rename, directory fsync) and preserving every other field.
   * The broker launcher reads this value; a missing/unreadable config is a
   * recovery condition, never silently ignored.
   */
  #writeConfigReleaseDigest(digest: string): void {
    if (!isSha256Hex(digest)) {
      throw new OtaError('RECOVERY_REQUIRED', 'activating', 'invalid release digest for config')
    }
    const path = join(this.#options.dataDir, 'config.json')
    let value: unknown
    try {
      value = JSON.parse(readFileSync(path, 'utf8'))
    } catch (error) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'activating',
        `broker config is unreadable: ${errorDetail(error)}`,
        true,
      )
    }
    if (!isRecord(value) || value.schemaVersion !== 1) {
      throw new OtaError('RECOVERY_REQUIRED', 'activating', 'broker config schema mismatch', true)
    }
    atomicWriteJson(path, { ...value, releaseDigest: digest }, 0o600)
  }

  #configSnapshot(digest: string | undefined): Record<string, unknown> {
    return {
      releaseDigest: digest ?? null,
      brokerCommand: digest === undefined ? null : this.#brokerCommand(digest),
      launchStatePath: this.#launchStatePath,
    }
  }

  #brokerCommand(digest: string): string {
    return join(this.#options.dataDir, 'releases', digest, 'runtime', 'launcher', 'run.sh')
  }

  #fetchInput(
    command: OperationCommand,
    target: string,
    journal: ActivationJournal,
  ): ReleaseFetchInput {
    const config = this.#readConfig()
    const cached = readClaimCache(this.#options.dataDir)
    if (!isRecord(cached)) {
      throw new OtaError(
        'RECOVERY_REQUIRED',
        'staging',
        'claim cache is missing; run bootstrap repair before OTA',
        true,
      )
    }
    const parsedClaim = bootstrapClaimResultSchema.safeParse(
      (cached as unknown as ClaimCache).result,
    )
    if (!parsedClaim.success) {
      throw new OtaError('RECOVERY_REQUIRED', 'staging', 'claim cache is invalid', true)
    }
    const claim = parsedClaim.data
    const mtlsUrl = config.mtlsUrl ?? claim.config.mtlsUrl
    const url = new URL(mtlsUrl)
    const bootstrapUrl = `https://${url.hostname}${url.port === '' ? '' : `:${url.port}`}/bootstrap/v1`
    const keyPath = join(this.#options.dataDir, 'state', 'bootstrap', 'device.key')
    let privateKeyPem: string
    try {
      privateKeyPem = readFileSync(keyPath, 'utf8')
    } catch {
      throw new OtaError('RECOVERY_REQUIRED', 'staging', 'device key is missing', true)
    }
    const privateKey = createPrivateKey(privateKeyPem)
    const publicKey = createPublicKey(privateKey)
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const deadline =
      journal.deadline ?? new Date(this.#now().getTime() + 24 * 60 * 60 * 1_000).toISOString()
    const descriptor: BootstrapPublicDescriptor = {
      schemaVersion: 1,
      instanceId: (config.controlInstanceId ??
        claim.config.controlInstanceId) as BootstrapPublicDescriptor['instanceId'],
      routeId: (config.routeId ?? claim.config.routeId) as BootstrapPublicDescriptor['routeId'],
      bootstrapUrl,
      mtlsUrl,
      caPemBase64: Buffer.from(claim.caBundle, 'utf8').toString('base64'),
      caPemSha256: (config.caPemSha256 ??
        claim.config.caPemSha256) as BootstrapPublicDescriptor['caPemSha256'],
      bootstrapServerSpkiSha256: (config.bootstrapServerSpkiSha256 ??
        claim.config
          .bootstrapServerSpkiSha256) as BootstrapPublicDescriptor['bootstrapServerSpkiSha256'],
      platform: this.#installedPlatform(),
      issuedAt: Math.floor(this.#now().getTime() / 1_000),
    }
    const scopedClaim: BootstrapClaimResult = {
      ...claim,
      config: { ...claim.config, mtlsUrl },
      initialReleaseGrant: {
        scope: 'install',
        operationId: command.operationId,
        deviceId: claim.deviceId,
        enrollmentId: claim.enrollmentId,
        releaseDigest: target,
        expiresAt: deadline,
      },
    }
    return {
      descriptor,
      claim: scopedClaim,
      identity: {
        installId: config.installId ?? 'unknown',
        attemptId: 'ota',
        privateKeyPem,
        privateKey,
        publicKey,
        spkiDer,
        spkiSha256: createHash('sha256').update(spkiDer).digest('hex'),
      },
      dataDir: this.#options.dataDir,
    }
  }

  /**
   * Platform bound for the artifact request. The running release's own
   * manifest carries the exact `arch/minimumGlibc` the packer targeted, so OTA
   * does not invent a different value than bootstrap used.
   */
  #installedPlatform(): { arch: 'x64' | 'arm64'; minimumGlibc: string } {
    const digest = this.#currentDigest()
    if (digest !== null) {
      try {
        const manifest = parseReleaseManifest(
          JSON.parse(
            readFileSync(join(this.#options.dataDir, 'releases', digest, 'manifest.json'), 'utf8'),
          ),
        )
        return {
          arch: manifest.target.arch,
          minimumGlibc: manifest.target.minimumGlibc,
        }
      } catch {
        // Bootstrap-era releases may not persist manifest.json; fall through.
      }
    }
    return { arch: detectArch(), minimumGlibc: detectMinimumGlibc() }
  }

  #defaultTmuxCheck(): { readonly ok: true } | { readonly ok: false; readonly code: string } {
    const pidPath = join(this.#options.supervisorRoot, 'run', 'tmux.pid')
    if (!existsSync(pidPath)) return { ok: true }
    const tmuxPid = Number(readFileSync(pidPath, 'utf8').trim())
    const brokerPid = this.#broker.pid()
    if (!Number.isSafeInteger(tmuxPid) || tmuxPid <= 0 || brokerPid === undefined) {
      return { ok: true }
    }
    return assertTmuxOutsideBrokerCgroup({ tmuxPid, brokerPid })
  }

  #stopTimeout(): number {
    return this.#options.stopTimeoutMs ?? DEFAULT_OTA_STOP_TIMEOUT_MS
  }

  #readyTimeout(): number {
    return this.#options.readyTimeoutMs ?? DEFAULT_BROKER_READY_TIMEOUT_MS
  }

  #commit(
    operationId: string,
    state: string,
    phaseSeq: number,
    journal: ActivationJournal,
    durable = false,
  ): void {
    if (durable) {
      this.#options.store.recordIntentPhaseDurably(operationId, state, phaseSeq, journal)
    } else {
      this.#options.store.recordIntentPhase(operationId, state, phaseSeq, journal)
    }
  }

  #emit(intent: SupervisorIntent, event: {
    readonly phase: OtaOperationState
    readonly phaseSeq: number
    readonly detail?: string
    readonly errorCode?: GatewayErrorCode
    readonly currentDigest?: string | null
    readonly stateVersion?: number
    readonly identityGeneration?: number
  }): void {
    this.#options.emitEvent?.(intent, event)
  }

  #contextFor(intent: SupervisorIntent): OperationExecutionContext {
    return {
      store: this.#options.store,
      intent,
      emitEvent: (event) => this.#options.emitEvent?.(intent, event),
      emitResult: (result) => this.#options.emitResult?.(intent, result),
      commit: (state, phaseSeq, journal, options) =>
        this.#commit(
          intent.operationId,
          state,
          phaseSeq,
          journal as unknown as ActivationJournal,
          options?.durable,
        ),
    }
  }
}

function defaultAvailableBytes(path: string): number {
  const stats = statfsSync(path)
  return stats.bavail * stats.bsize
}

function detectArch(): 'x64' | 'arm64' {
  if (process.arch === 'x64' || process.arch === 'arm64') return process.arch
  throw new OtaError('INTERNAL', 'staging', `unsupported architecture: ${process.arch}`)
}

function detectMinimumGlibc(): string {
  const override = process.env.STARHIVE_MINIMUM_GLIBC ?? process.env.STARHIVE_GLIBC_VERSION
  if (override !== undefined && /^\d+\.\d+$/.test(override)) return override
  // The bootstrap descriptor carries the real bound; a supervisor restarted
  // from the install slot uses this conservative default until WP09 enriches it.
  return '2.28'
}
