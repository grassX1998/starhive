import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { X509Certificate } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import {
  RENEWAL_NOT_DUE,
  assertSecureTlsOptions,
  ensureControlPki,
  isInRenewalWindow,
  planServerTrustSetRotation,
  renewServerCertificate,
  spkiSha256,
} from './pki.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function pkiHome(): { home: string; pki: ReturnType<typeof ensureControlPki> } {
  const home = mkdtempSync(join(tmpdir(), 'starhive-pki-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  return { home, pki: ensureControlPki({ home, serverHost: '127.0.0.1' }) }
}

describe('server certificate renewal', () => {
  it('refuses a same-key renewal before the 30-day window', () => {
    const { pki } = pkiHome()
    const current = new X509Certificate(readFileSync(pki.serverCertPath))
    expect(isInRenewalWindow(current)).toBe(false)
    expect(() => renewServerCertificate({ pki })).toThrowError(
      expect.objectContaining({ code: RENEWAL_NOT_DUE }),
    )
  })

  it('re-signs the existing SPKI inside the window and keeps the CA', () => {
    const { pki } = pkiHome()
    const before = new X509Certificate(readFileSync(pki.serverCertPath))
    const caBefore = readFileSync(pki.caCertPath, 'utf8')
    const renewed = renewServerCertificate({
      pki,
      force: true,
      serverHost: '127.0.0.1',
    })
    expect(renewed.spkiSha256).toBe(spkiSha256(before))
    expect(renewed.serial).not.toBe(before.serialNumber)
    expect(readFileSync(pki.caCertPath, 'utf8')).toBe(caBefore)
    const after = new X509Certificate(readFileSync(pki.serverCertPath))
    expect(spkiSha256(after)).toBe(spkiSha256(before))
    expect(after.checkIssued(new X509Certificate(caBefore))).toBe(true)
  })
})

describe('server trust-set window (§7.5)', () => {
  it('plans an explicit confirmation window for a key change', () => {
    const plan = planServerTrustSetRotation({
      currentSpkiSha256: 'a'.repeat(64),
      nextSpkiSha256: 'b'.repeat(64),
      now: Date.parse('2026-11-01T00:00:00.000Z'),
      windowMs: 60_000,
    })
    expect(plan.requiresDeviceConfirmation).toBe(true)
    expect(plan.distributeFrom).toBe('2026-11-01T00:00:00.000Z')
    expect(plan.acceptUntil).toBe('2026-11-01T00:01:00.000Z')
    expect(() =>
      planServerTrustSetRotation({
        currentSpkiSha256: 'a'.repeat(64),
        nextSpkiSha256: 'a'.repeat(64),
      }),
    ).toThrow(/different/)
  })

  it('rejects any TLS option that disables verification', () => {
    expect(() => assertSecureTlsOptions({ rejectUnauthorized: true })).not.toThrow()
    expect(() => assertSecureTlsOptions({ rejectUnauthorized: false })).toThrow(
      /rejectUnauthorized=true/,
    )
    expect(() => assertSecureTlsOptions({})).toThrow(/rejectUnauthorized=true/)
  })
})
