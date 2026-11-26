import { execFileSync } from 'node:child_process'
import { X509Certificate, scryptSync } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { createCertProofHeader, verifySignedDirectory } from './authority.js'
import { createGateway, type GatewayInstance } from './index.js'
import { deviceSpiffeUri, extractDeviceIdFromCert, signDeviceCsr } from './tls.js'

function generateEcCsr(dir: string, subject = '/CN=untrusted-client'): { keyPem: string; csrPem: string } {
  const keyPath = join(dir, 'client.key')
  const csrPath = join(dir, 'client.csr')
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath])
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', subject, '-out', csrPath])
  return {
    keyPem: readFileSync(keyPath, 'utf8'),
    csrPem: readFileSync(csrPath, 'utf8'),
  }
}

function generateWeakRsaCsr(dir: string): string {
  const keyPath = join(dir, 'weak.key')
  const csrPath = join(dir, 'weak.csr')
  execFileSync('openssl', ['genrsa', '-out', keyPath, '1024'], { stdio: 'ignore' })
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-subj', '/CN=weak', '-out', csrPath])
  return readFileSync(csrPath, 'utf8')
}

function generateEvilExtCsr(dir: string): string {
  const keyPath = join(dir, 'evil.key')
  const csrPath = join(dir, 'evil.csr')
  const cnfPath = join(dir, 'evil.cnf')
  execFileSync('openssl', ['ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', keyPath])
  writeFileSync(
    cnfPath,
    [
      '[req]',
      'prompt = no',
      'distinguished_name = dn',
      'req_extensions = v3_evil',
      '[dn]',
      'CN = forged-admin',
      '[v3_evil]',
      'basicConstraints = critical,CA:TRUE',
      'subjectAltName = URI:spiffe://starhive/device/forged-id,IP:100.64.0.99',
      '',
    ].join('\n'),
  )
  execFileSync('openssl', ['req', '-new', '-key', keyPath, '-config', cnfPath, '-out', csrPath])
  return readFileSync(csrPath, 'utf8')
}

