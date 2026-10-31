import { describe, expect, it } from 'vitest'
import { newAgentId, newDeviceId } from './ids.js'
import {
  DISPLAY_NAME_MAX_CHARS,
  PATH_MAX_CHARS,
  agentSessionDtoSchema,
  deploymentOperationDtoSchema,
  deviceDtoV2Schema,
  deviceMetricsViewSchema,
  metricsPayloadSchema,
  toolStatusSchema,
  workspaceDtoSchema,
} from './deviceV2.js'

const NOW = '2026-10-31T00:00:00.000Z'
const BOOT = '11111111-1111-4111-8111-111111111111'
const DIGEST = 'a'.repeat(64)
const DEVICE = newDeviceId()

function metricsValue(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    deviceId: DEVICE,
    bootId: BOOT,
    seq: 1,
    sampledAt: NOW,
    intervalMs: 5000,
    cpu: { status: 'ok', logicalCpus: 8, usedPercent: 12.5 },
    memory: {
      status: 'ok',
      totalBytes: '16000000000',
      usedBytes: '8000000000',
      usedPercent: 50,
      semantics: 'total-minus-free-including-cache',
    },
    disk: {
      status: 'ok',
      path: '/home/tester',
      totalBytes: '1000',
      usedBytes: '500',
      availableBytes: '500',
      usedPercent: 50,
    },
    ...overrides,
  }
}

function makeDevice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: DEVICE,
    name: 'ivo-wsl',
    capabilities: { os: 'linux', arch: 'x64' },
    lastSeenAt: NOW,
    online: true,
    approval: {
      state: 'pending',
      revision: 0,
      enrollmentId: 'enr_1',
      requestedAt: NOW,
    },
    identity: {},
    connection: { phase: 'quarantined' },
    dispatchable: false,
    deployment: { state: 'awaiting_connection', rebootPersistent: false },
    metrics: { state: 'missing', latest: null },
    tools: [
      {
        kind: 'claude',
        installed: true,
        authState: 'login_required',
        modelConnectivity: 'untested',
      },
    ],
    ...overrides,
  }
}

describe('DeviceDto v2', () => {
  it('accepts a valid pending device', () => {
    expect(deviceDtoV2Schema.safeParse(makeDevice()).success).toBe(true)
  })

  it('accepts an active device with identity and metrics', () => {
    const device = makeDevice({
      online: true,
      approval: {
        state: 'approved',
        revision: 2,
        enrollmentId: 'enr_1',
        requestedAt: NOW,
        decidedAt: NOW,
      },
      identity: {
        spkiSha256: 'spki:abc',
        serial: '01',
        notAfter: NOW,
        tlsVersion: 'TLSv1.3',
      },
      connection: { phase: 'active', connectedAt: NOW },
      dispatchable: true,
      deployment: { operationId: 'op_1', state: 'succeeded', releaseDigest: DIGEST },
      metrics: {
        state: 'fresh',
        latest: { value: metricsValue(), receivedAt: NOW, ageMs: 1200 },
      },
    })
    expect(deviceDtoV2Schema.safeParse(device).success).toBe(true)
  })

  it('requires every added top-level field', () => {
    for (const field of [
      'approval',
      'identity',
      'connection',
      'dispatchable',
      'deployment',
      'metrics',
      'tools',
    ]) {
      const device = makeDevice()
      delete device[field]
      expect(deviceDtoV2Schema.safeParse(device).success).toBe(false)
    }
  })

  it('rejects unknown top-level keys (strict)', () => {
    expect(deviceDtoV2Schema.safeParse(makeDevice({ metricsState: 'missing' })).success).toBe(
      false,
    )
  })

  it('requires a dev_-prefixed id and a bounded name', () => {
    expect(deviceDtoV2Schema.safeParse(makeDevice({ id: newAgentId() })).success).toBe(false)
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ name: 'x'.repeat(DISPLAY_NAME_MAX_CHARS) }))
        .success,
    ).toBe(true)
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ name: 'x'.repeat(DISPLAY_NAME_MAX_CHARS + 1) }))
        .success,
    ).toBe(false)
  })

  it('rejects an unknown approval state and a negative revision', () => {
    const approval = {
      state: 'pending',
      revision: 0,
      enrollmentId: 'enr_1',
      requestedAt: NOW,
    }
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ approval: { ...approval, state: 'queued' } }))
        .success,
    ).toBe(false)
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ approval: { ...approval, revision: -1 } }))
        .success,
    ).toBe(false)
  })

  it('accepts only TLSv1.3 in the public identity', () => {
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ identity: { tlsVersion: 'TLSv1.2' } })).success,
    ).toBe(false)
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ identity: { privateKey: 'nope' } })).success,
    ).toBe(false)
  })

  it('rejects an unknown connection phase', () => {
    expect(
      deviceDtoV2Schema.safeParse(makeDevice({ connection: { phase: 'online' } })).success,
    ).toBe(false)
  })

  it('rejects an unknown deployment state and a malformed digest', () => {
    expect(
      deviceDtoV2Schema.safeParse(
        makeDevice({ deployment: { state: 'connected' } }),
      ).success,
    ).toBe(false)
    expect(
      deviceDtoV2Schema.safeParse(
        makeDevice({ deployment: { state: 'succeeded', releaseDigest: 'abc' } }),
      ).success,
    ).toBe(false)
  })

  it('rejects a non-boolean dispatchable', () => {
    expect(deviceDtoV2Schema.safeParse(makeDevice({ dispatchable: 'yes' })).success).toBe(false)
  })
})

