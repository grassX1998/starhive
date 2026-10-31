import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { conversationIdSchema, type Principal } from '@starhive/contracts'
import type { AdmissionProvider, DeviceEvent } from '../transport/index.js'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { PolicyService } from '../core/policy/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { DeviceApiService } from './api.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceLiveConnection,
  type DeviceTransport,
} from './service.js'

const { tempHome, openStore } = useTempStores()

const SSH_TARGETS = [
  {
    ref: 'local',
    name: 'Local fixture',
    host: '127.0.0.1',
    user: 'me',
    port: 22,
    hostKeyFingerprint: 'SHA256:fixture',
  },
]
const WEB_USER: Principal = { kind: 'web_user', userId: 'web' }

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

class FakeTransport implements DeviceTransport {
  readonly connections = new Map<string, DeviceLiveConnection>()

  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }
}

class FakeAdmission implements DeviceAdmissionSink {
  provider: AdmissionProvider | undefined
  readonly phases = new Map<string, string>()

  setAdmissionProvider(provider: AdmissionProvider | undefined): void {
    this.provider = provider
  }
  notifyApproved(_deviceId: string): boolean {
    return true
  }
  notifyRevoked(_deviceId: string, _reasonCode?: string): boolean {
    return true
  }
  getConnectionPhase(deviceId: string): string {
    return this.phases.get(deviceId) ?? 'disconnected'
  }
}

function makeHarness(principal: Principal = WEB_USER): {
  devices: DeviceService
  transport: FakeTransport
  admission: FakeAdmission
  api: DeviceApiService
  policy: PolicyService
  home: string
} {
  const home = tempHome()
  const store = openStore({ home })
  const transport = new FakeTransport()
  const admission = new FakeAdmission()
  const policy = new PolicyService({ store })
  const devices = new DeviceService({
    store,
    transport,
    admission,
    sshTargets: SSH_TARGETS,
    sshBootstrap: new LocalLoopbackSshBootstrap({
      root: join(home, 'bootstrap'),
      connectionAppears: true,
    }),
    autoExecuteDeployments: false,
  })
  devices.start()
  const api = new DeviceApiService({ devices, policy, principal })
  return { devices, transport, admission, api, policy, home }
}

function expectApiError(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    // DeviceApiError for adapter/policy failures, DeviceError for domain rules;
    // both carry the stable `code` the RPC dispatcher forwards.
    expect((error as { code?: unknown }).code).toBe(code)
    return
  }
  throw new Error(`expected API error ${code}`)
}

async function expectApiErrorAsync(
  fn: () => Promise<unknown> | unknown,
  code: string,
): Promise<void> {
  try {
    await fn()
  } catch (error) {
    expect((error as { code?: unknown }).code).toBe(code)
    return
  }
  throw new Error(`expected API error ${code}`)
}

function enroll(api: DeviceApiService, devices: DeviceService, suffix: string): {
  deviceId: string
  enrollmentId: string
  operationId: string
} {
  return api.enrollRef({
    requestKey: `enroll-${suffix}`,
    sshTargetRef: 'local',
    name: `node-${suffix}`,
    toolchainManifestId: 'manifest-1',
  }) as { deviceId: string; enrollmentId: string; operationId: string }
}

async function settle(devices: DeviceService, operationId: string): Promise<void> {
  await devices.deployments.execute(operationId)
}

