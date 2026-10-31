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
import { dirname, join } from 'node:path'
import {
  maintenanceCommandPayloadSchema,
  maintenanceReconcilePayloadSchema,
  type MaintenanceAdmissionPayload,
  type MaintenanceEventPayload,
  type MaintenanceReconcilePayload,
  type OtaOperationState,
} from '@starhive/contracts'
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
  writeHandshake,
  type SupervisorHandshake,
} from './launch-state.js'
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
  OtaLifecycle,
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

  constructor(options: SupervisorServiceOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#maintenanceEpoch = options.maintenanceEpoch ?? newMaintenanceEpoch()
    this.store = new SupervisorStore({
      path: options.databasePath ?? join(options.home, 'state', 'supervisor.db'),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })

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

    if (options.operations === undefined) {
      const dataDir = options.ota?.dataDir ?? dirname(options.home)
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
    if (options.tls !== undefined) {
      const identityExecutor = new IdentityRotationExecutor({
        dataDir: options.ota?.dataDir ?? dirname(options.home),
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

    this.client.onDurable('maintenance.command', (context) => this.#onCommand(context))
    this.client.onDurable('maintenance.reconcile', (context) => this.#onReconcile(context))
    this.client.start()
    await this.ipc.start()

    // A crash inside an OTA activation is resumed from local intent, without
    // waiting for control. If no OTA intent is pending, startup is unchanged.
    const pendingOta = this.#pendingOtaIntents()
    if (pendingOta.length > 0) {
      void this.#resumePending({ report: false })
    } else if (this.broker !== undefined && this.#options.startBroker !== false) {
      const result = await this.broker.start()
      if (!result.ok) {
        // Maintenance stays usable: broker failure is reported, not fatal.
        this.#logger.error('[starhive-supervisor] broker failed to start', {
          error: result.error,
        })
      }
    }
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
    const result = await this.broker.start()
    return result.ok ? { ok: true, pid: result.pid } : { ok: false, error: result.error }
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
    await this.ota?.reconcile(payload)
    context.markProcessed()
  }

  /**
   * Local repair hook (also used by tests): continue a busy activation with an
   * explicit force. Remote commands cannot flip `force` after intake because a
   * different requestHash is a conflict.
   */
  async forceOperation(operationId: string): Promise<boolean> {
    return this.ota?.forceOperation(operationId) ?? false
  }

  /** Resume non-terminal intents once the maintenance channel is ready. */
  async #resumePending(options: { readonly report: boolean }): Promise<void> {
    if (this.ota === undefined) return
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
        try {
          await this.ota.resumeIntent(intent)
        } catch (error) {
          this.#logger.error('[starhive-supervisor] intent resume failed', {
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
          (intent.kind === 'upgrade' || intent.kind === 'rollback') &&
          !TERMINAL_INTENT_STATES.has(intent.state),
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
    const resultOnly = this.#options.resultOnly?.()
    return {
      ...this.#identity,
      ...(resultOnly === undefined ? {} : { resultOnly }),
    }
  }

  #probe(): LocalProbeFacts {
    if (this.#options.probe !== undefined) return this.#options.probe()
    const digest = this.store.getMeta('currentDigest')
    return {
      currentDigest: digest ?? null,
      stateVersion: Number(this.store.getMeta('stateVersion') ?? 0),
      identityGeneration: Number(this.store.getMeta('identityGeneration') ?? 1),
    }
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

  #emitResult(operationId: string, result: OperationResult): void {
    const intent = this.store.getIntent(operationId)
    if (intent === undefined) return
    const facts = this.#probe()
    const payload = {
      operationId,
      requestHash: intent.requestHash,
      kind: intent.kind,
      status: result.status,
      phase: result.phase,
      phaseSeq: this.store.getIntent(operationId)?.phaseSeq ?? intent.phaseSeq,
      currentDigest: result.currentDigest ?? facts.currentDigest,
      stateVersion: result.stateVersion ?? facts.stateVersion,
      identityGeneration: result.identityGeneration ?? facts.identityGeneration,
      cleanupState: 'unverified' as const,
      ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
      completedAt: new Date().toISOString(),
    }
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
