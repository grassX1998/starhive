/**
 * Pure deployment helpers and pre-acceptance guards.
 *
 * Row projection helpers, the state predicates and the approval/purge/
 * certificate checks live here so command handlers only orchestrate.
 *
 * @module @starhive/control/devices/deployment/guards
 */
import { randomUUID } from 'node:crypto'
import {
  maintenanceEventPayloadSchema,
  maintenanceResultPayloadSchema,
  otaOperationStateSchema,
  type CleanupState,
  type DeploymentKind,
  type DeploymentStep,
  type EnvelopeError,
  type MaintenanceEventPayload,
  type MaintenanceResultPayload,
  type OtaOperationState,
} from '@starhive/contracts'
import type { ClockGuardPort, Row } from '../../core/store/index.js'
import { DeviceError } from '../errors.js'
import type {
  DevicesRepository,
  OtaLifecyclePort,
  PurgeReferenceFacts,
} from './types.js'

/** States that keep the per-device mutation slot (contracts `OTA_ACTIVE...`). */
export const ACTIVE_STATES: readonly OtaOperationState[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
  'recovery_required',
  'awaiting_final_receipt',
]

/** States that stop `waitFor`; `awaiting_connection` is settled for polling. */
export const SETTLED_STATES: readonly OtaOperationState[] = [
  'succeeded',
  'awaiting_connection',
  'failed',
  'rolled_back',
  'rollback_failed',
]

/** Port used when no `/maintenance` channel is assembled (fails closed). */
export function unavailableOtaLifecyclePort(): OtaLifecyclePort {
  return {
    sendMaintenanceCommand: () => false,
    observeEvents: () => () => {},
    reconcile: () => false,
  }
}

export function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw new Error(`deployment row has a non-string "${key}"`)
  return value
}

export function optionalStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

export function optionalInt(row: Row, key: string): number | undefined {
  const value = row[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

export function bool(row: Row, key: string): boolean {
  return Number(row[key] ?? 0) === 1
}

export function parseSteps(raw: unknown): DeploymentStep[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as DeploymentStep[]) : []
  } catch {
    return []
  }
}

export function parseError(raw: unknown): EnvelopeError | undefined {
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

export function stateOf(row: Row): OtaOperationState {
  const parsed = otaOperationStateSchema.safeParse(row.state)
  return parsed.success ? parsed.data : 'failed'
}

export function cleanupOf(row: Row): CleanupState {
  const value = row.cleanup_state
  return value === 'confirmed' || value === 'pending' || value === 'unverified'
    ? value
    : 'unverified'
}

export function isMaintenanceKind(kind: DeploymentKind): kind is Exclude<DeploymentKind, 'install'> {
  return kind !== 'install'
}

export function errorOf(
  code: string,
  message: string,
  retryable = false,
): EnvelopeError {
  return { code, message, retryable }
}

/** Security time for deadline generation/comparison (never rewinds). */
export function nowMs(clock: ClockGuardPort | undefined, now: () => number): number {
  return clock?.now() ?? now()
}

export function assertApproved(repo: DevicesRepository, deviceId: string): void {
  const enrollment = repo.get('find_latest_enrollment', deviceId)
  if (enrollment === undefined) {
    throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId })
  }
  if (optionalStr(enrollment, 'business_closed_at') !== undefined) {
    throw new DeviceError(
      'OPERATION_BLOCKED',
      'the device was uninstalled; ordinary maintenance is permanently closed',
      { deviceId, reason: 'BUSINESS_CLOSED' },
    )
  }
  const approval = String(enrollment.state)
  if (approval !== 'approved') {
    throw new DeviceError(
      approval === 'pending' ? 'DEVICE_PENDING' : 'OPERATION_BLOCKED',
      approval === 'pending'
        ? 'the device is pending approval'
        : `the device is ${approval}; maintenance is not allowed`,
      { deviceId, approvalState: approval },
    )
  }
}

