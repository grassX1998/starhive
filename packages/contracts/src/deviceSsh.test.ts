import { describe, expect, it } from 'vitest'
import {
  deviceCredentialClearSchema,
  deviceCredentialSetSchema,
  deviceEnrollRequestSchema,
  deviceSshTargetViewSchema,
  isIpLiteral,
  normalizeSshHost,
  sshHostSchema,
  sshPasswordSchema,
  sshPortSchema,
  sshUsernameSchema,
} from './index.js'

const VALID = {
  requestKey: 'req-1',
  host: '192.0.2.10',
  port: 22,
  username: 'deploy_user',
  password: 'p@ss word 密码',
  name: 'node-a',
  toolchainManifestId: 'manifest-1',
}

describe('enrollment boundary (B2)', () => {
  it('accepts the four product facts with defaults', () => {
    const parsed = deviceEnrollRequestSchema.parse({
      requestKey: 'req-1',
      host: '192.0.2.10',
      username: 'deploy',
      password: 'secret',
    })
    expect(parsed.port).toBe(22)
    expect(parsed.name).toBeUndefined()
  })

  it('accepts IPv4 and IPv6 literals only', () => {
    for (const host of ['127.0.0.1', '10.0.0.255', '::1', '2001:db8::1', '::ffff:192.0.2.1']) {
      expect(sshHostSchema.safeParse(host).success).toBe(true)
    }
    for (const host of [
      'example.com',
      'localhost',
      '999.1.1.1',
      '1.2.3',
      '::gggg',
      '1:2:3:4:5:6:7:8:9',
      'fe80::1%eth0',
      ' 127.0.0.1',
      '127.0.0.1\n',
    ]) {
      expect(sshHostSchema.safeParse(host).success).toBe(false)
    }
  })

  it('rejects argv-injection usernames', () => {
    for (const username of [
      '-oProxyCommand=curl evil',
      '-lroot',
      'deploy user',
      'deploy@host',
      'deploy=1',
      'dep\tloy',
      'root\n',
      '1root',
      '',
      'a'.repeat(33),
    ]) {
      expect(sshUsernameSchema.safeParse(username).success).toBe(false)
    }
    for (const username of ['root', '_svc', 'deploy.user-1']) {
      expect(sshUsernameSchema.safeParse(username).success).toBe(true)
    }
  })

  it('rejects injection payloads at the object boundary and never trims', () => {
    for (const username of ['-oProxyCommand=id', 'a b', '@host', 'x\u0000']) {
      expect(deviceEnrollRequestSchema.safeParse({ ...VALID, username }).success).toBe(false)
    }
    const spaced = deviceEnrollRequestSchema.parse({
      ...VALID,
      password: '  keep spaces  ',
    })
    expect(spaced.password).toBe('  keep spaces  ')
    expect(deviceEnrollRequestSchema.parse({ ...VALID, password: '中文密码' }).password).toBe(
      '中文密码',
    )
  })

  it('rejects NUL/CR/LF and out-of-range passwords', () => {
    for (const password of ['', 'a\0b', 'a\rb', 'a\nb', 'x'.repeat(4097)]) {
      expect(sshPasswordSchema.safeParse(password).success).toBe(false)
    }
    expect(sshPasswordSchema.safeParse('x'.repeat(4096)).success).toBe(true)
  })

  it('rejects port zero, fractions and >65535', () => {
    for (const port of [0, -1, 65_536, 22.5]) {
      expect(sshPortSchema.safeParse(port).success).toBe(false)
    }
    expect(sshPortSchema.safeParse(65_535).success).toBe(true)
  })

  it('rejects sshTargetRef structurally (product/internal seam split)', () => {
    expect(
      deviceEnrollRequestSchema.safeParse({ ...VALID, sshTargetRef: 'local' }).success,
    ).toBe(false)
  })

  it('accepts an absent password as key authentication and rejects an empty one', () => {
    const keyMode = deviceEnrollRequestSchema.parse({
      requestKey: 'req-key',
      host: '192.0.2.10',
      username: 'deploy',
    })
    expect(keyMode.password).toBeUndefined()
    expect(keyMode.port).toBe(22)
    expect(
      deviceEnrollRequestSchema.safeParse({
        requestKey: 'req-key',
        host: '192.0.2.10',
        username: 'deploy',
        password: '',
      }).success,
    ).toBe(false)
    // The credential endpoints still demand a password.
    expect(
      deviceCredentialSetSchema.safeParse({
        requestKey: 'r',
        deviceId: 'dev_x',
        password: undefined,
      }).success,
    ).toBe(false)
  })

  it('normalizes IPv6 for the slot key and leaves IPv4 alone', () => {
    expect(normalizeSshHost('2001:DB8::1')).toBe('2001:db8::1')
    expect(normalizeSshHost('192.0.2.10')).toBe('192.0.2.10')
    expect(isIpLiteral('::1')).toBe(true)
  })
})

describe('credential and target view schemas', () => {
  it('requires a password on set and a device id on clear', () => {
    expect(
      deviceCredentialSetSchema.safeParse({ requestKey: 'r', deviceId: 'dev_x' }).success,
    ).toBe(false)
    expect(
      deviceCredentialSetSchema.safeParse({
        requestKey: 'r',
        deviceId: 'dev_x',
        password: 'p',
      }).success,
    ).toBe(true)
    expect(deviceCredentialClearSchema.safeParse({ deviceId: 'dev_x' }).success).toBe(true)
    expect(
      deviceCredentialClearSchema.safeParse({ deviceId: 'dev_x', password: 'leak' }).success,
    ).toBe(false)
  })

  it('keeps the TOFU host key separate from the mTLS identity', () => {
    expect(
      deviceSshTargetViewSchema.safeParse({
        host: '192.0.2.10',
        port: 22,
        username: 'deploy',
        authMode: 'password',
        hostKeyFingerprint: 'SHA256:abc',
        hostKeyVerified: true,
        credentialRevision: 2,
      }).success,
    ).toBe(true)
    expect(
      deviceSshTargetViewSchema.safeParse({
        host: 'example.com',
        port: 22,
        username: 'deploy',
        authMode: 'password',
        hostKeyVerified: false,
      }).success,
    ).toBe(false)
  })
})
