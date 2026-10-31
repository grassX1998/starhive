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
import { join } from 'node:path'
import {
  maintenanceCommandPayloadSchema,
  maintenanceReconcilePayloadSchema,
  type MaintenanceAdmissionPayload,
  type MaintenanceEventPayload,
  type MaintenanceReconcilePayload,
} from '@starhive/contracts'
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
  createPlaceholderOperationRegistry,
  type OperationRegistry,
} from './operations.js'
import { SupervisorStore } from './state-store.js'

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
  readonly handshake: SupervisorHandshake
  readonly ipc: SupervisorIpcServer

  readonly #options: SupervisorServiceOptions
  readonly #logger: NodeCoreLogger
  readonly #maintenanceEpoch: string
  #identity: SupervisorIdentityState
  #started = false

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
      onPhase: () => {},
      onAdmission: (payload) => this.#handleAdmission(payload),
    })

    this.handler = new MaintenanceCommandHandler({
      store: this.store,
      operations: options.operations ?? createPlaceholderOperationRegistry(),
      deviceId: options.deviceId,
      enrollmentId: options.enrollmentId,
      identity: () => this.#currentIdentity(),
      probe: () => this.#probe(),
      emitEvent: (event) => this.#emitEvent(event),
      logger: this.#logger,
      ...(options.now === undefined ? {} : { now: options.now }),
    })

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

    if (this.broker !== undefined && this.#options.startBroker !== false) {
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
    context.markProcessed()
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
