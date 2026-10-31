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
  computeReleaseDigest,
  parseReleaseManifest,
  type ReleaseManifest,
} from '../bootstrap/manifest.js'
import type {
  FetchedRelease,
  ReleaseFetchInput,
} from '../bootstrap/release-types.js'
import { installRelease, installSupervisorRelease, verifyReleaseTree } from '../bootstrap/install.js'
import { readClaimCache, type ClaimCache } from '../bootstrap/state.js'
import { BrokerProcess } from './broker-process.js'
import {
  DEFAULT_HANDOVER_TIMEOUT_MS,
  HANDOVER_JOURNAL_SCHEMA_VERSION,
  createSupervisorHandoverPort,
  type HandoverJournal,
  type SupervisorHandoverPort,
} from './handover.js'
import {
  atomicWriteTextFile,
  isSha256Hex,
  parseHandshake,
  verifyHandshake,
  writeLaunchState,
  type LaunchState,
} from './launch-state.js'
import { MtlsReleaseFetcher } from './downloads.js'
import {
  OperationRegistry,
  type OperationCommand,
  type OperationExecutionContext,
  type OperationExecutor,
  type OperationReconcileContext,
} from './operations.js'
import {
  SupervisorStore,
  TERMINAL_INTENT_STATES,
  type SupervisorIntent,
} from './state-store.js'
import { assertTmuxOutsideBrokerCgroup } from './tmux.js'

const ZERO_DIGEST = '0'.repeat(64)
const JOURNAL_SCHEMA_VERSION = 1
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024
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
  ): Promise<{ readonly ok: true; readonly pid: number } | { readonly ok: false; readonly error: string }>
  awaitReady(
    pid: number,
    nonce: string,
    timeoutMs: number,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string }>
  quiesce(timeoutMs: number): Promise<QuiesceResult>
  stop(options: {
    readonly force: boolean
    readonly timeoutMs?: number
  }): Promise<{ readonly stopped: boolean; readonly forced: boolean }>
  checkpoint(): Promise<void>
  markUncertain(taskIds: readonly string[]): Promise<void>
  running(): boolean
  pid(): number | undefined
}

