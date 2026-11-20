import { Agent } from 'node:https'
import { execFileSync } from 'node:child_process'
import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  buildInstallScript,
  isSafeJoinToken,
  normalizePublicUrl,
} from './install-script.js'
import { createGateway } from './index.js'
import { makeArtifact, makeSigningKey, writeTrust, type SigningMaterial } from './release-test-utils.js'
import { ADMIN_TOKEN, TEST_HOSTNAME } from './test-utils.js'
import {
  caFingerprint,
  certDaysRemaining,
  initTls,
  issueServiceCert,
  parseSubjectAltNames,
  reissueServerCert,
  renewServerCert,
  rotateCa,
  serverPin,
  tlsInfo,
} from './tls.js'
import {
  freePort,
  httpsCall,
  loginHttps,
  onCleanup,
  runCleanup,
  startTlsGateway,
  tempDir,
  type TlsHarness,
} from './tls-test-utils.js'
import { silentLogger } from './types.js'

afterEach(async () => {
  await runCleanup()
})

describe('TLS material', () => {
  it('creates a private CA and server certificate idempotently with safe permissions', () => {
    const root = tempDir('starhive-tls-init-')
    const caDir = tempDir('starhive-tls-ca-')
    const first = initTls({ root, caDir, sans: ['10.156.217.13'] })

    expect(first.caPem).toContain('BEGIN CERTIFICATE')
    expect(first.certPem).toContain('BEGIN CERTIFICATE')
    expect(statSync(caDir).mode & 0o777).toBe(0o700)
    expect(statSync(join(caDir, 'ca.key')).mode & 0o777).toBe(0o600)
    expect(statSync(join(root, 'state', 'tls', 'server.key')).mode & 0o777).toBe(0o600)

    const sans = parseSubjectAltNames(first.certPem)
    expect(sans).toEqual(
      expect.arrayContaining(['127.0.0.1', 'localhost', '10.156.217.13']),
    )
    expect(caFingerprint(first.caPem)).toMatch(/^[0-9a-f]{64}$/)
    expect(serverPin(first.certPem)).toMatch(/^sha256\/\/[A-Za-z0-9+/=]+$/)
    expect(certDaysRemaining(first.certPem)).toBeGreaterThan(390)

    // 幂等：重复 init 不覆盖证书。
    const second = initTls({ root, caDir, sans: ['10.156.217.13'] })
    expect(second.certPem).toBe(first.certPem)
    expect(second.caPem).toBe(first.caPem)
    expect(tlsInfo(second)?.caFingerprint).toBe(caFingerprint(first.caPem))
  })

  it('renews the leaf certificate with the same key and rotates the CA', () => {
    const root = tempDir('starhive-tls-renew-')
    const caDir = tempDir('starhive-tls-ca-')
    const initial = initTls({ root, caDir, sans: ['10.156.217.13'] })

    const renewed = renewServerCert({ root, caDir })
    expect(renewed.keyPem).toBe(initial.keyPem)
    expect(renewed.certPem).not.toBe(initial.certPem)
    expect(serverPin(renewed.certPem)).toBe(serverPin(initial.certPem))
    expect(certDaysRemaining(renewed.certPem)).toBeGreaterThan(390)

    const rotated = rotateCa({ root, caDir })
    expect(caFingerprint(rotated.caPem)).not.toBe(caFingerprint(initial.caPem))
    expect(serverPin(rotated.certPem)).toBe(serverPin(initial.certPem))
  })

  it('issues a service leaf with exactly the requested SANs (no implicit loopback)', () => {
    const caDir = tempDir('starhive-tls-ca-')
    const outDir = tempDir('starhive-tls-leaf-')
    const issued = issueServiceCert({
      caDir,
      outDir,
      name: 'control',
      sans: ['control.hive.internal'],
    })

    const certPem = readFileSync(issued.certPath, 'utf8')
    expect(parseSubjectAltNames(certPem)).toEqual(['control.hive.internal'])
    expect(statSync(issued.keyPath).mode & 0o777).toBe(0o600)
    expect(statSync(issued.certPath).mode & 0o777).toBe(0o644)
    expect(serverPin(certPem)).toMatch(/^sha256\/\/[A-Za-z0-9+/=]+$/)

    // 只用 IP 也可以，且不追加 localhost。
    const ipOnly = issueServiceCert({ caDir, outDir, name: 'relay', sans: ['203.0.113.10'] })
    expect(parseSubjectAltNames(readFileSync(ipOnly.certPath, 'utf8'))).toEqual(['203.0.113.10'])

    expect(() => issueServiceCert({ caDir, outDir, sans: [] })).toThrow(/at least one/)
    expect(() =>
      issueServiceCert({ caDir, outDir, sans: ["x\n1.2.3.4"] }),
    ).toThrow(/invalid SAN/)
    expect(() => issueServiceCert({ caDir, outDir, sans: ['ok.example'], name: '../x' })).toThrow(
      /invalid certificate name/,
    )
  })

  it('reissue keeps the pinned public key while changing SANs', () => {
    const root = tempDir('starhive-tls-reissue-')
    const caDir = tempDir('starhive-tls-ca-')
    const initial = initTls({ root, caDir, sans: ['10.156.217.13'] })
    const before = serverPin(initial.certPem)

    const reissued = reissueServerCert({ root, caDir, sans: ['100.64.0.5', 'glu-server.hive.internal'] })
    expect(serverPin(reissued.certPem)).toBe(before)
    expect(reissued.keyPem).toBe(initial.keyPem)
    expect(parseSubjectAltNames(reissued.certPem)).toEqual(
      expect.arrayContaining(['127.0.0.1', 'localhost', '100.64.0.5', 'glu-server.hive.internal']),
    )

    const missingRoot = tempDir('starhive-tls-missing-')
    expect(() => reissueServerCert({ root: missingRoot, caDir, sans: ['x.example'] })).toThrow(
      /tls init/,
    )
  })
})

