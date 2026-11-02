import { describe, expect, it } from 'vitest'
import type { DeviceV2View } from '../../api/types'
import {
  canApprovePending,
  connectionFacts,
  installStage,
  maintenanceGate,
  pendingRegistrationFacts,
  revokeAvailability,
  revokeHasConflict,
  sampleLabel,
  selfReportedFacts,
} from './device-facts'

const DIGEST = 'a'.repeat(64)

function device(overrides: Partial<DeviceV2View> = {}): DeviceV2View {
  return {
    id: 'dev_1',
    name: 'local',
    capabilities: { ota: true },
    online: true,
    approval: {
      state: 'approved',
      revision: 7,
      enrollmentId: 'enr_1',
      requestedAt: '2026-10-31T00:00:00.000Z',
    },
    identity: { spkiSha256: 'SHA256:abc' },
    connection: { phase: 'active' },
    dispatchable: true,
    deployment: { state: 'succeeded', releaseDigest: DIGEST },
    metrics: { state: 'fresh', latest: null },
    tools: [],
    ...overrides,
  }
}

describe('maintenanceGate', () => {
  it('allows approved + ready + capable + free slot even when the broker is not active', () => {
    const gate = maintenanceGate(
      device({ connection: { phase: 'ready' }, dispatchable: false }),
      null,
    )
    expect(gate.allowed).toBe(true)
    expect(gate.reason).toBe('')
    expect(gate.slot).toBe('free')
  })

  it('blocks pending, offline, unsupported and unknown capability', () => {
    expect(maintenanceGate(device({ approval: { ...device().approval, state: 'pending' } })).allowed).toBe(false)
    expect(maintenanceGate(device({ online: false })).reason).toContain('维护连接')
    expect(maintenanceGate(device({ capabilities: { ota: false } })).reason).toContain('不支持 OTA')
    expect(maintenanceGate(device({ capabilities: {} })).reason).toContain('未声明 OTA')
  })

  it('blocks while an install or maintenance operation occupies the slot', () => {
    const install = maintenanceGate(
      device({ deployment: { operationId: 'op_install', state: 'installing' } }),
      { kind: 'install', state: 'installing' } as never,
    )
    expect(install.slot).toBe('occupied')
    expect(install.slotInstall).toBe(true)
    expect(install.reason).toContain('首次初始化')

    const upgrade = maintenanceGate(
      device({ deployment: { operationId: 'op_upgrade', state: 'awaiting_connection' } }),
      { kind: 'upgrade', state: 'awaiting_connection' } as never,
    )
    expect(upgrade.slotInstall).toBe(false)
    expect(upgrade.reason).toContain('已有维护操作')
  })

  it('honours an explicit maintenance readiness fact when projected', () => {
    expect(
      maintenanceGate(device({ capabilities: { ota: true, maintenanceReady: false }, online: true }))
        .reason,
    ).toContain('维护连接')
    expect(
      maintenanceGate(
        device({ capabilities: { maintenance: { ready: true } }, online: false }),
      ).allowed,
    ).toBe(true)
  })

  it('treats a deployment without an operation id as a free slot', () => {
    expect(maintenanceGate(device({ deployment: { state: 'queued' } })).slot).toBe('free')
  })
})

describe('revoke flow facts', () => {
  it('allows approved devices offline and rejects pending/revoked identities', () => {
    const offline = revokeAvailability(device({ online: false }))
    expect(offline.allowed).toBe(true)
    expect(offline.expectedRevision).toBe(7)

    expect(revokeAvailability(device({ approval: { ...device().approval, state: 'pending' } })).allowed).toBe(false)
    expect(revokeAvailability(device({ approval: { ...device().approval, state: 'revoked' } })).allowed).toBe(false)
  })

  it('requires a fresh expectedRevision after a conflict', () => {
    expect(revokeHasConflict(7, 8)).toBe(true)
    expect(revokeHasConflict(8, 8)).toBe(false)
  })
})

