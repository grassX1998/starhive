/**
 * Supervisor service (gateway-plan §7.1/§7.4/§13, WP06).
 *
 * One ordinary-user process owns:
 *
 * - `state/supervisor.db` (single writer, shared durable inbox/outbox
 *   migrations plus supervisor intents);
 * - the `/maintenance` client and the command reducer;
 * - the startup handshake (`run/handshake`) proving this PID + `/proc`
 *   starttime + per-boot nonce;
 * - the local 0600 IPC socket;
 * - the business broker child process (start/stop only; a broker failure never
 *   takes the maintenance channel down).
 *
 * The stable `boot.sh` owns `launch-state` and process replacement; this service
 * never writes that file and never parses/handles the broker's `node.db`.
 *
 * @module @starhive/node/supervisor/service
 */
import { existsSync, readFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  maintenanceCommandPayloadSchema,
  maintenanceReconcilePayloadSchema,
  type MaintenanceAdmissionPayload,
  type MaintenanceEventPayload,
  type MaintenanceReconcilePayload,
  type OtaOperationState,
} from '@starhive/contracts'
import {
  readInstalledReleaseManifest,
  verifyReleaseTree,
} from '../bootstrap/install.js'
import type { FetchedRelease, ReleaseFetchInput } from '../bootstrap/release-types.js'
import type { NodeCoreLogger } from '../core/config.js'
import type { DurableNodeContext } from '../core/durable.js'
import type { NodeSecureTlsOptions } from '../core/secure-client.js'
import { BrokerProcess, defaultBrokerCommand } from './broker-process.js'
import {
  MaintenanceCommandHandler,
  type LocalProbeFacts,
  type ResultOnlyScope,
  type SupervisorIdentityPhase,
  type SupervisorIdentityState,
} from './handler.js'
import {
  SupervisorIpcServer,
} from './ipc.js'
import {
  createHandshake,
  isBootNonce,
  isSha256Hex,
  parseLaunchState,
  writeHandshake,
  type SupervisorHandshake,
} from './launch-state.js'
import { reconcileHandoverOnStartup } from './handover.js'
import {
  MaintenanceClient,
  newMaintenanceEpoch,
  type MaintenanceClientPhase,
} from './maintenance-client.js'
import {
  type OperationEvent,
  type OperationRegistry,
} from './operations.js'
import {
  DEFAULT_BROKER_READY_TIMEOUT_MS,
  OtaLifecycle,
  awaitBrokerReady,
  type OtaBrokerPort,
  type OtaLifecycleOptions,
  type OtaProbeFacts,
} from './ota.js'
import {
  SupervisorStore,
  TERMINAL_INTENT_STATES,
  type SupervisorIntent,
} from './state-store.js'
import { IdentityRotationExecutor } from './identity.js'
import type { OperationResult } from './operations.js'
import {
  UninstallExecutor,
  createDefaultUninstallHost,
  type UninstallHost,
} from './uninstall.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export interface SupervisorBrokerConfig {
  /** Absolute launcher path; omitted means this WP does not own a broker. */
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: NodeJS.ProcessEnv
  readonly cwd?: string
  readonly stopTimeoutMs?: number
}

export interface SupervisorOtaConfig {
  /** Broker root; defaults to the parent of `home`. */
  readonly dataDir?: string
  readonly fetcher?: (input: ReleaseFetchInput) => Promise<FetchedRelease>
  readonly broker?: OtaBrokerPort
  readonly diskAvailable?: (path: string) => number
  readonly tmuxCheck?: () => { readonly ok: true } | { readonly ok: false; readonly code: string }
  readonly readyTimeoutMs?: number
  readonly quiesceTimeoutMs?: number
}

export interface SupervisorUninstallConfig {
  /** Override the capsule host (tests) or run the capsule in-process. */
  readonly host?: UninstallHost
  readonly inlineCapsule?: boolean
  /** `$HOME/.local/state/starhive-maintenance` override. */
  readonly stateRoot?: string
  readonly quiesceTimeoutMs?: number
}

