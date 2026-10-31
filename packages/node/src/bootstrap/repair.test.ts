/**
 * Repair identity durability tests (gateway-plan §7.5, oracle major-1).
 *
 * A repair must persist its candidate attempt id/key **before** requesting the
 * recovery claim. These tests inject a fake control that loses responses,
 * refuses the challenge, or lets local installation fail, then assert that a
 * rerun resumes the same identity instead of minting a second one.
 */
import { execFileSync } from 'node:child_process'
import {
  createHash,
} from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  BootstrapChallenge,
  BootstrapClaimResult,
  BootstrapPublicDescriptor,
} from '@starhive/contracts'
import { runBootstrap, type BootstrapHttp } from './client.js'
import { BootstrapClientError } from './errors.js'
import {
  REPAIR_CANDIDATE_FILE,
  REPAIR_CANDIDATE_KEY_FILE,
  REPAIR_CLAIM_CACHE_FILE,
  ensureInstallSlot,
  loadOrCreateIdentity,
  resolveDataDir,
} from './state.js'

const INSTANCE = 'ci_' + 'a'.repeat(32)
const DEVICE_ID = 'dev_' + 'c'.repeat(32)
const ENROLLMENT_ID = 'enr_' + 'd'.repeat(32)
const CHALLENGE_ID = 'challenge00000001'
const TICKET = `shj1.${'t'.repeat(16)}.${'s'.repeat(48)}`
const roots: string[] = []
const opensslAvailable = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'starhive-repair-'))
  roots.push(root)
  return root
}

function ca(): { keyPath: string; certPath: string; pem: string; sha256: string } {
  const dir = makeRoot()
  const keyPath = join(dir, 'ca.key')
  const certPath = join(dir, 'ca.crt')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-subj',
      '/CN=repair-test-ca',
      '-days',
      '1',
      '-sha256',
    ],
    { stdio: 'ignore' },
  )
  const pem = readFileSync(certPath, 'utf8')
  return {
    keyPath,
    certPath,
    pem,
    sha256: createHash('sha256').update(pem).digest('hex'),
  }
}

