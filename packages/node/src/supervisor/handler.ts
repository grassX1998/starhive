/**
 * `maintenance.command` reducer skeleton (gateway-plan §7.1, WP06).
 *
 * Intake order is fixed:
 *
 *   permission matrix → identity/epoch/deadline checks → atomic intent +
 *   mutation lock → probe event → dispatch to the operation registry.
 *
 * Transport ack is *delivery*, not acceptance: the client commits the command
 * to the durable inbox first, then this reducer decides. A repeated
 * operationId/requestHash returns the same intent; a different hash is
 * `OPERATION_CONFLICT`; a second mutation while the slot is held is
 * `OPERATION_BUSY`.
 *
 * Pending identities accept no command at all. Result-only scope recognition
 * is exposed as an injectable predicate so WP10 can authorise the final
 * uninstall receipt without widening the command gate.
 *
 * @module @starhive/node/supervisor/handler
 */
import {
  type MaintenanceCommandPayload,
  type MaintenanceEventPayload,
} from '@starhive/contracts'
import type { NodeCoreLogger } from '../core/config.js'
import { OperationRegistry, type OperationResult } from './operations.js'
import type { SupervisorStore } from './state-store.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export type SupervisorIdentityPhase = 'pending' | 'approved' | 'revoked'

/** WP10 owns the real scope; WP06 only reserves the seam. */
export interface ResultOnlyScope {
  readonly operationId: string
  readonly expiresAt: string
}

/** Facts learned from `maintenance.admission`/local state. */
export interface SupervisorIdentityState {
  readonly phase: SupervisorIdentityPhase
  readonly approvalRevision: number
  readonly maintenanceEpoch: string
  /** Local identity generation, when known. */
  readonly identityGeneration?: number
  readonly maintenanceReady: boolean
  readonly resultOnly?: ResultOnlyScope
}

/** What the local probe can honestly report before any executor runs. */
export interface LocalProbeFacts {
  readonly currentDigest: string | null
  readonly stateVersion: number
  readonly identityGeneration: number
}

export type IntakeDecision =
  | {
      readonly accepted: true
      readonly duplicate: boolean
      readonly operationId: string
      readonly outcome: 'inserted' | 'duplicate'
    }
  | {
      readonly accepted: false
      readonly code:
        | 'PENDING_IDENTITY'
        | 'IDENTITY_REVOKED'
        | 'RESULT_ONLY_SCOPE'
        | 'IDENTITY_MISMATCH'
        | 'EPOCH_CONFLICT'
        | 'EXPIRED'
        | 'STALE_APPROVAL'
        | 'IDENTITY_GENERATION_CONFLICT'
        | 'MUTATION_LOCKED'
        | 'OPERATION_CONFLICT'
      readonly operationId: string
      readonly holder?: string
    }

export interface MaintenanceCommandHandlerOptions {
  readonly store: SupervisorStore
  readonly operations: OperationRegistry
  /** This device/enrollment; commands for another identity are refused. */
  readonly deviceId: string
  readonly enrollmentId: string
  readonly identity: () => SupervisorIdentityState
  readonly probe: () => LocalProbeFacts
  /** Durable `maintenance.event` sink (owning client). */
  readonly emitEvent: (event: MaintenanceEventPayload) => void
  /** Terminal/blocked durable result (built by the owning client). */
  readonly emitResult?: (operationId: string, result: OperationResult) => void
  readonly logger?: NodeCoreLogger
  readonly now?: () => Date
}

export class MaintenanceCommandHandler {
  readonly #options: MaintenanceCommandHandlerOptions
  readonly #logger: NodeCoreLogger

  constructor(options: MaintenanceCommandHandlerOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
  }

  /** True when WP10's result-only scope currently covers this operation. */
  isResultOnlyAllowed(operationId: string, now = this.#now()): boolean {
    const scope = this.#options.identity().resultOnly
    if (scope === undefined || scope.operationId !== operationId) return false
    const expiresAt = Date.parse(scope.expiresAt)
    return Number.isFinite(expiresAt) && expiresAt > now.getTime()
  }