describe('device metrics view', () => {
  it('accepts missing with no sample and offline with no sample', () => {
    expect(deviceMetricsViewSchema.safeParse({ state: 'missing', latest: null }).success).toBe(
      true,
    )
    expect(deviceMetricsViewSchema.safeParse({ state: 'offline', latest: null }).success).toBe(
      true,
    )
  })

  it('requires a sample for fresh/stale', () => {
    for (const state of ['fresh', 'stale']) {
      expect(deviceMetricsViewSchema.safeParse({ state, latest: null }).success).toBe(false)
      expect(
        deviceMetricsViewSchema.safeParse({
          state,
          latest: { value: metricsValue(), receivedAt: NOW, ageMs: 0 },
        }).success,
      ).toBe(true)
    }
  })

  it('rejects missing metrics that still carry a sample', () => {
    expect(
      deviceMetricsViewSchema.safeParse({
        state: 'missing',
        latest: { value: metricsValue(), receivedAt: NOW, ageMs: 0 },
      }).success,
    ).toBe(false)
  })

  it('rejects a negative ageMs', () => {
    expect(
      deviceMetricsViewSchema.safeParse({
        state: 'fresh',
        latest: { value: metricsValue(), receivedAt: NOW, ageMs: -1 },
      }).success,
    ).toBe(false)
  })

  it('rejects a percentage above 100 in the latest value', () => {
    expect(
      deviceMetricsViewSchema.safeParse({
        state: 'fresh',
        latest: {
          value: metricsValue({ cpu: { status: 'ok', logicalCpus: 8, usedPercent: 101 } }),
          receivedAt: NOW,
          ageMs: 0,
        },
      }).success,
    ).toBe(false)
  })
})

describe('metrics payload', () => {
  it('rejects a negative sequence and a non-positive interval', () => {
    expect(metricsPayloadSchema.safeParse(metricsValue({ seq: -1 })).success).toBe(false)
    expect(metricsPayloadSchema.safeParse(metricsValue({ intervalMs: 0 })).success).toBe(false)
  })

  it('rejects a non-UUID bootId', () => {
    expect(metricsPayloadSchema.safeParse(metricsValue({ bootId: 'boot-1' })).success).toBe(
      false,
    )
  })

  it('rejects decimal byte fields with signs or fractions', () => {
    for (const value of ['-1', '1.5', '1e9']) {
      const payload = metricsValue({
        disk: {
          status: 'ok',
          path: '/home/tester',
          totalBytes: value,
          usedBytes: '1',
          availableBytes: '0',
          usedPercent: 100,
        },
      })
      expect(metricsPayloadSchema.safeParse(payload).success).toBe(false)
    }
  })
})

