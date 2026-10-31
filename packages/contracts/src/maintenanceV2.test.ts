import { describe, expect, it } from 'vitest'
import { newDeviceId } from './ids.js'
import {
  ENVELOPE_V2_TYPES,
  MESSAGE_DELIVERY,
  MESSAGE_DIRECTION,
  deliveryClass,
  messageDirection,
} from './envelopeV2.js'
import {
  MAINTENANCE_COMMAND_FORBIDDEN_FIELDS,
  MAINTENANCE_ENVELOPE_TYPES,
  MAINTENANCE_MESSAGE_DELIVERY,
  MAINTENANCE_MESSAGE_DIRECTION,
  findForbiddenMaintenanceCommandFields,
  isMaintenanceEnvelopeType,
  maintenanceAdmissionPayloadSchema,
  maintenanceCommandPayloadSchema,
  maintenanceDeliveryClass,
  maintenanceEventPayloadSchema,
  maintenanceHeartbeatPayloadSchema,
  maintenanceMessageDirection,
  maintenancePayloadSchemas,
  maintenanceProgressPayloadSchema,
  maintenanceReadyPayloadSchema,
  maintenanceReconcilePayloadSchema,
  maintenanceRegisterPayloadSchema,
  maintenanceResultPayloadSchema,
} from './maintenanceV2.js'

const DIGEST = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)
const EPOCH = '11111111-1111-4111-8111-111111111111'
const BOOT = '22222222-2222-4222-8222-222222222222'
const NOW = '2026-10-31T00:00:00.000Z'
const DEVICE = newDeviceId()
const ENROLLMENT = 'enr_test_1'

function command(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationId: 'op_1',
    requestKey: 'req_1',
    requestHash: DIGEST,
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    approvalRevision: 1,
    identityGeneration: 1,
    maintenanceEpoch: EPOCH,
    kind: 'upgrade',
    expectedCurrentDigest: DIGEST,
    targetDigest: OTHER,
    manifestDigest: DIGEST,
    expectedStateVersion: 3,
    deadline: '2026-11-01T00:00:00.000Z',
    purge: false,
    force: false,
    ...overrides,
  }
}

describe('maintenance envelope registry', () => {
  it('classifies every type and leaves the device v2 tables intact', () => {
    expect(MAINTENANCE_ENVELOPE_TYPES).toHaveLength(9)
    expect(Object.keys(MAINTENANCE_MESSAGE_DELIVERY).sort()).toEqual(
      [...MAINTENANCE_ENVELOPE_TYPES].sort(),
    )
    expect(Object.keys(MAINTENANCE_MESSAGE_DIRECTION).sort()).toEqual(
      [...MAINTENANCE_ENVELOPE_TYPES].sort(),
    )

    for (const type of [
      'maintenance.command',
      'maintenance.event',
      'maintenance.result',
      'maintenance.reconcile',
    ]) {
      expect(maintenanceDeliveryClass(type)).toBe('durable')
    }
    for (const type of [
      'maintenance.progress',
      'maintenance.register',
      'maintenance.admission',
      'maintenance.ready',
      'maintenance.heartbeat',
    ]) {
      expect(maintenanceDeliveryClass(type)).toBe('volatile')
    }

    expect(maintenanceMessageDirection('maintenance.command')).toBe('c2n')
    expect(maintenanceMessageDirection('maintenance.reconcile')).toBe('c2n')
    expect(maintenanceMessageDirection('maintenance.admission')).toBe('c2n')
    expect(maintenanceMessageDirection('maintenance.event')).toBe('n2c')
    expect(maintenanceMessageDirection('maintenance.result')).toBe('n2c')
    expect(maintenanceMessageDirection('maintenance.progress')).toBe('n2c')

    // The existing device registries are complete and unchanged: maintenance
    // types are not folded into `EnvelopeV2Type`.
    expect(Object.keys(MESSAGE_DELIVERY).sort()).toEqual([...ENVELOPE_V2_TYPES].sort())
    expect(Object.keys(MESSAGE_DIRECTION).sort()).toEqual([...ENVELOPE_V2_TYPES].sort())
    expect(deliveryClass('device.heartbeat')).toBe('volatile')
    expect(deliveryClass('agent.command')).toBe('durable')
    expect(messageDirection('device.register')).toBe('n2c')
    expect(() => deliveryClass('maintenance.command')).toThrow(/unknown envelope type/)
    expect(() => messageDirection('maintenance.command')).toThrow(
      /unknown envelope type/,
    )
    expect(isMaintenanceEnvelopeType('maintenance.command')).toBe(true)
    expect(isMaintenanceEnvelopeType('device.register')).toBe(false)
  })

  it('has exactly one payload schema per maintenance type', () => {
    expect(Object.keys(maintenancePayloadSchemas).sort()).toEqual(
      [...MAINTENANCE_ENVELOPE_TYPES].sort(),
    )
  })
})