describe('gateway TLS listener', () => {
  it('refuses non-loopback plaintext listening', async () => {
    const root = tempDir('starhive-tls-noloop-')
    await expect(
      createGateway({ root, host: '10.156.217.13', port: 0, adminToken: ADMIN_TOKEN, logger: silentLogger }),
    ).rejects.toThrow(/without TLS/)
  })

  it('serves HTTPS, /ca.crt, tls info, and Secure cookies', async () => {
    const harness = await startTlsGateway({ publicUrl: true })
    expect(harness.gateway.url.startsWith('https://')).toBe(true)

    const publicCa = await httpsCall(`${harness.gateway.url}/ca.crt`, { ca: harness.ca })
    expect(publicCa.status).toBe(200)
    expect(publicCa.headers['content-type']).toContain('application/x-pem-file')
    expect(publicCa.body.toString('utf8')).toBe(harness.ca)

    const cookie = await loginHttps(harness)
    const info = await httpsCall(`${harness.gateway.url}/api/gateway`, {
      ca: harness.ca,
      headers: { cookie, origin: harness.gateway.url },
    })
    expect(info.status).toBe(200)
    const body = JSON.parse(info.body.toString('utf8')) as {
      tls: { caFingerprint: string; serverPin: string; caUrl: string }
    }
    const material = readFileSync(join(harness.root, 'state', 'tls', 'server.crt'), 'utf8')
    expect(body.tls.caFingerprint).toBe(caFingerprint(harness.ca))
    expect(body.tls.serverPin).toBe(serverPin(material))
    expect(body.tls.caUrl).toBe(`${harness.gateway.url}/ca.crt`)
  })

  it('renews within 30 days and hot-loads the new certificate without dropping old connections', async () => {
    const harness = await startTlsGateway()
    const agentOld = new Agent({ ca: harness.ca, keepAlive: true })
    onCleanup(() => agentOld.destroy())

    const first = await httpsCall(`${harness.gateway.url}/ca.crt`, { ca: harness.ca, agent: agentOld })
    expect(first.status).toBe(200)
    const serialBefore = first.serial

    const result = await harness.gateway.checkTlsRenewal(Date.now() + 400 * 86_400_000)
    expect(result).toBe('renewed')

    const agentNew = new Agent({ ca: harness.ca, keepAlive: true })
    onCleanup(() => agentNew.destroy())
    const afterRenew = await httpsCall(`${harness.gateway.url}/ca.crt`, {
      ca: harness.ca,
      agent: agentNew,
    })
    expect(afterRenew.status).toBe(200)
    expect(afterRenew.serial).not.toBe(serialBefore)

    // 旧连接（keep-alive agent）仍可用。
    const viaOld = await httpsCall(`${harness.gateway.url}/ca.crt`, {
      ca: harness.ca,
      agent: agentOld,
    })
    expect(viaOld.status).toBe(200)
  })

  it('keeps serving the existing certificate when the CA directory is inaccessible', async () => {
    const root = tempDir('starhive-tls-badca-')
    const blockedDir = tempDir('starhive-tls-blocked-')
    chmodSync(blockedDir, 0o500)
    onCleanup(() => chmodSync(blockedDir, 0o700))
    const caDir = join(blockedDir, 'ca')
    // 先正常生成证书，再把 manager 的 CA 目录指向不可创建的位置。
    initTls({ root, caDir: tempDir('starhive-tls-ca-'), sans: ['127.0.0.1'] })
    const port = await freePort()
    const gateway = await createGateway({
      root,
      host: '127.0.0.1',
      port,
      adminToken: ADMIN_TOKEN,
      logger: silentLogger,
      caDir,
      tlsCheckIntervalMs: 0,
    })
    onCleanup(() => {
      void gateway.close()
    })
    const ca = readFileSync(join(root, 'state', 'tls', 'ca.crt'), 'utf8')
    const before = await httpsCall(`${gateway.url}/ca.crt`, { ca })
    expect(before.status).toBe(200)

    const result = await gateway.checkTlsRenewal(Date.now() + 400 * 86_400_000)
    expect(result).toBe('failed')
    const after = await httpsCall(`${gateway.url}/ca.crt`, { ca })
    expect(after.status).toBe(200)
    expect(after.serial).toBe(before.serial)
  })
})