function descriptor(authority: ReturnType<typeof ca>): BootstrapPublicDescriptor {
  return {
    schemaVersion: 1,
    instanceId: INSTANCE,
    routeId: 'route_main',
    bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    caPemBase64: Buffer.from(authority.pem).toString('base64'),
    caPemSha256: authority.sha256,
    bootstrapServerSpkiSha256: 'b'.repeat(64),
    platform: { arch: 'x64', minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1_000),
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
}

function challenge(): BootstrapChallenge {
  const issuedAt = new Date()
  return {
    challengeId: CHALLENGE_ID,
    nonce: Buffer.alloc(32, 7).toString('base64'),
    issuedAt: issuedAt.toISOString(),
    expiresAt: new Date(issuedAt.getTime() + 60_000).toISOString(),
  }
}

/** Sign a device certificate for whatever candidate key was persisted. */
function issueCertificate(
  authority: ReturnType<typeof ca>,
  candidateKeyPath: string,
): string {
  const dir = makeRoot()
  const csrPath = join(dir, 'device.csr')
  const certPath = join(dir, 'device.crt')
  const extPath = join(dir, 'device.ext')
  writeFileSync(
    extPath,
    [
      'basicConstraints=CA:FALSE',
      'keyUsage=digitalSignature',
      'extendedKeyUsage=clientAuth',
      `subjectAltName=URI:urn:starhive:device:${DEVICE_ID}`,
      '',
    ].join('\n'),
  )
  execFileSync(
    'openssl',
    ['req', '-new', '-key', candidateKeyPath, '-subj', `/CN=${DEVICE_ID}`, '-out', csrPath],
    { stdio: 'ignore' },
  )
  execFileSync(
    'openssl',
    [
      'x509',
      '-req',
      '-in',
      csrPath,
      '-CA',
      authority.certPath,
      '-CAkey',
      authority.keyPath,
      '-CAcreateserial',
      '-days',
      '1',
      '-sha256',
      '-extfile',
      extPath,
      '-out',
      certPath,
    ],
    { stdio: 'ignore' },
  )
  return readFileSync(certPath, 'utf8')
}

class FakeControl implements BootstrapHttp {
  readonly calls: { path: string; body: unknown }[] = []
  readonly claims = new Map<string, BootstrapClaimResult>()
  readonly #authority: ReturnType<typeof ca>
  readonly #dataDir: string
  readonly #descriptor: BootstrapPublicDescriptor
  failChallenge = false
  /** Return the issued result but model a response lost in transit. */
  loseClaimResponse = false
  /** Throw before control issues anything. */
  failClaim = false
  /** Sign with another CA while the descriptor stays valid. */
  wrongIssuer: ReturnType<typeof ca> | undefined

  constructor(
    authority: ReturnType<typeof ca>,
    dataDir: string,
    publicDescriptor: BootstrapPublicDescriptor,
  ) {
    this.#authority = authority
    this.#dataDir = dataDir
    this.#descriptor = publicDescriptor
  }

  async post<T>(
    path: string,
    body: unknown,
    parse: (value: unknown) => T,
  ): Promise<T> {
    this.calls.push({ path, body })
    if (path === '/challenges') {
      if (this.failChallenge) {
        throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'network unavailable')
      }
      return parse(challenge())
    }
    if (path === '/claims') {
      if (this.failClaim) {
        throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'network unavailable')
      }
      const attemptId = String((body as Record<string, unknown>).attemptId)
      const result = this.#claimResult(attemptId)
      if (this.loseClaimResponse) {
        throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', 'response lost')
      }
      return parse(result)
    }
    const resume = /^\/claims\/([a-z0-9]+)\/resume$/.exec(path)
    if (resume !== null) {
      const attemptId = resume[1] as string
      const result = this.#claimResult(attemptId)
      return parse(result)
    }
    throw new BootstrapClientError('BOOTSTRAP_HTTP_ERROR', `unexpected path ${path}`)
  }

  #claimResult(attemptId: string): BootstrapClaimResult {
    const existing = this.claims.get(attemptId)
    if (existing !== undefined) return existing
    const keyPath = join(
      resolveDataDir(this.#dataDir),
      'state',
      'bootstrap',
      REPAIR_CANDIDATE_KEY_FILE,
    )
    if (!existsSync(keyPath)) throw new Error('candidate key was not persisted before the request')
    const result: BootstrapClaimResult = {
      deviceId: DEVICE_ID as BootstrapClaimResult['deviceId'],
      enrollmentId: ENROLLMENT_ID as BootstrapClaimResult['enrollmentId'],
      identityGeneration: 2,
      certificate: issueCertificate(this.wrongIssuer ?? this.#authority, keyPath),
      caBundle: this.#authority.pem,
      config: {
        schemaVersion: 1,
        controlInstanceId: this.#descriptor.instanceId,
        routeId: this.#descriptor.routeId,
        mtlsUrl: this.#descriptor.mtlsUrl,
        caPemSha256: this.#descriptor.caPemSha256,
        bootstrapServerSpkiSha256: this.#descriptor.bootstrapServerSpkiSha256,
      },
      initialReleaseGrant: {
        scope: 'install',
        operationId: `op_${'e'.repeat(32)}`,
        deviceId: DEVICE_ID as BootstrapClaimResult['deviceId'],
        enrollmentId: ENROLLMENT_ID as BootstrapClaimResult['enrollmentId'],
        releaseDigest: null,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1_000).toISOString(),
      },
    }
    this.claims.set(attemptId, result)
    return result
  }
}

function install(): { dataDir: string; attemptId: string; keyPem: string } {
  const dataDir = makeRoot()
  ensureInstallSlot(dataDir, INSTANCE)
  const identity = loadOrCreateIdentity(dataDir)
  return { dataDir, attemptId: identity.attemptId, keyPem: identity.privateKeyPem }
}

function candidateFile(dataDir: string, name: string): string {
  return join(dataDir, 'state', 'bootstrap', name)
}

function currentAttempt(dataDir: string): string {
  return readFileSync(join(dataDir, 'state', 'bootstrap', 'attempt-id'), 'utf8').trim()
}

function currentKey(dataDir: string): string {
  return readFileSync(join(dataDir, 'state', 'bootstrap', 'device.key'), 'utf8')
}

