/**
 * Deployment operation orchestration (oracle-plan §2.4/§2.5, §3.3, §4).
 *
 * `devices` owns the durable operation record and the state machine; the SSH
 * mechanics live behind {@link SshBootstrapPort} (transport). This module:
 *
 *   - accepts an operation idempotently by `requestKey` + normalized hash;
 *   - rejects a second concurrent mutation for the same device;
 *   - drives `queued → probing → … → awaiting_connection/succeeded/failed`
 *     with validated transitions and bounded step results;
 *   - applies the returned public identity and tool facts to the enrollment
 *     records in the same transaction as the final state.
 *
 * Approval state is deliberately absent here: a successful deployment leaves
 * the device pending (or approved if it already was), and `approved` never
 * implies `ready` (oracle-plan §2.3/§7.1).
 *
 * @module @starhive/control/devices/deployment
 */
import { randomUUID } from 'node:crypto'
import {
  deploymentOperationDtoSchema,
  type DeploymentKind,
  type DeploymentOperationDto,
  type DeploymentState,
  type DeploymentStep,
  type EnvelopeError,
  type ToolKind,
  type ToolStatus,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import type {
  SshBootstrapPort,
  SshBootstrapRecovery,
  SshBootstrapRequest,
  SshBootstrapResult,
} from '../transport/index.js'
import { DeviceError } from './errors.js'
import type { DEVICES_STATEMENTS } from './repository.js'

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

/** States that still occupy the per-device mutation slot. */
const ACTIVE_STATES: readonly DeploymentState[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
]

/** Phases the SSH adapter can re-enter after a restart. */
const RUN_PHASES: readonly DeploymentState[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
]

/** States that stop `waitFor` and allow a new attempt. */
const SETTLED_STATES: readonly DeploymentState[] = [
  'succeeded',
  'awaiting_connection',
  'failed',
  'rolled_back',
  'rollback_failed',
]

/** Validated state machine (oracle-plan §2.4). */
const ALLOWED_TRANSITIONS: Record<DeploymentState, readonly DeploymentState[]> = {
  queued: ['probing', 'failed'],
  probing: ['staging', 'failed'],
  staging: ['verifying', 'failed'],
  verifying: ['installing', 'failed'],
  installing: ['activating', 'failed'],
  activating: ['awaiting_connection', 'succeeded', 'failed'],
  awaiting_connection: ['succeeded', 'failed'],
  succeeded: [],
  failed: ['rolling_back'],
  rolling_back: ['rolled_back', 'rollback_failed'],
  rolled_back: [],
  rollback_failed: [],
}

export interface DeploymentAcceptInput {
  readonly deviceId: string
  readonly kind: DeploymentKind
  readonly requestKey: string
  readonly requestHash: string
  readonly sshTargetRef?: string
  readonly toolchainManifestId?: string
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly purge?: boolean
}

export interface DeploymentAccepted {
  /** True when this call inserted the operation; false for an idempotent replay. */
  readonly created: boolean
  readonly operation: DeploymentOperationDto
}

/** Outcome of one startup recovery pass (oracle-plan §2.4). */
export interface DeploymentRecoveryReport {
  readonly examined: number
  /** Operations resumed and left active/awaiting. */
  readonly recovered: number
  /** Operations whose remote state proved them finished. */
  readonly completed: number
  /** Operations failed closed (inconsistent remote state or no verifier). */
  readonly failed: number
  /** SSH could not be reached; the record stays untouched for a later pass. */
  readonly deferred: number
}

export interface DeploymentServiceOptions {
  readonly store: StoreService
  readonly repo: DevicesRepository
  readonly ssh: SshBootstrapPort
  readonly now?: () => number
  /** Managed sessions block `uninstall` with `purge` (WP07 wires the real query). */
  readonly managedSessionCount?: (deviceId: string) => number
  /** mTLS detection seam: true once control sees the broker connection. */
  readonly brokerConnected?: (deviceId: string) => boolean
  /** Tests may disable the background kick and call `execute()` explicitly. */
  readonly autoExecute?: boolean
  /** Controlled warning sink for background execution failures. */
  readonly warn?: (message: string, detail?: Record<string, unknown>) => void
}

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw new Error(`deployment row has a non-string "${key}"`)
  return value
}

function optionalStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseSteps(raw: unknown): DeploymentStep[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as DeploymentStep[]) : []
  } catch {
    return []
  }
}

function parseError(raw: unknown): EnvelopeError | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    if (typeof record.code !== 'string' || typeof record.message !== 'string') return undefined
    return { code: record.code, message: record.message, retryable: record.retryable === true }
  } catch {
    return undefined
  }
}

export class DeploymentService {
  readonly store: StoreService

  readonly #repo: DevicesRepository
  readonly #ssh: SshBootstrapPort
  readonly #now: () => number
  readonly #autoExecute: boolean
  readonly #managedSessionCount: (deviceId: string) => number
  readonly #brokerConnected: (deviceId: string) => boolean
  readonly #warn: (message: string, detail?: Record<string, unknown>) => void

  constructor(options: DeploymentServiceOptions) {
    this.store = options.store
    this.#repo = options.repo
    this.#ssh = options.ssh
    this.#now = options.now ?? Date.now
    this.#autoExecute = options.autoExecute !== false
    this.#managedSessionCount = options.managedSessionCount ?? (() => 0)
    this.#brokerConnected = options.brokerConnected ?? (() => false)
    this.#warn = options.warn ?? (() => {})
  }

  // -------------------------------------------------------------------------
  // acceptance
  // -------------------------------------------------------------------------

  /** Idempotent acceptance; a replay with the same hash returns the same row. */
  accept(input: DeploymentAcceptInput): DeploymentAccepted {
    const at = this.#at()
    const outcome = this.store.withTx(() => {
      const existing = this.#repo.get('get_operation_by_key', input.requestKey)
      if (existing !== undefined) {
        const requestHash = str(existing, 'request_hash')
        if (requestHash !== input.requestHash) {
          throw new DeviceError(
            'OPERATION_CONFLICT',
            'requestKey was already used with a different request hash',
            { requestKey: input.requestKey, operationId: str(existing, 'id') },
          )
        }
        return { created: false as const, operation: this.#toDto(existing) }
      }

      const device = this.#repo.get('get_device', input.deviceId)
      if (device === undefined) {
        throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      const active = this.#repo.get('find_active_operation', input.deviceId)
      if (active !== undefined) {
        throw new DeviceError(
          'OPERATION_BUSY',
          'another deployment operation is still running for this device',
          { deviceId: input.deviceId, operationId: str(active, 'id'), state: str(active, 'state') },
        )
      }

      const operationId = newOperationId()
      const enrollment = this.#repo.get('find_latest_enrollment', input.deviceId)
      const previous =
        input.previousReleaseDigest ??
        (input.kind === 'upgrade' ? this.#latestReleaseDigest(input.deviceId) : undefined)
      this.#repo.run(
        'insert_operation',
        operationId,
        input.deviceId,
        enrollment === undefined ? null : str(enrollment, 'enrollment_id'),
        input.kind,
        input.requestKey,
        input.requestHash,
        'queued',
        'queued',
        input.kind === 'rollback' ? (input.releaseDigest ?? null) : null,
        previous ?? null,
        input.sshTargetRef ?? optionalStr(enrollment ?? {}, 'ssh_target_ref') ?? null,
        input.toolchainManifestId ?? optionalStr(enrollment ?? {}, 'toolchain_manifest_id') ?? null,
        input.purge === true ? 1 : 0,
        JSON.stringify([]),
        at,
        at,
      )
      this.store.audit(`device:${input.deviceId}`, 'deployment.accept', `operation:${operationId}`, {
        kind: input.kind,
        requestKey: input.requestKey,
        requestHash: input.requestHash,
      })
      const row = this.#repo.get('get_operation', operationId)
      if (row === undefined) throw new Error('deployment operation insert did not persist')
      return { created: true as const, operation: this.#toDto(row) }
    })

    if (outcome.created && this.#autoExecute) {
      queueMicrotask(() => {
        void this.execute(outcome.operation.id)
      })
    }
    return outcome
  }

  /**
   * Retry a failed attempt as a new operation sharing the target facts. A new
   * requestKey is required: the old one stays an immutable acceptance record.
   */
  retry(operationId: string, requestKey: string, requestHash: string): DeploymentAccepted {
    const previous = this.#required(operationId)
    const state = str(previous, 'state') as DeploymentState
    if (state !== 'failed' && state !== 'rolled_back' && state !== 'rollback_failed') {
      throw new DeviceError(
        'INVALID_DEPLOYMENT_TRANSITION',
        'only a settled failure can be retried',
        { operationId, state },
      )
    }
    return this.accept({
      deviceId: str(previous, 'device_id'),
      kind: str(previous, 'kind') as DeploymentKind,
      requestKey,
      requestHash,
      ...(optionalStr(previous, 'ssh_target_ref') === undefined
        ? {}
        : { sshTargetRef: optionalStr(previous, 'ssh_target_ref') }),
      ...(optionalStr(previous, 'toolchain_manifest_id') === undefined
        ? {}
        : { toolchainManifestId: optionalStr(previous, 'toolchain_manifest_id') }),
      ...(optionalStr(previous, 'previous_release_digest') === undefined &&
      optionalStr(previous, 'release_digest') === undefined
        ? {}
        : {
            previousReleaseDigest:
              optionalStr(previous, 'previous_release_digest') ??
              optionalStr(previous, 'release_digest'),
          }),
    })
  }

  upgrade(
    deviceId: string,
    toolchainManifestId: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    return this.accept({
      deviceId,
      kind: 'upgrade',
      requestKey,
      requestHash,
      toolchainManifestId,
    })
  }

  /**
   * Roll back to an explicitly retained release. WP05 owns the compatible-
   * release inventory; here a rollback requires that the device has a recorded
   * release to move away from, and that the target differs from it.
   */
  rollback(
    deviceId: string,
    releaseDigest: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    const current = this.#latestReleaseDigest(deviceId)
    if (current === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'no recorded release is available to roll back from',
        { deviceId },
      )
    }
    if (current === releaseDigest) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested release is already current',
        { deviceId, releaseDigest },
      )
    }
    return this.accept({
      deviceId,
      kind: 'rollback',
      requestKey,
      requestHash,
      releaseDigest,
      previousReleaseDigest: current,
    })
  }