/**
 * Live purge reference gate. Any managed session/socket/process blocks, and
 * an unverifiable snapshot (unknown process or missing provider) also blocks:
 * a cached count is never proof of a clean device.
 */
export function assertPurgeReferences(
  managedReferences: ((deviceId: string) => PurgeReferenceFacts | undefined) | undefined,
  deviceId: string,
): void {
  if (managedReferences === undefined) {
    throw new DeviceError(
      'OPERATION_BUSY',
      'purge requires a verifiable live reference snapshot',
      { deviceId, reason: 'REFERENCES_UNVERIFIABLE' },
    )
  }
  const facts = managedReferences(deviceId)
  if (facts === undefined) {
    throw new DeviceError(
      'OPERATION_BUSY',
      'purge requires a verifiable live reference snapshot',
      { deviceId, reason: 'REFERENCES_UNKNOWN' },
    )
  }
  const counts = [
    facts.managedSessions,
    facts.managedSockets,
    facts.managedProcesses,
    facts.unknownProcesses,
  ]
  if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) {
    throw new DeviceError('OPERATION_BUSY', 'purge reference snapshot is invalid', {
      deviceId,
      reason: 'REFERENCES_INVALID',
    })
  }
  if (facts.unknownProcesses > 0) {
    throw new DeviceError(
      'OPERATION_BUSY',
      'purge is blocked while an unknown process may reference the install',
      { deviceId, unknownProcesses: facts.unknownProcesses },
    )
  }
  if (facts.managedSessions + facts.managedSockets + facts.managedProcesses > 0) {
    throw new DeviceError(
      'OPERATION_BLOCKED',
      'managed tmux sessions or sockets still run on this device; purge is blocked',
      {
        deviceId,
        managedSessions: facts.managedSessions,
        managedSockets: facts.managedSockets,
        managedProcesses: facts.managedProcesses,
      },
    )
  }
}

/** Refuse an uninstall whose certificate cannot outlive the capsule window. */
export function assertCertificateCoversWrap(
  deps: {
    readonly repo: DevicesRepository
    readonly certificateNotAfter: ((deviceId: string) => string | undefined) | undefined
    readonly now: () => number
    readonly certificateWrapWindowMs: number
  },
  deviceId: string,
): void {
  const enrollment = deps.repo.get('find_latest_enrollment', deviceId)
  const notAfter =
    deps.certificateNotAfter?.(deviceId) ??
    (enrollment === undefined ? undefined : optionalStr(enrollment, 'not_after'))
  const requiredUntil = deps.now() + deps.certificateWrapWindowMs
  if (notAfter === undefined || !Number.isFinite(Date.parse(notAfter))) {
    throw new DeviceError(
      'OPERATION_BLOCKED',
      'the device certificate expiry is unknown; renew the identity before uninstalling',
      { deviceId, reason: 'CERTIFICATE_WINDOW_UNKNOWN' },
    )
  }
  if (Date.parse(notAfter) <= requiredUntil) {
    throw new DeviceError(
      'OPERATION_BLOCKED',
      'the device certificate does not cover the uninstall wrap-up window; renew it first',
      {
        deviceId,
        notAfter,
        requiredUntil: new Date(requiredUntil).toISOString(),
        reason: 'CERTIFICATE_WINDOW_TOO_SHORT',
      },
    )
  }
}

/** Opaque operation identity (contracts caps ids at 128 chars). */
export function newOperationId(): string {
  return `op_${randomUUID().replaceAll('-', '')}`
}

/** Re-export for callers that only need the active-state predicate. */
export function isActiveDeploymentState(state: OtaOperationState): boolean {
  return ACTIVE_STATES.includes(state)
}

/** Validation helper shared with tests: event/result schemas stay strict. */
export function parseMaintenanceEvent(value: unknown): MaintenanceEventPayload | undefined {
  const parsed = maintenanceEventPayloadSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function parseMaintenanceResult(value: unknown): MaintenanceResultPayload | undefined {
  const parsed = maintenanceResultPayloadSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}