describe.skipIf(!opensslAvailable)('repair identity candidate journal', () => {
  it('persists the candidate before the first request and survives a lost response', async () => {
    const authority = ca()
    const publicDescriptor = descriptor(authority)
    const slot = install()
    const control = new FakeControl(authority, slot.dataDir, publicDescriptor)
    const run = (options: { ticket?: string } = {}): Promise<unknown> =>
      runBootstrap({
        descriptorBase64: encode(publicDescriptor),
        dataDir: slot.dataDir,
        repair: true,
        start: false,
        http: control,
        ...(options.ticket === undefined ? {} : { ticket: options.ticket }),
      })

    control.loseClaimResponse = true
    await expect(run({ ticket: TICKET })).rejects.toMatchObject({
      code: 'BOOTSTRAP_HTTP_ERROR',
    })

    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_FILE))).toBe(true)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_KEY_FILE))).toBe(true)
    expect(currentAttempt(slot.dataDir)).toBe(slot.attemptId)
    expect(currentKey(slot.dataDir)).toBe(slot.keyPem)

    const claimAttempt = String(
      (control.calls.find((call) => call.path === '/claims')?.body as Record<string, unknown>)
        .attemptId,
    )
    const candidateKey = readFileSync(
      candidateFile(slot.dataDir, REPAIR_CANDIDATE_KEY_FILE),
      'utf8',
    )

    // Rerun without a ticket: the consumed ticket is irrelevant because the
    // persisted attempt resumes the same claim with key possession.
    const result = (await run()) as { repaired: boolean; enrollmentId: string }
    expect(result.repaired).toBe(true)
    const resumeCall = control.calls.find((call) => call.path.endsWith('/resume'))
    expect(resumeCall?.path).toBe(`/claims/${claimAttempt}/resume`)
    expect(currentAttempt(slot.dataDir)).toBe(claimAttempt)
    expect(currentKey(slot.dataDir)).toBe(candidateKey)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_FILE))).toBe(false)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_KEY_FILE))).toBe(false)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CLAIM_CACHE_FILE))).toBe(false)
  })

  it('reuses the same key and attempt when power is lost before the challenge', async () => {
    const authority = ca()
    const publicDescriptor = descriptor(authority)
    const slot = install()
    const control = new FakeControl(authority, slot.dataDir, publicDescriptor)
    control.failChallenge = true

    await expect(
      runBootstrap({
        descriptorBase64: encode(publicDescriptor),
        dataDir: slot.dataDir,
        ticket: TICKET,
        repair: true,
        start: false,
        http: control,
      }),
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_HTTP_ERROR' })

    const journal = JSON.parse(
      readFileSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_FILE), 'utf8'),
    ) as { attemptId: string; installId: string }
    const candidateKey = readFileSync(
      candidateFile(slot.dataDir, REPAIR_CANDIDATE_KEY_FILE),
      'utf8',
    )
    expect(currentAttempt(slot.dataDir)).toBe(slot.attemptId)

    control.failChallenge = false
    const result = (await runBootstrap({
      descriptorBase64: encode(publicDescriptor),
      dataDir: slot.dataDir,
      ticket: TICKET,
      repair: true,
      start: false,
      http: control,
    })) as { repaired: boolean }
    expect(result.repaired).toBe(true)

    const claimBody = control.calls.find((call) => call.path === '/claims')
      ?.body as Record<string, unknown>
    expect(claimBody.attemptId).toBe(journal.attemptId)
    expect(claimBody.mode).toBe('recovery')
    expect(currentAttempt(slot.dataDir)).toBe(journal.attemptId)
    expect(currentKey(slot.dataDir)).toBe(candidateKey)
  })

  it('replays the cached claim when a process exits before promotion', async () => {
    const authority = ca()
    const publicDescriptor = descriptor(authority)
    const slot = install()
    const control = new FakeControl(authority, slot.dataDir, publicDescriptor)
    // Make local installation fail after the response was received and cached.
    mkdirSync(join(slot.dataDir, 'config.json'))

    await expect(
      runBootstrap({
        descriptorBase64: encode(publicDescriptor),
        dataDir: slot.dataDir,
        ticket: TICKET,
        repair: true,
        start: false,
        http: control,
      }),
    ).rejects.toBeInstanceOf(Error)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CLAIM_CACHE_FILE))).toBe(true)
    expect(currentAttempt(slot.dataDir)).toBe(slot.attemptId)
    const callsBefore = control.calls.length

    rmSync(join(slot.dataDir, 'config.json'), { recursive: true, force: true })
    const result = (await runBootstrap({
      descriptorBase64: encode(publicDescriptor),
      dataDir: slot.dataDir,
      repair: true,
      start: false,
      http: control,
    })) as { repaired: boolean }
    expect(result.repaired).toBe(true)
    expect(control.calls.length).toBe(callsBefore)
    expect(currentAttempt(slot.dataDir)).not.toBe(slot.attemptId)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CLAIM_CACHE_FILE))).toBe(false)
  })

  it('never promotes a candidate whose claim does not validate', async () => {
    const authority = ca()
    const publicDescriptor = descriptor(authority)
    const slot = install()
    const control = new FakeControl(authority, slot.dataDir, publicDescriptor)
    // A certificate from another CA fails validation while the descriptor and
    // the issued response shape stay valid.
    control.wrongIssuer = ca()

    await expect(
      runBootstrap({
        descriptorBase64: encode(publicDescriptor),
        dataDir: slot.dataDir,
        ticket: TICKET,
        repair: true,
        start: false,
        http: control,
      }),
    ).rejects.toMatchObject({ code: 'BOOTSTRAP_TRUST_MISMATCH' })

    expect(currentAttempt(slot.dataDir)).toBe(slot.attemptId)
    expect(currentKey(slot.dataDir)).toBe(slot.keyPem)
    expect(existsSync(candidateFile(slot.dataDir, REPAIR_CANDIDATE_FILE))).toBe(true)
  })
})
