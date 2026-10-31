import { describe, expect, it } from 'vitest'
import { newDeviceId } from './ids.js'
import {
  CLEANUP_STATES,
  IDENTITY_GENERATION_STATES,
  MAINTENANCE_OPERATION_KINDS,
  OTA_ACTIVE_OPERATION_STATES,
  OTA_OPERATION_KINDS,
  OTA_OPERATION_STATES,
  RELEASE_CHUNK_MAX_BYTES,
  RELEASE_COMPONENT_NAMES,
  identityGenerationSchema,
  otaOperationDtoSchema,
  operationIdempotencySchema,
  releaseTransportCatalogSchema,
} from './operationsV2.js'

const DIGEST = 'a'.repeat(64)
const OTHER = 'b'.repeat(64)

function component(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: 'node',
    blobSha256: DIGEST,
    size: '123456',
    chunkSize: 8 * 1024 * 1024,
    ...overrides,
  }
}

function catalog(
  releases: Record<string, unknown> = { [DIGEST]: [component()] },
): Record<string, unknown> {
  return { schemaVersion: 1, releases }
}

describe('OTA operation states', () => {
  it('pins the §7.7 state list and the separate cleanup dimension', () => {
    expect(OTA_OPERATION_STATES).toEqual([
      'queued',
      'probing',
      'staging',
      'verifying',
      'installing',
      'activating',
      'awaiting_connection',
      'rolling_back',
      'rolled_back',
      'rollback_failed',
      'recovery_required',
      'awaiting_final_receipt',
      'succeeded',
      'failed',
    ])
    expect(CLEANUP_STATES).toEqual(['confirmed', 'pending', 'unverified'])
    expect(IDENTITY_GENERATION_STATES).toEqual([
      'pending',
      'issued',
      'current',
      'retired',
    ])
    expect(OTA_OPERATION_KINDS).toEqual(['install', ...MAINTENANCE_OPERATION_KINDS])
    expect(MAINTENANCE_OPERATION_KINDS).toContain('supervisor-upgrade')
  })

  it('keeps blocked states inside the mutation-slot set', () => {
    expect(OTA_ACTIVE_OPERATION_STATES).toContain('recovery_required')
    expect(OTA_ACTIVE_OPERATION_STATES).toContain('awaiting_final_receipt')
    for (const terminal of ['succeeded', 'failed', 'rolled_back', 'rollback_failed']) {
      expect(OTA_ACTIVE_OPERATION_STATES).not.toContain(terminal)
    }
  })

  it('validates identity generations as positive integers', () => {
    expect(identityGenerationSchema.safeParse(1).success).toBe(true)
    for (const value of [0, -1, 1.5, '1']) {
      expect(identityGenerationSchema.safeParse(value).success).toBe(false)
    }
  })
})

describe('idempotency tuple', () => {
  it('accepts a complete public tuple and rejects unknown fields', () => {
    const tuple = {
      operationId: 'op_1',
      requestKey: 'req_1',
      requestHash: DIGEST,
      phaseSeq: 0,
      expectedStateVersion: 3,
    }
    expect(operationIdempotencySchema.safeParse(tuple).success).toBe(true)
    expect(
      operationIdempotencySchema.safeParse({ ...tuple, secret: 'x' }).success,
    ).toBe(false)
    expect(
      operationIdempotencySchema.safeParse({ ...tuple, requestHash: 'not-a-digest' })
        .success,
    ).toBe(false)
  })
})

describe('releaseTransportCatalogSchema', () => {
  it('maps a release digest to unique component blobs', () => {
    const parsed = releaseTransportCatalogSchema.safeParse(catalog())
    expect(parsed.success).toBe(true)
    const all = RELEASE_COMPONENT_NAMES.map((name = 'node', index) =>
      component({ name, blobSha256: `${index}`.repeat(64).slice(0, 64) }),
    )
    const names = all.map((entry) => entry.name)
    expect(new Set(names).size).toBe(RELEASE_COMPONENT_NAMES.length)
    expect(releaseTransportCatalogSchema.safeParse(catalog({ [DIGEST]: all })).success).toBe(
      true,
    )
  })

  it('rejects duplicate component names, zero sizes, oversized chunks and unknown fields', () => {
    expect(
      releaseTransportCatalogSchema.safeParse(
        catalog({ [DIGEST]: [component(), component({ blobSha256: OTHER })] }),
      ).success,
    ).toBe(false)
    expect(
      releaseTransportCatalogSchema.safeParse(
        catalog({ [DIGEST]: [component({ size: '0' })] }),
      ).success,
    ).toBe(false)
    expect(
      releaseTransportCatalogSchema.safeParse(
        catalog({ [DIGEST]: [component({ chunkSize: RELEASE_CHUNK_MAX_BYTES + 1 })] }),
      ).success,
    ).toBe(false)
    expect(
      releaseTransportCatalogSchema.safeParse(
        catalog({ [DIGEST]: [component({ url: 'https://example.com/blob' })] }),
      ).success,
    ).toBe(false)
    expect(
      releaseTransportCatalogSchema.safeParse({ ...catalog(), defaultRelease: DIGEST })
        .success,
    ).toBe(false)
  })

  it('rejects non-digest release keys', () => {
    expect(
      releaseTransportCatalogSchema.safeParse(catalog({ latest: [component()] })).success,
    ).toBe(false)
    expect(
      releaseTransportCatalogSchema.safeParse(catalog({ [DIGEST]: [] })).success,
    ).toBe(false)
  })

  it('strictly shapes the public OTA operation DTO', () => {
    const dto = {
      operationId: 'op_1',
      deviceId: newDeviceId(),
      kind: 'upgrade',
      requestKey: 'req_1',
      requestHash: DIGEST,
      state: 'staging',
      phaseSeq: 2,
      expectedStateVersion: 3,
      expectedCurrentDigest: DIGEST,
      targetDigest: OTHER,
      manifestDigest: DIGEST,
      cleanupState: 'unverified',
      force: false,
      purge: false,
      createdAt: '2026-10-31T00:00:00.000Z',
      updatedAt: '2026-10-31T00:00:00.000Z',
    }
    expect(otaOperationDtoSchema.safeParse(dto).success).toBe(true)
    expect(
      otaOperationDtoSchema.safeParse({ ...dto, command: 'systemctl restart x' }).success,
    ).toBe(false)
    expect(otaOperationDtoSchema.safeParse({ ...dto, state: 'downloading' }).success).toBe(
      false,
    )
  })
})