describe('install command and script endpoint', () => {
  it('returns a pinned install command and serves the script without consuming the token', async () => {
    const harness = await startTlsGateway({ publicUrl: true })
    const signing = await makeSigningKey(tempDir('starhive-tls-signing-'))
    writeTrust(harness.root, signing.publicKeyPem, signing.fingerprint)
    const cookie = await loginHttps(harness)

    const created = await httpsCall(`${harness.gateway.url}/api/join-tokens`, {
      method: 'POST',
      ca: harness.ca,
      headers: { 'content-type': 'application/json', cookie, origin: harness.gateway.url },
      body: JSON.stringify({}),
    })
    expect(created.status).toBe(200)
    const body = JSON.parse(created.body.toString('utf8')) as {
      token: string
      installCommand: string
    }
    expect(body.installCommand).toMatch(
      /^curl -fsSk --noproxy '\*' --pinnedpubkey 'sha256\/\/[A-Za-z0-9+/=]+' 'https:\/\/[^']+\/i\/[A-Za-z0-9_-]+' \| sh$/,
    )
    expect(body.installCommand).toContain(`/i/${body.token}'`)

    const script = await httpsCall(`${harness.gateway.url}/i/${body.token}`, { ca: harness.ca })
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toContain('text/x-shellscript')
    const rendered = script.body.toString('utf8')
    expect(rendered).toContain(`TOKEN='${body.token}'`)
    expect(rendered).toContain('BEGIN CERTIFICATE')
    expect(rendered).toContain('download_artifact runtime')
    expect(rendered).toContain('/api/install/$kind')
    expect(rendered).toContain('--noproxy \'*\'')
    expect(rendered).toContain('--token-stdin')
    expect(rendered).toContain('--tmux-managed')

    // 不消耗令牌：再次获取仍 200。
    const again = await httpsCall(`${harness.gateway.url}/i/${body.token}`, { ca: harness.ca })
    expect(again.status).toBe(200)

    // 非法令牌路径一律 404，且不泄露原因。
    const bad = await httpsCall(`${harness.gateway.url}/i/${encodeURIComponent("x';reboot")}`, {
      ca: harness.ca,
    })
    expect(bad.status).toBe(404)
    expect(bad.body.toString('utf8')).not.toContain('reboot')

    // enroll 后令牌作废，脚本端点 404。
    const enrolled = await httpsCall(`${harness.gateway.url}/api/enroll`, {
      method: 'POST',
      ca: harness.ca,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: body.token,
        hostname: TEST_HOSTNAME,
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocol: 1,
      }),
    })
    expect(enrolled.status).toBe(200)
    const consumed = await httpsCall(`${harness.gateway.url}/i/${body.token}`, { ca: harness.ca })
    expect(consumed.status).toBe(404)
  })

  it('omits installCommand for an unsafe publicUrl', async () => {
    const root = tempDir('starhive-tls-badurl-')
    const caDir = tempDir('starhive-tls-ca-')
    initTls({ root, caDir, sans: ['127.0.0.1'] })
    const port = await freePort()
    const gateway = await createGateway({
      root,
      host: '127.0.0.1',
      port,
      adminToken: ADMIN_TOKEN,
      logger: silentLogger,
      caDir,
      tlsCheckIntervalMs: 0,
      publicUrl: "https://good.example/';rm -rf /",
    })
    onCleanup(() => {
      void gateway.close()
    })
    const ca = readFileSync(join(root, 'state', 'tls', 'ca.crt'), 'utf8')
    const login = await httpsCall(`${gateway.url}/api/login`, {
      method: 'POST',
      ca,
      headers: { 'content-type': 'application/json', origin: gateway.url },
      body: JSON.stringify({ token: ADMIN_TOKEN }),
    })
    const session = (login.headers['set-cookie'] as string[])[0] as string
    const created = await httpsCall(`${gateway.url}/api/join-tokens`, {
      method: 'POST',
      ca,
      headers: {
        'content-type': 'application/json',
        cookie: session.split(';')[0] as string,
        origin: gateway.url,
      },
      body: JSON.stringify({}),
    })
    const body = JSON.parse(created.body.toString('utf8')) as Record<string, unknown>
    expect(body.installCommand).toBeUndefined()

    const info = await httpsCall(`${gateway.url}/api/gateway`, {
      ca,
      headers: { cookie: session.split(';')[0] as string, origin: gateway.url },
    })
    const infoBody = JSON.parse(info.body.toString('utf8')) as { tls: { caUrl: string } }
    expect(infoBody.tls.caUrl).toBe('/ca.crt')
  })
})

