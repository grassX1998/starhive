import { mkdtempSync, readFileSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { newAttemptId, newGrantId } from '@starhive/contracts'
import { zeroizeBuffer } from './crypto.js'
import { VaultError } from './errors.js'
import { LocalVaultProvider } from './local.js'

const NOW = Date.parse('2026-05-01T00:00:00.000Z')
const PASSPHRASE = 'correct horse battery staple'

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function makeProvider(
  overrides: Partial<ConstructorParameters<typeof LocalVaultProvider>[0]> = {},
): { provider: LocalVaultProvider; dir: string; storePath: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'starhive-vault-'))
  const storePath = path.join(dir, 'vault', 'store.enc')
  const provider = new LocalVaultProvider({
    storePath,
    now: () => NOW,
    readProbeIntervalMs: 0,
    ...overrides,
  })
  cleanups.push(() => {
    provider.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { provider, dir, storePath }
}

function expectVaultCode(fn: () => unknown, code: string): void {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(VaultError)
    expect((error as VaultError).code).toBe(code)
    return
  }
  throw new Error(`expected VaultError ${code}, but the call returned`)
}

async function expectVaultCodeAsync(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn()
  } catch (error) {
    expect(error).toBeInstanceOf(VaultError)
    expect((error as VaultError).code).toBe(code)
    return
  }
  throw new Error(`expected VaultError ${code}, but the call resolved`)
}

describe('LocalVaultProvider storage', () => {
  it('round-trips credentials through the encrypted blob without plaintext on disk', () => {
    const { provider, storePath } = makeProvider()
    provider.unlock(PASSPHRASE)
    provider.put('cred_a', 'super-secret-value', { kind: 'high', note: 'api' })

    expect(provider.list()).toEqual([
      {
        ref: 'cred_a',
        kind: 'high',
        note: 'api',
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
      },
    ])

    const raw = readFileSync(storePath, 'utf8')
    expect(raw).not.toContain('super-secret-value')
    expect(raw).not.toContain('cred_a')

    provider.lock()
    provider.unlock(PASSPHRASE)
    expect(provider.list()).toHaveLength(1)
  })

  it('rejects a wrong passphrase and stays locked', () => {
    const { provider } = makeProvider()
    provider.unlock(PASSPHRASE)
    provider.put('cred_a', 'secret', { kind: 'low' })
    provider.lock()

    expectVaultCode(() => provider.unlock('wrong'), 'VAULT_BAD_PASSPHRASE')
    expect(provider.isUnlocked).toBe(false)
    expectVaultCode(() => provider.list(), 'VAULT_LOCKED')

    provider.unlock(PASSPHRASE)
    expect(provider.list()[0]?.ref).toBe('cred_a')
  })

  it('rejects every operation while locked', async () => {
    const { provider } = makeProvider()
    expectVaultCode(() => provider.put('cred_a', 'secret', { kind: 'low' }), 'VAULT_LOCKED')
    expectVaultCode(() => provider.list(), 'VAULT_LOCKED')
    expectVaultCode(
      () =>
        provider.issue('cred_a', {
          subject: 'web_user:web',
          uses: 1,
          expiresAt: new Date(NOW + 60_000).toISOString(),
          attemptId: newAttemptId(),
        }),
      'VAULT_LOCKED',
    )
    expectVaultCode(
      () => provider.consume(newGrantId(), newAttemptId()),
      'VAULT_LOCKED',
    )
    await expectVaultCodeAsync(
      () =>
        provider.useProxy('cred_a', 'fill', {
          grantId: newGrantId(),
          attemptId: newAttemptId(),
        }),
      'VAULT_LOCKED',
    )
  })
})

describe('vault grants', () => {
  it('consumes atomically and never exceeds uses under sequential concurrency', () => {
    const { provider } = makeProvider()
    provider.unlock(PASSPHRASE)
    provider.put('cred_a', 'secret', { kind: 'high' })
    const attemptId = newAttemptId()
    const grant = provider.issue('cred_a', {
      subject: 'web_user:web',
      uses: 3,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
    })

    const successes: string[] = []
    const failures: string[] = []
    for (let index = 0; index < 5; index += 1) {
      try {
        successes.push(provider.consume(grant.grantId, attemptId).secret)
      } catch (error) {
        failures.push((error as VaultError).code)
      }
    }

    expect(successes).toEqual(['secret', 'secret', 'secret'])
    expect(failures).toEqual(['VAULT_GRANT_EXHAUSTED', 'VAULT_GRANT_EXHAUSTED'])
    expect(provider.listGrants('cred_a')[0]?.usesRemaining).toBe(0)
    expect(provider.listGrants('cred_a')[0]?.status).toBe('exhausted')
    expect(
      provider.listAudit({ action: 'vault.grant.consume' }).length,
    ).toBe(3)
    expect(
      provider.listAudit({ action: 'vault.grant.consume.deny' }).length,
    ).toBe(2)
  })

  it('enforces expiry, attempt binding and revocation', () => {
    const { provider } = makeProvider()
    provider.unlock(PASSPHRASE)
    provider.put('cred_a', 'secret', { kind: 'high' })

    const expired = provider.issue('cred_a', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW - 1).toISOString(),
      attemptId: newAttemptId(),
    })
    expectVaultCode(
      () => provider.consume(expired.grantId, expired.attemptId),
      'VAULT_GRANT_EXPIRED',
    )

    const bound = provider.issue('cred_a', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: newAttemptId(),
    })
    expectVaultCode(
      () => provider.consume(bound.grantId, newAttemptId()),
      'VAULT_GRANT_ATTEMPT_MISMATCH',
    )

    const revoked = provider.issue('cred_a', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: newAttemptId(),
    })
    provider.revoke(revoked.grantId, 'operator')
    expectVaultCode(
      () => provider.consume(revoked.grantId, revoked.attemptId),
      'VAULT_GRANT_REVOKED',
    )
  })
})