describe('tool status', () => {
  const valid = {
    kind: 'claude',
    installed: true,
    authState: 'configured',
    modelConnectivity: 'verified',
  }

  it('requires the three separate facts', () => {
    expect(toolStatusSchema.safeParse(valid).success).toBe(true)
    for (const field of ['kind', 'installed', 'authState', 'modelConnectivity']) {
      const value: Record<string, unknown> = { ...valid }
      delete value[field]
      expect(toolStatusSchema.safeParse(value).success).toBe(false)
    }
  })

  it('rejects unknown enums', () => {
    expect(
      toolStatusSchema.safeParse({ ...valid, authState: 'logged_out' }).success,
    ).toBe(false)
    expect(
      toolStatusSchema.safeParse({ ...valid, modelConnectivity: 'passed' }).success,
    ).toBe(false)
    expect(toolStatusSchema.safeParse({ ...valid, kind: 'gemini' }).success).toBe(false)
  })
})

describe('WorkspaceDto', () => {
  const valid = {
    id: 'ws_1',
    deviceId: DEVICE,
    canonicalPath: '/home/tester/repo',
    displayPath: '~/repo',
    rootId: 'root_home',
    fsIdentity: { dev: '2049', ino: '42' },
    lastUsedAt: NOW,
  }

  it('accepts a valid workspace', () => {
    expect(workspaceDtoSchema.safeParse(valid).success).toBe(true)
  })

  it('requires decimal fsIdentity fields', () => {
    expect(
      workspaceDtoSchema.safeParse({ ...valid, fsIdentity: { dev: '0x10', ino: '42' } })
        .success,
    ).toBe(false)
  })

  it('rejects over-long or newline paths', () => {
    expect(
      workspaceDtoSchema.safeParse({
        ...valid,
        canonicalPath: 'a'.repeat(PATH_MAX_CHARS + 1),
      }).success,
    ).toBe(false)
    expect(
      workspaceDtoSchema.safeParse({ ...valid, canonicalPath: '/home\nrepo' }).success,
    ).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(workspaceDtoSchema.safeParse({ ...valid, projectId: 'prj_1' }).success).toBe(false)
  })
})

describe('AgentSessionDto', () => {
  const valid = {
    id: 'as_1',
    deviceId: DEVICE,
    workspaceId: 'ws_1',
    ownership: 'managed',
    agentKind: 'claude',
    instanceId: 'inst_1',
    agentDefinitionId: newAgentId(),
    definitionRevision: '1',
    socketId: 'managed',
    sessionId: '$0',
    paneId: '%0',
    streamId: 'tty:managed:$0:%0',
    generation: 3,
    sessionPath: '/home/tester/repo',
    paneCurrentPath: '/home/tester/repo',
    displayName: 'repo · claude',
    state: 'running',
    releaseDigest: DIGEST,
    permissions: {
      view: true,
      input: true,
      resize: true,
      terminate: true,
      rename: true,
    },
    observedAt: NOW,
  }

  it('accepts a managed session', () => {
    expect(agentSessionDtoSchema.safeParse(valid).success).toBe(true)
  })

  it('accepts external sessions with all-false permissions', () => {
    const external = {
      ...valid,
      ownership: 'external',
      agentKind: 'unknown',
      instanceId: undefined,
      agentDefinitionId: undefined,
      definitionRevision: undefined,
      releaseDigest: undefined,
      permissions: {
        view: true,
        input: false,
        resize: false,
        terminate: false,
        rename: false,
      },
    }
    expect(agentSessionDtoSchema.safeParse(external).success).toBe(true)
  })

  it('requires socketId (tmux ids collide across sockets)', () => {
    const missing = { ...valid }
    delete (missing as Record<string, unknown>).socketId
    expect(agentSessionDtoSchema.safeParse(missing).success).toBe(false)
  })

  it('rejects unknown ownership, kind and state', () => {
    expect(agentSessionDtoSchema.safeParse({ ...valid, ownership: 'owned' }).success).toBe(
      false,
    )
    expect(agentSessionDtoSchema.safeParse({ ...valid, agentKind: 'gemini' }).success).toBe(
      false,
    )
    expect(agentSessionDtoSchema.safeParse({ ...valid, state: 'running_hot' }).success).toBe(
      false,
    )
  })

  it('requires all five permission booleans', () => {
    const { resize: _omitted, ...permissions } = valid.permissions
    expect(agentSessionDtoSchema.safeParse({ ...valid, permissions }).success).toBe(false)
    expect(
      agentSessionDtoSchema.safeParse({
        ...valid,
        permissions: { ...valid.permissions, input: 'yes' },
      }).success,
    ).toBe(false)
  })

  it('rejects a non-tty streamId and a negative generation', () => {
    expect(agentSessionDtoSchema.safeParse({ ...valid, streamId: '$0:%0' }).success).toBe(
      false,
    )
    expect(agentSessionDtoSchema.safeParse({ ...valid, generation: -1 }).success).toBe(false)
  })

  it('rejects unknown keys (strict)', () => {
    expect(
      agentSessionDtoSchema.safeParse({ ...valid, tmuxArgs: ['attach'] }).success,
    ).toBe(false)
  })
})

