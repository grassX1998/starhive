import { randomBytes, scryptSync } from 'node:crypto'

import type { AdminAuthVerifier } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import {
  ADMIN_COOKIE_NAME,
  LocalWebAuth,
  buildSessionCookie,
  clearSessionCookie,
  parseCookie,
  verifyScryptAdminPassword,
} from './localAuth.js'

function makeVerifier(password: string): AdminAuthVerifier {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, 32, { N: 16384, r: 8, p: 1 })
  return {
    rev: 1,
    scheme: 'scrypt-v1',
    salt: salt.toString('base64url'),
    hash: hash.toString('base64url'),
  }
}

describe('LocalWebAuth & cookies', () => {
  it('parses, builds, and clears session cookies', () => {
    const header = buildSessionCookie('tok+1/2=', 3600, true)
    expect(header).toContain(`${ADMIN_COOKIE_NAME}=`)
    expect(header).toContain('HttpOnly')
    expect(header).toContain('Secure')
    expect(parseCookie(`foo=bar; ${ADMIN_COOKIE_NAME}=tok%2B1%2F2%3D`, ADMIN_COOKIE_NAME)).toBe(
      'tok+1/2=',
    )
    expect(clearSessionCookie()).toContain('Max-Age=0')
  })

  it('verifies scrypt-v1 passwords and enforces single-use tickets & session TTL', async () => {
    let now = 1_000_000
    const verifier = makeVerifier('super-secret-pass')
    expect(verifyScryptAdminPassword('super-secret-pass', verifier)).toBe(true)
    expect(verifyScryptAdminPassword('wrong-pass', verifier)).toBe(false)

    const auth = new LocalWebAuth({
      getVerifier: () => verifier,
      sessionTtlMs: 5_000,
      ticketTtlMs: 1_000,
      clock: () => now,
    })

    expect(await auth.login('wrong')).toBeUndefined()
    const session = await auth.login('super-secret-pass')
    expect(session).toBeDefined()
    expect(auth.verifySession(session!.cookieValue)).toBe(true)

    // Ticket is single-use and expires
    const { ticket } = auth.issueTicket()
    const ticketSession = auth.loginWithTicket(ticket)
    expect(ticketSession).toBeDefined()
    expect(auth.loginWithTicket(ticket)).toBeUndefined()

    const { ticket: expiredTicket } = auth.issueTicket()
    now += 2_000
    expect(auth.loginWithTicket(expiredTicket)).toBeUndefined()

    // Session expires after TTL
    now += 4_000
    expect(auth.verifySession(session!.cookieValue)).toBe(false)
  })
})
