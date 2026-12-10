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
    expect(await verifyScryptAdminPassword('super-secret-pass', verifier)).toBe(true)
    expect(await verifyScryptAdminPassword('wrong-pass', verifier)).toBe(false)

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

  it('verifies desktop IPC secret and device challenge-response with live revocation check', () => {
    let now = 2_000_000
    let active = true
    let role: 'trusted' | 'untrusted' = 'untrusted'
    const auth = new LocalWebAuth({
      getVerifier: () => undefined,
      desktopSecret: 'a-very-strong-desktop-ipc-secret-value',
      getDesktopRole: () => 'trusted',
      deviceChallenge: {
        getWorkspaceId: () => 'ws_abcdefghijklmnopqrstuvwxyz',
        getActiveMember: deviceId =>
          active && deviceId === 'android-1' ? { role, label: 'Pixel' } : undefined,
        verifySignature: ({ nonce, signature }) => signature === `sig:${nonce}`,
      },
      deviceChallengeTtlMs: 10_000,
      clock: () => now,
    })

    // Desktop IPC secret verification
    expect(auth.verifyDesktopSecret('wrong-secret')).toBeUndefined()
    const desktopPrincipal = auth.verifyDesktopSecret('a-very-strong-desktop-ipc-secret-value')
    expect(desktopPrincipal).toEqual({
      kind: 'desktop',
      id: 'desktop-local',
      role: 'trusted',
      authMethod: 'desktop-ipc',
    })

    // Unknown device cannot obtain a challenge
    expect(auth.issueDeviceLoginChallenge('unknown-dev')).toBeUndefined()

    // Active device obtains single-use challenge
    const ch = auth.issueDeviceLoginChallenge('android-1')
    expect(ch).toBeDefined()
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: ch!.challengeId,
        deviceId: 'android-1',
        signature: 'bad-sig',
      }),
    ).toBeUndefined()
    // Challenge is consumed even after a failed verify attempt
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: ch!.challengeId,
        deviceId: 'android-1',
        signature: `sig:${ch!.nonce}`,
      }),
    ).toBeUndefined()

    // Valid signature yields device-scoped session
    const ch2 = auth.issueDeviceLoginChallenge('android-1')!
    const devSession = auth.verifyDeviceLoginChallenge({
      challengeId: ch2.challengeId,
      deviceId: 'android-1',
      signature: `sig:${ch2.nonce}`,
    })
    expect(devSession).toBeDefined()
    expect(auth.verifySessionPrincipal(devSession!.cookieValue)).toEqual({
      kind: 'device',
      id: 'android-1',
      role: 'untrusted',
      authMethod: 'device-challenge',
      displayName: 'Pixel',
    })

    // Live role update reflected immediately
    role = 'trusted'
    expect(auth.verifySessionPrincipal(devSession!.cookieValue)?.role).toBe('trusted')

    // Revocation invalidates existing session immediately
    active = false
    expect(auth.verifySession(devSession!.cookieValue)).toBe(false)
    expect(auth.verifySessionPrincipal(devSession!.cookieValue)).toBeUndefined()
  })

  it('enforces desktopSecret fail-fast, per-device challenge quota, expiration, and cross-device mismatch rejection', () => {
    let now = 3_000_000
    expect(() => new LocalWebAuth({ getVerifier: () => undefined, desktopSecret: 'too-short' })).toThrow()
    expect(
      () => new LocalWebAuth({ getVerifier: () => undefined, desktopSecret: 'has spaces inside secret' }),
    ).toThrow()

    const auth = new LocalWebAuth({
      getVerifier: () => undefined,
      deviceChallenge: {
        getWorkspaceId: () => 'ws_abcdefghijklmnopqrstuvwxyz',
        getActiveMember: id =>
          id === 'dev-a' || id === 'dev-b' ? { role: 'untrusted', label: id } : undefined,
        verifySignature: ({ nonce, signature }) => signature === `sig:${nonce}`,
      },
      deviceChallengeTtlMs: 5_000,
      clock: () => now,
    })

    // Per-device cap evicts oldest challenge for the same device without starving other devices
    const first = auth.issueDeviceLoginChallenge('dev-a')!
    for (let i = 0; i < 4; i += 1) {
      expect(auth.issueDeviceLoginChallenge('dev-a')).toBeDefined()
    }
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: first.challengeId,
        deviceId: 'dev-a',
        signature: `sig:${first.nonce}`,
      }),
    ).toBeUndefined()

    // Cross-device mismatch fails and consumes the challenge atomically
    const forB = auth.issueDeviceLoginChallenge('dev-b')!
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: forB.challengeId,
        deviceId: 'dev-a',
        signature: `sig:${forB.nonce}`,
      }),
    ).toBeUndefined()
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: forB.challengeId,
        deviceId: 'dev-b',
        signature: `sig:${forB.nonce}`,
      }),
    ).toBeUndefined()

    // Expired challenge is rejected
    const expCh = auth.issueDeviceLoginChallenge('dev-b')!
    now += 6_000
    expect(
      auth.verifyDeviceLoginChallenge({
        challengeId: expCh.challengeId,
        deviceId: 'dev-b',
        signature: `sig:${expCh.nonce}`,
      }),
    ).toBeUndefined()
  })

  it('enforces async scrypt concurrency cap, does not block event loop timers, and recovers slots', async () => {
    const verifier = makeVerifier('concurrency-secret')
    const results = await Promise.all([
      verifyScryptAdminPassword('concurrency-secret', verifier, { maxConcurrent: 1, maxQueued: 0 }),
      verifyScryptAdminPassword('concurrency-secret', verifier, { maxConcurrent: 1, maxQueued: 0 }),
      verifyScryptAdminPassword('concurrency-secret', verifier, { maxConcurrent: 1, maxQueued: 0 }),
    ])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(results.filter(v => !v)).toHaveLength(2)

    // Concurrent async scrypt must yield the main event loop so timers fire before all hashes finish
    let timerTicks = 0
    const interval = setInterval(() => {
      timerTicks += 1
    }, 5)
    try {
      const batch = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          verifyScryptAdminPassword(i === 0 ? 'concurrency-secret' : `wrong-${i}`, verifier),
        ),
      )
      expect(batch).toEqual([true, false, false, false])
    } finally {
      clearInterval(interval)
    }
    expect(timerTicks).toBeGreaterThanOrEqual(1)

    // After in-flight verification completes, subsequent calls succeed normally
    expect(await verifyScryptAdminPassword('concurrency-secret', verifier)).toBe(true)
  })
})