describe('DeploymentOperationDto', () => {
  const valid = {
    id: 'op_1',
    deviceId: DEVICE,
    kind: 'install',
    requestKey: 'rk_1',
    requestHash: DIGEST,
    state: 'installing',
    phase: 'installing',
    releaseDigest: DIGEST,
    createdAt: NOW,
    updatedAt: NOW,
    steps: [
      { name: 'probe', state: 'succeeded', startedAt: NOW, finishedAt: NOW, code: 'PROBE_OK' },
      { name: 'staging', state: 'running', startedAt: NOW },
    ],
  }

  it('accepts a valid operation', () => {
    expect(deploymentOperationDtoSchema.safeParse(valid).success).toBe(true)
  })

  it('accepts every kind and state enum', () => {
    for (const kind of [
      'install',
      'upgrade',
      'rollback',
      'uninstall',
      'rotate-identity',
    ]) {
      expect(deploymentOperationDtoSchema.safeParse({ ...valid, kind }).success).toBe(true)
    }
    for (const state of [
      'queued',
      'probing',
      'staging',
      'verifying',
      'installing',
      'activating',
      'awaiting_connection',
      'succeeded',
      'failed',
      'rolling_back',
      'rolled_back',
      'rollback_failed',
      'recovery_required',
      'awaiting_final_receipt',
    ]) {
      expect(deploymentOperationDtoSchema.safeParse({ ...valid, state }).success).toBe(true)
    }
  })

  it('accepts the additive OTA states in the DeviceDtoV2 deployment projection', () => {
    for (const state of ['recovery_required', 'awaiting_final_receipt']) {
      expect(
        deviceDtoV2Schema.safeParse(makeDevice({ deployment: { state } })).success,
      ).toBe(true)
    }
  })

  it('rejects unknown kinds, states and step states', () => {
    expect(deploymentOperationDtoSchema.safeParse({ ...valid, kind: 'reinstall' }).success).toBe(
      false,
    )
    expect(
      deploymentOperationDtoSchema.safeParse({ ...valid, state: 'done' }).success,
    ).toBe(false)
    expect(
      deploymentOperationDtoSchema.safeParse({
        ...valid,
        steps: [{ name: 'probe', state: 'done' }],
      }).success,
    ).toBe(false)
  })

  it('requires a lowercase SHA-256 request hash', () => {
    expect(
      deploymentOperationDtoSchema.safeParse({ ...valid, requestHash: 'ABC' }).success,
    ).toBe(false)
  })

  it('rejects raw stderr in the error object', () => {
    expect(
      deploymentOperationDtoSchema.safeParse({
        ...valid,
        error: { code: 'SSH_FAILED', message: 'failed', retryable: true, stderr: 'raw' },
      }).success,
    ).toBe(false)
  })

  it('rejects unknown top-level keys (strict)', () => {
    expect(
      deploymentOperationDtoSchema.safeParse({ ...valid, sshStdout: 'raw' }).success,
    ).toBe(false)
  })
})

describe('metrics payload reuse across DTO boundaries', () => {
  it('the latest sample is a full metrics payload', () => {
    expect(metricsPayloadSchema.safeParse(metricsValue()).success).toBe(true)
    expect(
      deviceMetricsViewSchema.safeParse({
        state: 'fresh',
        latest: { value: {}, receivedAt: NOW, ageMs: 0 },
      }).success,
    ).toBe(false)
  })
})
