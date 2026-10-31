import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LocalLoopbackSshBootstrap } from '../transport/index.js'
import { useTempStores } from '../core/store/test-helpers.js'
import { DeviceService, type DeviceTransport } from './service.js'
import { DeviceError } from './errors.js'

const { tempHome, openStore } = useTempStores()

class FakeTransport implements DeviceTransport {
  onDeviceSeen(): () => void {
    return () => {}
  }
  getDevice(): undefined {
    return undefined
  }
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function harness(options: { autoExecute?: boolean } = {}): {
  service: DeviceService
  home: string
} {
  const home = tempHome()
  const store = openStore({ home })
  const service = new DeviceService({
    store,
    transport: new FakeTransport(),
    sshTargets: [
      { ref: 'key-target', name: 'Key fixture', host: '192.0.2.20', user: 'deploy', port: 22 },
    ],
    sshBootstrap: new LocalLoopbackSshBootstrap({
      root: join(home, 'bootstrap'),
      connectionAppears: true,
    }),
    autoExecuteDeployments: options.autoExecute === true,
  })
  return { service, home }
}
const BASE = {
  host: '192.0.2.10',
  port: 22,
  username: 'deploy',
  password: 'p@ss word 密码',
  name: 'node-a',
  toolchainManifestId: 'manifest-1',
}

function enrollPassword(
  service: DeviceService,
  requestKey: string,
  overrides: Partial<typeof BASE> = {},
): ReturnType<DeviceService['enrollPassword']> {
  const input = { ...BASE, ...overrides }
  return service.enrollPassword({
    requestKey,
    requestHash: sha256(JSON.stringify({ requestKey, ...input, password: undefined })),
    ...input,
  })
}

function dynamicRef(deviceId: string): string {
  return `dynamic:${deviceId}`
}

function resolverRequest(deviceId: string) {
  return {
    operationId: 'op_test',
    deviceId,
    kind: 'install' as const,
    requestKey: 'req',
    sshTargetRef: dynamicRef(deviceId),
  }
}

describe('SSH target slot uniqueness (B1)', () => {
  it('rejects a second registration for the same normalized slot', () => {
    const { service } = harness()
    const first = enrollPassword(service, 'enroll-a')
    expect(() => enrollPassword(service, 'enroll-b')).toThrow(DeviceError)
    try {
      enrollPassword(service, 'enroll-b')
    } catch (error) {
      expect((error as DeviceError).code).toBe('TARGET_ALREADY_REGISTERED')
      expect((error as DeviceError).details.deviceId).toBe(first.deviceId)
    }
  })

  it('treats same requestKey as an idempotent replay (same device/operation)', () => {
    const { service } = harness()
    const first = enrollPassword(service, 'enroll-a')
    const replay = enrollPassword(service, 'enroll-a', { password: 'different-password' })
    expect(replay).toEqual(first)
    expect(service.listV2(true)).toHaveLength(1)
  })

  it('rejects a replayed key with a different request hash', () => {
    const { service } = harness()
    enrollPassword(service, 'enroll-a')
    expect(() =>
      service.enrollPassword({
        ...BASE,
        requestKey: 'enroll-a',
        requestHash: sha256('different'),
      }),
    ).toThrow(/different request hash/)
  })

  it('allows the same host with a different port or username', () => {
    const { service } = harness()
    const first = enrollPassword(service, 'enroll-a')
    const port = enrollPassword(service, 'enroll-b', { port: 2222 })
    const user = enrollPassword(service, 'enroll-c', { username: 'other' })
    expect(new Set([first.deviceId, port.deviceId, user.deviceId]).size).toBe(3)
  })

  it('normalizes IPv6 case for the slot key', () => {
    const { service } = harness()
    enrollPassword(service, 'enroll-a', { host: '2001:DB8::1' })
    expect(() => enrollPassword(service, 'enroll-b', { host: '2001:db8::1' })).toThrow(
      /already registered/,
    )
  })

  it('serializes a racing second writer through the UNIQUE constraint', () => {
    const { service } = harness()
    const first = enrollPassword(service, 'enroll-a')
    // The store is single-writer; a second synchronous attempt is the same
    // atomic-slot path a concurrent caller would take.
    expect(() => enrollPassword(service, 'enroll-b')).toThrow(/already registered/)
    expect(service.getV2(first.deviceId)?.ssh?.host).toBe('192.0.2.10')
    expect(service.listV2(true)).toHaveLength(1)
  })

  it('persists authMode and never exposes the password in the DTO', () => {
    const { service } = harness()
    const enrolled = enrollPassword(service, 'enroll-a')
    const dto = service.getV2(enrolled.deviceId)
    expect(dto?.ssh).toMatchObject({
      host: '192.0.2.10',
      port: 22,
      username: 'deploy',
      authMode: 'password',
      hostKeyVerified: false,
      credentialRevision: 1,
    })
    expect(JSON.stringify(dto)).not.toContain(BASE.password)
  })
})

describe('credential lifecycle', () => {
  it('resolves the decrypted password for run and recover', () => {
    const { service } = harness()
    const enrolled = enrollPassword(service, 'enroll-a')
    const resolution = service.resolveSshDeploymentTarget(resolverRequest(enrolled.deviceId))
    expect('target' in resolution).toBe(true)
    if ('target' in resolution) {
      expect(resolution.target.authMode).toBe('password')
      expect(resolution.target.password).toBe(BASE.password)
      expect(resolution.target.host).toBe('192.0.2.10')
      expect(resolution.target.user).toBe('deploy')
      expect(resolution.target.knownHostsFile).toMatch(/device-hostkeys$/)
    }
  })

  it('rotates with a new requestKey and replays with the same one', () => {
    const { service } = harness()
    const enrolled = enrollPassword(service, 'enroll-a')
    const first = service.setCredential({
      requestKey: 'cred-1',
      requestHash: sha256('cred-1'),
      deviceId: enrolled.deviceId,
      password: 'rotated-secret',
    })
    expect(first.revision).toBe(2)
    const replay = service.setCredential({
      requestKey: 'cred-1',
      requestHash: sha256('cred-1'),
      deviceId: enrolled.deviceId,
      password: 'ignored-on-replay',
    })
    expect(replay.revision).toBe(2)
    const resolution = service.resolveSshDeploymentTarget(resolverRequest(enrolled.deviceId))
    expect('target' in resolution && resolution.target.password).toBe('rotated-secret')
  })

  it('clears and then refuses password operations instead of downgrading to key', async () => {
    const { service } = harness()
    const enrolled = enrollPassword(service, 'enroll-a')
    await service.deployments.execute(enrolled.operationId)
    expect(service.deployments.get(enrolled.operationId)?.state).toBe('succeeded')
    const cleared = service.clearCredential(enrolled.deviceId)
    expect(cleared.cleared).toBe(true)
    expect(service.clearCredential(enrolled.deviceId).cleared).toBe(false)
    const resolution = service.resolveSshDeploymentTarget(resolverRequest(enrolled.deviceId))
    expect('error' in resolution && resolution.error.code).toBe('CREDENTIAL_REQUIRED')
    // The target stays password-mode; a key target with the same host is not
    // silently substituted.
    expect(service.getV2(enrolled.deviceId)?.ssh?.authMode).toBe('password')
  })

  it('refuses to clear while a deployment is active', () => {
    const { service } = harness()
    const enrolled = enrollPassword(service, 'enroll-a')
    expect(() => service.clearCredential(enrolled.deviceId)).toThrow(/still running/)
    try {
      service.clearCredential(enrolled.deviceId)
    } catch (error) {
      expect((error as DeviceError).code).toBe('OPERATION_BUSY')
    }
  })

  it('rejects credentials on a key-mode (internal seam) device', () => {
    const { service } = harness()
    const enrolled = service.enroll({
      requestKey: 'key-enroll',
      requestHash: sha256('key-enroll'),
      sshTargetRef: 'key-target',
      name: 'key-device',
      toolchainManifestId: 'manifest-1',
    })
    expect(() =>
      service.setCredential({
        requestKey: 'cred',
        requestHash: sha256('cred'),
        deviceId: enrolled.deviceId,
        password: 'x',
      }),
    ).toThrow(/key authentication/)
    expect(service.getV2(enrolled.deviceId)?.ssh?.authMode).toBe('key')
  })
})

describe('password leakage (canary) across durable and error surfaces', () => {
  it('keeps the canary password out of DB/WAL, audit, DTO and error surfaces', async () => {
    const canary = 'CANARY-password-9f3a-唯一'
    const { service, home } = harness()
    const enrolled = enrollPassword(service, 'enroll-canary', { password: canary })
    service.setCredential({
      requestKey: 'cred-canary',
      requestHash: sha256('cred-canary'),
      deviceId: enrolled.deviceId,
      password: canary,
    })

    // The in-memory resolver legitimately holds the plaintext for the lifetime
    // of one SSH call; only durable/log/error surfaces are scanned here.
    const surfaces: string[] = []
    for (const file of ['starhive.db', 'starhive.db-wal']) {
      const path = join(home, file)
      if (existsSync(path)) surfaces.push(readFileSync(path).toString('latin1'))
    }
    const audit = service.store.listAudit({ limit: 200 })
    surfaces.push(JSON.stringify(audit))
    surfaces.push(JSON.stringify(service.getV2(enrolled.deviceId)))

    await service.deployments.execute(enrolled.operationId)
    service.clearCredential(enrolled.deviceId)
    surfaces.push(JSON.stringify(service.deployments.get(enrolled.operationId)))
    surfaces.push(
      JSON.stringify(service.resolveSshDeploymentTarget(resolverRequest(enrolled.deviceId))),
    )

    for (const surface of surfaces) {
      expect(surface).not.toContain(canary)
      expect(surface).not.toContain(Buffer.from(canary, 'utf8').toString('base64'))
      expect(surface).not.toContain(Buffer.from(canary, 'utf8').toString('hex'))
    }
  })
})