describe('maintenance.command', () => {
  it('accepts each maintenance kind with kind-specific digests', () => {
    expect(maintenanceCommandPayloadSchema.safeParse(command()).success).toBe(true)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'rollback', manifestDigest: null }),
      ).success,
    ).toBe(true)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'rotate-identity', targetDigest: null, manifestDigest: null }),
      ).success,
    ).toBe(true)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({
          kind: 'uninstall',
          targetDigest: null,
          manifestDigest: null,
          purge: true,
        }),
      ).success,
    ).toBe(true)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'supervisor-upgrade' }),
      ).success,
    ).toBe(true)
  })

  it('rejects kind-specific digest mismatches and purge on non-uninstall', () => {
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ manifestDigest: null })).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ targetDigest: null })).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'uninstall', purge: true }),
      ).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ purge: true })).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'rotate-identity', targetDigest: null }),
      ).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(
        command({ kind: 'supervisor-upgrade', targetDigest: null }),
      ).success,
    ).toBe(false)
  })

  it('rejects every executable/cross-purpose field explicitly', () => {
    for (const field of MAINTENANCE_COMMAND_FORBIDDEN_FIELDS) {
      const payload = command({ [field]: 'smuggled' })
      expect(findForbiddenMaintenanceCommandFields(payload)).toContain(field)
      expect(maintenanceCommandPayloadSchema.safeParse(payload).success).toBe(false)
    }
    expect(findForbiddenMaintenanceCommandFields({ kind: 'upgrade' })).toEqual([])
    expect(findForbiddenMaintenanceCommandFields('not-an-object')).toEqual([])
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ unknownField: true })).success,
    ).toBe(false)
  })

  it('rejects invalid enum values, epochs and the client-supplied device identity', () => {
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ kind: 'install' })).success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ maintenanceEpoch: 'epoch-1' }))
        .success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ deviceId: 'chosen-by-client' }))
        .success,
    ).toBe(false)
    expect(
      maintenanceCommandPayloadSchema.safeParse(command({ identityGeneration: 0 })).success,
    ).toBe(false)
  })
})