  async intake(command: MaintenanceCommandPayload): Promise<IntakeDecision> {
    const operationId = command.operationId

    if (command.deviceId !== this.#options.deviceId) {
      return { accepted: false, code: 'IDENTITY_MISMATCH', operationId }
    }
    if (command.enrollmentId !== this.#options.enrollmentId) {
      return { accepted: false, code: 'IDENTITY_MISMATCH', operationId }
    }

    const identity = this.#options.identity()
    if (identity.phase === 'pending') {
      return { accepted: false, code: 'PENDING_IDENTITY', operationId }
    }
    if (identity.phase === 'revoked') {
      // Even inside result-only scope no new command may execute; the scope
      // exists solely so the final uninstall result can still be delivered.
      return {
        accepted: false,
        code: this.isResultOnlyAllowed(operationId) ? 'RESULT_ONLY_SCOPE' : 'IDENTITY_REVOKED',
        operationId,
      }
    }
    if (!identity.maintenanceReady) {
      return { accepted: false, code: 'PENDING_IDENTITY', operationId }
    }

    if (command.maintenanceEpoch !== identity.maintenanceEpoch) {
      return { accepted: false, code: 'EPOCH_CONFLICT', operationId }
    }
    if (command.approvalRevision < identity.approvalRevision) {
      return { accepted: false, code: 'STALE_APPROVAL', operationId }
    }
    if (
      command.kind !== 'rotate-identity' &&
      identity.identityGeneration !== undefined &&
      command.identityGeneration !== identity.identityGeneration
    ) {
      return { accepted: false, code: 'IDENTITY_GENERATION_CONFLICT', operationId }
    }
    const deadline = Date.parse(command.deadline)
    if (!Number.isFinite(deadline) || deadline <= this.#now().getTime()) {
      return { accepted: false, code: 'EXPIRED', operationId }
    }

    const registration = this.#options.store.registerIntent(command)
    switch (registration.outcome) {
      case 'conflict':
        this.#logger.warn('[starhive-supervisor] operation conflict', { operationId })
        return { accepted: false, code: 'OPERATION_CONFLICT', operationId }
      case 'locked':
        return {
          accepted: false,
          code: 'MUTATION_LOCKED',
          operationId,
          holder: registration.holder,
        }
      case 'duplicate':
        return { accepted: true, duplicate: true, operationId, outcome: 'duplicate' }
      case 'inserted':
        break
    }

    const intent = registration.intent
    const facts = this.#options.probe()
    const probeSeq = Math.max(1, intent.phaseSeq + 1)
    this.#options.emitEvent({
      operationId,
      requestHash: command.requestHash,
      kind: command.kind,
      phase: 'probing',
      phaseSeq: probeSeq,
      currentDigest: facts.currentDigest,
      stateVersion: facts.stateVersion,
      identityGeneration: facts.identityGeneration,
      detail: 'local probe (WP06 intake)',
    })
    this.#options.store.recordIntentPhase(operationId, 'probing', probeSeq, {
      probe: {
        currentDigest: facts.currentDigest,
        stateVersion: facts.stateVersion,
        identityGeneration: facts.identityGeneration,
      },
    })

    // WP08+ executors own durable, potentially long-running work. The intake
    // reducer must return promptly so one slow operation cannot block the
    // supervisor inbox drain; failures are logged by the executor itself.
    void Promise.resolve(
      this.#options.operations.dispatch(command, {
        store: this.#options.store,
        intent: this.#options.store.getIntent(operationId) ?? intent,
        emitEvent: (event) => {
          this.#options.emitEvent({
            operationId,
            requestHash: command.requestHash,
            kind: command.kind,
            phase: event.phase,
            phaseSeq: event.phaseSeq,
            currentDigest:
              event.currentDigest === undefined ? facts.currentDigest : event.currentDigest,
            stateVersion: event.stateVersion ?? facts.stateVersion,
            identityGeneration: event.identityGeneration ?? facts.identityGeneration,
            ...(event.errorCode === undefined ? {} : { errorCode: event.errorCode }),
            ...(event.detail === undefined ? {} : { detail: event.detail }),
          })
        },
        emitResult: (result) => this.#options.emitResult?.(operationId, result),
        commit: (state, phaseSeq, journal, options) => {
          if (options?.durable === true) {
            this.#options.store.recordIntentPhaseDurably(
              operationId,
              state,
              phaseSeq,
              journal,
            )
          } else {
            this.#options.store.recordIntentPhase(operationId, state, phaseSeq, journal)
          }
        },
      }),
    ).catch((error: unknown) => {
      this.#logger.error('[starhive-supervisor] operation executor failed', {
        operationId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    })

    return { accepted: true, duplicate: false, operationId, outcome: 'inserted' }
  }

  #now(): Date {
    return this.#options.now?.() ?? new Date()
  }
}