/** Persisted activation journal (lives in `supervisor_intent.journal`). */
export interface ActivationJournal {
  readonly schemaVersion: number
  [key: string]: unknown
  phase: string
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
  candidateStarted?: boolean
  candidatePid?: number
  candidateNonce?: string
  candidateActivated?: boolean
  candidateReadyAt?: string
  rollbackAttempted?: boolean
  rollbackReason?: string
  rolledBack?: boolean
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

function readJournal(intent: SupervisorIntent): ActivationJournal {
  const raw = intent.journal
  if (raw.schemaVersion !== JOURNAL_SCHEMA_VERSION) {
    return { schemaVersion: JOURNAL_SCHEMA_VERSION, phase: intent.state }
  }
  return { ...(raw as unknown as ActivationJournal), phase: intent.state }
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
      return result.ok ? { ok: true, pid: result.pid } : { ok: false, error: result.error }
    },
    async awaitReady(pid, nonce, timeoutMs) {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        try {
          const handshake = parseHandshake(readFileSync(readyPath, 'utf8'))
          const verdict = verifyHandshake({
            handshake,
            expectedNonce: nonce,
            expectedPid: pid,
          })
          if (verdict.ok) return { ok: true }
        } catch {
          // A missing/partial ready marker is not health yet.
        }
        if (Date.now() > deadline) return { ok: false, code: 'BROKER_NOT_READY' }
        await sleep(25)
      }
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
    const journal = readJournal(intent)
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
    const journal = readJournal(intent)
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
      phaseSeq += 1
      this.#commit(command.operationId, state, phaseSeq, journal, durable)
    }
    const emit = (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ): void => {
      context.emitEvent({
        phase,
        phaseSeq,
        ...(detail === undefined ? {} : { detail: detail.slice(0, 512) }),
        ...(errorCode === undefined ? {} : { errorCode }),
        ...(currentDigest === undefined ? {} : { currentDigest }),
        ...(journal.stateVersion === undefined ? {} : { stateVersion: journal.stateVersion }),
      })
    }

    try {
      if (kind === 'upgrade') {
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
      installRelease(this.#options.dataDir, journal.stagingRoot as string, manifest)
      // Keep the manifest next to the published tree so a later rollback can
      // verify it without trusting a mutable staging directory.
      atomicWriteTextFile(
        join(this.#options.dataDir, 'releases', manifest.releaseDigest, 'manifest.json'),
        JSON.stringify(manifest),
      )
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
        journal.newConfig = { brokerCommand: this.#brokerCommand(target) }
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
      this.#verifyRollbackTarget(target, facts.stateVersion)
      journal.oldDigest = facts.currentDigest
      journal.newDigest = target
      journal.stateVersion = facts.stateVersion
      journal.oldConfig = this.#configSnapshot(facts.currentDigest)
      journal.newConfig = { brokerCommand: this.#brokerCommand(target) }
      journal.probe = {
        currentDigest: facts.currentDigest,
        stateVersion: facts.stateVersion,
        identityGeneration: facts.identityGeneration,
        compatibleUpTo: this.#options.store.releaseCompatibility()[target] ?? null,
      }
      commit('verifying', { probe: journal.probe })
      emit('verifying', 'rollback target manifest and schema compatibility verified')
      commit('activating', {}, true)
      emit('activating', 'activation journal committed; quiescing broker')
    }
    if (journal.phase === 'activating') {
      await this.#activate({ kind: 'rollback', command, journal, commit, emit })
    }
  }

  #verifyRollbackTarget(target: string, stateVersion: number): void {
    const releaseDir = join(this.#options.dataDir, 'releases', target)
    const manifest = this.#readInstalledManifest(releaseDir, target)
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
    const readyTimeout = this.#options.readyTimeoutMs ?? DEFAULT_BROKER_READY_TIMEOUT_MS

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
        lastGoodDigest: oldDigest,
        operationId: command.operationId,
      }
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
      const nonce = randomBytes(16).toString('hex')
      const started = await this.#broker.start(newDigest, nonce)
      if (!started.ok) {
        await this.#rollbackOnce(kind, command, journal, commit, emit, started.error)
        return
      }
      journal.candidateStarted = true
      journal.candidatePid = started.pid
      journal.candidateNonce = nonce
      commit('activating', {}, true)
    }

    const pid = journal.candidatePid
    const nonce = journal.candidateNonce
    if (pid === undefined || nonce === undefined) {
      await this.#rollbackOnce(kind, command, journal, commit, emit, 'candidate process is unknown')
      return
    }
    const ready = await this.#broker.awaitReady(pid, nonce, readyTimeout)
    if (!ready.ok) {
      await this.#rollbackOnce(
        kind,
        command,
        journal,
        commit,
        emit,
        `candidate broker is not healthy (${ready.code})`,
      )
      return
    }

    journal.candidateActivated = true
    journal.candidateReadyAt = this.#now().toISOString()
    commit('awaiting_connection', {}, true)
    emit(
      'awaiting_connection',
      'candidate broker is locally healthy; waiting for control',
      undefined,
      newDigest,
    )
  }

  async #rollbackOnce(
    kind: MaintenanceOperationKind,
    command: OperationCommand,
    journal: ActivationJournal,
    commit: (state: string, extra?: Partial<ActivationJournal>, durable?: boolean) => void,
    emit: (
      phase: OtaOperationState,
      detail?: string,
      errorCode?: GatewayErrorCode,
      currentDigest?: string | null,
    ) => void,
    reason: string,
  ): Promise<void> {
    if (kind === 'rollback' || journal.rollbackAttempted === true) {
      journal.result = 'rollback_failed'
      journal.failure = { stage: 'activating', code: 'RECOVERY_REQUIRED', detail: reason }
      commit('rollback_failed', {}, true)
      emit('rollback_failed', reason, 'RECOVERY_REQUIRED', this.#currentDigest())
      this.#options.store.releaseMutationLock(command.operationId)
      return
    }
    journal.rollbackAttempted = true
    journal.rollbackReason = reason
    commit('rolling_back', {}, true)
    emit('rolling_back', reason)

    // Kill an unhealthy candidate; its handshake never became health evidence.
    await this.#broker.stop({ force: true, timeoutMs: this.#stopTimeout() })
    await this.#broker.checkpoint()

    const lastGood = journal.oldDigest as string
    writeLaunchState(this.#launchStatePath, {
      schemaVersion: '1',
      candidateDigest: lastGood,
      lastGoodDigest: lastGood,
      operationId: command.operationId,
    })
    this.#options.store.setMeta('currentDigest', lastGood)
    journal.switched = false
    journal.rolledBack = true
    commit('rolling_back', {}, true)

    const nonce = randomBytes(16).toString('hex')
    const started = await this.#broker.start(lastGood, nonce)
    const ready =
      started.ok ? await this.#broker.awaitReady(started.pid, nonce, this.#readyTimeout()) : undefined
    if (started.ok && ready?.ok === true) {
      commit('rolled_back', {}, true)
      emit('rolled_back', reason, undefined, lastGood)
      this.#options.store.releaseMutationLock(command.operationId)
      return
    }
    journal.result = 'rollback_failed'
    commit('rollback_failed', {}, true)
    emit(
      'rollback_failed',
      `last-good release did not become healthy: ${reason}`.slice(0, 512),
      'RECOVERY_REQUIRED',
      lastGood,
    )
    this.#options.store.releaseMutationLock(command.operationId)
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
      const journal = readJournal(intent)
      const remote = payload.operations.find((op) => op.operationId === intent.operationId)
      const target = intent.targetDigest
      const controlSawTarget =
        target !== null && payload.currentDigest === target &&
        journal.candidateActivated === true
      if (remote?.state === 'succeeded' || controlSawTarget) {
        context.commit(intent, 'succeeded', intent.phaseSeq + 1, {
          ...journal,
          phase: 'succeeded',
          result: 'succeeded',
          updatedAt: this.#now().toISOString(),
        }, { durable: true })
        context.emitEvent(
          {
            phase: 'succeeded',
            phaseSeq: intent.phaseSeq + 1,
            currentDigest: target,
            detail: 'control confirmed the target release is active',
          },
          intent,
        )
        this.#options.store.releaseMutationLock(intent.operationId)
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
    const journal = readJournal(intent)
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
    const switched = journal.switched === true || journal.helperStarted === true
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
      stateVersion: Number(this.#options.store.getMeta('stateVersion') ?? 0),
      identityGeneration: Number(this.#options.store.getMeta('identityGeneration') ?? 1),
    }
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
