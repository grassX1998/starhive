import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  fingerprintPublicKey,
  generateSigningKey,
  packTarGz,
  sha256Hex,
  signManifest,
  verifyArtifact,
  verifyManifest,
} from './index.js'

const temps: string[] = []

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'starhive-release-sign-'))
  temps.push(dir)
  return dir
}

afterEach(async () => {
  await Promise.all(temps.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function newKey(name: string): Promise<{
  keyPath: string
  privatePem: string
  publicPem: string
  fingerprint: string
}> {
  const root = await tempDir()
  const keyPath = join(root, name, 'release-signing.key')
  const info = await generateSigningKey(keyPath)
  return {
    keyPath,
    privatePem: await readFile(keyPath, 'utf8'),
    publicPem: info.publicKeyPem,
    fingerprint: info.fingerprint,
  }
}

function manifestFor(sha256: string): Record<string, unknown> {
  return {
    name: '@starhive/broker',
    version: '0.2.0-def67890',
    protocol: { min: 1, max: 1 },
    sha256,
    node: '>=22.22.0',
    platform: 'linux-x64',
  }
}

describe('generateSigningKey', () => {
  it('生成 0600/0700 的 ed25519 私钥，公钥与 16 位指纹稳定', async () => {
    const root = await tempDir()
    const keyPath = join(root, 'keys', 'release-signing.key')
    const info = await generateSigningKey(keyPath)

    expect(info.created).toBe(true)
    expect(info.keyPath).toBe(keyPath)
    expect(info.publicKeyPem).toContain('-----BEGIN PUBLIC KEY-----')
    expect(info.fingerprint).toMatch(/^[0-9a-f]{16}$/)
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600)
    expect((await stat(join(root, 'keys'))).mode & 0o777).toBe(0o700)
    expect(fingerprintPublicKey(info.publicKeyPem)).toBe(info.fingerprint)

    const pem = await readFile(keyPath, 'utf8')
    expect(pem).toContain('-----BEGIN PRIVATE KEY-----')
  })

  it('已存在时不覆盖，返回同一公钥与指纹', async () => {
    const root = await tempDir()
    const keyPath = join(root, 'keys', 'release-signing.key')
    const first = await generateSigningKey(keyPath)
    const before = await readFile(keyPath, 'utf8')

    const second = await generateSigningKey(keyPath)
    expect(second.created).toBe(false)
    expect(await readFile(keyPath, 'utf8')).toBe(before)
    expect(second.publicKeyPem).toBe(first.publicKeyPem)
    expect(second.fingerprint).toBe(first.fingerprint)
  })

  it('已有文件不是合法私钥时报 BAD_KEY', async () => {
    const root = await tempDir()
    const keyPath = join(root, 'release-signing.key')
    await writeFile(keyPath, 'not a pem')

    await expect(generateSigningKey(keyPath)).rejects.toMatchObject({ code: 'BAD_KEY' })
  })
})

describe('signManifest / verifyManifest', () => {
  it('正确签名验签通过并返回 manifest 与 signer 指纹', async () => {
    const key = await newKey('k1')
    const bytes = Buffer.from(JSON.stringify(manifestFor('a'.repeat(64))))
    const signature = signManifest(bytes, key.privatePem)

    const result = verifyManifest(bytes, signature, [key.publicPem])
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.manifest).toEqual(manifestFor('a'.repeat(64)))
    expect(result.signer.fingerprint).toBe(key.fingerprint)
    expect(result.signer.publicKeyPem).toBe(key.publicPem)
  })

  it('换 key、篡改 manifest 字节、坏签名都报 BAD_SIGNATURE', async () => {
    const key1 = await newKey('k1')
    const key2 = await newKey('k2')
    const bytes = Buffer.from(JSON.stringify(manifestFor('b'.repeat(64))))
    const signature = signManifest(bytes, key1.privatePem)

    expect(verifyManifest(bytes, signature, [key2.publicPem])).toMatchObject({
      ok: false,
      error: { code: 'BAD_SIGNATURE' },
    })

    const signature2 = signManifest(bytes, key2.privatePem)
    expect(verifyManifest(bytes, signature2, [key1.publicPem])).toMatchObject({
      ok: false,
      error: { code: 'BAD_SIGNATURE' },
    })

    const tampered = Buffer.from(bytes)
    tampered[tampered.length - 3] = 0x21
    expect(verifyManifest(tampered, signature, [key1.publicPem])).toMatchObject({
      ok: false,
      error: { code: 'BAD_SIGNATURE' },
    })

    for (const bad of ['', 'not-base64!', 'AAAA', Buffer.alloc(10).toString('base64')]) {
      expect(verifyManifest(bytes, bad, [key1.publicPem])).toMatchObject({
        ok: false,
        error: { code: 'BAD_SIGNATURE' },
      })
    }

    expect(verifyManifest(bytes, signature, [])).toMatchObject({
      ok: false,
      error: { code: 'BAD_SIGNATURE' },
    })
  })

  it('受信公钥不可用时报 BAD_KEY', async () => {
    const key = await newKey('k1')
    const bytes = Buffer.from(JSON.stringify(manifestFor('c'.repeat(64))))
    const signature = signManifest(bytes, key.privatePem)

    expect(verifyManifest(bytes, signature, ['-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----\n'])).toMatchObject({
      ok: false,
      error: { code: 'BAD_KEY' },
    })
  })

  it('签名正确但结构不合规时报 BAD_MANIFEST', async () => {
    const key = await newKey('k1')

    const invalidSchema = Buffer.from(JSON.stringify({ name: 'only-name' }))
    expect(
      verifyManifest(invalidSchema, signManifest(invalidSchema, key.privatePem), [key.publicPem]),
    ).toMatchObject({ ok: false, error: { code: 'BAD_MANIFEST' } })

    const invalidJson = Buffer.from('{not json')
    expect(
      verifyManifest(invalidJson, signManifest(invalidJson, key.privatePem), [key.publicPem]),
    ).toMatchObject({ ok: false, error: { code: 'BAD_MANIFEST' } })
  })
})

describe('verifyArtifact', () => {
  async function fixture(): Promise<{
    key: { privatePem: string; publicPem: string; fingerprint: string }
    tgzPath: string
    tgz: Buffer
  }> {
    const root = await tempDir()
    const srcDir = join(root, 'src')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'main.mjs'), 'export const version = "0.2.0"\n')
    const tgz = await packTarGz({ srcDir })
    const tgzPath = join(root, 'artifact.tgz')
    await writeFile(tgzPath, tgz)
    return {
      key: await newKey('k1'),
      tgzPath,
      tgz,
    }
  }

  it('验签通过且 sha256 一致时返回 manifest', async () => {
    const { key, tgzPath, tgz } = await fixture()
    const bytes = Buffer.from(JSON.stringify(manifestFor(sha256Hex(tgz))))
    const signature = signManifest(bytes, key.privatePem)

    const result = await verifyArtifact({
      tgzPath,
      manifestBytes: bytes,
      sig: signature,
      trustedKeys: [key.publicPem],
    })
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.manifest.sha256).toBe(sha256Hex(tgz))
    expect(result.signer.fingerprint).toBe(key.fingerprint)
  })

  it('签名有效但 sha256 不符时报 DIGEST_MISMATCH', async () => {
    const { key, tgzPath } = await fixture()
    const bytes = Buffer.from(JSON.stringify(manifestFor('d'.repeat(64))))
    const signature = signManifest(bytes, key.privatePem)

    await expect(
      verifyArtifact({ tgzPath, manifestBytes: bytes, sig: signature, trustedKeys: [key.publicPem] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'DIGEST_MISMATCH' } })
  })

  it('tgz 被改而 manifest 不变时报 DIGEST_MISMATCH', async () => {
    const { key, tgzPath, tgz } = await fixture()
    const bytes = Buffer.from(JSON.stringify(manifestFor(sha256Hex(tgz))))
    const signature = signManifest(bytes, key.privatePem)

    const handle = await open(tgzPath, 'a')
    await handle.write(Buffer.from([0]))
    await handle.close()

    await expect(
      verifyArtifact({ tgzPath, manifestBytes: bytes, sig: signature, trustedKeys: [key.publicPem] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'DIGEST_MISMATCH' } })
  })

  it('签名错误时不读取/比对制品，返回 BAD_SIGNATURE', async () => {
    const { key, tgzPath, tgz } = await fixture()
    const bytes = Buffer.from(JSON.stringify(manifestFor(sha256Hex(tgz))))
    const other = await newKey('k2')
    const signature = signManifest(bytes, other.privatePem)

    await expect(
      verifyArtifact({ tgzPath, manifestBytes: bytes, sig: signature, trustedKeys: [key.publicPem] }),
    ).resolves.toMatchObject({ ok: false, error: { code: 'BAD_SIGNATURE' } })
  })
})
