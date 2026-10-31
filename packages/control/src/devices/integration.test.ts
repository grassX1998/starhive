import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import type { AdmissionProvider, DeviceEvent } from '../transport/index.js'
import * as storePlugin from '../core/store/index.js'
import * as devicesPlugin from './index.js'
import { settleProvisioning } from './test-provisioning.js'
import type {
  DeviceAdmissionSink,
  DeviceLiveConnection,
  DeviceService,
  DeviceTransport,
} from './service.js'

const homes: string[] = []

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

/** One fake transport that is both the sighting source and the admission gate. */
class FakeSecureGateway implements DeviceTransport, DeviceAdmissionSink {
  provider: AdmissionProvider | undefined
  readonly approved: string[] = []
  readonly revoked: { deviceId: string; reason?: string }[] = []
  readonly connections = new Map<string, DeviceLiveConnection>()
  readonly phases = new Map<string, string>()

  onDeviceSeen(_listener: (event: DeviceEvent) => void): () => void {
    return () => {}
  }

  getDevice(deviceId: string): DeviceLiveConnection | undefined {
    return this.connections.get(deviceId)
  }

  setAdmissionProvider(provider: AdmissionProvider | undefined): void {
    this.provider = provider
  }

  notifyApproved(deviceId: string): boolean {
    this.approved.push(deviceId)
    return true
  }

  notifyRevoked(deviceId: string, reasonCode?: string): boolean {
    this.revoked.push({ deviceId, ...(reasonCode === undefined ? {} : { reason: reasonCode }) })
    return true
  }

  getConnectionPhase(deviceId: string): string {
    return this.phases.get(deviceId) ?? 'disconnected'
  }
}

const coreStorePlugin = {
  name: storePlugin.name,
  inject: storePlugin.inject,
  Config: storePlugin.Config,
  apply: storePlugin.apply,
}

function provide(ctx: Context, name: string, value: unknown): void {
  ;(ctx as unknown as { provide(key: string, service: unknown): void }).provide(name, value)
}

describe('WP08 Cordis assembly: devices ↔ admission provider', () => {
  it('registers/revokes the provider and keeps deploy, approve, ready and active distinct', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-wp08-integration-'))
    homes.push(home)

    const ctx = new Context()
    const storeFiber = ctx.plugin(coreStorePlugin, { home })
    await storeFiber

    const gateway = new FakeSecureGateway()
    provide(ctx, 'starhive.transport', gateway)

    const devicesFiber = ctx.plugin(devicesPlugin.plugin, {
      sshTargets: [
        { ref: 'local', name: 'Local fixture', host: '127.0.0.1', user: 'me', port: 22 },
      ],
      sshBootstrapMode: 'local',
      sshBootstrapRoot: join(home, 'bootstrap'),
    })
    await devicesFiber

    const service = ctx.get('starhive.devices') as DeviceService | undefined
    expect(service).toBeInstanceOf(devicesPlugin.DeviceService)
    expect(gateway.provider).toBeDefined()

    const enrolled = service!.enroll({
      requestKey: 'integration-enroll',
      requestHash: 'a'.repeat(64),
      sshTargetRef: 'local',
      name: 'integration-node',
      toolchainManifestId: 'manifest-1',
    })
    settleProvisioning(service!, enrolled.operationId)
    expect(service!.deployments.get(enrolled.operationId)?.state).toBe('succeeded')

    // Deployment and approval are independent: the provider still says pending.
    const pending = gateway.provider!.getAdmission(enrolled.deviceId)
    expect(pending).toMatchObject({ approvalState: 'pending', approvalRevision: 1 })
    expect(pending?.spkiSha256).toMatch(/^[0-9a-f]{64}$/)

    const fingerprint = pending?.spkiSha256 ?? ''
    service!.approve({
      requestKey: 'integration-approve',
      deviceId: enrolled.deviceId,
      expectedRevision: 1,
      expectedFingerprint: fingerprint,
    })
    expect(gateway.approved).toContain(enrolled.deviceId)
    expect(gateway.provider!.getAdmission(enrolled.deviceId)).toMatchObject({
      approvalState: 'approved',
      approvalRevision: 2,
    })

    // Approved but admitted/ready is not dispatchable.
    gateway.phases.set(enrolled.deviceId, 'admitted')
    expect(service!.getV2(enrolled.deviceId)?.connection.phase).toBe('ready')
    expect(service!.getV2(enrolled.deviceId)?.dispatchable).toBe(false)

    gateway.phases.set(enrolled.deviceId, 'active')
    gateway.connections.set(enrolled.deviceId, { lastSeenAt: new Date().toISOString() })
    expect(service!.getV2(enrolled.deviceId)?.dispatchable).toBe(true)

    service!.revoke({
      requestKey: 'integration-revoke',
      deviceId: enrolled.deviceId,
      expectedRevision: 2,
      reason: 'integration test cleanup',
    })
    expect(gateway.revoked).toContainEqual({
      deviceId: enrolled.deviceId,
      reason: 'revoked',
    })
    expect(gateway.provider!.getAdmission(enrolled.deviceId)?.approvalState).toBe('revoked')

    await devicesFiber.dispose()
    // Fail closed: no provider means the gateway refuses every business path.
    expect(gateway.provider).toBeUndefined()

    await storeFiber.dispose()
  })

  it('exposes the v2 DTO from the real plugin surface', async () => {
    const home = mkdtempSync(join(tmpdir(), 'starhive-wp08-dto-'))
    homes.push(home)
    const ctx = new Context()
    const storeFiber = ctx.plugin(coreStorePlugin, { home })
    await storeFiber
    const gateway = new FakeSecureGateway()
    provide(ctx, 'starhive.transport', gateway)
    const devicesFiber = ctx.plugin(devicesPlugin.plugin, {
      selfDeviceId: 'dev_wp08control',
      sshTargets: [],
      sshBootstrapMode: 'disabled',
    })
    await devicesFiber
    const service = ctx.get('starhive.devices') as DeviceService

    const self = service.getV2('dev_wp08control')
    expect(self?.approval.state).toBe('pending')
    expect(self?.deployment.state).toBe('queued')
    expect(self?.dispatchable).toBe(false)
    expect(service.listV2()).toEqual([])
    expect(service.listV2(true)).toHaveLength(1)

    await devicesFiber.dispose()
    await storeFiber.dispose()
  })
})
