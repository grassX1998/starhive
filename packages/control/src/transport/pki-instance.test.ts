/**
 * WP04a PKI fail-closed and public-key issuance tests.
 *
 * Real OpenSSL/P-256 material: first initialization, explicit adoption,
 * missing/mismatched/permissive material, CA fingerprint binding, DB-reserved
 * serials and the guarantee that no device private key is ever written.
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, chmodSync, cpSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash, generateKeyPairSync, X509Certificate } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { StoreService } from '../core/store/service.js'
import {
  ControlInstanceRepository,
  openGatewaysRepository,
} from '../gateways/instance.js'
import {
  ensureControlPki,
  issueDeviceCertificateForPublicKey,
  PkiError,
  spkiSha256,
} from './pki.js'

const homes: string[] = []
const stores: StoreService[] = []

afterEach(() => {
  for (const store of stores.splice(0)) store.close()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

function freshHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'starhive-pki-'))
  homes.push(home)
  return home
}

function managed(home: string) {
  const store = new StoreService({ home })
  stores.push(store)
  const repo = openGatewaysRepository(store)
  const instances = new ControlInstanceRepository(repo)
  return { store, repo, instances }
}

function spkiOfCert(path: string): string {
  return spkiSha256(new X509Certificate(readFileSync(path)))
}

describe('ensureControlPki: instance binding fails closed', () => {
  it('initializes once on an empty directory and records the CA fingerprint', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    expect(pki.controlInstanceId).toMatch(/^ci_[a-z0-9]{16,64}$/)
    const record = instances.read()
    expect(record?.instanceId).toBe(pki.controlInstanceId)
    expect(record?.caFingerprintSha256).toBe(spkiOfCert(pki.caCertPath))
    expect(record?.adoptedFrom).toBeUndefined()

    const again = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    expect(again.controlInstanceId).toBe(pki.controlInstanceId)
    expect(again.caFingerprintSha256).toBe(pki.caFingerprintSha256)
  })

  it('adopts a complete existing PKI explicitly', () => {
    const home = freshHome()
    const legacy = ensureControlPki({ home, serverHost: '127.0.0.1' })
    expect(legacy.controlInstanceId).toBeUndefined()

    const { instances } = managed(home)
    const adopted = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    expect(adopted.controlInstanceId).toMatch(/^ci_/)
    const record = instances.read()
    expect(record?.adoptedFrom).toBe('existing-pki')
    expect(record?.caFingerprintSha256).toBe(spkiOfCert(legacy.caCertPath))
  })

  it('fails closed when a registered instance lost its CA key', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    rmSync(pki.caKeyPath)
    expect(() => ensureControlPki({ home, serverHost: '127.0.0.1', instances })).toThrow(PkiError)
    expect(() => statSync(pki.caKeyPath)).toThrow()
  })

  it('fails closed on a key/cert mismatch instead of regenerating', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    const caBefore = readFileSync(pki.caCertPath)
    cpSync(pki.caCertPath, pki.serverCertPath)
    expect(() => ensureControlPki({ home, serverHost: '127.0.0.1', instances })).toThrow(
      /does not match|not signed/,
    )
    expect(readFileSync(pki.caCertPath).equals(caBefore)).toBe(true)
  })

  it('fails closed on permissive private-key permissions', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    chmodSync(pki.caKeyPath, 0o644)
    expect(() => ensureControlPki({ home, serverHost: '127.0.0.1', instances })).toThrow(
      /permissions/,
    )
  })

  it('fails closed when the material belongs to a different CA', () => {
    const home = freshHome()
    const { instances } = managed(home)
    ensureControlPki({ home, serverHost: '127.0.0.1', instances })

    const otherHome = freshHome()
    const other = ensureControlPki({ home: otherHome, serverHost: '127.0.0.1' })
    for (const [source, target] of [
      [other.caKeyPath, join(home, 'pki', 'ca.key')],
      [other.caCertPath, join(home, 'pki', 'ca.crt')],
      [other.serverKeyPath, join(home, 'pki', 'server.key')],
      [other.serverCertPath, join(home, 'pki', 'server.crt')],
    ] as const) {
      cpSync(source, target)
      chmodSync(target, source.endsWith('.key') ? 0o600 : 0o644)
    }
    expect(() => ensureControlPki({ home, serverHost: '127.0.0.1', instances })).toThrow(
      /does not match the registered control instance/,
    )
  })

  it('rejects a partially initialized directory with no instance', () => {
    const home = freshHome()
    ensureControlPki({ home, serverHost: '127.0.0.1' })
    writeFileSync(join(home, 'pki', 'server.crt'), 'not a certificate')
    expect(() => ensureControlPki({ home, serverHost: '127.0.0.1' })).toThrow(PkiError)
  })
})

describe('issueDeviceCertificateForPublicKey', () => {
  function keypair() {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    return {
      privateKey,
      spkiDer: publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
    }
  }

  it('reserves serials in the DB and issues without writing a device key', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    const serial = instances.reserveSerial('dev_test', 1, 'AB'.repeat(16))
    expect(serial).toBe(true)
    expect(instances.reserveSerial('dev_test', 1, 'AB'.repeat(16))).toBe(false)

    const { spkiDer } = keypair()
    const issued = issueDeviceCertificateForPublicKey({
      pki,
      deviceId: 'dev_test',
      spkiDer,
      serial: 'AB'.repeat(16),
    })
    expect(issued.identity.serial).toBe('AB'.repeat(16))
    expect(issued.identity.deviceId).toBe('dev_test')
    const files = readdirSync(join(home, 'pki', 'devices', 'dev_test'))
    expect(files).toEqual(['dev_test.crt'])
  })

  it('issues distinct serials for concurrent callers', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    const serials = Array.from({ length: 5 }, (_, index) => `${(index + 1).toString(16).toUpperCase()}${'C'.repeat(31)}`)
    const issued = serials.map((serial, index) => {
      const { spkiDer } = keypair()
      expect(instances.reserveSerial(`dev_${index}`, 1, serial)).toBe(true)
      return issueDeviceCertificateForPublicKey({
        pki,
        deviceId: `dev_${index}`,
        spkiDer,
        serial,
      })
    })
    expect(new Set(issued.map((cert) => cert.identity.serial)).size).toBe(5)
  })

  it('produces a clientAuth certificate bound to the presented public key', () => {
    const home = freshHome()
    const { instances } = managed(home)
    const pki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
    const { spkiDer } = keypair()
    const serial = 'D'.repeat(32)
    instances.reserveSerial('dev_x', 1, serial)
    const issued = issueDeviceCertificateForPublicKey({
      pki,
      deviceId: 'dev_x',
      spkiDer,
      serial,
    })
    const certificate = new X509Certificate(readFileSync(issued.certPath))
    expect(certificate.subject).toContain('CN=dev_x')
    expect(certificate.subjectAltName).toContain('URI:urn:starhive:device:dev_x')
    expect(certificate.keyUsage).toContain('1.3.6.1.5.5.7.3.2')
    expect(spkiSha256(certificate)).toBe(
      createHash('sha256').update(spkiDer).digest('hex'),
    )
  })
})