describe('device governance API', () => {
  it('lists approved devices by default and pending ones only with governance rights', async () => {
    const { api, devices } = makeHarness()
    expect(api.list({})).toEqual([])
    const enrolled = enroll(api, devices, 'list')
    await settle(devices, enrolled.operationId)

    expect(api.list({})).toEqual([])
    const pending = api.list({ includePending: true }) as unknown[]
    expect(pending).toHaveLength(1)
    expect((pending[0] as { approval: { state: string } }).approval.state).toBe('pending')
  })

  it('runs enroll → approve → get with revision/fingerprint checks', async () => {
    const { api, devices } = makeHarness()
    const enrolled = enroll(api, devices, 'flow')
    await settle(devices, enrolled.operationId)
    const pending = api.get({ deviceId: enrolled.deviceId }) as {
      identity: { spkiSha256?: string }
      approval: { revision: number }
    }
    const fingerprint = pending.identity.spkiSha256 ?? ''

    expectApiError(
      () =>
        api.approve({
          requestKey: 'approve-wrong',
          deviceId: enrolled.deviceId,
          expectedRevision: 1,
          expectedFingerprint: 'd'.repeat(64),
        }),
      'IDENTITY_MISMATCH',
    )

    const approved = api.approve({
      requestKey: 'approve-ok',
      deviceId: enrolled.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    }) as { approval: { state: string; revision: number } }
    expect(approved.approval).toMatchObject({ state: 'approved', revision: 2 })

    const list = api.list({}) as Array<{ id: string }>
    expect(list.map((entry) => entry.id)).toEqual([enrolled.deviceId])

    const operation = api.deploymentGet({ operationId: enrolled.operationId }) as {
      state: string
      deviceId: string
    }
    expect(operation.deviceId).toBe(enrolled.deviceId)
    expect(operation.state).toBe('succeeded')
  })

  it('denies governance actions to the mainagent while allowing read-only device view', async () => {
    const mainagent: Principal = {
      kind: 'mainagent_session',
      conversationId: conversationIdSchema.parse('cnv_wp08'),
    }
    const { api } = makeHarness(mainagent)

    expect(api.list({})).toEqual([])
    expectApiError(() => api.list({ includePending: true }), 'POLICY_PRINCIPAL_NOT_PERMITTED')
    expectApiError(
      () =>
        api.enrollRef({
          requestKey: 'enroll-mainagent',
          sshTargetRef: 'local',
          name: 'node-mainagent',
          toolchainManifestId: 'manifest-1',
        }),
      'POLICY_PRINCIPAL_NOT_PERMITTED',
    )
    expectApiError(
      () => api.sshTargets({}),
      'POLICY_PRINCIPAL_NOT_PERMITTED',
    )
  })

  it('lists toolchain manifests and defaults enrollment to the configured manifest', () => {
    const { api } = makeHarness()
    const manifests = api.manifests({}) as {
      manifests: unknown[]
      defaultId: string
    }
    // Local loopback mode has no packed release; the stable fallback applies.
    expect(manifests.manifests).toEqual([])
    expect(manifests.defaultId).toBe('default')

    const enrolled = api.enrollRef({
      requestKey: 'enroll-default-manifest',
      sshTargetRef: 'local',
      name: 'node-default',
    })
    expect(enrolled.deviceId).toMatch(/^dev_/)
  })

  it('registers key mode when public enrollment omits the password', () => {
    const { api } = makeHarness()
    const enrolled = api.enroll({
      requestKey: 'enroll-key-mode',
      host: '192.0.2.44',
      port: 22,
      username: 'deploy',
    })
    const dto = api.get({ deviceId: enrolled.deviceId }) as {
      ssh?: { authMode: string; hostKeyVerified: boolean; credentialRevision?: number }
    }
    expect(dto.ssh).toMatchObject({ authMode: 'key', hostKeyVerified: false })
    expect(dto.ssh?.credentialRevision).toBeUndefined()
  })

  it('exposes only public SSH target facts', () => {
    const { api } = makeHarness()
    const targets = api.sshTargets({})
    expect(targets.targets).toEqual(SSH_TARGETS)
    expect(JSON.stringify(targets)).not.toMatch(/private|identityFile|keyPath/i)
  })

  it('returns stored tools, workspace roots and metrics without inventing facts', async () => {
    const { api, devices, transport, admission, home } = makeHarness()
    const enrolled = enroll(api, devices, 'read')
    await settle(devices, enrolled.operationId)

    const tools = api.toolsStatus({ deviceId: enrolled.deviceId })
    expect(tools.tools).toHaveLength(2)
    expect(tools.tools.every((tool) => tool.installed === false)).toBe(true)
    expect(tools.refreshed).toBe(false)
    expectApiError(
      () => api.toolsStatus({ deviceId: enrolled.deviceId, refresh: true }),
      'DEVICE_OFFLINE',
    )

    admission.phases.set(enrolled.deviceId, 'active')
    transport.connections.set(enrolled.deviceId, { lastSeenAt: new Date().toISOString() })
    const activeTools = api.toolsStatus({ deviceId: enrolled.deviceId, refresh: true })
    expect(activeTools.refreshed).toBe(false)

    const roots = api.workspaceRoots({ deviceId: enrolled.deviceId }) as {
      home: string | null
      roots: { rootId: string; path: string }[]
    }
    const expectedHome = join(home, 'bootstrap', enrolled.deviceId, 'home')
    expect(roots.home).toBe(expectedHome)
    expect(roots.roots).toEqual([{ rootId: 'root-0', path: expectedHome }])
    expect((api.workspaceList({ deviceId: enrolled.deviceId }) as { workspaces: unknown[] }).workspaces).toEqual([])

    const metrics = api.metrics({ deviceId: enrolled.deviceId }) as {
      latest: unknown
      samples: unknown[]
    }
    expect(metrics).toEqual({ latest: null, samples: [] })
    expectApiError(
      () => api.metrics({ deviceId: enrolled.deviceId, limit: 121 }),
      'INVALID_REQUEST',
    )
  })
})