describe('Phase 0: device CSR signing and Authority directory/cert API', () => {
  const tempDirs: string[] = []
  const gateways: GatewayInstance[] = []

  afterEach(async () => {
    for (const gw of gateways.splice(0)) await gw.close()
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  function makeTmpDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-mesh-p0-'))
    tempDirs.push(dir)
    return dir
  }

  it('signs a device CSR with Authority-controlled SPIFFE SAN + serverAuth/clientAuth and strips forged CSR extensions', () => {
    const dir = makeTmpDir()
    const caDir = join(dir, 'ca')
    const evilCsr = generateEvilExtCsr(dir)

    const signed = signDeviceCsr({
      deviceId: 'dev-real-1',
      csrPem: evilCsr,
      caDir,
      tailnetIp: '100.64.0.5',
      tailnetName: 'ivo-wsl',
    })

    const cert = new X509Certificate(signed.certPem)
    const ca = new X509Certificate(signed.caPem)
    expect(cert.verify(ca.publicKey)).toBe(true)
    expect(cert.ca).toBe(false)
    expect(cert.subject).toContain('CN=dev-real-1')
    expect(extractDeviceIdFromCert(cert)).toBe('dev-real-1')
    expect(cert.subjectAltName).toContain(`URI:${deviceSpiffeUri('dev-real-1')}`)
    expect(cert.subjectAltName).toContain('IP Address:100.64.0.5')
    expect(cert.subjectAltName).toContain('IP Address:127.0.0.1')
    expect(cert.subjectAltName).toContain('DNS:ivo-wsl.hive.internal')
    expect(cert.subjectAltName).not.toContain('forged-id')
    expect(cert.subjectAltName).not.toContain('100.64.0.99')
    // EKU includes both serverAuth (1.3.6.1.5.5.7.3.1) and clientAuth (1.3.6.1.5.5.7.3.2)
    expect(cert.keyUsage).toContain('1.3.6.1.5.5.7.3.1')
    expect(cert.keyUsage).toContain('1.3.6.1.5.5.7.3.2')
  })

  it('rejects weak RSA (<2048) and malformed CSRs', () => {
    const dir = makeTmpDir()
    const caDir = join(dir, 'ca')
    const weakCsr = generateWeakRsaCsr(dir)
    expect(() => signDeviceCsr({ deviceId: 'dev-weak', csrPem: weakCsr, caDir })).toThrow(/2048/)
    expect(() => signDeviceCsr({ deviceId: 'dev-bad', csrPem: 'not-a-csr', caDir })).toThrow(/invalid CSR/)
  })

  it('supports legacy enroll -> bootstrap cert -> cert-proof renew -> signed directory -> revocation', async () => {
    const root = makeTmpDir()
    const csrDir = makeTmpDir()
    const adminToken = 'test-admin-secret-token-0123456789'
    const gw = await createGateway({
      root,
      port: 0,
      adminToken,
      logger: { info() {}, warn() {}, error() {} },
    })
    gateways.push(gw)

    const origin = new URL(gw.url).origin

    // 1. Admin login + create join token
    const loginRes = await fetch(`${gw.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ token: adminToken }),
    })
    expect(loginRes.status).toBe(200)
    const cookie = loginRes.headers.get('set-cookie')?.split(';')[0] ?? ''

    const tokenRes = await fetch(`${gw.url}/api/join-tokens`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie, origin },
      body: JSON.stringify({}),
    })
    expect(tokenRes.status).toBe(200)
    const { token: joinToken } = (await tokenRes.json()) as { token: string }

    // 2. Legacy enroll (no CSR) stays 100% compatible
    const enrollRes = await fetch(`${gw.url}/api/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: joinToken,
        hostname: 'ivo-wsl',
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocol: 2,
      }),
    })
    expect(enrollRes.status).toBe(200)
    const enrolled = (await enrollRes.json()) as { deviceId: string; deviceSecret: string }
    expect(enrolled.deviceId).toBeTruthy()

    // 3. Existing device bootstraps its first mTLS cert using existing Bearer credentials
    const firstPair = generateEcCsr(csrDir)
    const bootRes = await fetch(`${gw.url}/api/certs/bootstrap`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${enrolled.deviceId}.${enrolled.deviceSecret}`,
      },
      body: JSON.stringify({
        csrPem: firstPair.csrPem,
        tailnetIp: '100.64.0.5',
        tailnetName: 'ivo-wsl',
        peerPort: 8445,
        webEnabled: true,
        webBind: 'loopback',
        webPort: 8443,
      }),
    })
    expect(bootRes.status).toBe(200)
    const boot = (await bootRes.json()) as {
      deviceId: string
      certPem: string
      caPem: string
      serial: string
      expiresAt: string
      authorityPublicKeyPem: string
      directory: { payload: string; signature: string }
    }
    expect(boot.deviceId).toBe(enrolled.deviceId)
    expect(extractDeviceIdFromCert(boot.certPem)).toBe(enrolled.deviceId)

    // Verify signed directory + scrypt admin verifier
    const doc1 = verifySignedDirectory(boot.directory, boot.authorityPublicKeyPem)
    expect(doc1).toBeDefined()
    expect(doc1?.devices).toHaveLength(1)
    expect(doc1?.devices[0]).toMatchObject({
      deviceId: enrolled.deviceId,
      tailnetIp: '100.64.0.5',
      peerPort: 8445,
      webEnabled: true,
      webBind: 'loopback',
      webPort: 8443,
    })
    const expectedHash = scryptSync(
      adminToken,
      Buffer.from(doc1!.adminAuth.salt, 'base64url'),
      32,
      { N: 16384, r: 8, p: 1 },
    ).toString('base64url')
    expect(doc1!.adminAuth.hash).toBe(expectedHash)

    // 4. Directory GET with StarhiveCert proof + sinceEpoch 304 support
    const certAuthDir = createCertProofHeader({
      certPem: boot.certPem,
      keyPem: firstPair.keyPem,
      method: 'GET',
      pathname: '/api/directory',
    })
    const dir304 = await fetch(`${gw.url}/api/directory?sinceEpoch=${doc1!.epoch}`, {
      headers: { authorization: certAuthDir },
    })
    expect(dir304.status).toBe(304)

    // 5. Cert renewal using StarhiveCert proof (no deviceSecret needed!)
    const secondDir = makeTmpDir()
    const secondPair = generateEcCsr(secondDir)
    const certAuthRenew = createCertProofHeader({
      certPem: boot.certPem,
      keyPem: firstPair.keyPem,
      method: 'POST',
      pathname: '/api/certs/renew',
    })
    const renewRes = await fetch(`${gw.url}/api/certs/renew`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: certAuthRenew,
      },
      body: JSON.stringify({ csrPem: secondPair.csrPem }),
    })
    expect(renewRes.status).toBe(200)
    const renewed = (await renewRes.json()) as typeof boot
    expect(renewed.serial).not.toBe(boot.serial)
    const doc2 = verifySignedDirectory(renewed.directory, boot.authorityPublicKeyPem)
    expect(doc2!.epoch).toBeGreaterThan(doc1!.epoch)

    // 6. Revoke device via DELETE /api/devices/:id -> directory records revocation & rejects further cert proofs
    const delRes = await fetch(`${gw.url}/api/devices/${enrolled.deviceId}`, {
      method: 'DELETE',
      headers: { cookie, origin },
    })
    expect(delRes.status).toBe(200)

    // Revoked device's StarhiveCert proof is immediately rejected
    const certAuthAfterRevoke = createCertProofHeader({
      certPem: renewed.certPem,
      keyPem: secondPair.keyPem,
      method: 'GET',
      pathname: '/api/directory',
    })
    const rejectedDir = await fetch(`${gw.url}/api/directory`, {
      headers: { authorization: certAuthAfterRevoke },
    })
    expect(rejectedDir.status).toBe(401)

    // Admin fetches updated directory and sees device in revoked list
    const adminDirRes = await fetch(`${gw.url}/api/directory`, {
      headers: { cookie },
    })
    expect(adminDirRes.status).toBe(200)
    const adminDir = verifySignedDirectory(
      (await adminDirRes.json()) as { payload: string; signature: string },
      boot.authorityPublicKeyPem,
    )
    expect(adminDir?.devices).toHaveLength(0)
    expect(adminDir?.revoked.map(r => r.deviceId)).toContain(enrolled.deviceId)
  })
})