export interface SupervisorServiceOptions {
  /** Supervisor root (`.../starhive-broker/supervisor`). */
  readonly home: string
  readonly databasePath?: string
  readonly handshakePath?: string
  readonly ipcPath?: string
  readonly serverUrl: string
  readonly tls?: NodeSecureTlsOptions
  readonly deviceId: string
  readonly enrollmentId: string
  readonly bootId?: string
  readonly maintenanceEpoch?: string
  readonly supervisorVersion: string
  readonly releaseDigest: string
  readonly broker?: SupervisorBrokerConfig
  /** Defaults to `false` when no broker command is configured. */
  readonly startBroker?: boolean
  readonly bootNonce?: string
  readonly checksPassed?: boolean
  readonly failureCode?: string
  readonly heartbeatIntervalMs?: number
  readonly reconnectDelayMs?: number
  readonly reconnectMaxDelayMs?: number
  readonly reconnectJitterMs?: number
  readonly probe?: () => LocalProbeFacts
  readonly resultOnly?: () => ResultOnlyScope | undefined
  readonly onReconcile?: (payload: MaintenanceReconcilePayload) => void | Promise<void>
  readonly operations?: OperationRegistry
  /** WP08 real upgrade/rollback executors; inert placeholders when omitted. */
  readonly ota?: SupervisorOtaConfig
  /** WP10 uninstall executor/capsule overrides (host, inline tests). */
  readonly uninstall?: SupervisorUninstallConfig
  readonly logger?: NodeCoreLogger
  readonly now?: () => Date
}

export interface SupervisorStatus {
  readonly phase: MaintenanceClientPhase
  readonly identityPhase: SupervisorIdentityPhase
  readonly approvalRevision: number
  readonly brokerRunning: boolean
  readonly brokerPid: number | undefined
  readonly lastRejectCode: string | undefined
  readonly handshake: SupervisorHandshake
}

export class SupervisorService {
  readonly store: SupervisorStore
  readonly client: MaintenanceClient
  readonly handler: MaintenanceCommandHandler
  readonly broker: BrokerProcess | undefined
  readonly ota: OtaLifecycle | undefined
  readonly uninstall: UninstallExecutor
  readonly handshake: SupervisorHandshake
  readonly ipc: SupervisorIpcServer

  readonly #options: SupervisorServiceOptions
  readonly #logger: NodeCoreLogger
  readonly #maintenanceEpoch: string
  #identity: SupervisorIdentityState
  #started = false
  #resuming = false
  #resumeReportPending = false
  #resumedFor: string | undefined
  /**
   * Startup resume, maintenance-ready resume and reconcile share one serial
   * entry. Each task re-reads the latest intent/journal inside the queue; no
   * task may run while a default broker start or the same operation's
   * reconcile is in flight.
   */
  #otaChain: Promise<unknown> = Promise.resolve()

  constructor(options: SupervisorServiceOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#maintenanceEpoch = options.maintenanceEpoch ?? newMaintenanceEpoch()
    this.store = new SupervisorStore({
      path: options.databasePath ?? join(options.home, 'state', 'supervisor.db'),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
    // A bootstrap install publishes the first release outside an OTA
    // operation. Adopt the durable boot fact once so the first upgrade has a
    // verified current digest; `lastGood` wins after a fallback boot.
    if (this.store.getMeta('currentDigest') === undefined) {
      const launchPath = join(options.home, 'launch-state')
      if (existsSync(launchPath)) {
        try {
          const launch = parseLaunchState(readFileSync(launchPath, 'utf8'))
          this.store.setMeta(
            'currentDigest',
            launch.lastGoodDigest === '0'.repeat(64)
              ? launch.candidateDigest
              : launch.lastGoodDigest,
          )
        } catch (error) {
          this.#logger.warn('[starhive-supervisor] launch-state could not be adopted', {
            error: error instanceof Error ? error.name : 'unknown',
          })
        }
      }
    }

    // The running supervisor's own release is independent from the business
    // release after a supervisor-upgrade (§7.4/§13).
    if (this.store.getMeta('supervisorDigest') === undefined) {
      this.store.setMeta('supervisorDigest', options.releaseDigest)
    }

    const nonce = options.bootNonce ?? process.env.STARHIVE_BOOT_NONCE
    if (nonce !== undefined && !isBootNonce(nonce)) {
      throw new Error('STARHIVE_BOOT_NONCE must be 32 lowercase hex')
    }
    this.handshake = createHandshake({
      pid: process.pid,
      ...(nonce === undefined ? {} : { nonce }),
    })

    this.#identity = {
      phase: 'pending',
      approvalRevision: 0,
      maintenanceEpoch: this.#maintenanceEpoch,
      maintenanceReady: false,
    }

    this.client = new MaintenanceClient({
      serverUrl: options.serverUrl,
      ...(options.tls === undefined ? {} : { tls: options.tls }),
      deviceId: options.deviceId,
      enrollmentId: options.enrollmentId,
      bootId: options.bootId ?? newMaintenanceEpoch(),
      releaseDigest: options.releaseDigest,
      supervisorVersion: options.supervisorVersion,
      maintenanceEpoch: this.#maintenanceEpoch,
      store: this.store,
      checksPassed: options.checksPassed ?? true,
      ...(options.failureCode === undefined ? {} : { failureCode: options.failureCode }),
      ...(options.heartbeatIntervalMs === undefined
        ? {}
        : { heartbeatIntervalMs: options.heartbeatIntervalMs }),
      ...(options.reconnectDelayMs === undefined
        ? {}
        : { reconnectDelayMs: options.reconnectDelayMs }),
      ...(options.reconnectMaxDelayMs === undefined
        ? {}
        : { reconnectMaxDelayMs: options.reconnectMaxDelayMs }),
      ...(options.reconnectJitterMs === undefined
        ? {}
        : { reconnectJitterMs: options.reconnectJitterMs }),
      logger: this.#logger,
      onPhase: (phase) => {
        if (phase === 'ready') void this.#resumePending({ report: true })
      },
      onAdmission: (payload) => this.#handleAdmission(payload),
    })