describe('install script generation', () => {
  const caPem = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n'
  const keyPem = '-----BEGIN PUBLIC KEY-----\nMIIB\n-----END PUBLIC KEY-----\n'

  it('validates tokens and public urls', () => {
    expect(isSafeJoinToken('a'.repeat(32))).toBe(true)
    expect(isSafeJoinToken("x';reboot")).toBe(false)
    expect(normalizePublicUrl('https://10.0.0.1:8443/')).toBe('https://10.0.0.1:8443')
    expect(normalizePublicUrl('http://10.0.0.1:8443')).toBeUndefined()
    expect(normalizePublicUrl("https://x/';rm -rf /")).toBeUndefined()
    expect(normalizePublicUrl('https://user:pass@x')).toBeUndefined()
    expect(normalizePublicUrl('https://x/?a=b')).toBeUndefined()
    expect(normalizePublicUrl('https://x/base')).toBeUndefined()
  })

  it('renders whitelisted constants and refuses unsafe interpolation', () => {
    const script = buildInstallScript({
      gatewayUrl: 'https://10.156.217.13:8443',
      token: 'A'.repeat(43),
      caPem,
      releasePublicKeys: [keyPem],
      tmuxSocket: 'starhive2',
    })
    expect(script.startsWith('#!/bin/sh')).toBe(true)
    expect(script).toContain(`GW='https://10.156.217.13:8443'`)
    expect(script).toContain(`TOKEN='${'A'.repeat(43)}'`)
    expect(script).toContain(caPem.trim())
    expect(script).toContain("STARHIVE_CA_PEM")
    expect(script).not.toContain("TOKEN=${")
    const scriptPath = join(tempDir('starhive-install-script-'), 'install.sh')
    writeFileSync(scriptPath, script)
    expect(() => execFileSync('sh', ['-n', scriptPath], { stdio: 'pipe' })).not.toThrow()

    expect(() =>
      buildInstallScript({
        gatewayUrl: 'https://10.156.217.13:8443',
        token: "A'; reboot #",
        caPem,
        releasePublicKeys: [keyPem],
        tmuxSocket: 'starhive',
      }),
    ).toThrow(/unsafe token/)
    expect(() =>
      buildInstallScript({
        gatewayUrl: 'https://10.156.217.13:8443',
        token: 'A'.repeat(43),
        caPem,
        releasePublicKeys: [],
        tmuxSocket: 'starhive',
      }),
    ).toThrow(/no trusted release keys/)
  })
})