describe('vault proxy delivery', () => {
  it('performs http_basic inside the vault and consumes one use', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = []
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init })
      return new Response('{"ok":true}', {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    const { provider } = makeProvider({ fetch: fetchImpl })
    provider.unlock(PASSPHRASE)
    provider.put('cred_api', 'alice:wonderland', { kind: 'high' })
    const attemptId = newAttemptId()
    const grant = provider.issue('cred_api', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
    })

    const result = await provider.useProxy('cred_api', 'http_basic', {
      grantId: grant.grantId,
      attemptId,
      url: 'https://api.example.test/v1/run',
      method: 'POST',
      body: '{}',
    })

    expect(result).toMatchObject({ ok: true, uncertainSideEffect: false, status: 200 })
    expect(result.body).toBe('{"ok":true}')
    const authorization = new Headers(calls[0]?.init?.headers).get('authorization')
    expect(authorization).toBe(`Basic ${Buffer.from('alice:wonderland').toString('base64')}`)
    expect(provider.listGrants('cred_api')[0]?.usesRemaining).toBe(0)
  })

  it('flags a timeout as uncertain and does not refund the use', async () => {
    const fetchImpl: typeof fetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
    const { provider } = makeProvider({ fetch: fetchImpl })
    provider.unlock(PASSPHRASE)
    provider.put('cred_api', 'alice:wonderland', { kind: 'high' })
    const attemptId = newAttemptId()
    const grant = provider.issue('cred_api', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId,
    })

    const result = await provider.useProxy('cred_api', 'http_basic', {
      grantId: grant.grantId,
      attemptId,
      url: 'https://api.example.test/v1/run',
      timeoutMs: 10,
    })

    expect(result.ok).toBe(false)
    expect(result.uncertainSideEffect).toBe(true)
    expect(provider.listGrants('cred_api')[0]?.usesRemaining).toBe(0)
    expect(
      provider.listAudit({ action: 'vault.proxy.uncertain' })[0]?.detail,
    ).toMatchObject({ note: expect.stringContaining('not refunded') })
  })

  it('allows fill only for low-sensitivity credentials', async () => {
    const { provider } = makeProvider()
    provider.unlock(PASSPHRASE)
    provider.put('cred_low', 'fill-value', { kind: 'low' })
    provider.put('cred_high', 'high-value', { kind: 'high' })
    const lowAttempt = newAttemptId()
    const lowGrant = provider.issue('cred_low', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: lowAttempt,
    })
    const highAttempt = newAttemptId()
    const highGrant = provider.issue('cred_high', {
      subject: 'web_user:web',
      uses: 1,
      expiresAt: new Date(NOW + 60_000).toISOString(),
      attemptId: highAttempt,
    })

    const filled = await provider.useProxy('cred_low', 'fill', {
      grantId: lowGrant.grantId,
      attemptId: lowAttempt,
    })
    expect(filled).toEqual({ ok: true, uncertainSideEffect: false, value: 'fill-value' })

    await expectVaultCodeAsync(
      () =>
        provider.useProxy('cred_high', 'fill', {
          grantId: highGrant.grantId,
          attemptId: highAttempt,
        }),
      'VAULT_FILL_NOT_ALLOWED',
    )
    expect(provider.listGrants('cred_high')[0]?.usesRemaining).toBe(1)
  })
})

describe('vault read probe and key hygiene', () => {
  it('records a read-probe detection without claiming prevention', () => {
    const { provider, storePath } = makeProvider()
    provider.unlock(PASSPHRASE)
    expect(provider.status().readProbeDetections).toBe(0)

    const future = new Date(Date.now() + 5_000)
    utimesSync(storePath, future, future)
    const report = provider.checkReadProbe()

    expect(report.detected).toBe(true)
    expect(report.changed).toContain('mtime')
    expect(provider.status().readProbeDetections).toBe(1)
    const event = provider.listAudit({ action: 'credential.read_attempt' })[0]
    expect(event?.detail).toMatchObject({ note: expect.stringContaining('detection only') })

    expect(provider.checkReadProbe().detected).toBe(false)
  })

  it('zeroizes key material buffers (best effort)', () => {
    const buffer = Buffer.from('kek-material')
    zeroizeBuffer(buffer)
    expect(buffer.every((byte) => byte === 0)).toBe(true)
    expect(zeroizeBuffer(undefined)).toBeUndefined()
  })
})
