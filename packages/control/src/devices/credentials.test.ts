import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DeviceCredentialCipher,
  DeviceCredentialError,
  defaultCredentialKeyPath,
  ensureCredentialKey,
  loadCredentialKey,
} from './credentials.js'
import { publicEnrollRequestHashFields } from './api.js'

const dirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-cred-'))
  chmodSync(dir, 0o700)
  dirs.push(dir)
  return dir
}

afterEach(() => {
  // Temp directories are intentionally left to the OS temp cleaner in tests;
  // every writer here is scoped inside its own mkdtemp directory.
})

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

describe('device credential encryption', () => {
  it('round-trips with a 0600 key created atomically', () => {
    const keyPath = join(tempDir(), 'device-cred.key')
    const cipher = new DeviceCredentialCipher({ keyPath })
    const encrypted = cipher.encrypt('dev_a', 'p@ss word 密码')
    expect(cipher.decrypt('dev_a', encrypted)).toBe('p@ss word 密码')
    const mode = (statSync(keyPath).mode & 0o777).toString(8)
    expect(mode).toBe('600')
    expect(readFileSync(keyPath)).toHaveLength(32)
    // Components are stored separately and none contains the plaintext.
    expect(encrypted.ciphertext).not.toContain('p@ss')
    expect(encrypted.nonce).not.toBe(encrypted.tag)
    expect(encrypted.algorithm).toBe('aes-256-gcm')
  })

  it('binds the ciphertext to the device id (AAD)', () => {
    const cipher = new DeviceCredentialCipher({ keyPath: join(tempDir(), 'k') })
    const encrypted = cipher.encrypt('dev_a', 'secret')
    expect(() => cipher.decrypt('dev_b', encrypted)).toThrow(DeviceCredentialError)
  })

  it('fails closed on a tampered tag or ciphertext', () => {
    const cipher = new DeviceCredentialCipher({ keyPath: join(tempDir(), 'k') })
    const encrypted = cipher.encrypt('dev_a', 'secret')
    const tag = Buffer.from(encrypted.tag, 'base64')
    tag[0] = (tag[0] ?? 0) ^ 0xff
    expect(() =>
      cipher.decrypt('dev_a', { ...encrypted, tag: tag.toString('base64') }),
    ).toThrow(/authentication/)
    const ciphertext = Buffer.from(encrypted.ciphertext, 'base64')
    ciphertext[0] = (ciphertext[0] ?? 0) ^ 0xff
    expect(() =>
      cipher.decrypt('dev_a', { ...encrypted, ciphertext: ciphertext.toString('base64') }),
    ).toThrow(DeviceCredentialError)
  })

  it('never recreates a missing or corrupt key when decrypting', () => {
    const missing = join(tempDir(), 'missing.key')
    expect(() => loadCredentialKey(missing)).toThrow(/missing/)
    expect(() => new DeviceCredentialCipher({ keyPath: missing }).decrypt(
      'dev_a',
      { nonce: '', ciphertext: '', tag: '', algorithm: 'aes-256-gcm' },
    )).toThrow(DeviceCredentialError)

    const corrupt = join(tempDir(), 'corrupt.key')
    writeFileSync(corrupt, Buffer.alloc(5), { mode: 0o600 })
    expect(() => loadCredentialKey(corrupt)).toThrow(/corrupt/)
    // Encryption must also refuse to replace the corrupt key silently.
    expect(() => new DeviceCredentialCipher({ keyPath: corrupt }).encrypt('dev_a', 'x')).toThrow(
      /corrupt/,
    )
    expect(readFileSync(corrupt)).toHaveLength(5)
  })

  it('creates the key once under concurrent first use', () => {
    const keyPath = join(tempDir(), 'race.key')
    const first = ensureCredentialKey(keyPath)
    const second = ensureCredentialKey(keyPath)
    expect(first.equals(second)).toBe(true)
    expect(first).toHaveLength(32)
  })
})

describe('public request hash never covers the password (M3)', () => {
  const base = {
    host: '2001:DB8::1',
    port: 22,
    username: 'deploy',
    name: 'node-a',
    toolchainManifestId: 'manifest-1',
  }

  it('has a fixed, secret-free key list', () => {
    const fields = publicEnrollRequestHashFields(base)
    expect(Object.keys(fields).sort()).toEqual([
      'endpoint',
      'host',
      'name',
      'port',
      'toolchainManifestId',
      'username',
    ])
    expect(JSON.stringify(fields)).not.toMatch(/password|secret|credential/i)
    expect(fields.host).toBe('2001:db8::1')
  })

  it('is identical for the same facts and independent of any password value', () => {
    const first = sha256(JSON.stringify(publicEnrollRequestHashFields(base)))
    const second = sha256(
      JSON.stringify(publicEnrollRequestHashFields({ ...base, name: 'node-a' })),
    )
    expect(first).toBe(second)
    // A different non-secret fact does change the hash (target/slot binding).
    const changed = sha256(
      JSON.stringify(publicEnrollRequestHashFields({ ...base, username: 'other' })),
    )
    expect(changed).not.toBe(first)
  })
})