describe('durable maintenance payloads', () => {
  it('validates event/result/reconcile metadata only', () => {
    expect(
      maintenanceEventPayloadSchema.safeParse({
        operationId: 'op_1',
        requestHash: DIGEST,
        kind: 'upgrade',
        phase: 'staging',
        phaseSeq: 2,
        currentDigest: null,
        stateVersion: 3,
        identityGeneration: 1,
      }).success,
    ).toBe(true)
    expect(
      maintenanceEventPayloadSchema.safeParse({
        operationId: 'op_1',
        requestHash: DIGEST,
        kind: 'upgrade',
        phase: 'staging',
        phaseSeq: 2,
        currentDigest: null,
        stateVersion: 3,
        identityGeneration: 1,
        command: 'rm -rf /',
      }).success,
    ).toBe(false)

    expect(
      maintenanceResultPayloadSchema.safeParse({
        operationId: 'op_1',
        requestHash: DIGEST,
        kind: 'upgrade',
        status: 'succeeded',
        phase: 'activating',
        phaseSeq: 5,
        currentDigest: OTHER,
        stateVersion: 4,
        identityGeneration: 1,
        cleanupState: 'unverified',
        completedAt: NOW,
      }).success,
    ).toBe(true)
    expect(
      maintenanceResultPayloadSchema.safeParse({
        operationId: 'op_1',
        requestHash: DIGEST,
        kind: 'upgrade',
        status: 'succeeded',
        phase: 'activating',
        phaseSeq: 5,
        currentDigest: OTHER,
        stateVersion: 4,
        identityGeneration: 1,
        cleanupState: 'confirmed',
        completedAt: NOW,
      }).success,
    ).toBe(false)
    expect(
      maintenanceResultPayloadSchema.safeParse({
        operationId: 'op_1',
        requestHash: DIGEST,
        kind: 'uninstall',
        status: 'succeeded',
        phase: 'awaiting_final_receipt',
        phaseSeq: 7,
        currentDigest: null,
        stateVersion: 4,
        identityGeneration: 1,
        cleanupState: 'unverified',
        completedAt: NOW,
      }).success,
    ).toBe(true)

    expect(
      maintenanceReconcilePayloadSchema.safeParse({
        deviceId: DEVICE,
        enrollmentId: ENROLLMENT,
        approvalRevision: 1,
        identityGeneration: 1,
        maintenanceEpoch: EPOCH,
        currentDigest: OTHER,
        stateVersion: 3,
        operations: [
          {
            operationId: 'op_1',
            requestHash: DIGEST,
            kind: 'upgrade',
            state: 'awaiting_connection',
            phaseSeq: 4,
            currentDigest: OTHER,
            targetDigest: DIGEST,
            stateVersion: 9,
            identityGeneration: 1,
          },
        ],
        generatedAt: NOW,
      }).success,
    ).toBe(true)
  })
})

describe('volatile maintenance payloads', () => {
  it('validates progress bounds and rejects embedded URLs', () => {
    expect(
      maintenanceProgressPayloadSchema.safeParse({
        operationId: 'op_1',
        phase: 'staging',
        phaseSeq: 1,
        downloadedBytes: '100',
        totalBytes: '1000',
        updatedAt: NOW,
      }).success,
    ).toBe(true)
    expect(
      maintenanceProgressPayloadSchema.safeParse({
        operationId: 'op_1',
        phase: 'staging',
        phaseSeq: 1,
        downloadedBytes: '1001',
        totalBytes: '1000',
        updatedAt: NOW,
      }).success,
    ).toBe(false)
    expect(
      maintenanceProgressPayloadSchema.safeParse({
        operationId: 'op_1',
        phase: 'staging',
        phaseSeq: 1,
        downloadedBytes: '1',
        totalBytes: '2',
        updatedAt: NOW,
        url: 'https://evil.example/blob',
      }).success,
    ).toBe(false)
  })

  it('validates register/admission/ready/heartbeat handshakes', () => {
    expect(
      maintenanceRegisterPayloadSchema.safeParse({
        deviceId: DEVICE,
        enrollmentId: ENROLLMENT,
        bootId: BOOT,
        protocolVersion: 2,
        maintenanceEpoch: EPOCH,
        releaseDigest: DIGEST,
        supervisorVersion: '0.1.0',
      }).success,
    ).toBe(true)
    expect(
      maintenanceAdmissionPayloadSchema.safeParse({
        deviceId: DEVICE,
        enrollmentId: ENROLLMENT,
        approvalRevision: 1,
        phase: 'pending',
        maintenanceEpoch: EPOCH,
        heartbeatIntervalMs: 30000,
      }).success,
    ).toBe(true)
    expect(
      maintenanceReadyPayloadSchema.safeParse({
        deviceId: DEVICE,
        maintenanceEpoch: EPOCH,
        approvalRevision: 1,
        releaseDigest: DIGEST,
        checksPassed: true,
      }).success,
    ).toBe(true)
    expect(
      maintenanceHeartbeatPayloadSchema.safeParse({
        deviceId: DEVICE,
        bootId: BOOT,
        phase: 'quarantined',
      }).success,
    ).toBe(true)
    expect(
      maintenanceHeartbeatPayloadSchema.safeParse({
        deviceId: DEVICE,
        bootId: BOOT,
        phase: 'active',
        metrics: {},
      }).success,
    ).toBe(false)
  })
})