  uninstall(
    deviceId: string,
    purge: boolean,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    if (purge && this.#managedSessionCount(deviceId) > 0) {
      throw new DeviceError(
        'OPERATION_BLOCKED',
        'managed sessions still run on this device; purge is blocked',
        { deviceId, managedSessions: this.#managedSessionCount(deviceId) },
      )
    }
    return this.accept({ deviceId, kind: 'uninstall', requestKey, requestHash, purge })
  }

  rotateIdentity(
    deviceId: string,
    expectedFingerprint: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    if (enrollment === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId })
    }
    const current = optionalStr(enrollment, 'spki_sha256')
    if (current === undefined || current !== expectedFingerprint.toLowerCase()) {
      throw new DeviceError(
        'IDENTITY_MISMATCH',
        'expectedFingerprint does not match the registered device identity',
        { deviceId },
      )
    }
    return this.accept({ deviceId, kind: 'rotate-identity', requestKey, requestHash })
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  get(operationId: string): DeploymentOperationDto | undefined {
    const row = this.#repo.get('get_operation', operationId)
    return row === undefined ? undefined : this.#toDto(row)
  }

  latestForDevice(deviceId: string): DeploymentOperationDto | undefined {
    const row = this.#repo.get('latest_operation_for_device', deviceId)
    return row === undefined ? undefined : this.#toDto(row)
  }