describe('device governance remote surfaces without a relay', () => {
  it('reports TRANSPORT_UNSUPPORTED instead of pretending the v1 transport can relay', async () => {
    const { api, devices } = makeHarness()
    const enrolled = enroll(api, devices, 'placeholder')
    await settle(devices, enrolled.operationId)
    const workspaceId = 'ws_placeholder'
    const instanceId = 'ins_placeholder'

    await expectApiErrorAsync(
      () => api.workspaceSelect({ deviceId: enrolled.deviceId, path: '/tmp/x' }),
      'TRANSPORT_UNSUPPORTED',
    )
    await expectApiErrorAsync(
      () => api.fsList({ deviceId: enrolled.deviceId, path: '/tmp/x' }),
      'TRANSPORT_UNSUPPORTED',
    )
    await expectApiErrorAsync(
      () => api.agentList({ deviceId: enrolled.deviceId, workspaceId }),
      'TRANSPORT_UNSUPPORTED',
    )
    await expectApiErrorAsync(
      () =>
        api.agentCreate({
          requestKey: 'agent-create',
          deviceId: enrolled.deviceId,
          workspaceId,
          agentKind: 'claude',
        }),
      'TRANSPORT_UNSUPPORTED',
    )
    expectApiError(() => api.agentGet({ operationId: 'op_x' }), 'TRANSPORT_UNSUPPORTED')
    // Rename is pure control data and needs no relay; terminate needs discovery.
    expect(
      api.agentRename({
        requestKey: 'agent-rename',
        instanceId,
        displayName: 'renamed',
      }),
    ).toMatchObject({ instanceId, displayName: 'renamed', renamed: true })
    expectApiError(
      () =>
        api.agentTerminate({
          requestKey: 'agent-terminate',
          instanceId,
          expectedGeneration: 1,
        }),
      'AGENT_INSTANCE_UNKNOWN',
    )
  })

  it('rejects invalid payloads before any side effect', () => {
    const { api } = makeHarness()
    expectApiError(() => api.list({ includePending: 'yes' }), 'INVALID_REQUEST')
    expectApiError(
      () =>
        api.approve({
          requestKey: 'x',
          deviceId: 'not-a-device',
          expectedRevision: 1,
          expectedFingerprint: 'a'.repeat(64),
        }),
      'INVALID_REQUEST',
    )
    expectApiError(() => api.deploymentGet({ operationId: 'missing' }), 'OPERATION_NOT_FOUND')
    expect(sha256('x')).toMatch(/^[0-9a-f]{64}$/)
  })
})