describe('device fact projections', () => {
  it('keeps identity, connection and sample independent', () => {
    expect(connectionFacts(device()).label).toBe('业务 active')
    expect(connectionFacts(device({ connection: { phase: 'ready' }, dispatchable: false })).label).toBe(
      '业务未 active',
    )
    expect(connectionFacts(device({ online: false })).label).toBe('设备离线')
    expect(connectionFacts(device({ approval: { ...device().approval, state: 'revoked' } })).blocked).toBe(
      true,
    )
    expect(sampleLabel({ state: 'missing', latest: null })).toContain('无业务指标')
    expect(
      sampleLabel({
        state: 'offline',
        latest: {
          value: {} as never,
          receivedAt: '2026-10-31T00:00:00.000Z',
          ageMs: 300_000,
        },
      }),
    ).toContain('历史样本')
  })

  it('does not infer installation from claim/pending identity', () => {
    expect(
      installStage(device({ approval: { ...device().approval, state: 'pending' }, deployment: { state: 'queued' } })),
    ).toBe('unknown')
    expect(installStage(device({ deployment: { operationId: 'op', state: 'installing' } }))).toBe(
      'installing',
    )
    expect(installStage(device({ deployment: { operationId: 'op', state: 'failed' } }))).toBe('failed')
    expect(
      installStage(device({ deployment: { operationId: 'op', state: 'awaiting_connection' } })),
    ).toBe('installed')
  })

  it('only reports self-reported facts that exist', () => {
    const facts = selfReportedFacts(device({ capabilities: { os: 'linux', arch: 'x64' } }))
    expect(facts.find((fact) => fact.label === '系统')?.value).toBe('linux')
    expect(facts.find((fact) => fact.label === '运行角色')?.value).toBe('—')
  })
})

describe('pendingRegistrationFacts', () => {
  function pending(overrides: Partial<DeviceV2View> = {}): DeviceV2View {
    return device({
      approval: { ...device().approval, state: 'pending' },
      identity: {},
      connection: { phase: 'disconnected' },
      dispatchable: false,
      deployment: { state: 'queued' },
      ...overrides,
    })
  }

  it('never calls a legacy no-SPKI/no-operation row installed and keeps reject available', () => {
    const facts = pendingRegistrationFacts(pending())
    expect(facts.legacy).toBe(true)
    expect(facts.heading).toBe('尚无安装/连接事实')
    expect(facts.heading).not.toContain('安装完成')
    expect(facts.checkDisabled).toBe(true)
    expect(facts.approveDisabled).toBe(true)
    expect(canApprovePending(facts, true, false)).toBe(false)
    expect(facts.rejectDisabled).toBe(false)
    expect(facts.fingerprintTitle).toContain('旧登记')
    expect(facts.fingerprintCopy).toContain('旧登记')
  })

  it('does not label a new pending row without a fingerprint as legacy', () => {
    const facts = pendingRegistrationFacts(
      pending({ deployment: { operationId: 'op_install', state: 'installing' } }),
    )
    expect(facts.legacy).toBe(false)
    expect(facts.heading).toContain('安装仍在进行')
    expect(facts.fingerprintTitle).not.toContain('旧登记')
    expect(facts.fingerprintCopy).not.toContain('旧登记')
    expect(facts.checkDisabled).toBe(true)
    expect(facts.rejectDisabled).toBe(false)
  })

  it('requires the explicit fingerprint check before a new pending row can be approved', () => {
    const facts = pendingRegistrationFacts(
      pending({
        identity: { spkiSha256: 'SHA256:abc' },
        deployment: { operationId: 'op_install', state: 'installing' },
      }),
    )
    expect(facts.legacy).toBe(false)
    expect(facts.checkDisabled).toBe(false)
    expect(facts.approveDisabled).toBe(false)
    expect(canApprovePending(facts, false, false)).toBe(false)
    expect(canApprovePending(facts, true, false)).toBe(true)
    expect(canApprovePending(facts, true, true)).toBe(false)
    expect(facts.rejectDisabled).toBe(false)
  })
})