  /** Await a settled state; used by tests and by API-adjacent callers. */
  async waitFor(operationId: string, timeoutMs = 2_000): Promise<DeploymentOperationDto> {
    const deadline = this.#now() + timeoutMs
    for (;;) {
      const operation = this.get(operationId)
      if (operation === undefined) {
        throw new DeviceError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
          operationId,
        })
      }
      if (SETTLED_STATES.includes(operation.state)) return operation
      if (this.#now() > deadline) return operation
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
  }

  // -------------------------------------------------------------------------
  // execution
  // -------------------------------------------------------------------------

  /** Drive one operation through the port; failures become a recorded state. */
  async execute(operationId: string): Promise<void> {
    try {
      await this.#execute(operationId)
    } catch (error) {
      // A background kick must never surface as an unhandled rejection. Log
      // only stable identities: the operation id and an error code. Never log
      // a target, a decrypted password or the raw error message.
      this.#warn('[starhive-devices] deployment execution failed before the adapter settled', {
        operationId,
        code: error instanceof DeviceError ? error.code : 'DEPLOYMENT_EXECUTION_FAILED',
      })
    }
  }

  async #execute(operationId: string): Promise<void> {
    const row = this.#repo.get('get_operation', operationId)
    if (row === undefined) return
    const state = str(row, 'state') as DeploymentState
    const deviceId = str(row, 'device_id')

    // After activation the only remaining transition depends on the broker
    // actually appearing over mTLS; never infer it from the local state.
    if (state === 'awaiting_connection') {
      if (this.#brokerConnected(deviceId)) {
        this.#finishSuccess(operationId, {
          state: 'succeeded',
          ...(optionalStr(row, 'release_digest') === undefined
            ? {}
            : { releaseDigest: optionalStr(row, 'release_digest') }),
          steps: [],
        })
      }
      return
    }
    if (!RUN_PHASES.includes(state)) return

    const request: SshBootstrapRequest = {
      ...this.#requestFromRow(row),
      ...(state === 'queued' || state === 'probing' ? {} : { resumeFrom: state }),
    }

    try {
      const result = await this.#ssh.run(request, {
        phase: (next) => this.#advance(operationId, next),
      })
      if (result.state === 'failed') {
        this.#finishFailure(
          operationId,
          result.error ?? {
            code: 'BOOTSTRAP_FAILED',
            message: 'the SSH adapter reported a failed deployment',
            retryable: true,
          },
          result.steps,
        )
        return
      }
      this.#finishSuccess(operationId, result)
    } catch (error) {
      try {
        this.#finishFailure(operationId, {
          code: 'BOOTSTRAP_FAILED',
          message:
            error instanceof DeviceError
              ? error.message
              : 'the SSH adapter threw while running the deployment',
          retryable: true,
        })
      } catch {
        // The store itself is unhealthy; there is no further durable fact to
        // record. The operation stays in its last committed (non-terminal) state
        // and startup recovery reports it.
        this.#warn('[starhive-devices] deployment failure could not be persisted', {
          operationId,
          code: 'DEPLOYMENT_STATE_WRITE_FAILED',
        })
      }
    }
  }

  /**
   * Complete operations waiting for the broker's mTLS connection.
   *
   * `awaiting_connection` is not terminal and no transport event calls back
   * into this service, so the devices plugin polls it while a connection is
   * observed. Only an active connection (the `brokerConnected` seam) advances
   * the record; install success alone never does (oracle-plan §2.4).
   */
  async settleAwaitingConnections(limit = 100): Promise<number> {
    const rows = this.#repo.all('list_unsettled_operations', limit)
    let settled = 0
    for (const row of rows) {
      if (str(row, 'state') !== 'awaiting_connection') continue
      const deviceId = str(row, 'device_id')
      if (!this.#brokerConnected(deviceId)) continue
      await this.execute(str(row, 'id'))
      settled += 1
    }
    return settled
  }

  /**
   * Startup recovery (oracle-plan §2.4): verify remote markers, digests,
   * `current` and process identity through the adapter before resuming.
   *
   * There is no blind replay: an unverifiable operation stays active for a
   * later pass, a contradictory remote state is failed closed, and only a
   * verified resumable/completed verdict advances the durable record.
   */
  async recoverPending(limit = 100): Promise<DeploymentRecoveryReport> {
    const rows = this.#repo.all('list_unsettled_operations', limit)
    const report = {
      examined: rows.length,
      recovered: 0,
      completed: 0,
      failed: 0,
      deferred: 0,
    }
    for (const row of rows) {
      const operationId = str(row, 'id')
      const request = this.#requestFromRow(row)
      if (this.#ssh.recover === undefined) {
        this.#finishFailure(operationId, {
          code: 'BOOTSTRAP_RECOVERY_UNAVAILABLE',
          message: 'the configured SSH adapter cannot verify remote state after a restart',
          retryable: false,
        })
        report.failed += 1
        continue
      }
      let recovery: SshBootstrapRecovery
      try {
        recovery = await this.#ssh.recover(request)
      } catch {
        report.deferred += 1
        continue
      }
      if (recovery.status === 'unverified') {
        report.deferred += 1
        continue
      }
      if (recovery.status === 'inconsistent') {
        this.#finishFailure(operationId, {
          code: recovery.code ?? 'INCONSISTENT_REMOTE_STATE',
          message: recovery.message,
          retryable: false,
        })
        report.failed += 1
        continue
      }
      if (recovery.status === 'completed') {
        const connected = this.#brokerConnected(str(row, 'device_id'))
        this.#finishSuccess(
          operationId,
          {
            state: connected ? 'succeeded' : 'awaiting_connection',
            ...(recovery.releaseDigest === undefined
              ? {}
              : { releaseDigest: recovery.releaseDigest }),
            ...(recovery.spkiSha256 === undefined
              ? {}
              : {
                  spkiSha256: recovery.spkiSha256,
                  ...(recovery.serial === undefined ? {} : { serial: recovery.serial }),
                  ...(recovery.notAfter === undefined
                    ? {}
                    : { notAfter: recovery.notAfter }),
                }),
            steps: [
              {
                name: 'recovery',
                state: 'succeeded',
                startedAt: this.#at(),
                finishedAt: this.#at(),
                code: 'REMOTE_STATE_VERIFIED',
              },
            ],
          },
          { recovery: true },
        )
        report.completed += 1
        continue
      }

      // Resumable: rewind the durable phase to the adapter's verified phase,
      // then execute that phase (and any remaining ones).
      if (recovery.phase !== undefined) {
        this.#rewind(operationId, recovery.phase)
      }
      await this.execute(operationId)
      const after = this.get(operationId)
      if (after?.state === 'failed' || after?.state === 'rollback_failed') {
        report.failed += 1
      } else {
        report.recovered += 1
      }
    }
    return report
  }

  #requestFromRow(row: Row): SshBootstrapRequest {
    return {
      operationId: str(row, 'id'),
      deviceId: str(row, 'device_id'),
      ...(optionalStr(row, 'enrollment_id') === undefined
        ? {}
        : { enrollmentId: optionalStr(row, 'enrollment_id') }),
      kind: str(row, 'kind') as DeploymentKind,
      requestKey: str(row, 'request_key'),
      ...(optionalStr(row, 'ssh_target_ref') === undefined
        ? {}
        : { sshTargetRef: optionalStr(row, 'ssh_target_ref') }),
      ...(optionalStr(row, 'toolchain_manifest_id') === undefined
        ? {}
        : { toolchainManifestId: optionalStr(row, 'toolchain_manifest_id') }),
      ...(optionalStr(row, 'release_digest') === undefined
        ? {}
        : { releaseDigest: optionalStr(row, 'release_digest') }),
      ...(optionalStr(row, 'previous_release_digest') === undefined
        ? {}
        : { previousReleaseDigest: optionalStr(row, 'previous_release_digest') }),
      purge: Number(row.purge ?? 0) === 1,
    }
  }

  /** Recovery-only durable rewind; the remote verifier authorized the phase. */
  #rewind(operationId: string, phase: DeploymentState): void {
    const at = this.#at()
    this.store.withTx(() => {
      const row = this.#required(operationId)
      const current = str(row, 'state') as DeploymentState
      if (current === phase) return
      this.store.audit(
        `device:${str(row, 'device_id')}`,
        'deployment.recovery.rewind',
        `operation:${operationId}`,
        { from: current, to: phase },
      )
      this.#repo.run(
        'update_operation',
        phase,
        phase,
        optionalStr(row, 'release_digest') ?? null,
        optionalStr(row, 'previous_release_digest') ?? null,
        str(row, 'steps_json'),
        null,
        at,
        operationId,
      )
    })
  }

  #advance(operationId: string, next: DeploymentState): void {
    const at = this.#at()
    this.store.withTx(() => {
      const row = this.#required(operationId)
      const current = str(row, 'state') as DeploymentState
      if (current === next) return
      this.#assertTransition(current, next, operationId)
      this.#repo.run('update_operation', next, next, optionalStr(row, 'release_digest') ?? null,
        optionalStr(row, 'previous_release_digest') ?? null, str(row, 'steps_json'), null, at,
        operationId)
    })
  }

  #finishSuccess(
    operationId: string,
    result: SshBootstrapResult,
    options: { recovery?: boolean } = {},
  ): void {
    const at = this.#at()
    this.store.withTx(() => {
      const row = this.#required(operationId)
      const current = str(row, 'state') as DeploymentState
      if (current === 'succeeded') return
      const target: DeploymentState =
        result.state === 'succeeded' ? 'succeeded' : 'awaiting_connection'
      if (options.recovery !== true) this.#assertTransition(current, target, operationId)
      const releaseDigest = result.releaseDigest ?? optionalStr(row, 'release_digest')
      this.#repo.run(
        'update_operation',
        target,
        target,
        releaseDigest ?? null,
        optionalStr(row, 'previous_release_digest') ?? null,
        JSON.stringify(result.steps),
        null,
        at,
        operationId,
      )
      if (result.rebootPersistent !== undefined) {
        this.#repo.run(
          'set_operation_reboot_persistent',
          result.rebootPersistent ? 1 : 0,
          at,
          operationId,
        )
      }
      this.#applyResultFacts(row, result, at)
      this.store.audit(
        `device:${str(row, 'device_id')}`,
        options.recovery === true ? 'deployment.recovered' : 'deployment.succeeded',
        `operation:${operationId}`,
        {
          kind: str(row, 'kind'),
          state: target,
          releaseDigest: releaseDigest ?? null,
          steps: result.steps.length,
        },
      )
    })
  }

  #finishFailure(
    operationId: string,
    error: EnvelopeError,
    steps?: readonly DeploymentStep[],
  ): void {
    const at = this.#at()
    this.store.withTx(() => {
      const row = this.#required(operationId)
      const current = str(row, 'state') as DeploymentState
      if (current === 'failed' || current === 'succeeded') return
      this.#assertTransition(current, 'failed', operationId)
      this.#repo.run(
        'update_operation',
        'failed',
        'failed',
        optionalStr(row, 'release_digest') ?? null,
        optionalStr(row, 'previous_release_digest') ?? null,
        JSON.stringify(steps ?? []),
        JSON.stringify(error),
        at,
        operationId,
      )
      this.store.audit(
        `device:${str(row, 'device_id')}`,
        'deployment.failed',
        `operation:${operationId}`,
        { kind: str(row, 'kind'), code: error.code, retryable: error.retryable },
      )
    })
  }

  #applyResultFacts(row: Row, result: SshBootstrapResult, at: string): void {
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    const kind = str(row, 'kind') as DeploymentKind

    if (enrollmentId !== undefined && result.spkiSha256 !== undefined) {
      const enrollment = this.#repo.get('get_enrollment', enrollmentId)
      if (enrollment !== undefined) {
        if (kind === 'rotate-identity') {
          const revision = Number(enrollment.revision)
          this.#repo.run(
            'rotate_enrollment_identity',
            revision + 1,
            result.spkiSha256,
            result.serial ?? optionalStr(enrollment, 'serial') ?? null,
            result.notAfter ?? optionalStr(enrollment, 'not_after') ?? null,
            at,
            enrollmentId,
          )
          this.store.audit(`device:${deviceId}`, 'device.identity.rotate', `enrollment:${enrollmentId}`, {
            revision: revision + 1,
            spkiSha256: result.spkiSha256,
          })
        } else if (optionalStr(enrollment, 'spki_sha256') === undefined) {
          this.#repo.run(
            'update_enrollment_identity',
            result.spkiSha256,
            result.serial ?? null,
            result.notAfter ?? null,
            result.remoteHome ?? null,
            JSON.stringify(result.allowedRoots ?? []),
            at,
            enrollmentId,
          )
        } else if (result.remoteHome !== undefined || result.allowedRoots !== undefined) {
          this.#repo.run(
            'update_enrollment_identity',
            optionalStr(enrollment, 'spki_sha256') ?? null,
            optionalStr(enrollment, 'serial') ?? null,
            optionalStr(enrollment, 'not_after') ?? null,
            result.remoteHome ?? optionalStr(enrollment, 'remote_home') ?? null,
            JSON.stringify(result.allowedRoots ?? []),
            at,
            enrollmentId,
          )
        }
      }
    }

    for (const tool of result.tools ?? []) {
      this.#repo.run(
        'upsert_tool',
        deviceId,
        tool.kind,
        tool.version ?? null,
        tool.installed ? 1 : 0,
        tool.authState,
        tool.modelConnectivity,
        tool.checkedAt ?? null,
        at,
      )
    }
  }

  #assertTransition(current: DeploymentState, next: DeploymentState, operationId: string): void {
    if (!ALLOWED_TRANSITIONS[current].includes(next)) {
      throw new DeviceError(
        'INVALID_DEPLOYMENT_TRANSITION',
        `deployment cannot move from ${current} to ${next}`,
        { operationId, from: current, to: next },
      )
    }
  }

  #required(operationId: string): Row {
    const row = this.#repo.get('get_operation', operationId)
    if (row === undefined) {
      throw new DeviceError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
        operationId,
      })
    }
    return row
  }

  #latestReleaseDigest(deviceId: string): string | undefined {
    const row = this.#repo.get('latest_operation_for_device', deviceId)
    if (row === undefined) return undefined
    const state = str(row, 'state') as DeploymentState
    if (state !== 'succeeded' && state !== 'awaiting_connection' && state !== 'activating') {
      return undefined
    }
    return optionalStr(row, 'release_digest')
  }

  #toDto(row: Row): DeploymentOperationDto {
    return deploymentOperationDtoSchema.parse({
      id: str(row, 'id'),
      deviceId: str(row, 'device_id'),
      kind: str(row, 'kind'),
      requestKey: str(row, 'request_key'),
      requestHash: str(row, 'request_hash'),
      state: str(row, 'state'),
      phase: str(row, 'phase'),
      ...(optionalStr(row, 'release_digest') === undefined
        ? {}
        : { releaseDigest: optionalStr(row, 'release_digest') }),
      ...(optionalStr(row, 'previous_release_digest') === undefined
        ? {}
        : { previousReleaseDigest: optionalStr(row, 'previous_release_digest') }),
      ...(row.reboot_persistent === null || row.reboot_persistent === undefined
        ? {}
        : { rebootPersistent: Number(row.reboot_persistent) === 1 }),
      createdAt: str(row, 'created_at'),
      updatedAt: str(row, 'updated_at'),
      steps: parseSteps(row.steps_json),
      ...(parseError(row.error_json) === undefined ? {} : { error: parseError(row.error_json) }),
    })
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Opaque operation identity (contracts caps ids at 128 chars). */
export function newOperationId(): string {
  return `op_${randomUUID().replaceAll('-', '')}`
}

/** Re-export for callers that only need the active-state predicate. */
export function isActiveDeploymentState(state: DeploymentState): boolean {
  return ACTIVE_STATES.includes(state)
}

/** Tool facts helper shared with the API's `tools-status` read. */
export function toolKindOf(value: string): ToolKind | undefined {
  return value === 'claude' || value === 'codex' ? value : undefined
}