    // The broker is constructed before the handler so the OTA lifecycle can
    // reuse the same child-process handle for a hot restart.
    this.broker =
      options.broker?.command === undefined
        ? undefined
        : new BrokerProcess({
            command: options.broker.command,
            ...(options.broker.args === undefined ? {} : { args: options.broker.args }),
            ...(options.broker.env === undefined ? {} : { env: options.broker.env }),
            ...(options.broker.cwd === undefined ? {} : { cwd: options.broker.cwd }),
            ...(options.broker.stopTimeoutMs === undefined
              ? {}
              : { stopTimeoutMs: options.broker.stopTimeoutMs }),
            logger: this.#logger,
          })

    const dataDir = options.ota?.dataDir ?? dirname(options.home)
    if (options.operations === undefined) {
      const otaOptions: OtaLifecycleOptions = {
        dataDir,
        supervisorRoot: options.home,
        store: this.store,
        deviceId: options.deviceId,
        enrollmentId: options.enrollmentId,
        probe: (): OtaProbeFacts => {
          const facts = this.#probe()
          return {
            currentDigest: facts.currentDigest,
            stateVersion: facts.stateVersion,
            identityGeneration: facts.identityGeneration,
          }
        },
        emitEvent: (intent, event) => this.#emitOtaEvent(intent, event),
        emitResult: (intent, result) => this.#emitResult(intent.operationId, result),
        finalizeResult: (args) => this.#finalizeOtaResult(args),
        finalizeEvent: (args) => this.#finalizeOtaEvent(args),
        sendProgress: (payload) => {
          // Volatile only: download progress never enters the durable inbox.
          if (this.client.isReady) this.client.sendVolatile('maintenance.progress', payload)
        },
        ...(options.ota?.fetcher === undefined ? {} : { fetcher: options.ota.fetcher }),
        ...(options.broker === undefined ? {} : { brokerProcess: this.broker }),
        ...(options.ota?.broker === undefined ? {} : { broker: options.ota.broker }),
        ...(options.ota?.diskAvailable === undefined
          ? {}
          : { diskAvailable: options.ota.diskAvailable }),
        ...(options.ota?.tmuxCheck === undefined ? {} : { tmuxCheck: options.ota.tmuxCheck }),
        ...(options.ota?.readyTimeoutMs === undefined
          ? {}
          : { readyTimeoutMs: options.ota.readyTimeoutMs }),
        ...(options.ota?.quiesceTimeoutMs === undefined
          ? {}
          : { quiesceTimeoutMs: options.ota.quiesceTimeoutMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
        logger: this.#logger,
      }
      this.ota = new OtaLifecycle(otaOptions)
    } else {
      this.ota = undefined
    }

    const operations =
      options.operations ?? (this.ota as OtaLifecycle).registry
    // WP10: uninstall always has a real executor, including restart recovery.
    const otaBroker = options.ota?.broker
    const uninstallHost =
      options.uninstall?.host ??
      createDefaultUninstallHost({
        dataDir,
        stateRoot:
          options.uninstall?.stateRoot ??
          join(homedir(), '.local', 'state', 'starhive-maintenance'),
        home: homedir(),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(otaBroker?.quiesce === undefined
          ? {}
          : {
              quiesce: async (timeoutMs: number) => {
                const result = await otaBroker.quiesce!(timeoutMs)
                return result.ok
                  ? { ok: true as const }
                  : { ok: false as const, code: result.busy ? 'OPERATION_BUSY' : 'QUIESCE_FAILED' }
              },
            }),
        stopBroker: async () => {
          if (otaBroker !== undefined) {
            const result = await otaBroker.stop({ force: false })
            return { stopped: result.stopped }
          }
          if (this.broker !== undefined) {
            const result = await this.broker.stop({ force: false })
            return { stopped: result.stopped }
          }
          return { stopped: true }
        },
      })
    this.uninstall = new UninstallExecutor({
      dataDir,
      supervisorRoot: options.home,
      ...(options.uninstall?.stateRoot === undefined
        ? {}
        : { stateRoot: options.uninstall.stateRoot }),
      host: uninstallHost,
      inlineCapsule: options.uninstall?.inlineCapsule === true,
      store: this.store,
      emitEvent: (intent, event) => this.#emitOtaEvent(intent, event),
      emitResult: (intent, result) => this.#emitResult(intent.operationId, result),
      ...(options.uninstall?.quiesceTimeoutMs === undefined
        ? {}
        : { quiesceTimeoutMs: options.uninstall.quiesceTimeoutMs }),
      supervisorVersion: options.supervisorVersion,
      maintenanceEpoch: this.#maintenanceEpoch,
      ...(options.now === undefined ? {} : { now: options.now }),
      logger: this.#logger,
    })
    operations.register(this.uninstall)
    if (options.tls !== undefined) {
      const identityExecutor = new IdentityRotationExecutor({
        dataDir,
        serverUrl: options.serverUrl,
        tls: options.tls,
        logger: this.#logger,
        ...(options.now === undefined ? {} : { now: options.now }),
        onActivated: (generation) => this.#activateIdentity(generation),
      })
      operations.register(identityExecutor)
    }

    this.handler = new MaintenanceCommandHandler({
      store: this.store,
      operations,
      deviceId: options.deviceId,
      enrollmentId: options.enrollmentId,
      identity: () => this.#currentIdentity(),
      probe: () => this.#probe(),
      emitEvent: (event) => this.#emitEvent(event),
      emitResult: (operationId, result) => this.#emitResult(operationId, result),
      logger: this.#logger,
      ...(options.now === undefined ? {} : { now: options.now }),
    })

    this.ipc = new SupervisorIpcServer({
      path: options.ipcPath ?? join(options.home, 'run', 'supervisor.sock'),
      handlers: {
        status: () => this.status(),
        'broker.start': async () => this.startBroker(),
        'broker.stop': async () => this.stopBroker(),
      },
      logger: this.#logger,
    })
  }

  get identityPhase(): SupervisorIdentityPhase {
    return this.#currentIdentity().phase
  }

  status(): SupervisorStatus {
    return {
      phase: this.client.phase,
      identityPhase: this.#currentIdentity().phase,
      approvalRevision: this.#currentIdentity().approvalRevision,
      brokerRunning: this.broker?.running ?? false,
      brokerPid: this.broker?.pid,
      lastRejectCode: this.client.lastRejectCode,
      handshake: this.handshake,
    }
  }

  async start(): Promise<void> {
    if (this.#started) return
    this.#started = true
    writeHandshake(
      this.#options.handshakePath ?? join(this.#options.home, 'run', 'handshake'),
      this.handshake,
    )
    // A hard reboot or a killed helper leaves the handover journal behind.
    // Confirm only after the startup handshake exists; the helper treats that
    // confirmation as local readiness and never waits on the network.
    const handover = reconcileHandoverOnStartup({
      supervisorRoot: this.#options.home,
      launchStatePath: join(this.#options.home, 'launch-state'),
      runningDigest: this.#options.releaseDigest,
    })
    if (handover !== 'none') {
      this.store.setMeta('supervisorDigest', this.#options.releaseDigest)
      this.#logger.info('[starhive-supervisor] handover journal reconciled', {
        action: handover,
        releaseDigest: this.#options.releaseDigest,
      })
    }

    this.client.onDurable('maintenance.command', (context) => this.#onCommand(context))
    this.client.onDurable('maintenance.reconcile', (context) => this.#onReconcile(context))

    // A crash inside an OTA activation or uninstall capsule is resumed from
    // local intent/journal, without waiting for control.
    const pendingOta = this.#pendingOtaIntents()
    const pendingUninstall = this.#pendingUninstallIntents()
    const resumeLocal = pendingOta.length > 0 || pendingUninstall.length > 0
    if (!resumeLocal && this.broker !== undefined && this.#options.startBroker !== false) {
      // Start the default broker before the maintenance channel dials: the
      // bootstrap release is only usable as a rollback target once its tree is
      // verified, the broker is healthy and the release compatibility baseline
      // is durable. Nothing remote can race that fact.
      const nonce = this.#defaultBrokerNonce()
      // The broker (DSH profile loader) rewrites mutable files under
      // `runtime/launcher/profile` as it starts, so the immutable-tree proof
      // must be taken *before* the spawn, not after the ready handshake.
      const releaseVerified = this.#verifyBaselineReleaseTree()
      const result = await this.broker.start(undefined, {
        STARHIVE_BROKER_NONCE: nonce,
      })
      if (!result.ok) {
        // Maintenance stays usable: broker failure is reported, not fatal.
        this.#logger.error('[starhive-supervisor] broker failed to start', {
          error: result.error,
        })
      } else {
        // A spawn is not health. Only the broker's own ready handshake (the
        // same marker OTA verifies before switching) proves that the release is
        // actually running and safe to bless as a rollback target.
        const ready = await awaitBrokerReady({
          readyPath: join(this.#options.home, 'run', 'broker-ready'),
          pid: result.pid,
          nonce,
          timeoutMs: this.#options.ota?.readyTimeoutMs ?? DEFAULT_BROKER_READY_TIMEOUT_MS,
        })
        if (!ready.ok) {
          this.#logger.warn(
            '[starhive-supervisor] compatibility baseline deferred: broker is not healthy',
            { releaseDigest: this.#options.releaseDigest, code: ready.code },
          )
        } else {
          // The marker also carries the schema version the broker's own store
          // actually runs. That runtime fact is the only source of the current
          // device schema version (and of the baseline); the supervisor never
          // opens the broker's `node.db` or falls back to a local default.
          this.store.recordBrokerStateVersion(ready.stateVersion)
          this.#recordCompatibilityBaseline(ready.stateVersion, releaseVerified)
        }
      }
    }

    this.client.start()
    await this.ipc.start()

    if (resumeLocal) void this.#resumePending({ report: false })
  }

  async stop(): Promise<void> {
    if (!this.#started) return
    this.#started = false
    await this.ipc.stop()
    await this.broker?.stop()
    this.client.stop()
    this.store.close()
  }

  async startBroker(): Promise<{ ok: boolean; pid?: number; error?: string }> {
    if (this.broker === undefined) return { ok: false, error: 'NO_BROKER_CONFIGURED' }
    return this.#serializeOta(async () => {
      // Never start a default broker while an OTA compensation owns the release
      // pointer; the rollback entry alone may spawn the target release.
      if (this.#pendingOtaIntents().length > 0) {
        return { ok: false, error: 'OPERATION_BUSY' }
      }
      const result = await this.broker!.start()
      return result.ok ? { ok: true, pid: result.pid } : { ok: false, error: result.error }
    })
  }

  async stopBroker(): Promise<{ ok: boolean }> {
    await this.broker?.stop()
    return { ok: true }
  }

  // -------------------------------------------------------------------------
  // command intake / reconcile
  // -------------------------------------------------------------------------

  async #onCommand(context: DurableNodeContext): Promise<void> {
    const envelope = context.row.envelope as { payload?: unknown }
    const parsed = maintenanceCommandPayloadSchema.safeParse(envelope.payload)
    if (!parsed.success) {
      context.markRejected('INVALID_PAYLOAD')
      return
    }
    const decision = await this.handler.intake(parsed.data)
    if (!decision.accepted) {
      this.#logger.warn('[starhive-supervisor] maintenance command refused', {
        operationId: decision.operationId,
        code: decision.code,
      })
    } else {
      this.#logger.info('[starhive-supervisor] maintenance command accepted', {
        operationId: decision.operationId,
        duplicate: decision.duplicate,
      })
    }
    context.markProcessed()
  }

  async #onReconcile(context: DurableNodeContext): Promise<void> {
    const envelope = context.row.envelope as { payload?: unknown }
    const parsed = maintenanceReconcilePayloadSchema.safeParse(envelope.payload)
    if (!parsed.success) {
      context.markRejected('INVALID_PAYLOAD')
      return
    }
    if (parsed.data.deviceId !== this.#options.deviceId) {
      context.markRejected('IDENTITY_MISMATCH')
      return
    }
    const payload: MaintenanceReconcilePayload = parsed.data
    await this.#options.onReconcile?.(payload)
    await this.#serializeOta(() => this.ota?.reconcile(payload) ?? Promise.resolve())
    context.markProcessed()
  }

  /**
   * Local repair hook (also used by tests): continue a busy activation with an
   * explicit force. Remote commands cannot flip `force` after intake because a
   * different requestHash is a conflict.
   */
  async forceOperation(operationId: string): Promise<boolean> {
    return this.#serializeOta(
      () => this.ota?.forceOperation(operationId) ?? Promise.resolve(false),
    )
  }

  /** One serial entry for startup resume, maintenance-ready resume, reconcile. */
  #serializeOta<T>(task: () => T | Promise<T>): Promise<T> {
    const run = this.#otaChain.then(task, task)
    this.#otaChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** Resume non-terminal intents once the maintenance channel is ready. */
  async #resumePending(options: { readonly report: boolean }): Promise<void> {
    if (this.#resuming) {
      if (options.report) this.#resumeReportPending = true
      return
    }
    const marker = this.#startMarker()
    if (options.report && this.#resumedFor === marker) return
    this.#resuming = true
    try {
      const intents = this.#pendingOtaIntents()
      for (const intent of intents) {
        if (this.ota === undefined) continue
        try {
          await this.#serializeOta(async () => {
            // Re-read the latest row inside the serial gate: another entry may
            // have advanced or closed this operation while we were queued.
            const current = this.store.getIntent(intent.operationId)
            if (current === undefined || TERMINAL_INTENT_STATES.has(current.state)) return
            await this.ota!.resumeIntent(current)
          })
        } catch (error) {
          this.#logger.error('[starhive-supervisor] intent resume failed', {
            operationId: intent.operationId,
            error: error instanceof Error ? error.name : 'unknown',
          })
        }
      }
      for (const intent of this.#pendingUninstallIntents()) {
        try {
          await this.uninstall.resumeIntent(intent)
        } catch (error) {
          this.#logger.error('[starhive-supervisor] uninstall resume failed', {
            operationId: intent.operationId,
            error: error instanceof Error ? error.name : 'unknown',
          })
        }
      }
      if (options.report) {
        // Re-report the durable fact after a network outage without replaying
        // any already-completed side effect.
        for (const intent of this.#pendingOtaIntents()) {
          const current = this.store.getIntent(intent.operationId)
          if (current === undefined) continue
          this.#emitOtaEvent(current, {
            phase: (current.state === 'accepted' ? 'probing' : current.state) as OtaOperationState,
            phaseSeq: current.phaseSeq,
            detail: 'resumed from local intent after reconnect',
          })
        }
        this.#resumedFor = marker
      }
    } finally {
      this.#resuming = false
      if (this.#resumeReportPending) {
        this.#resumeReportPending = false
        void this.#resumePending({ report: true })
      }
    }
  }

  #startMarker(): string {
    return `${this.#maintenanceEpoch}:${this.client.approvalRevision ?? 'none'}`
  }

  #pendingOtaIntents(): SupervisorIntent[] {
    return this.store
      .activeIntents()
      .filter(
        (intent) =>
          (intent.kind === 'upgrade' ||
            intent.kind === 'rollback' ||
            intent.kind === 'supervisor-upgrade') &&
          !TERMINAL_INTENT_STATES.has(intent.state),
      )
  }

  #pendingUninstallIntents(): SupervisorIntent[] {
    return this.store
      .activeIntents()
      .filter(
        (intent) =>
          intent.kind === 'uninstall' && !TERMINAL_INTENT_STATES.has(intent.state),
      )
  }

  #emitOtaEvent(intent: SupervisorIntent, event: OperationEvent): void {
    this.#emitEvent({
      operationId: intent.operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      phase: event.phase,
      phaseSeq: event.phaseSeq,
      currentDigest:
        event.currentDigest === undefined ? this.#probe().currentDigest : event.currentDigest,
      stateVersion: event.stateVersion ?? this.#probe().stateVersion,
      identityGeneration: event.identityGeneration ?? this.#probe().identityGeneration,
      ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
      ...(event.detail === undefined ? {} : { detail: event.detail }),
    })
  }

  // -------------------------------------------------------------------------
  // identity / probe / events
  // -------------------------------------------------------------------------

  #handleAdmission(payload: MaintenanceAdmissionPayload): void {
    if (payload.phase === 'pending') {
      this.#identity = {
        ...this.#identity,
        phase: 'pending',
        approvalRevision: payload.approvalRevision,
        maintenanceEpoch: payload.maintenanceEpoch,
        maintenanceReady: false,
      }
      return
    }
    if (payload.phase === 'rejected' || payload.phase === 'revoked') {
      this.#identity = {
        ...this.#identity,
        phase: 'revoked',
        approvalRevision: payload.approvalRevision,
        maintenanceEpoch: payload.maintenanceEpoch,
        maintenanceReady: false,
      }
      return
    }
    this.#identity = {
      ...this.#identity,
      phase: 'approved',
      approvalRevision: payload.approvalRevision,
      maintenanceEpoch: payload.maintenanceEpoch,
      maintenanceReady: true,
    }
  }

  #currentIdentity(): SupervisorIdentityState {
    const resultOnly = (this.#options.resultOnly ?? (() => this.#localResultOnlyScope()))()
    return {
      ...this.#identity,
      ...(resultOnly === undefined ? {} : { resultOnly }),
    }
  }

  /**
   * WP10 local result-only fact: while a durable uninstall capsule owns the
   * final receipt, the original identity is allowed to deliver exactly that
   * result. Control remains the authority for accepting it.
   */
  #localResultOnlyScope(): ResultOnlyScope | undefined {
    for (const intent of this.store.listIntents()) {
      if (intent.kind !== 'uninstall' || TERMINAL_INTENT_STATES.has(intent.state)) continue
      const plan = intent.journal.plan
      if (typeof plan !== 'object' || plan === null) continue
      const deadline = (plan as { deadline?: unknown }).deadline
      if (typeof deadline === 'string') {
        return { operationId: intent.operationId, expiresAt: deadline }
      }
    }
    return undefined
  }

  #probe(): LocalProbeFacts {
    if (this.#options.probe !== undefined) return this.#options.probe()
    const digest = this.store.getMeta('currentDigest')
    return {
      currentDigest: digest ?? null,
      // Single source: the broker's latest ready-marker report. The `0` here is
      // only the never-reported initial value for the numeric probe contract;
      // no other path may default or shadow the recorded version.
      stateVersion: this.store.brokerStateVersion() ?? 0,
      identityGeneration: Number(this.store.getMeta('identityGeneration') ?? 1),
    }
  }

  /**
   * Per-start nonce for the default broker. A configured nonce is preserved
   * (tests/ops), otherwise the supervisor generates one so the ready marker
   * can be bound to this spawn.
   */
  #defaultBrokerNonce(): string {
    const configured = this.#options.broker?.env?.STARHIVE_BROKER_NONCE
    return configured !== undefined && isBootNonce(configured)
      ? configured
      : randomBytes(16).toString('hex')
  }

  /**
   * Prove the installed tree of the release this supervisor runs, before the
   * broker can mutate its own runtime profile. A missing/corrupt/unverifiable
   * tree fails closed so a later rollback keeps refusing instead of guessing.
   */
  #verifyBaselineReleaseTree(): boolean {
    const digest = this.#probe().currentDigest
    if (digest === null || !isSha256Hex(digest)) return false
    // Only the release this supervisor actually runs can be a bootstrap
    // baseline. After an OTA switch the switch itself records the candidate;
    // a fallback boot must never bless a digest it is not executing.
    if (digest !== this.#options.releaseDigest) return false
    // Already recorded: no need to hash a live tree a second time.
    if (this.store.releaseCompatibility()[digest] !== undefined) return true
    const dataDir = this.#options.ota?.dataDir ?? dirname(this.#options.home)
    try {
      const manifest = readInstalledReleaseManifest(dataDir, digest)
      verifyReleaseTree(join(dataDir, 'releases', digest), manifest)
      return true
    } catch (error) {
      this.#logger.warn(
        '[starhive-supervisor] compatibility baseline not recorded: release cannot be verified',
        {
          releaseDigest: digest,
          error: error instanceof Error ? error.name : 'unknown',
        },
      )
      return false
    }
  }

  /**
   * Persist the rollback compatibility baseline for the bootstrap-installed
   * release before any upgrade can switch away from it.
   *
   * Bootstrap only publishes files; it never writes `supervisor.db`. Once the
   * default broker for the current release has started, the supervisor records
   * the schema version reported by the broker's own ready handshake (max
   * applied migration in its store). The tree was verified before the spawn
   * (`releaseVerified`); the supervisor never reads `node.db` itself. A broker
   * that did not report its schema stays unrecorded, so a later rollback keeps
   * failing closed instead of guessing compatibility.
   */
  #recordCompatibilityBaseline(
    reportedStateVersion: number | undefined,
    releaseVerified: boolean,
  ): void {
    const facts = this.#probe()
    const digest = facts.currentDigest
    if (digest === null || !isSha256Hex(digest)) return
    if (digest !== this.#options.releaseDigest) return
    if (this.store.releaseCompatibility()[digest] !== undefined) return
    if (this.broker?.running !== true) {
      this.#logger.warn(
        '[starhive-supervisor] compatibility baseline deferred: broker is not running',
        { releaseDigest: digest },
      )
      return
    }
    const stateVersion = reportedStateVersion
    if (
      stateVersion === undefined ||
      !Number.isSafeInteger(stateVersion) ||
      stateVersion < 0
    ) {
      this.#logger.warn(
        '[starhive-supervisor] compatibility baseline deferred: broker reported no schema version',
        { releaseDigest: digest },
      )
      return
    }
    if (!releaseVerified) return
    this.store.recordReleaseCompatibility(digest, stateVersion)
    this.#logger.info('[starhive-supervisor] compatibility baseline recorded', {
      releaseDigest: digest,
      stateVersion,
    })
  }

  /**
   * After a confirmed rotation the broker and supervisor must reconnect with
   * the new certificate. The broker is a child process (restart), while the
   * maintenance client re-reads `pki/current` and dials again.
   */
  async #activateIdentity(generation: number): Promise<void> {
    this.store.setMeta('identityGeneration', String(generation))
    try {
      if (this.broker?.running === true) {
        await this.broker.stop()
        await this.broker.start()
      }
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] broker could not restart with the new identity', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
    this.client.reloadTls()
  }

  #resultPayload(
    intent: SupervisorIntent,
    result: OperationResult,
    phaseSeq?: number,
    completedAt = new Date().toISOString(),
  ): Record<string, unknown> {
    const facts = this.#probe()
    return {
      operationId: intent.operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      status: result.status,
      phase: result.phase,
      phaseSeq:
        phaseSeq ??
        result.phaseSeq ??
        this.store.getIntent(intent.operationId)?.phaseSeq ??
        intent.phaseSeq,
      currentDigest: result.currentDigest ?? facts.currentDigest,
      stateVersion: result.stateVersion ?? facts.stateVersion,
      identityGeneration: result.identityGeneration ?? facts.identityGeneration,
      cleanupState:
        result.cleanupState ?? (intent.kind === 'uninstall' ? 'pending' : 'unverified'),
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      completedAt,
    }
  }

  /**
   * P2: terminal rollback + durable `maintenance.result` + mutation-lock
   * release in one SQLite transaction. The envelope is built before the
   * transaction but does not require `maintenance.ready`, so a disconnected
   * device still persists the receipt and flushes it after reconnect.
   */
  #finalizeOtaResult(args: {
    readonly operationId: string
    readonly state: string
    readonly phaseSeq: number
    readonly journal: Readonly<Record<string, unknown>>
    readonly result: OperationResult
  }): boolean {
    const intent = this.store.getIntent(args.operationId)
    if (intent === undefined) return false
    const completedAt = new Date().toISOString()
    const payload = this.#resultPayload(intent, args.result, args.phaseSeq, completedAt)
    let envelope: ReturnType<typeof this.client.buildDurable>
    try {
      envelope = this.client.buildDurable('maintenance.result', payload)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] result envelope build failed', {
        operationId: args.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
      return false
    }
    const applied = this.store.finalizeIntentWithReceipt({
      operationId: args.operationId,
      state: args.state,
      phaseSeq: args.phaseSeq,
      journal: args.journal,
      envelope: envelope as never,
      at: completedAt,
    })
    if (applied) this.client.flushDurable()
    return applied
  }

  /**
   * P2: terminal reconcile success + its durable `maintenance.event` + the
   * mutation-lock release in one SQLite transaction. The envelope is built
   * before the transaction but does not require `maintenance.ready`, so a
   * disconnected device still persists the receipt and flushes it on
   * reconnect. A failure here writes nothing and the next reconcile retries.
   */
  #finalizeOtaEvent(args: {
    readonly operationId: string
    readonly state: string
    readonly phaseSeq: number
    readonly journal: Readonly<Record<string, unknown>>
    readonly event: OperationEvent
  }): boolean {
    const intent = this.store.getIntent(args.operationId)
    if (intent === undefined) return false
    const completedAt = new Date().toISOString()
    const facts = this.#probe()
    const payload = {
      operationId: intent.operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      phase: args.event.phase,
      phaseSeq: args.phaseSeq,
      currentDigest:
        args.event.currentDigest === undefined ? facts.currentDigest : args.event.currentDigest,
      stateVersion: args.event.stateVersion ?? facts.stateVersion,
      identityGeneration: args.event.identityGeneration ?? facts.identityGeneration,
      ...(args.event.errorCode === undefined ? {} : { errorCode: args.event.errorCode }),
      ...(args.event.detail === undefined ? {} : { detail: args.event.detail }),
    }
    let envelope: ReturnType<typeof this.client.buildDurable>
    try {
      envelope = this.client.buildDurable('maintenance.event', payload)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] event envelope build failed', {
        operationId: args.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
      return false
    }
    const applied = this.store.finalizeIntentWithReceipt({
      operationId: args.operationId,
      state: args.state,
      phaseSeq: args.phaseSeq,
      journal: args.journal,
      envelope: envelope as never,
      at: completedAt,
    })
    if (applied) this.client.flushDurable()
    return applied
  }

  #emitResult(operationId: string, result: OperationResult): void {
    const intent = this.store.getIntent(operationId)
    if (intent === undefined) return
    const payload = this.#resultPayload(intent, result)
    if (!this.client.isReady) {
      this.#logger.warn('[starhive-supervisor] result not ready; dropped', {
        operationId,
        status: result.status,
      })
      return
    }
    try {
      this.client.sendDurable('maintenance.result', payload)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] result enqueue failed', {
        operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  #emitEvent(event: MaintenanceEventPayload): void {
    if (!this.client.isReady) {
      this.#logger.warn('[starhive-supervisor] event not ready; dropped', {
        operationId: event.operationId,
        phase: event.phase,
      })
      return
    }
    try {
      this.client.sendDurable('maintenance.event', event)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] event enqueue failed', {
        operationId: event.operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }
}

/** Convenience for WP05 packaging: the default broker entry under a root. */
export function resolveDefaultBrokerCommand(brokerRoot: string): string {
  return defaultBrokerCommand(brokerRoot)
}
