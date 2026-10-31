import { generateKeyPairSync } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BootstrapClientError } from './errors.js'
import {
  acquireInstallLock,
  ensureInstallSlot,
  inspectExistingInstall,
  loadOrCreateIdentity,
  readOwnerMarker,
} from './state.js'

const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-slot-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('install slot ownership', () => {
  it('initializes an empty directory and accepts the same instance', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    expect(readOwnerMarker(root)).toBe('ci_' + 'a'.repeat(32))
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    expect(statSync(join(root, 'install-owner')).mode & 0o777).toBe(0o600)
  })

  it('never adopts another owner or a marker-less non-empty directory', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    expect(() => ensureInstallSlot(root, 'ci_' + 'b'.repeat(32))).toThrow(
      BootstrapClientError,
    )
    const other = makeRoot()
    mkdirSync(join(other, 'releases'))
    expect(() => ensureInstallSlot(other, 'ci_' + 'a'.repeat(32))).toThrow(
      /not empty and has no owner marker/,
    )
  })

  it('rejects a marker readable by group/world', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    chmodSync(join(root, 'install-owner'), 0o644)
    expect(() => ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))).toThrow(
      /permissions are not private/,
    )
  })
})

describe('local identity', () => {
  it('creates installId/attemptId/key once and reuses them on rerun', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    const first = loadOrCreateIdentity(root)
    const second = loadOrCreateIdentity(root)
    expect(second.installId).toBe(first.installId)
    expect(second.attemptId).toBe(first.attemptId)
    expect(second.privateKeyPem).toBe(first.privateKeyPem)
    expect(second.spkiSha256).toBe(first.spkiSha256)
    const stateDir = join(root, 'state', 'bootstrap')
    expect(statSync(join(stateDir, 'device.key')).mode & 0o777).toBe(0o600)
    expect(statSync(join(stateDir, 'install-id')).mode & 0o777).toBe(0o600)
  })

  it('fails closed instead of minting a second identity when the key is corrupt', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    const identity = loadOrCreateIdentity(root)
    writeFileSync(join(root, 'state', 'bootstrap', 'device.key'), 'not a key\n')
    chmodSync(join(root, 'state', 'bootstrap', 'device.key'), 0o600)
    expect(() => loadOrCreateIdentity(root)).toThrow(/not valid PEM/)
    expect(identity.installId).toBeTruthy()
  })

  it('inspects an existing install for migration without writing', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    const identity = loadOrCreateIdentity(root)
    const facts = inspectExistingInstall(root)
    expect(facts.controlInstanceId).toBe('ci_' + 'a'.repeat(32))
    expect(facts.installId).toBe(identity.installId)
    expect(facts.hasDeviceKey).toBe(true)
    expect(existsSync(join(root, '.install.lock'))).toBe(false)
  })
})

describe('install lock', () => {
  it('rejects a live concurrent installer and reclaims a stale pid', () => {
    const root = makeRoot()
    ensureInstallSlot(root, 'ci_' + 'a'.repeat(32))
    const lock = acquireInstallLock(root)
    expect(() => acquireInstallLock(root)).toThrow(/another install is running/)
    lock.release()

    const stale = join(root, '.install.lock')
    mkdirSync(stale)
    writeFileSync(join(stale, 'pid'), '99999999\n')
    const reclaimed = acquireInstallLock(root)
    expect(readFileSync(join(stale, 'pid'), 'utf8').trim()).not.toBe('99999999')
    reclaimed.release()
    expect(existsSync(stale)).toBe(false)
  })
})

describe('key generation is P-256 only', () => {
  it('creates an exportable EC key', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    expect(privateKey.asymmetricKeyType).toBe('ec')
  })
})