describe('install artifact downloads', () => {
  let signing: SigningMaterial | undefined

  async function harnessWithArtifacts(): Promise<{
    harness: TlsHarness
    signing: SigningMaterial
    cookie: string
    artifacts: Awaited<ReturnType<typeof makeArtifact>>[]
  }> {
    signing ??= await makeSigningKey(tempDir('starhive-tls-signing-'))
    const harness = await startTlsGateway({ publicUrl: true })
    writeTrust(harness.root, signing.publicKeyPem, signing.fingerprint)
    const cookie = await loginHttps(harness)

    const make = (kind: 'broker' | 'runtime' | 'launcher', version: string, files: Record<string, string>) =>
      makeArtifact({
        kind: 'broker',
        version,
        files,
        signing: signing as SigningMaterial,
        manifest: { name: `@starhive/${kind}` },
      })
    const artifacts = [
      await make('runtime', 'node-test-linux-x64', { node: 'runtime-binary' }),
      await make('launcher', 'launcher-test', { 'launcher.mjs': 'launcher-bundle' }),
      await make('broker', 'broker-test', { 'main.mjs': 'broker-bundle' }),
    ]
    for (const artifact of artifacts) {
      const response = await httpsCall(`${harness.gateway.url}/api/artifacts`, {
        method: 'POST',
        ca: harness.ca,
        headers: {
          'content-type': 'application/json',
          cookie,
          origin: harness.gateway.url,
        },
        body: JSON.stringify({
          tgzBase64: Buffer.from(artifact.tgz).toString('base64'),
          manifestBase64: Buffer.from(artifact.manifestBytes).toString('base64'),
          signature: artifact.signature,
        }),
        timeoutMs: 20_000,
      })
      expect(response.status).toBe(200)
    }
    return { harness, signing, cookie, artifacts }
  }

  it('serves signed artifacts with a join token (no consumption) and a device Bearer', async () => {
    const { harness, artifacts } = await harnessWithArtifacts()
    const created = await httpsCall(`${harness.gateway.url}/api/join-tokens`, {
      method: 'POST',
      ca: harness.ca,
      headers: { 'content-type': 'application/json', cookie: await loginHttps(harness), origin: harness.gateway.url },
      body: JSON.stringify({}),
    })
    const { token } = JSON.parse(created.body.toString('utf8')) as { token: string }
    const auth = { authorization: `Join ${token}` }

    const broker = artifacts.find(artifact => artifact.name === '@starhive/broker') as (typeof artifacts)[number]
    const tgz = await httpsCall(`${harness.gateway.url}/api/install/broker`, {
      ca: harness.ca,
      headers: auth,
    })
    expect(tgz.status).toBe(200)
    expect(Buffer.compare(tgz.body, Buffer.from(broker.tgz))).toBe(0)
    const manifest = await httpsCall(`${harness.gateway.url}/api/install/broker/manifest`, {
      ca: harness.ca,
      headers: auth,
    })
    expect(manifest.body.toString('utf8')).toBe(broker.manifestBytes.toString('utf8'))
    const signature = await httpsCall(`${harness.gateway.url}/api/install/broker/signature`, {
      ca: harness.ca,
      headers: auth,
    })
    expect(signature.body.toString('utf8').trim()).toBe(broker.signature)

    // 令牌未被消耗。
    const enrolled = await httpsCall(`${harness.gateway.url}/api/enroll`, {
      method: 'POST',
      ca: harness.ca,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token,
        hostname: TEST_HOSTNAME,
        os: 'linux',
        arch: 'x64',
        version: '0.1.0',
        protocol: 1,
      }),
    })
    expect(enrolled.status).toBe(200)
    const credentials = JSON.parse(enrolled.body.toString('utf8')) as {
      deviceId: string
      deviceSecret: string
    }

    const bearer = await httpsCall(`${harness.gateway.url}/api/install/runtime`, {
      ca: harness.ca,
      headers: {
        authorization: `Bearer ${credentials.deviceId}.${credentials.deviceSecret}`,
      },
    })
    expect(bearer.status).toBe(200)

    const rejected = await httpsCall(`${harness.gateway.url}/api/install/launcher`, {
      ca: harness.ca,
      headers: { authorization: 'Join not-a-real-token-aaaaaaaa' },
    })
    expect(rejected.status).toBe(401)
  })

  it('embeds hub-verified pins in the install script and re-verifies the original manifest', async () => {
    const { harness, cookie } = await harnessWithArtifacts()
    const created = await httpsCall(`${harness.gateway.url}/api/join-tokens`, {
      method: 'POST',
      ca: harness.ca,
      headers: {
        'content-type': 'application/json',
        cookie,
        origin: harness.gateway.url,
      },
      body: JSON.stringify({}),
    })
    const { token } = JSON.parse(created.body.toString('utf8')) as { token: string }

    const script = await httpsCall(`${harness.gateway.url}/i/${token}`, { ca: harness.ca })
    expect(script.status).toBe(200)
    const body = script.body.toString('utf8')
    expect(body).toContain("'linux-x64|runtime') printf '%s' 'node-test-linux-x64'")
    expect(body).toContain("'linux-x64|launcher') printf '%s' 'launcher-test'")
    expect(body).toContain("'linux-x64|broker') printf '%s' 'broker-test'")

    // 直接改可变的 meta 之外，改原始 manifest.json：签名不再匹配，hub 不能再为该
    // 平台写钉扎值（生成脚本时现场验签，而不是只信 meta.json）。
    const artifactsDir = join(harness.root, 'state', 'artifacts')
    const runtimeDir = readdirSync(artifactsDir)
      .map(name => join(artifactsDir, name))
      .find(dir => {
        try {
          const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')) as {
            manifest?: { name?: string }
          }
          return meta.manifest?.name === '@starhive/runtime'
        } catch {
          return false
        }
      })
    expect(runtimeDir).toBeDefined()
    writeFileSync(join(runtimeDir as string, 'manifest.json'), '{"tampered":true}\n')

    const again = await httpsCall(`${harness.gateway.url}/i/${token}`, { ca: harness.ca })
    expect(again.status).toBe(200)
    const tamperedBody = again.body.toString('utf8')
    expect(tamperedBody).not.toContain("'linux-x64|runtime')")
    expect(tamperedBody).toContain("'linux-x64|broker') printf '%s' 'broker-test'")
  })


})
